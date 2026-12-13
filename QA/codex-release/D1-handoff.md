# D1 | Target Codex release handoff

Both release scripts exist. Source and prior QA report contents were inaccessible during D1. The checks below describe required behavior. Argument parsing, implementation and live outcomes remain unverified. Any confirmed implementation gap blocks release.

## Command steps and ownership

Run from Target. Keep Target, ../agent-webhook-bridge and ../target-server on feat/codex-integration. Check all three branch names and resolved repository roots at start and probe. Do not switch branches. Set AWB_DIR to the absolute sibling bridge path and reject vendor fallback.

- node QA/codex-release/stack.mjs start
- node QA/codex-release/stack.mjs probe
- node QA/codex-release/api-cases.mjs
- node QA/codex-release/stack.mjs stop

Start uses a private QA- directory with isolated TARGET_HOME, AWB_HOME, TARGET_SERVER_DB, work files and file mail. Bind Hub 127.0.0.1:8993, Bridge 127.0.0.1:8994 and Server 127.0.0.1:8995. Configure QA-A and QA-B as synthetic clients. Send reports only to the private loopback Server. Disable external reporting and notifications.

Start checks port ownership before spawning detached services. Record each PID, process start identity and fixture root as soon as spawned. Wait for bounded health checks. Retry may reuse a healthy matching stack. On partial failure clean up only verified owned processes. Probe verifies readiness, branch selection, effective sibling path and isolation. Reject foreign listeners without signalling them.

Stop rechecks identity before signalling each owned process. Wait for exit, remove only owned QA data and fixture directories, and restore changed settings. Repeated stop must be harmless. Leave unrelated listeners and active Target services untouched.

## Contract C and dependencies A and B

C1 | GET /api/runners must return id=codex before and after a command-managed restart. Verify effective AWB_DIR and sibling Bridge capability spawn:codex (A). Capture OpenAI Codex in New workflow with free-browser at 390 and 1440 px. Retain sanitized readiness and restart evidence.

C2 | In a disposable home seed a custom entry, install build-workflow, create-workflow and target-workflows, then invoke Target MCP create_workflow for a QA- workflow with Codex. Repeat installation and compare entry counts and custom content. Test a separate home without Codex on PATH for graceful handling. Retain skill inventory, creation outcome and preservation checks.

C3 | Agent → Command → Standalone → Agent uses disposable files. Have the first Agent retain a unique context marker and write a handoff file. Command validates it and writes a second marker. Standalone reads that marker and returns a distinct result for the final Agent. Verify Bridge spawn:codex session_id and result (A), distinct standalone identity, original Agent session resumption and recall of the private marker. Record ordered outcomes and equality checks without raw session identifiers.

C4 | Assign a remote Docker workflow to QA-A only. Verify POST /api/sync/remote-workflows accepts agent=codex and standalone_runner=codex (B). Confirm QA-B sees no assignment or usage change. Compare CLI usage by session against cumulative Hub usage.snapshot and Server GET /api/workflows/:id usage.sessions and usage.standaloneSessions. Check input, cached input, output, reasoning and estimated context separately. Compare successive snapshots to catch double counting after resume. Retain sanitized numeric comparisons and client isolation outcomes.

## Evidence and gate

Reuse the checks in QA/codex/install.mjs, live.mjs, remote.mjs and compare.mjs after reviewing their setup. QA must target the running fixtures and never launch nested servers or manage services. Check QA/codex/test-plan.md, report.html, api-results.json and token-comparison.json for prior expectations. Keep historical artifacts unchanged.

Write fresh QA/codex-release/api-results.json with numeric planned, executed, passed and failed counts and print a summary. Exit nonzero on any failure, incomplete run or report write error. Require one passing outcome per distinct case. Expected counts only, with no live result claimed here.

    {"planned":4,"executed":4,"passed":4,"failed":0}

Steps 07–09 must verify readiness, isolation and all four passing cases before release. Keep manual review pending. After final approval release Bridge, then Server, then Target, waiting for each merge.
