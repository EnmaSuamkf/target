/**
 * Tests for the cache behind the hook lookups of awb.ts (`readAwbConfig`).
 *
 * `GET /api/workflows` looks every workflow's hook up twice, and each lookup
 * used to read and parse the whole hooks.json: with 589 workflows and a file of
 * 569 KB that was two thirds of the hub's CPU. What has to hold now:
 *
 *  - lookups on an unchanged file share one parse;
 *  - a change is seen by the very next lookup, whoever wrote it (the broker and
 *    `awb add` write the same file), including one of the same size;
 *  - a parse taken right after a write, or of a broken file, is not kept;
 *  - the functions that change a hook never leave the change in the cache
 *    unless it reached the file.
 *
 * Reads are counted through the `_awbConfigImpl` seam, which also holds the
 * clock, so nothing here waits.
 */
import * as assert from "node:assert/strict";
import fsDefault, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-awb-config-cache-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;

const { _awbConfigImpl, createAwbHook, deleteAwbHook, hookRuntime, inspectLocalHook, setHookModel } = await import("./awb.ts");

const file = path.join(tmpHome, "hooks.json");
const url = (name: string): string => `http://127.0.0.1:8890/hook/${name}`;

/** Writes hooks.json the way another process would: without going through awb.ts. */
function writeHooks(hooks: Record<string, Record<string, unknown>>): void {
	fs.writeFileSync(file, JSON.stringify({ port: 8890, hooks }));
}

let reads = 0;
const realRead = _awbConfigImpl.readFile;
const realNow = _awbConfigImpl.now;

beforeEach(() => {
	_awbConfigImpl.readFile = (target) => {
		reads += 1;
		return realRead(target);
	};
	// Long after any write of these tests: every parse is old enough to be kept.
	_awbConfigImpl.now = () => Date.now() + 60_000;
	writeHooks({ one: { workdir: "/w/one", model: "aaaa" }, two: { workdir: "/w/two" } });
	hookRuntime(url("one"));
	reads = 0;
});

test.after(() => {
	_awbConfigImpl.readFile = realRead;
	_awbConfigImpl.now = realNow;
});

test("lookups on an unchanged hooks.json read it once, however many hooks are asked for", () => {
	writeHooks({ one: { workdir: "/w/one" }, two: { workdir: "/w/two" } });
	for (let i = 0; i < 50; i += 1) {
		assert.equal(hookRuntime(url("one")).workdir, "/w/one");
		assert.equal(hookRuntime(url("two")).workdir, "/w/two");
		assert.equal(inspectLocalHook(url("none")).found, false);
	}
	assert.equal(reads, 1);
});

test("a change written by another process is seen by the next lookup", () => {
	assert.equal(hookRuntime(url("one")).model, "aaaa");
	writeHooks({ one: { workdir: "/w/one", model: "bbbbbbbb" } });
	assert.equal(hookRuntime(url("one")).model, "bbbbbbbb");
	assert.equal(inspectLocalHook(url("two")).found, false, "a hook removed from the file is gone");
});

test("a change that keeps the file's size, and even its mtime, is seen too", () => {
	const before = fs.statSync(file);
	writeHooks({ one: { workdir: "/w/one", model: "bbbb" }, two: { workdir: "/w/two" } });
	fs.utimesSync(file, before.atime, before.mtime);
	assert.equal(fs.statSync(file).size, before.size);
	assert.equal(hookRuntime(url("one")).model, "bbbb");
});

test("a parse taken right after a write is not kept", () => {
	_awbConfigImpl.now = realNow;
	writeHooks({ one: { workdir: "/w/one" } });
	// The clock says the file changed this very moment, on every call.
	_awbConfigImpl.now = () => Number(fs.statSync(file).ctimeMs);
	hookRuntime(url("one"));
	const afterFirst = reads;
	hookRuntime(url("one"));
	assert.ok(reads > afterFirst, "read again while the file is that recent");
});

test("a missing or half-written file reads as no hooks, and is read again once it is whole", () => {
	fs.writeFileSync(file, '{"port": 8890, "hooks": {"one": {"work');
	assert.equal(hookRuntime(url("one")).workdir, null);
	fs.rmSync(file);
	assert.equal(hookRuntime(url("one")).workdir, null);
	writeHooks({ one: { workdir: "/w/back" } });
	assert.equal(hookRuntime(url("one")).workdir, "/w/back");
});

test("the hub's own writes are seen at once", () => {
	assert.equal(setHookModel(url("one"), "cccc"), true);
	assert.equal(hookRuntime(url("one")).model, "cccc");
	createAwbHook("three", path.join(tmpHome, "three"), "{{payload}}");
	assert.equal(inspectLocalHook(url("three")).found, true);
	assert.equal(deleteAwbHook("three"), true);
	assert.equal(inspectLocalHook(url("three")).found, false);
	assert.equal(hookRuntime(url("two")).workdir, "/w/two", "the other hooks are untouched");
});

test("a change that could not be written does not show up in later lookups", () => {
	const realWrite = fsDefault.writeFileSync;
	fsDefault.writeFileSync = () => {
		throw new Error("disk full");
	};
	syncBuiltinESMExports();
	try {
		assert.equal(setHookModel(url("one"), "never-stored"), false);
		assert.equal(deleteAwbHook("two"), false);
	} finally {
		fsDefault.writeFileSync = realWrite;
		syncBuiltinESMExports();
	}
	assert.equal(hookRuntime(url("one")).model, "aaaa");
	assert.equal(inspectLocalHook(url("two")).found, true);
});
