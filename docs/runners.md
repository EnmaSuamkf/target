# Feature: Per-workflow runtime (`--runner`)

Let a workflow choose which coding-agent CLI its dedicated agent spawns:
**Claude Code** (the default, unchanged),
**[free-code](https://github.com/EnmaSuamkf/free-code)**, **Cursor Agent** or
**GitHub Copilot CLI** — the runtimes agent-webhook-bridge's spawn adapters
support. The text below was written for free-code and still describes its
details; [GitHub Copilot CLI](#github-copilot-cli-runner-copilot) has its own
section at the end.

## Why

The Target Project's engine was already runtime-agnostic in everything that matters: it
talks to the awb hook over the shared hook protocol (secret, `callbackUrl`,
`sessionId` header), and awb ships both a `spawn:claude` and a
`spawn:free-code` adapter that produce the same `{result, session_id}`
callback envelope. The only thing pinning The Target Project to Claude was that
`createAwbHook` hard-coded `consumers: ["spawn:claude"]`, plus a few places
that assumed Claude's session/transcript conventions.

## What changed

| File | Change |
|---|---|
| `hub/awb.ts` | `PUBLISHABLE_RUNNERS` (`claude`, `free-code`, `cursor`, `copilot`); `HookOptions.runner`; `createAwbHook` writes `spawn:<runner>`; `HARNESS_RESUME_COMMANDS` gains `free-code --session <path>` |
| `hub/workflow.ts` | `createWorkflow` accepts and forwards `runner` |
| `hub/server.ts` | `POST /api/workflows` validates an optional `runner` body field against `PUBLISHABLE_RUNNERS`, and for a host sandbox rejects a runner whose CLI isn't installed on this machine (via `availableRunners()`); `GET /api/runners` exposes that probe to the create form |
| `hub/cli.ts` | `target create` / `create-from-template` accept `--runner <claude\|free-code\|cursor\|copilot>` and verify that CLI is installed on the host before POSTing (host only; `--force` warns-and-proceeds, docker isn't blocked) |
| `hub/transcript.ts` | `readTokenUsage` detects a free-code session (an absolute `.jsonl` path), reads the transcript directly, and normalises free-code's usage shape (`input`/`output`/`cacheRead`/`cacheWrite`) alongside Claude's (`input_tokens`/…) |
| `hub/tokens.ts` | the CLI accepts a free-code `.jsonl` path as its argument |
| `hub/ui` | `Runner` type + `runner` on `CreateWorkflowInput`; an **Agent runtime** selector in the New-workflow modal that offers ONLY the agents `GET /api/runners` reports as installed — with an explicit error when the hub is unreachable or none are installed, never a silent fallback to both |
| `hub/runner-harness.test.ts` | Tests: consumers written, harness surfaced, resume commands, runner validation, free-code usage reading, session-info and open-terminal on a free-code workflow |

## What deliberately did NOT change

- **The engine.** Sequential dispatch, judge/retries, conversation context,
  step selection, abort, on-demand runs: all identical for both runners —
  they only ever see the hook URL and the opaque `sessionId`.
- **The default.** A workflow created without `runner` still spawns Claude
  Code; existing workflows and hooks are untouched.
- **The session-id contract.** The hub round-trips whatever `session_id` the
  callback reports. For free-code that value happens to be the session
  file's absolute path (awb keeps it under
  `~/.agent-webhook-bridge/sessions/<agent>/` and guards it against
  path traversal on its side).

## Behaviour differences the operator sees

- **Session ids** are `.jsonl` paths, shown as-is in the Conversation panel
  and the progress `.md`.
- **"Open conversation"** spawns `free-code --session <path> --no-rag-server`
  instead of `claude --resume <uuid>`. Like the steps, the reopened terminal
  loads free-code's full environment — extensions (subagent widget included),
  skills, prompt templates and themes auto-discovered from `~/.free-code` and
  the workdir. The terminal also sets `FREE_CODE_STARTUP_PROFILE=default`
  (a docker resume gets it as a `-e` flag), which free-code's profile-manager
  extension reads to apply the default profile instead of stopping the
  terminal on its startup profile picker. `--no-rag-server` skips the local
  Python RAG server auto-start, which isn't installed in the docker image and
  otherwise blocks ~90s before the conversation paints (an apparently empty
  terminal).
- **Steps run with the full free-code environment.** awb's free-code adapter
  passes only `--no-rag-server` (plus the `--tools` set mapped from the
  hook's `permissionMode`): no `--no-extensions`, no `--no-skills`, so a step
  has the same extensions, skills and MCP tools as running free-code by hand
  in that directory. `~/.free-code` is mounted at its own path in the docker
  sandbox, so discovery agrees on both sides.
- **Permissions**: awb maps the hook's `permissionMode` to free-code's
  `--tools` flag (unset → read-only; `acceptEdits` → +write/edit, no bash;
  `bypassPermissions`/`auto`/`dontAsk` → full incl. bash; `manual`/`plan` →
  read-only). Same opt-in risk model.
- **Token usage** comes from free-code's own per-message usage records; the
  context-window meter measures them against the window of the model in the
  last `model_change` record (`hub/models.ts`, e.g. kimi-k3 → 1,048,576), and
  there are no subagent transcripts to fold in. See
  [`context-meter.md`](context-meter.md).
- **The agent can change after creation** — it is the hook's `consumers`, and
  the Agent control or `PATCH /api/workflows/:id/agent` writes it; see
  [Changing the agent](#changing-the-agent).
- **Only installed agents are offered.** The create form probes each runner
  with `<cli> --version` (`GET /api/runners`) and offers just the ones that
  answer; an uninstalled CLI is never selectable, not even as a disabled
  "(not installed)" entry. A host workflow whose runner isn't installed is
  rejected at creation (server and CLI both), while a docker workflow is not —
  the image ships its own binary.

## Choosing the model

Every runner has the same two layers:

- **Settings > Agent models** is an *allowlist* per installed agent: the ids a
  workflow may pick. It does not choose a workflow's model. The catalog behind
  it merges the hub's built-in ids (`hub/models.ts`, including the Copilot
  table), what the CLIs keep on this machine (Cursor's
  `~/.cursor/cli-config.json`, free-code's `~/.free-code/agent/models.json`;
  Claude contributes only its aliases) and ids you add yourself. Until you save
  the section, every known id counts as enabled, so the pickers are not empty.
  Nothing is probed over the network and no Copilot request is spent.
- **A workflow** holds one model for the whole run (not per step): **CLI
  default**, or one of the enabled ids for its agent. CLI default writes no
  `model` on the hook, so the CLI decides; a chosen id is stored as `model` on
  the hook (next to `permissionMode`) and awb's spawn adapters pass it to the
  CLI as `--model <id>`. Pick it on the New workflow form (or `--model <id>` on
  `target create`, `model` on the MCP `create_workflow`); a clone starts from the
  source's model while the agent stays the same.

**Changing it after create.** The model changes on its own, with the Model control
on the workflow page, or
`PATCH /api/workflows/:id/model` with `{ "model": "<id>" }` (`""` returns to the
CLI default). It applies from the next spawn, is refused while a step is
running, and warns when the workflow already has a session, because some CLIs
keep the session's original model when they resume. The model that actually
ran is still shown in the Session panel, read from the transcript.

**Disabling an id in Settings never strips it** from a workflow that already
uses it: that workflow keeps running on it and can re-save it, but a new pick
must be an enabled id (the API answers 400 otherwise).

## Choosing the reasoning effort

Next to every model there is an **effort**: how much the agent reasons. Like
the model, it is chosen per workflow (and so per Target planner, which is an
ordinary workflow), per Failure recovery and per standalone step.

| Runner | Levels, in order | How the bridge passes them (new and resumed sessions) |
|---|---|---|
| `claude` | `low`, `medium`, `high`, `xhigh`, `max` | `--effort <level>` |
| `codex` | `low`, `medium`, `high`, `xhigh`, `max` | `-c model_reasoning_effort="<level>"` |
| `copilot` | `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` | `--reasoning-effort <level>` |
| `cursor` | none | in the model id |
| `free-code` | none | in the model id |

The hub's one copy of that table is `hub/effort.ts`; `GET /api/runners` returns
it as `efforts` for every runner (with or without `?models=1`, since it reads
no CLI's configuration), and the bridge and target-server hold the same table.
A level the agent does not take is refused with a 400 that names the allowed
levels.

**CLI default** is the first option everywhere. It sends no flag at all, so the
agent runs with whatever **the CLI on that machine is configured with** — and
changing that configuration (in an interactive session, say) changes every
workflow that has no effort of its own. Choose a level when a workflow must not
depend on it.

**Why Cursor and free-code have no levels.** Their CLIs have no effort flag:
they take the effort inside the model id, and the parameter's name changes from
model to model, so neither the hub nor the bridge can name it. Add such an id as
a custom model in Settings > Agent models and pick it as the model. For Cursor
the id looks like `claude-opus-4-8[effort=high]`; free-code's form depends on
the model. The web UI shows that line instead of an Effort picker for these two.

**Where it lives.** The workflow's effort is stored as `effort` on its hook,
next to `model`. Failure recovery's (`recoveryEffort`) and a standalone step's
(`standaloneEffort`) are stored in the hub's database and written onto their
own hooks before each run. Failure recovery never inherits the workflow's
effort; a standalone step inherits it only while it runs the workflow's agent,
exactly like the model.

**Choosing and changing it.** The Effort picker sits beside the Model on the
New workflow / Clone form, on the workflow page (Effort and Recovery effort),
and in the standalone step fields and the template editor. The API takes
`effort` and `recoveryEffort` on `POST /api/workflows` and on the clone route,
`PATCH /api/workflows/:id/effort` `{ "effort" }` and
`PATCH /api/workflows/:id/recovery-effort` `{ "recoveryEffort" }` (null or
`""` = CLI default), and `standaloneEffort` on standalone steps; the MCP tools
are `set_workflow_effort` and `set_recovery_effort`, and the CLI takes
`--effort <level>` wherever it takes `--model`. A change applies from the next
run, is refused while a step runs (like the model), and never touches a run in
flight. Changing the model keeps the effort, and the other way round.

**Copies.** A clone on the same agent keeps the three efforts; on another agent
it drops them (a level belongs to one agent). A scheduled run keeps them, and
templates and bundles keep `standaloneEffort`.

**An older bridge.** The bridge lists `effort` in the `capabilities` of
`GET /health` when it can apply it. One that does not ignores the field: the
run goes on with the CLI default, and the step gets one note (not repeated on
retries): `Effort "<level>" was not applied: the running agent-webhook-bridge
does not support it. Update it and restart the hub and the broker.`

## GitHub Copilot CLI (runner `copilot`)

`--runner copilot` spawns `copilot -p` per step through awb's `spawn:copilot`
adapter. What differs from the other runners:

- **Session ids are bare uuids**, the same shape as claude's and Cursor's, so
  the id alone cannot say which runner owns it: the hub decides from the
  workflow's runner. Shape-sniffing is only the fallback for a bare session id
  with no workflow, and treats it as Copilot only when
  `~/.copilot/session-state/<id>/` exists and no Claude or Cursor artefact does. The
  first step runs with `--session-id=<fresh uuid>` and every later step and
  judge with `--resume=<id>`; an unknown id exits 1 with `No session, task, or
  name matched …` instead of silently starting a new session.
- **"Open conversation"** runs `copilot --resume=<id>` (with the `=`; a
  space-separated value is read as a session name). A docker workflow gets the
  same `docker run --rm -it …` shape as the others, with `~/.copilot` and
  `~/.cache/copilot` mounted at their own paths and `COPILOT_AUTO_UPDATE=false`.
- **A resumed session keeps its original cwd.** Lookup by id is independent of
  the directory, but the session keeps running in the one it was created in,
  which is why the workflow's workdir is fixed at creation too.
- **Permissions** are tool flags, evaluated per call and not stored in the
  session, so awb passes them on every call, first and resumed. Copilot cannot
  ask in `-p`: an unapproved call is denied at once and the process still
  exits 0 (the denial shows as `error.code: "denied"` on the tool event).

  | Permission mode | Flags | Effect |
  |---|---|---|
  | unset, `manual`, `plan` | `--available-tools=view,grep,glob --deny-tool=write --deny-tool=shell` | read-only |
  | `acceptEdits` | `--allow-tool=write --deny-tool=shell` | edits yes, shell no |
  | `auto`, `dontAsk` | `--allow-all-tools` | all tools; paths limited to the workdir and `/tmp` |
  | `bypassPermissions` | `--allow-all` | everything: tools, any path, any URL |

  `task` (subagents) is left out of the read-only set on purpose: nested
  subagents recurse and cost requests.
- **Usage, model and context** are read from
  `~/.copilot/session-state/<id>/events.jsonl` (`COPILOT_HOME` overrides the
  base): the last `session.shutdown` event, written at every process exit,
  carries cumulative `modelMetrics` for the whole session, subagents included.
  The hub reads only the tail of the file, since it grows quickly. Copilot's
  `inputTokens` already **includes** its cache buckets, so the hub shows
  `inputTokens − cacheRead − cacheWrite` as the uncached part. Occupancy is the
  exact `currentTokens`. The hub never computes a cost for Copilot: `cost_usd`
  stays null and the report server prices by (agent, model). See
  [`context-meter.md`](context-meter.md#github-copilot-cli).
- **Compaction** is detected from a successful `session.compaction_complete`
  record in the same `events.jsonl`; see
  [`compaction-resilience.md`](compaction-resilience.md).
- **Model**: chosen per workflow like any other runner (see
  [Choosing the model](#choosing-the-model)). With CLI default nothing is
  written on the hook and the CLI's own default applies (its `COPILOT_MODEL`
  variable is still a lever: it worked in the docker end-to-end run once added
  to the hook's `sandbox.env`, which does not forward it by default; not
  separately verified on the host). The hub cannot list Copilot's models
  without spending requests, so beyond its built-in ids you add the ones your
  account has under Settings > Agent models. The model that ran is read back
  from the session.
- **Docker** needs a token inside the container (the host keyring login is
  not reachable). The hub finds it itself: environment (`COPILOT_GITHUB_TOKEN`,
  `GH_TOKEN`, `GITHUB_TOKEN`), then a token pasted in Settings, then
  `gh auth token`, checked lazily when a copilot docker workflow is created or
  dispatched (`400 copilot_token_required` with the in-app "Sign in with GitHub
  CLI" / "Paste a token" flow when none is found). `ghp_` classic tokens are
  rejected; a gh token gets a broader-scopes warning (a fine-grained PAT with
  only "Copilot Requests" is safer). The value is written into the awb hook's
  `sandbox.env` as `COPILOT_GITHUB_TOKEN=<value>` (hooks.json mode 600),
  refreshed before every dispatch, and handed to the container through the
  docker client's environment, never argv. No `export` is needed before
  `npm start`; see the README and
  [`copilot-docker-token-report.md`](copilot-docker-token-report.md). Image:
  `target-agent-copilot:latest`, from `Dockerfile.copilot`.
- **The agent can be changed after creation**, as for the others, and **only runners
  that are installed and that the broker can run are offered**: the hub probes
  `<cli> --version` and also checks that the awb checkout ships
  `adapters/spawn-runner/<runner>.ts`, because a broker without the adapter
  accepts the event and the step hangs until its timeout.

## Changing the agent

A workflow's agent can change after it is created, in the middle of its work.
The **Agent** control on the workflow page saves the agent, its model and its
effort together; the same change is `PATCH /api/workflows/:id/agent` with
`{ "runner", "model", "effort", "recoveryModel", "recoveryEffort" }` (only
`runner` is required; an absent or `null` model or effort is the new agent's
CLI default), and the MCP tool `set_workflow_agent`. It needs
`client.workflows.manage`. The answer is `{ workflow, applied }`.

**When it applies.** At rest, the change applies at once (`applied: true`): a
draft, a step waiting for its manual review, a workflow paused by the operator
(or by its Target), a failed or completed workflow, and a workflow in a quota
wait (the wait ends; see [quota](quota.md#the-operator)). While work is in
flight, it is stored (`applied: false`, and the workflow's `agentChange` is
`{ runner, model, effort, requestedAt }`), and it is applied when that work has
ended, before anything else launches. Work in flight is a step that is running
or queued, its judge, a retry waiting for its interval, a pipeline or a command
step's agent, or a Failure recovery. The step in flight ends with the old agent,
its judge and its retries included; the next step starts with the new one. The
page says "Changes to <agent> at the next step", with **Cancel**
(`DELETE /api/workflows/:id/agent`; `409 no_agent_change` when none is pending).
A second change replaces the pending one, and a pending change survives a hub
restart.

**What is checked, and what stays.** The values are checked as on create: an
agent that is not installed, a model that is not enabled for it, a level it does
not have, a sandbox or permission mode it cannot run with, and copilot in docker
without its token are refused with the create route's message, and a refused
change changes nothing. The current agent is refused too (`400`): its model and
effort have their own controls. The name, folder, permission mode, sandbox and
docker mounts stay. In docker the default image and the token variable become
those of the new agent; a custom image stays.

**A new conversation.** The new agent never resumes the earlier agent's
conversation. Going back to an agent that already worked (claude, then codex,
then claude) starts a new conversation again. A restart after a change starts
from zero on the current agent: the context, no handoff, and never the adopted
conversation. A clone and a scheduled run take the workflow's current agent,
never a change that is still pending.

**The handoff** (contract B3). When the workflow has finished steps, the first
prompt of the new conversation carries, in this order:

1. the workflow's full conversation context, with its resources and images, as a
   first step gets it;
2. a note that another agent (its name) worked on this workflow before, that its
   conversation cannot be seen, and that its changes are in the folder, so the
   real state must be checked before building on it;
3. an index with one line per finished step: number, title, status, agent, and
   the path of its result file;
4. the results of the last three finished steps, newest first, between BEGIN and
   END lines, redacted, within 16 KiB together; a result that is cut says that it
   is cut and names the file with the whole of it;
5. the path of the results folder;
6. the step's own prompt.

It goes exactly once per conversation. It is marked delivered only when the
broker accepts the run that carries it, so a refused launch, a broker that does
not answer, a quota deferral, or a hub restart before the broker accepted it
sends it again; a run that the broker accepts but that gives back no session
owes it again too. A standalone step, a judge and a recovery never carry it. A
workflow with no finished step starts as any new workflow, with no handoff.

**What the handoff does not bring.** The new agent does not see the old
conversation: its reasoning and its tool history are gone. It knows what the
handoff says and what is in the folder. Each step records the agent that ran it
(`ranWith`: `{ runner, model, effort }` of its last run, `null` before the first
run); when more than one agent worked on the workflow the page shows it on each
step. The conversation, tokens, compaction and progress of a step are read with
the agent that ran it, even after the change.

### Retrying a failed step with another agent

A failed step can run again on an agent the operator chooses each time, with
**Retry with another agent** on the step, `POST /api/workflows/:id/steps/:stepId/retry-agent`
(`{ "scope", "runner", "model", "effort" }`), or the MCP tool
`retry_step_with_agent`. The scopes:

- **Only this step** (`"step"`): the step is reopened as a standalone step on
  that agent, model and effort, with its permissions and sandbox inherited and
  no subagent, and it runs once. The workflow keeps its agent and its
  conversation; the next agent step resumes that conversation and gets this
  step's output once. A command step has no agent of its own: this scope is a
  `400` for it, which names scope `"workflow"`.
- **From here on** (`"workflow"`): the workflow changes to that agent, as above,
  and the step runs on it, with the steps after it.

Either way the workflow goes on with its selected steps, as Start does. Every
refusal changes nothing: the step stays failed, and the workflow keeps its
agent. The permissions are `client.workflows.steps.edit` and
`client.workflows.execute`, and `client.workflows.manage` for the "From here on"
scope.

The reopened step's prompt adds the failed attempt once: the agent that made it,
its last answer (the first 8 KiB, with the path of the whole answer), and why it
was rejected, between BEGIN and END lines, redacted. A run of the agent that made
the attempt has seen it, so it does not get the block again. See
[standalone steps](standalone-steps.md#retrying-a-failed-step-with-another-agent).

## Status

Implemented and covered by `hub/runner-harness.test.ts` and
`hub/runner-install.test.ts` plus the existing suites. `npm run typecheck`
passes. Documented in `README.md` and `web-docs/index.html`.
