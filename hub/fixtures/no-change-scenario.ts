/**
 * The no-change scenario, for the byte-for-byte check (handoff-golden.test.ts): a workflow whose agent never changed,
 * run through its context turn, a plain step, a judged step, a step, a standalone step whose output is owed to the
 * main conversation, and a last step that carries that output. The prompts that reach the broker are returned, with
 * the ids, the temporary folders and the hub's port replaced by fixed placeholders, so the same scenario gives the
 * same bytes on any machine.
 *
 * It uses only the engine's entry points that exist at HEAD: the same file runs against the committed code, to record
 * the golden (fixtures/golden/no-change-prompts.json), and against the working tree, to compare with it.
 */
export interface RecordedPrompt {
	url: string;
	sessionid: string | null;
	jobId: string | null;
	input: string | null;
}

export interface NoChangeScenarioResult {
	status: string;
	prompts: RecordedPrompt[];
}

export async function runNoChangeScenario(): Promise<NoChangeScenarioResult> {
	const fs = await import("node:fs");
	const path = await import("node:path");
	const { loadConfig } = await import("../config.ts");
	const { getContextStep, getWorkflow } = await import("../db.ts");
	const { addStep, createWorkflow, onStepResult, runStep, startWorkflow } = await import("../workflow.ts");

	const TH = process.env.TARGET_HOME!;
	const AWB = process.env.AWB_HOME!;
	// A hook file with a fixed port, so the hook URLs (and the memory pointer's origin) do not depend on the machine.
	fs.mkdirSync(AWB, { recursive: true });
	fs.writeFileSync(path.join(AWB, "hooks.json"), JSON.stringify({ host: "127.0.0.1", port: 1, hooks: {} }));

	const cfg = loadConfig();
	const silent = () => {};
	const recorded: { url: string; body: Record<string, unknown> | null; headers: Record<string, string> }[] = [];
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (!url.includes("/hook/")) return realFetch(input, init);
		recorded.push({
			url,
			body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
			headers: (init?.headers ?? {}) as Record<string, string>,
		});
		return new Response("{}", { status: 200 });
	}) as typeof fetch;

	const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
	try {
		const workdir = fs.mkdtempSync(path.join(TH, "wd-"));
		const wf = createWorkflow("golden", { workdir, runner: "claude", conversationContext: "Background X for the golden run." });
		const s1 = addStep(wf.id, "first step, no criterion");
		const s2 = addStep(wf.id, "second step, judged", { acceptanceCriteria: "the answer says ok", maxRetries: 0 });
		const s3 = addStep(wf.id, "third step, after the judge");
		const sa = addStep(wf.id, "standalone step, owes its output", { kind: "standalone", useSubagent: false });
		const s4 = addStep(wf.id, "fourth step, after the standalone run");
		const ctx = getContextStep(wf.id)!;
		const session = "sess-golden";

		await startWorkflow(wf.id, cfg, silent, [ctx.id, s1.id, s2.id, s3.id]);
		await settle();
		await onStepResult(ctx.id, { ok: true, result: "Acknowledged.", sessionId: session }, cfg, silent);
		await settle();
		await onStepResult(s1.id, { ok: true, result: "one", sessionId: session }, cfg, silent);
		await settle();
		await onStepResult(s2.id, { ok: true, result: "two", sessionId: session }, cfg, silent);
		await settle();
		await onStepResult(s2.id, { ok: true, result: JSON.stringify({ ok: true, reason: "" }), sessionId: session }, cfg, silent);
		await settle();
		await onStepResult(s3.id, { ok: true, result: "three", sessionId: session }, cfg, silent);
		await settle();
		await runStep(wf.id, sa.id, cfg, silent);
		await settle();
		await onStepResult(sa.id, { ok: true, result: "standalone output", sessionId: "sess-sa" }, cfg, silent);
		await settle();
		await runStep(wf.id, s4.id, cfg, silent);
		await settle();
		await onStepResult(s4.id, { ok: true, result: "four", sessionId: session }, cfg, silent);
		await settle();

		const ids: [string, string][] = [
			[wf.id, "WORKFLOW"],
			[ctx.id, "CONTEXT"],
			[s1.id, "STEP-1"],
			[s2.id, "STEP-2"],
			[s3.id, "STEP-3"],
			[sa.id, "STANDALONE"],
			[s4.id, "STEP-4"],
		];
		const normalize = (text: string | null): string | null => {
			if (text === null) return null;
			let out = text.split(TH).join("<TH>");
			for (const [id, label] of ids) out = out.split(id).join(`<${label}>`).split(id.slice(0, 8)).join(`<${label}:8>`);
			return out.replace(/wd-[A-Za-z0-9]{6}/g, "wd-<RAND>");
		};
		const prompts: RecordedPrompt[] = recorded.map((r) => ({
			url: normalize(r.url)!,
			sessionid: r.headers.sessionid ?? null,
			jobId: normalize(typeof r.body?.jobId === "string" ? r.body.jobId : null),
			input: normalize(typeof r.body?.input === "string" ? r.body.input : null),
		}));
		return { status: getWorkflow(wf.id)!.status, prompts };
	} finally {
		globalThis.fetch = realFetch;
	}
}
