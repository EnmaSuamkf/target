/**
 * Hermetic test setup, loaded via `node --test --import ./test-setup.ts`
 * (see hub/package.json `test`).
 *
 * The hub's host install-check in POST /api/workflows calls availableRunners(),
 * which probes `claude`/`free-code`/`agent` (cursor)/`copilot` on PATH with
 * `<cli> --version` and checks that the awb checkout ships each runner's
 * `spawn-runner/<runner>.ts` adapter. These are installed on dev machines but
 * NOT on CI runners, so without this stub every workflow-creation test would
 * get a 400 ("runner not installed") and the suite would be red on CI.
 * Workflow-CRUD tests don't care whether the CLIs are actually installed —
 * they test the hub, not CLI execution — so the probe is stubbed to report
 * every runner installed, WITHOUT running anything (the probe's spawn seam
 * answers exit 0 for any command, including a nonexistent one, and the
 * adapter-file check answers true), so the result is independent of what's on
 * PATH or in vendor/.
 *
 * The same stub answers the docker probes (`dockerAvailable`, which gates
 * `sandbox: "docker"` creation, and `sandboxImageExists`, which decides whether
 * a dispatch has to build the image first), and for the same reason in reverse:
 * docker is present on dev machines and absent on CI, so without it the sandbox
 * tests would pass locally and 400 on CI. Answering "yes, the image is here" is
 * also what guarantees no test ever shells out to a real `docker build`.
 *
 * Per-test overrides still win: runner-install.test.ts reassigns
 * `_impl.spawnSync` itself (and restores it via t.after) to force a runner to
 * read as uninstalled, so the install-check's 400 path is still exercised
 * there, and docker-sandbox.test.ts does the same for docker (clearing the
 * probe cache around itself, since that answer is cached).
 */
import { _impl, refreshAvailableRunners, refreshDockerAvailable } from "./awb.ts";
import { exitingWith } from "./awb-probe-fakes.ts";

_impl.spawnSync = (() => ({ status: 0 })) as unknown as typeof _impl.spawnSync;
// The availability probes are asynchronous: every command answers exit 0, and
// the cache is filled once here so the synchronous readers (availableRunners,
// availableSandboxes) report "installed" from the first test on.
_impl.spawn = (() => exitingWith(0)) as unknown as typeof _impl.spawn;
// Same for the adapter-file guard: whether `adapters/spawn-runner/<runner>.ts`
// exists depends on the vendored awb checkout, not on what these tests cover.
_impl.adapterExists = () => true;
await refreshAvailableRunners();
await refreshDockerAvailable(true);

// Usage protection (quota-wait.ts): every agent launch evaluates the quota gate,
// which would read the real Claude/Codex/Copilot accounts. Readings are switched off for
// the whole test process: every launch is allowed, synchronously, so no test
// reaches a real account, a CLI or the network and none sees its timing change.
// The quota tests inject a fake reader of their own (`_quotaLaunchImpl.read`).
const { _quotaLaunchImpl } = await import("./quota-wait.ts");
_quotaLaunchImpl.read = null;

// The bridge's capabilities (awb-capabilities.ts, contract row B3): a dispatch
// asks the broker's GET /health whether it supports the pre-start check before
// it adds `preflightUrl` to the event. Probing is switched off for the whole
// test process: every broker reads as an older bridge (no capabilities),
// synchronously, so the fake brokers of the other tests see exactly the event
// body and the requests they saw before. The pre-start check's own tests
// (quota-preflight.test.ts) inject a probe of their own.
const { _brokerCapabilitiesImpl } = await import("./awb-capabilities.ts");
_brokerCapabilitiesImpl.probe = null;
