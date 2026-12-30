# Failure recovery

Without it, a step that uses up its retries stops its workflow: the step is
`failed`, the workflow is `failed`, and an operator has to work out what went
wrong. **Failure recovery** lets a step opt into a second chance at the *plan*
level: when it fails for good, the hub sends a **recovery agent** that reads
why it failed, changes the workflow's plan so it can succeed, reopens the step
and relaunches the workflow.

**The recovery agent never edits code or files in the working directory.** It
rewrites the plan (step text, acceptance criteria, retries, a command step's
inputs, the pending steps); the code is written by the step's own agent when
the step runs again.

## Turning it on

| Field | Level | Default | Meaning |
|---|---|---|---|
| `recoverOnFailure` | step | `false` | The **Recover on failure** toggle. |
| `maxRecoveries` | step | `1` | How many recoveries this step may use (integer ≥ 0). |
| `recoveryCount` | step | `0` | How many it already used. Owned by the hub; reset only by **Start over** (`restartWorkflow`). |
| `recoveryModel` | workflow | `null` | The model the recovery agent runs with. `null` = the CLI's default model. |
| `recoveryEffort` | workflow | `null` | The reasoning effort the recovery agent runs with: a level of the workflow's agent (`efforts` of `GET /api/runners`). `null` = the CLI default, i.e. whatever the CLI on that machine is configured with. It is **never** the workflow's own effort. |

- **UI:** the add-step dialog and the step editor have the **Recover on
  failure** switch and a **Max recoveries** field (active only while the switch
  is on). The workflow page has a **Recovery model** selector next to the
  **Model** one, offering *CLI default* plus the runner's enabled models
  (Settings > Agent models), and a **Recovery effort** picker beside it
  offering *CLI default* plus the runner's levels (for Cursor and free-code, a
  line saying that the effort goes in the model id). Template steps carry the
  same two fields.
- **HTTP API (admin token):** `POST /api/workflows/:id/steps` and
  `PATCH /api/workflows/:id/steps/:stepId` accept `recoverOnFailure` (boolean)
  and `maxRecoveries` (integer ≥ 0; anything else is `400`); an edit that omits
  them keeps the stored values. `POST /api/workflows` and the clone route accept
  `recoveryModel` and `recoveryEffort`; `PATCH /api/workflows/:id/recovery-model`
  with `{"recoveryModel": "<id>" | null}` changes the model (an id the runner
  has not enabled is `400`), and `PATCH /api/workflows/:id/recovery-effort`
  with `{"recoveryEffort": "<level>" | null}` the effort (a level the runner
  does not take is `400`, naming the allowed ones). Both are refused while a
  recovery runs, and changing one keeps the other.
- **MCP:** `add_step` / `edit_step` (`recoverOnFailure`, `maxRecoveries`),
  `create_workflow` / `clone_workflow` (`recoveryModel`, `recoveryEffort`),
  `set_recovery_model`, `set_recovery_effort`, `set_workflow_model`,
  `set_workflow_effort`, `reopen_step`.
- **Templates, bundles, clone and target-server** keep the fields: a template
  stores them per step, an exported bundle carries them (an older bundle reads
  the defaults), applying a template seeds them, cloning copies them (not the
  used count) and the recovery model and effort (the effort only while the
  clone keeps the agent), and the remote commands of target-server
  (`step.add`, `step.edit`, `workflow.create`) accept `recover_on_failure`,
  `max_recoveries`, `recovery_model` and `recovery_effort`.

Pick a recovery model **stronger** than the workflow's: it has to understand a
failure and rewrite the plan, often a harder job than the step itself. For the
same reason, a high recovery effort (`high` or `xhigh`) is usually worth it.
The recovery effort is a level of the workflow's agent: `claude` and `codex`
take `low`, `medium`, `high`, `xhigh`, `max`; `copilot` takes `none`,
`minimal`, `low`, `medium`, `high`, `xhigh`, `max`; `cursor` and `free-code`
take none, because their effort goes inside the model id (Cursor:
`claude-opus-4-8[effort=high]`), so their recovery effort can only be the CLI
default; give such a workflow a recovery model id that carries the effort.
Leaving it empty does **not** reuse the workflow's effort: the recovery agent
then runs with whatever its CLI is configured with on that machine, and changing
that configuration changes it.

## What triggers a recovery

Only a step with `recoverOnFailure: true` and `recoveryCount < maxRecoveries`,
and only when it fails **for good**:

- its **judge rejects** it with no retries left (also on a &#9654; one-off run
  whose rejection would fail the workflow);
- its **pipeline fails** with no retries left (a command step, after its
  on-failure agent, if any) — the pipeline must actually have run;
- its **on-success agent fails the attempt** with `fail_attempt` and no
  retries are left (a command step whose agent checks the result, a QA run for
  example; see [Branch agents](pipelines.md#branch-agents)) — the failure kind
  is `command_failed` and the reason is the agent's;
- it **times out** with no retries left.

These never trigger it — they are not problems with the plan:

- the awb hook or broker is down, or the dispatch failed;
- the model hit a usage limit (or the run failed for another runner error);
- a pipeline refused before anything ran (untrusted, revoked or missing);
- the judge's verdict could not be read, or the judge could not run;
- an operator abort, or a step marked `failed` by hand (`set_step_status`).
  An agent that finds its step's work failed uses `fail_attempt` instead.

Once `recoveryCount` has reached `maxRecoveries`, the step fails exactly as it
would without the toggle. With the toggle off, nothing changes.

The recovery agent is an agent launch, so usage protection checks it first: on
the workflow's runner with its **recovery model**. Above the quota threshold
the recovery is deferred before anything of it exists (no `recoveryCount`
increment, no recovery row, no token, no hook call): the workflow shows
`quota_wait` instead of `recovering`, the step stays `failed`, and the recovery
starts by itself, once, when the quota allows it. See [Dispatch gate and
quota_wait](quota.md#dispatch-gate-and-quota_wait).

## What happens during a recovery

1. The workflow's status becomes **`recovering`** (not `failed`), the step's
   `recoveryCount` goes up by one, and a `step.recovery` event with
   `action: "started"` and the failure reason is emitted.
2. The hub creates or refreshes a second awb hook, `<agentName>-recovery`: a
   copy of the workflow's hook (same runner, workdir, sandbox block and
   permission mode) with `model` set to the recovery model and `effort` set to
   the recovery effort. The workflow's own `effort` is never copied: without a
   recovery effort the recovery hook has none. The recovery job
   goes to that hook in a **new session**: it does not resume the workflow's
   conversation.
3. The recovery agent's prompt names the workflow, the failed step, the kind
   of failure and its reason, the hub's own base URL, a **recovery token**, and
   copy-pasteable `curl` examples for every recovery route. Its first request
   (request 0) reads the operator's workflow memory, and its rules say to follow
   that memory's hard rules and lessons (see
   [The operator's memory](#the-operators-memory) below).
4. While it runs, nothing else is dispatched on the workflow, and the operator
   cannot add, edit, move, delete or reopen its steps, nor start, restart or
   run it (`409 {"error":"recovering"}`). The operator **can** stop it:
   **Stop recovery** in the UI, or `POST /api/workflows/:id/recovery/abort`.

It ends one of two ways:

- **Relaunched** — the agent calls the relaunch route. The failed step is
  reopened (pending, `retryCount` 0, `recoveryCount` kept), every pending step
  is selected, and the workflow continues **in its existing conversation**.
  Event `step.recovery` `relaunched`; a notification is sent.
- **Gave up** — the agent calls the give-up route, its turn ends without a
  relaunch, its run fails, the operator aborts it, or the watchdog finds it
  running longer than the hard step timeout. The step stays `failed` (a step it
  reopened goes back to failed) and the workflow becomes `failed`. Event
  `step.recovery` `gave_up` with the reason; a notification is sent.

The recovery's history is `GET /api/workflows/:id/recoveries` (status,
failure kind, reason, changes, notification outcome; never the token).

## What the recovery agent can change

Its own workflow only — never other workflows, the conversation context, done
steps, or code:

- the failed step and any pending step: `description`, `acceptanceCriteria`,
  `maxRetries`, `retryIntervalSeconds`, `useSubagent`, `manualReview`,
  `recoverOnFailure`, `maxRecoveries`, for command steps `pipelineInputs`,
  `onSuccessTask`, `onFailureTask`, and for standalone steps
  `standaloneRunner`, `standaloneModel`, `standalonePermissionMode`,
  `standaloneSandbox` and `standaloneEffort` (under the same rules as when the
  operator sets them; a step's kind and pipeline cannot change);
- add a step (it always runs without a subagent: `useSubagent` is stored as
  `false`, and `true` is refused with a `400`), delete a pending step, move a
  pending step;
- add a note, reopen the failed step, relaunch, give up.

## The recovery agent

The Failure recovery can run with an agent of its own, next to its model and
its effort. The field is `recoveryRunner` on the workflow: `null` (the default)
means the workflow's own agent, as before. It is set with
`PATCH /api/workflows/:id/recovery-agent` (`{ recoveryRunner, recoveryModel,
recoveryEffort }`, `client.workflows.manage`), with `recoveryRunner` on the
create and clone routes, and with the MCP tool `set_recovery_agent`. In the
create and clone dialogs the first option is **Workflow's agent**.

- The recovery's model and effort are checked against the recovery's agent,
  with the create route's messages. A model or a level of another agent is a
  `400` that changes nothing.
- The recovery runs with that agent's model and effort, with the workflow's
  permission mode and sandbox. In docker it uses that agent's image and token
  variable; a custom image stays.
- When the workflow's agent changes and `recoveryRunner` is `null`, the
  recovery's model and effort belonged to the old agent: they become those of the
  same request, or `null`. With a `recoveryRunner` of its own, they stay.
- A change never touches a recovery that is running (`409`).

The change of the workflow's agent itself is described in
[runners](runners.md#changing-the-agent).

## The recovery API

Base: `<hub>/api/recovery/<workflowId>`, with
`Authorization: Bearer <recovery token>`.

The token is minted when the recovery starts, given to the agent in its
prompt, and stored only as a hash. It is valid **only for that workflow and
only while that recovery runs**: it expires the moment the recovery relaunches,
gives up or is aborted. The admin token and login sessions are not accepted on
these routes, and a recovery token is accepted nowhere else (except the
read-only memory route below). No token is `401`; a wrong, expired, admin, or
other-workflow token is `403`. The agent does **not** use the Target MCP
(which holds the admin token and may point at another hub).

| Request | Purpose |
|---|---|
| `GET /api/workflows/:wf/recovery/memory` | Request 0: the operator's workflow memory, read-only (the same body as `GET /api/memory/workflows`). |
| `GET /api/recovery/:wf` | The workflow and its steps, plus the failed step's result, error, judge reason, notes and a transcript excerpt. |
| `PATCH /api/recovery/:wf/steps/:stepId` | Edit the failed step or a pending step. Body: the fields above plus `reason`. |
| `POST /api/recovery/:wf/steps` | Add a step (`afterStepId` to place it; omit to append). It runs without a subagent. |
| `DELETE /api/recovery/:wf/steps/:stepId` | Delete a pending step. |
| `POST /api/recovery/:wf/steps/:stepId/move` | Move a pending step: `{"direction":"up"|"down","reason":...}`. |
| `POST /api/recovery/:wf/steps/:stepId/notes` | Add a note: `{"content":...}`. |
| `POST /api/recovery/:wf/steps/:stepId/reopen` | Reopen the failed step (the relaunch does it too). |
| `POST /api/recovery/:wf/relaunch` | End the recovery by relaunching: `{"summary":...}`. |
| `POST /api/recovery/:wf/give-up` | End the recovery without relaunching: `{"reason":...}`. |

Every change needs a non-empty `reason`. Example:

```sh
curl -s -X PATCH -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  http://127.0.0.1:8893/api/recovery/$WF/steps/$STEP \
  -d '{"reason":"make the criteria match the task","acceptanceCriteria":"out.txt contains exactly the word hello"}'
```

## The operator's memory

The operator keeps standing rules for Target workflows in the Target memory
(`~/.target/memory/workflows.md`, see [memory.md](memory.md)): hard rules,
agent settings, which template or pipeline fills each role, lessons and
per-project notes. A recovery changes the plan, so it reads them first.

- **Request 0** of the prompt, "Read the operator's workflow memory":

  ```sh
  curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8893/api/workflows/$WF/recovery/memory
  ```

  The route is read-only and answers `200` with
  `{ name, version, bytes, content, sections, warning? }`, the same body as
  `GET /api/memory/workflows` (`?section=<heading>` works too). It accepts
  **only** the recovery token of that workflow while its recovery runs: no
  token is `401`; any other token (a wrong or expired one, another workflow's,
  the admin token) is `403`. The recovery cannot write the memory.
- **The rule** in the prompt: "Follow its hard rules and lessons when you
  change the plan (for example: never replace a pipeline step by
  `run-command`)."

The other agents learn about the memory from one line the hub adds to their
prompt (never to the stored conversation context): after the background in the
context step's prompt (before its "no tools" suffix), after the background when
the context is prepended to a step (workflows without a context step, and the
re-injection after a compaction), alone on the first turn of a workflow with no
background at all, and at the end of every standalone step's prompt. It names the Target MCP tool `read_memory` and
`GET <hub>/api/memory/workflows`.

## Notes, events and notifications

- **Notes.** These notes are reported like any other note
  (`step.note.added`), so the report stream and target-server receive them.
  Every change writes a note on the changed step:
  `Recovery: <field>: <before> → <after>` followed by `Reason: …`. The relaunch
  and the give-up leave a note too ("Recovery relaunched the workflow: …",
  "Recovery gave up: …"). The UI tags them **Failure recovery**.
- **Events** (report stream, also sent to target-server):
  - `step.recovery` with `data.action` = `started` | `relaunched` | `gave_up`,
    `data.reason` (why the step failed, or why it gave up) and `data.changes`
    (a short before → after summary; empty at `started`), plus `recovery_id`,
    `failure_kind`, `recovery_count`, `max_recoveries`;
  - `workflow.status_changed` with `to: "recovering"` (and back to `running` or
    `failed`);
  - `workflow.plan` snapshots carry per step `recover_on_failure`,
    `max_recoveries`, `recovery_count`, and `recovery_model` and
    `recovery_effort` for the workflow; `workflow.created` / `workflow.updated`
    carry `recovery_model`, `recovery_effort` and `recovery_agent` (an agent id,
    or `null` for the workflow's own agent; an explicit `null` when a value is
    cleared). A null `recovery_effort`, a null `recovery_agent` (and a standalone
    step's null `standalone_effort`) is left out of the persisted report digests, so the
    upgrade that added them re-announces no workflow.
- **Notifications.** The notifier that sends the manual-review ping
  (Settings > Notifications) also sends one when a recovery relaunches and one
  when it gives up, naming the workflow, the step, the reason and the changes.
  Delivery is advisory: whether it was sent, or why not (for example
  `notifications-disabled`), is recorded on the recovery and in the hub log.

## Writing steps for it

Failure recovery is a safety net for a plan that turns out wrong, not a reason
to write vague steps. Acceptance criteria should still be **observable
outcomes** a judge can check (a file exists with given content, a command
passes, a URL answers). A recovery that cannot see why a step failed can only
give up.
