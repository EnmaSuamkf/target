# Changelog

All notable changes to The Target Project are documented here. The format is
based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The current version is reported by every instance to the central server (see
`docs/report-server.es.html`), so it should be bumped whenever behaviour changes.

## [Unreleased]

### Added

- **Change the agent of a workflow.** A workflow's agent (with its model and its
  effort) can change in the middle of its work: `PATCH /api/workflows/:id/agent`,
  `DELETE` to cancel a pending change, the Agent control on the workflow page and
  the MCP tool `set_workflow_agent`. A change applies at once when nothing is in
  flight; otherwise it waits for the next step, and the page says so. The new
  agent starts a new conversation with a handoff (the workflow's context, an index
  of the finished steps, the last three results); an earlier conversation is never
  resumed. A failed step can run again with another agent: **Only this step** or
  **From here on** (`POST .../steps/:stepId/retry-agent`, `retry_step_with_agent`).
  The Failure recovery has an agent of its own (`recoveryRunner`,
  `PATCH .../recovery-agent`, `set_recovery_agent`), and each step records the
  agent that ran it (`ranWith`). The report carries the change as
  `workflow.agent_changed`, and `recovery_agent` in `workflow.created`,
  `workflow.updated` and `workflow.plan` (contract rows A1 to A3). The skills move
  to version 22: create-workflow, build-workflow and target ask for the recovery's
  agent first as "Workflow's agent".
- **Pause and Resume Target.** `POST /api/targets/:id/pause` pauses a whole Target:
  nothing new starts in its planner or its linked workflows, what is running
  finishes and its result is saved, and what would have come next is held
  (`target_held`, in order). `POST /api/targets/:id/resume` ends the pause and
  releases the held work: each operation once, in its order and in the same
  session, through the function that launches its kind today. A broker that does
  not answer holds the release, and the hub tries again every 3 seconds. Both
  routes need `client.targets.manage` and `client.workflows.execute`. The detail
  has `pause` (`pausing`, `paused` or `resuming`, with `running`, `held`,
  `stepNumber` and `message`) and `pauseAction`, which says what the page offers;
  a workflow of a paused Target says so. The Target's page has **Pause Target**
  and **Resume Target** next to Start Target, a block that says the state in
  words, and a pill that says Pausing or Paused. A hub without `pauseAction`
  shows neither button. Documented in
  [`docs/targets.md`](docs/targets.md#pausing-a-target) (its Resuming section) and
  [`docs/quota.md`](docs/quota.md#a-paused-target).
- **Start Target.** A Target's detail has a **Start Target** button, first in
  its actions. `POST /api/targets/:id/start` launches the planner's ticked
  pending steps, in order and in the planner's own conversation, and makes the
  Target active once the broker accepts the launch (or a quota wait holds it);
  the pending wakes go after the initial work. It needs both
  `client.targets.manage` and `client.workflows.execute`. Answers: 200
  `{ target, started, activated }`; 404; 409 `target_start_blocked` with the
  reason (nothing changed); 502 `planner_launch_failed` (the broker refused: the
  planner is as it was, state `failed`) and 502 `planner_launch_unconfirmed` (no
  answer in time: state `unconfirmed`; a new Start asks the broker to cancel that
  run first). The detail's `start` field gives the state, the blocker's reason and
  its message. Both launch states are stored, survive a restart, and the boot
  launches nothing. Documented in [`docs/targets.md`](docs/targets.md#start-target).
  No change to the report events, the MCP tools or the skills.
- **Workflows grouped by Target and program (web UI only).** The rail at the
  top of the Workflows view and the All workflows page now show which
  workflows belong together. A workflow in a Target's milestone (or its
  planner) belongs to that Target; otherwise a name `<label> i/n · module
  (detail)` with n > 1 puts it in the program (label, n), the label compared
  ignoring case and repeated spaces, when at least two workflows share it
  (archived ones count); everything else, `1/1` included, is single. Programs
  are read from the names only, so renaming a workflow can take it out of its
  program. Inside a group a card shows its number, the module as its title and
  the detail below, without the Target line. **Rail:** with no search or
  filter it shows open work (failed and draft count), what finished in the last
  24 hours and the selected workflow, in sections (`Target · <name> · M<n>`,
  `Program · <name>`, `Single`) ordered by urgency, and ends with "N more in
  All workflows"; a search or a filter shows every match, by group. **All
  workflows:** a Grouped / Flat switch, remembered in `localStorage`
  (`targetWorkflowsView`), Grouped by default. Grouped has Open panels (status
  counts, a track, "x of y milestones" or "k of n workflows", archived count,
  the planner's status; a Target's milestones still going, the next planned
  one, the planner as a card and its finished milestones folded), Open single
  workflows, and Finished lines (10, then "Show 20 more"), plus an Everything /
  Targets / Programs / Single workflows filter. Filters keep a group whole and
  dim the workflows that do not match. Flat is the previous page. The Grouped
  page reads `GET /api/targets` at most every 10 s while it is visible, and
  `GET /api/targets/:id` for an unfolded Target with planned milestones; the
  rail and the 2 s poll ask for nothing new, and without that data the panels
  are built from the workflows. No change to the database, the HTTP API, the
  MCP tools, the sync or the skills.

- **Reasoning effort per workflow, planner, Failure recovery and standalone
  step.** Every model picker now has an Effort picker beside it, and the agent
  starts with that level. Levels per agent (`hub/effort.ts`, returned as
  `efforts` by `GET /api/runners` with or without `?models=1`): `claude` and
  `codex` take `low`, `medium`, `high`, `xhigh`, `max`; `copilot` takes `none`,
  `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; `cursor` and `free-code`
  take none, because their CLIs take the effort inside the model id (Cursor:
  `claude-opus-4-8[effort=high]`), added as a custom model. The empty choice is
  **CLI default**: no flag is sent, so the agent runs with whatever the CLI on
  that machine is configured with, and changing that configuration changes every
  workflow without an effort of its own. Fields: `effort` (stored on the
  workflow's hook) and `recoveryEffort` on a workflow, `standaloneEffort` on a
  standalone step (inherited only while it runs the workflow's agent; Failure
  recovery never inherits the workflow's effort). New routes
  `PATCH /api/workflows/:id/effort` and `PATCH /api/workflows/:id/recovery-effort`
  (same permission and "not while a step runs" answers as the model routes);
  `POST /api/workflows`, the clone route and the step routes take the fields,
  and a level the agent does not have is a `400` that names the allowed levels.
  New MCP tools `set_workflow_effort` and `set_recovery_effort`, the fields on
  `create_workflow`, `clone_workflow`, `add_step`, `edit_step` and template
  steps, and `efforts` in `list_runners`; the CLI takes `--effort`. The Failure
  recovery API and prompt take `standaloneEffort` where they take
  `standaloneModel`. Clones keep the efforts on the same agent and drop them on
  another, scheduled runs keep them, templates and bundles keep
  `standaloneEffort` (an older bundle still imports). target-server receives and
  sends `recovery_effort` and `standalone_effort` wherever `recovery_model` and
  `standalone_model` travel (absent = unchanged, `null` = cleared). The web UI
  has the Effort picker on the New workflow / Clone form, beside the Model and
  the Recovery model on the workflow page, and in the standalone step fields
  and the template editor; the Target page shows the planner's effort. A hub
  build served by an older hub shows no picker and sends no effort. Needs an
  agent-webhook-bridge that lists `effort` in the `capabilities` of
  `GET /health`; with an older one the run goes on without it and the step gets
  one note saying so. The bundled skills are now **version 17** (installed copies
  of version 16 are rewritten): create-workflow asks for the effort right after
  the model, the recovery effort after the recovery model and each standalone
  step's effort, with the live levels and skipped when the agent has none;
  target asks for the planner's effort; build-workflow asks for it with the
  agents and for the PR review (sent as `standaloneEffort`) and, in autonomous
  mode, uses what the memory or the Target says, otherwise the CLI default;
  target-workflows documents the fields and tools. See
  [`docs/runners.md`](docs/runners.md#choosing-the-reasoning-effort).

- **Target memory.** The operator's standing rules for Target workflows
  (agent settings, which template or pipeline fills each role, what to do when
  one is missing, lessons, per-project notes) now live in the hub, in
  `~/.target/memory/workflows.md`, and every agent reads them. Install and hub
  boot create the file from the repo's seed (`memory/workflows.md`) when it is
  missing and never overwrite it. New store `hub/memory.ts` and routes
  `GET /api/memory`, `GET|PATCH|PUT /api/memory/:name`,
  `GET /api/memory/:name/history[/:id]` and
  `POST /api/memory/:name/history/:id/restore`: six fixed sections, section
  operations that all apply or none, `baseVersion` on every write (`409` with the
  current version when stale), a 24 KiB cap (`413`, warning above 20 KiB), and a
  history of the last 100 writes with restore. Writes need the new permission
  `client.memory.edit`. New MCP tools `read_memory` and `update_memory` (only
  the build-workflow and create-workflow skills write, with
  `operatorApproved: true`). The context step's background (or, with no
  background, the first turn) and every standalone step's prompt carry a
  pointer to the memory (never stored in the conversation context), and the Failure recovery prompt gets a request 0 that
  reads it through the new `GET /api/workflows/:id/recovery/memory` (recovery
  token only) and the rule to follow its hard rules and lessons. New UI tab
  **Catalog → Memory**: the file by sections, version, last change, size bar,
  whole-file editor with conflict handling, history with a line diff and
  restore. The bundled skills are now **version 14** (installed copies of
  version 13 are rewritten): build-workflow and create-workflow start with hard
  rules (read the memory first; no `run-command` without the operator's
  approval for that step; the templates/pipelines mapping is a question;
  memory entries are proposed with a contradiction check and written only after
  the operator's yes; no IDs or secrets in the memory; the creation summary lists
  the memory changes), and target-workflows points to `read_memory`. See
  `docs/memory.md`.

- **Standalone steps.** A third kind of step (`kind: "standalone"`) that runs
  outside the workflow's conversation: in its own session, with its own agent,
  model, permissions and sandbox (`standaloneRunner`, `standaloneModel`,
  `standalonePermissionMode`, `standaloneSandbox`; `null` = the workflow's). It
  gets the conversation context but not the chat history, and its judge and
  retries stay in its session. When it is done, its output (up to 16 KiB; the
  rest is on disk) goes once into the next agent step's prompt, and
  `outputDelivered` says whether it got there. A step that asks for more
  privileges than its workflow has needs the operator's `acceptBypassRisk`;
  Failure recovery and target-server can never create or edit one. Available in
  the UI (add-step form, step editor, step card, canvas, template editor), the
  HTTP API and the MCP, and kept by templates, bundles, clones and scheduled
  runs. target-server gets it in the plan snapshot, in `step.add` / `step.edit`
  and as `capabilities.step_kinds`. New route
  `GET /api/workflows/:id/steps/:stepId/conversation`. The bundled skills
  (version 11) explain it. See `docs/standalone-steps.md`.

- **PR review in build-workflow.** The build-workflow skill (bundled skills
  now version 13, so installed copies of version 12 are rewritten) can review each module's PR before QA: the PR opens right
  after the tests, a standalone step runs `/code-review medium --comment` (it
  comments on the PR and never fixes), the workflow's agent fixes what it
  found, commits and pushes the fixes and answers each review comment, lint,
  install, test and build run again, and then serve, QA and stop run on the
  reviewed code. A PR update after QA pushes the QA report and whatever QA
  fixed, and holds the merge gate and the chain task. The interview asks, one
  question at a time, whether to add it and which agent, model and effort the
  review step uses; the release step of the last workflow releases the PR
  update steps.

- **Branch agents in command steps.** A command step can now hold an
  on-success agent and an on-failure agent, each one only a task (no acceptance
  criteria, no judge). When the pipeline passes, the on-success agent runs and
  the step is done when it finishes. When the pipeline fails, the on-failure
  agent runs with the report, and then the pipeline re-runs while `maxRetries`
  lasts. Both are set in the add-step form, the step editor, templates
  (`onSuccessTask`, `onFailureTask`) and the MCP `add_step` and `edit_step`
  tools. The canvas draws them on the right of the command card (green: on
  success, red: on failure, with the retry loop), and the step list draws them
  inside the card. Server templates, `step.add` and the server canvas carry
  them too. See `docs/pipelines.md`, "Branch agents".

### Fixed

- **A run that reports in before the hook answers is no longer dropped.** The
  `started` and `result` callbacks of a run whose dispatch was still waiting for
  the hook's answer were dropped, because the step was still `pending`; the run
  went on unseen, and a timed-out dispatch could fail a step that had finished.
  Such a callback now marks the step as launched, and the dispatch that returns
  later leaves a step that already moved on alone; the advance held back by the
  wait is asked for again once it returns.

- **Claude Opus 5.6 and Sonnet 5.6 in Settings > Agent models.** `claude-opus-5-6`
  and `claude-sonnet-5-6` are now in the Claude catalog (and in
  `MODEL_CONTEXT_WINDOWS`, at their published 1M window), so the model pickers
  offer them without adding a custom id. A custom id also stays enabled when the
  catalog later lists the same id: before, a saved allowlist that never named it
  turned it off as soon as the hub's table caught up.
- **Judges that cannot read the results folder.** A judge whose session runs
  without bypassPermissions (acceptEdits, Read-only, plan…) or in a container
  cannot read TARGET_HOME/steps, outside the workdir, yet the verdict prompt
  tells it to check the real artifacts, so a strict model rejected correct
  answers it could see but not find saved (found by the Target memory QA, case
  C7). The hub now opens such a judge's prompt with the result it recorded for
  the run; bypassPermissions judges on the host get the same prompt as before.

- **A template step of an unknown kind became an agent step.** Saving or
  importing one is now refused with `400 unknown_step_kind`, which names the
  step. The catalog sync skips that template, says so in the log, and syncs the
  rest.

- **Workflows the server created from a list of steps or a template lost their
  step kinds.** `workflow.create_with_steps` and `workflow.apply_template` made
  an agent step of every step, command steps included. They now keep the kind,
  and create no workflow at all when one of the steps cannot be added.

- **`step.add` from the server created an agent step for a command step.** The
  hub's handler ignored `kind`, `pipeline_id` and `pipeline_inputs`. It now
  creates a command step, and command steps' status changes are synced back
  like agent steps'.

- **Pipelines and command steps (Phase 1, hub only).** A pipeline is a YAML
  list of `run:` steps in the style of a GitHub Actions job. A workflow step with
  `kind: "command"` runs one on the host, with no agent turn and no tokens, and
  fails like a CI job when the pipeline fails. The run's summary and log tail
  are handed to the next agent step's prompt, and the full redacted log is
  written to the step-results directory. The parser and validator return every
  error with its line. Secrets are kept in a hub store and are masked in every
  log. A pipeline runs only after an operator approves it in the browser, and
  the bearer token cannot approve one. The catalog UI, the step editor and the run
  view are in place, and the MCP tools can read, save and attach pipelines. Command
  steps are refused for docker-sandboxed workflows in this version. See
  `docs/pipelines.md`.

- **Pipelines in the server catalog (Phase 2).** Pipelines are a catalog entity
  on `target-server` with their own `client.pipelines.*` permissions and a
  `pipelines` sync domain. A linked hub that advertises the `pipelines`
  capability receives them, `origin: server` and untrusted, before templates. An
  operator approves each one in the hub browser. A changed source becomes
  untrusted again. A pipeline the server stops granting is deleted, or marked
  `revoked` while a step or template uses it. Server templates may hold command
  steps. They reach only hubs that can run pipelines and whose owner is granted
  every pipeline they run. The server validates pipeline YAML with a port of the
  hub validator, and both are checked against one set of conformance fixtures.
  The server canvas draws command steps as their own card, and the event feed
  summarises them without log content. See `docs/pipelines.md` (Phase 2) and
  `target-server/docs/pipelines.md`.

- **Step notes timeline and note source.** A step's notes are shown as a
  timeline, oldest first, with each note's position, time, author (Agent or
  Operator), an Edited marker when it changed after creation, the full text and
  its theme colour. Each note has a `source`: notes added through the MCP tool
  `add_step_note` are `agent`, notes added in the UI are `operator`, and existing
  notes migrate to `operator`. `POST .../notes` accepts an optional `source` and
  returns 400 `invalid_source` for any other value; PATCH never changes it; the
  step payload and the `step.note.added` / `step.note.modified` event data carry
  it. Operators can still edit and delete agent notes. Template steps keep the
  sticky-note list. See `docs/step-notes-timeline.md`.

- **Context window per agent and model.** Settings > Agent models has a
  *Context window* field on every model. Empty keeps the hub's default (shown as
  the placeholder); a value such as `200k` or `1m` replaces it for that agent's
  context meter, for companies whose provider plan differs from the published
  window. Stored with the allowlist (`windows`), validated on `PUT
  /api/settings/models`, and checked first by `contextWindowForModel`.

- **Per-workflow model selection.** Settings > Agent models is an allowlist of
  models per installed agent (seeded from the hub's tables, Cursor's
  `cli-config.json`, free-code's `models.json`, Claude aliases and your own custom
  ids; stored in the `settings` table, `GET`/`PUT /api/settings/models`, MCP
  `get_model_settings`/`save_model_settings`). A workflow picks one enabled id or
  CLI default (nothing written on the hook): `model` on `POST /api/workflows` and
  clone (400 when not enabled for the agent), `--model` on `target create`, `model`
  on MCP `create_workflow`, and a Model field under Agent runtime. `GET
  /api/runners` carries each agent's enabled `models[]`, and workflows expose
  `model`. It can be changed after create with `PATCH /api/workflows/:id/model` or the
  Model control on the workflow page (next spawn only; refused while a step runs;
  warns when a session exists; an id Settings later disables stays on the workflow).
  The id is written as `model` on the AWB hook; awb's spawn adapters pass it as
  `--model`. See `docs/runners.md`.

- **Abort is confirmed and tells the agent on the next attempt.** Aborting a
  running or queued step now waits for the awb broker's verdict before settling
  (`killed`, `cancelled_queued`, `not_running`, `kill_failed`, plus `unreachable`
  and `not_local` from the hub), still failing the step as `aborted` whatever the
  outcome. The verdict lands in the `step.failed` report event, in an automatic
  step note, and in `abort: { result, confirmed }` on the abort route and the
  `step.abort` sync result. The Abort button reads "Aborting…" while pending and a
  toast says whether the agent stopped or to check the workdir. The next attempt of
  an aborted step (▶ re-run, restart, retry) carries a note that the previous one
  was interrupted. Older brokers (`{ killed }` only) keep working, unverified. Needs
  the matching awb broker change. See `docs/abort.md`.

- **GitHub Copilot CLI as a fourth runner (`copilot`).**
  - **Runner.** `--runner <claude|free-code|cursor|copilot>` (CLI, MCP tools
    and the New-workflow form) writes `spawn:copilot` into the hook. Steps run
    `copilot -p` through awb's new adapter; sessions are bare uuids chained with
    `--session-id=<uuid>` (first step) and `--resume=<id>` (the rest). The
    permission mode maps to tool flags passed on every call: read-only
    (`unset`/`manual`/`plan`), edits without shell (`acceptEdits`), all tools
    inside the workdir and `/tmp` (`auto`/`dontAsk`), and everything
    (`bypassPermissions`). "Open conversation" runs `copilot --resume=<id>`. A
    resumed session keeps the cwd it was created in. A runner is offered only
    when its CLI is installed and the awb checkout ships its adapter.
  - **Usage and context.** Tokens, model and turns come from the last
    `session.shutdown` of `~/.copilot/session-state/<id>/events.jsonl`, read
    from the tail. Copilot's `inputTokens` already contains the cache buckets,
    so the hub subtracts them instead of adding them twice, and the report
    server prices the (agent `copilot`, model) pair. Occupancy is the exact
    `currentTokens`, so `context_estimated` is false, measured against the
    model's `max_prompt_tokens` (static table in `hub/models.ts`).
  - **Compaction.** A successful `session.compaction_complete` in
    `events.jsonl` is the third boundary format the hub detects; failed ones
    are ignored. Whether an automatic compaction writes the same record on
    success is unverified.
  - **Docker.** `Dockerfile.copilot` builds `target-agent-copilot:latest`,
    built by `npm run target:install`. The host keyring login is not reachable
    from a container, so the token is found by the hub itself (environment,
    then a token pasted in Settings, then `gh auth token`), lazily when a
    copilot docker workflow is created or dispatched; no `export` before
    `npm start` is needed. Without one, creation answers `400
    copilot_token_required` and the UI offers "Sign in with GitHub CLI" (a
    real terminal runs `gh auth login --web`), "Paste a token" and "Check
    again"; classic `ghp_` tokens are rejected and a gh token gets a
    broader-scopes warning (prefer a fine-grained PAT with only "Copilot
    Requests"). The value is written into the awb hook's `sandbox.env` as
    `COPILOT_GITHUB_TOKEN=<value>`, refreshed before every dispatch and
    removed with the hook, so `hooks.json` is written with mode 600 (hub and
    awb). awb passes only `-e COPILOT_GITHUB_TOKEN` and sets the value in the
    `docker` client's environment, so it is not in `ps` or the run log; the
    hub never returns it from the API and masks token-shaped text in step
    errors, progress files and reports. This replaces the earlier name-only
    rule and needs the matching awb change (restart the broker). The desktop
    app inherits the GUI session's environment, not the shell's; the in-app
    flow removes the need to launch it from a terminal.
  - **Conversations and sync.** Copilot sessions appear in the conversation
    picker and preview, and the Copilot MCP config is kept in sync like the
    other harnesses'. `usage.snapshot` reports `agent: "copilot"`; the pricing rules
    for the report server are in target-server's
    `docs/copilot-pricing-rules.json`.
- **Scheduled workflows (remote series sync).**
  - **Commands.** `workflow.set_schedule { series_id, spec, timezone,
    include_previous }` and `workflow.cancel_schedule { series_id }`. They
    address the series and apply to its current armed instance; a first
    `set_schedule` arms the command's `remote_id` as a server-managed series
    under the server's id. Both are advertised in `capabilities.commands`. An
    invalid spec acks `failed`. Step edits and runs aimed at an instance that
    has already fired ack `failed` with `instance_already_fired`.
  - **Remote instances.** When a server series fires, the next instance is
    remote too, with a hub-generated `remote_id`, the same `series_id` and the
    previous instance's `step_key`s.
  - **Announcement.** `schedule.instance_created` is derived from state:
    every instance with `announced_at` NULL is announced each tick under the
    id `instance-created:<remote_id>`, and `announced_at` is set only from the
    server's `accepted` / `duplicates`. A rejection breaks the series, with a
    notice and a Slack message.
  - **Events.** `workflow.schedule_changed`, `schedule.run_missed` and
    `schedule.run_skipped`. Like the announcement, they are sent only when the
    server advertises them.
- **Scheduled workflows (UI and Slack notices).**
  - **Schedule dialog.** Offers once, daily and weekly, a searchable timezone
    list (the browser's by default) and the previous-run toggle. It previews
    the next 3 runs from the hub, warns about manual-review steps, and can
    edit or cancel a schedule. A server-managed series is read-only; an
    adopted conversation is refused with the reason.
  - **Badges and run gate.** `Scheduled · next in …` on the armed instance,
    `Run of <series> · <occurrence>` on past runs, and a warning style for
    missed and broken. Start and a step's Retry are disabled on the armed
    instance ("Scheduled — runs automatically").
  - **Filters.** A **Scheduled / Scheduled runs** filter in the rail and the
    All workflows page, combined with Archived. The detail pane gets a
    series panel listing every instance, newest first, with status and links.
  - **Notices.** A banner lists unacknowledged schedule notices, with
    Acknowledge. A missed once offers Run now / Reschedule / Dismiss in the
    banner and in the detail pane.
  - **Slack.** Missed, skipped, broken and failed-start notices, plus
    scheduled runs that end `failed`, are sent through the existing Slack
    notification settings. A non-scheduled failure still sends nothing.
- **Scheduled workflows (engine and API).**
  - **Model.** A workflow can be scheduled once, daily or weekly in an
    explicit IANA timezone. Recurrence uses `Intl` only; a time skipped by a
    daylight-saving change runs at the change, and a repeated time runs once.
    A schedule is a series of instances with exactly one armed instance, the
    next run.
  - **Scheduler.** It ticks every 30s and at boot, claims each run atomically
    and clones the next instance before starting the current run. A run more
    than 10 minutes late is missed: recurring series move on without creating
    workflows, and a once waits for Run now / Reschedule / Dismiss. A run is
    skipped if the previous one is still in progress, or if the linked
    owner's `client.workflows.execute` can't be confirmed (5-minute boot
    wait, 7-day snapshot limit). A failed clone marks the series broken but
    still runs the current instance.
  - **Previous run.** Each run is told about the previous one through the
    context step; in docker that run's results folder is mounted, made
    non-writable because awb has no read-only mount option.
  - **Guards.** The armed instance refuses manual runs with
    `409 { "error": "scheduled_armed" }`, stays editable, and is never
    archived.
  - **Notices.** Missed, skipped, broken and failed runs are stored in
    `schedule_notices`.
  - **API.** `GET`/`PUT`/`DELETE /api/workflows/:id/schedule`,
    `POST …/schedule/run-now|reschedule|dismiss`, `GET /api/schedule-notices`,
    `POST /api/schedule-notices/:id/ack` and `POST /api/schedule/preview`.
    Mutations need `client.workflows.execute` and `client.workflows.manage`.
    Server-managed series answer `409 server_managed`.
  - **MCP.** `set_schedule`, `cancel_schedule`, `list_schedule_notices`, and
    also `get_schedule`, `preview_schedule`, `acknowledge_schedule_notice`.
  - **Not yet.** Remote sync of schedules follows in a later release.
- **Archive workflows, automatically and on demand.** Archiving is an
  `archived_at` flag beside the status, allowed only on completed/failed
  workflows. The daemon's 60s sweep archives them once their last activity
  (later of `updated_at` and the steps' latest `finished_at`) is older than
  `archive_after_days` (default 30, `0` disables; Settings → Auto-archive,
  `GET`/`PUT /api/settings/archive`). Operators can archive/unarchive by hand
  (`POST /api/workflows/:id/archive|unarchive`, detail view buttons, MCP
  `archive_workflow` / `unarchive_workflow`); a non-completed/failed workflow
  answers `409 not_archivable`. `GET /api/workflows` hides archived workflows
  unless `?archived=include|only`, and the UI rail and All workflows page gain
  an **Archived** filter and badge. An archived workflow refuses
  start/resume/restart/step run with `409 { "error": "archived" }`.
- **Server capabilities gate new sync event types.** The hub now reads and
  persists `server_capabilities.events` from register/heartbeat responses and
  only queues newer event types when the server lists them; remote workflows
  emit `workflow.archived` / `workflow.unarchived` on that basis. Gated events
  no longer advertised are dropped at flush; the list is cleared on unlink.

- **Role-based catalog sync from the linked server.** Settings → Catalog
  navigation offers **Sync resources** when the owner's role includes any of
  `client.templates.sync`, `client.tcp-tools.sync`, or `client.rci.sync`. The
  hub pulls `GET /api/sync/catalog` (`catalog-sync/v1`), stores copies with
  `origin=server` / `sync_source=catalog`, and marks them Enabled only while
  `canUseServerResources()` holds (enforced mode plus a workflow
  create/edit/manage permission) and the copy is not revoked. Using an
  unusable copy from the operator HTTP API returns
  `403 { "error": "server_resource_disabled" }`. An old server that lacks the
  catalog route surfaces “The server does not support resource sync”. See
  [`docs/hub-permissions.md`](docs/hub-permissions.md).

- **Retry-wait indicator.** A step in its retry wait, the interval before its next
  attempt, is shown as retrying, not as a plain pending step: "retry in 45s" or "retry due" in the
  step list, "retrying · 45s" on the canvas, and "Retrying in 45s · retry 2/3" in
  the command-step run panel. The countdown comes from the new `retry_at` column,
  which holds the time of the next attempt. The step's stored status stays
  `pending`, and the API carries the time as `retryAt`. See
  [`docs/timeout-retries.md`](docs/timeout-retries.md) (Retry wait).

### Changed

- **QA runs in a conversation of its own.** The bundled skills are now
  **version 20** (installed copies of version 19 are rewritten): build-workflow
  and create-workflow create the QA step as a standalone step with the
  workflow's agent, model, effort, permissions and sandbox, instead of an agent
  step of the shared conversation. Every action of an agent reads its whole
  conversation again, and at QA time that conversation held all the
  development, so QA was the costliest part of a workflow. The QA step's text is
  now self-contained: what to read first, how a run that Failure recovery
  reopened starts from a small `qa-state.json`, and a short final answer for the next
  agent step. Existing workflows do not change. No change to the hub, the API or
  the MCP tools.
- **After a fix, QA runs again only the cases the fix can affect.** The bundled
  skills are now **version 21** (installed copies of version 20 are rewritten).
  build-workflow has a re-run rule: read all the failures of a run and correct
  them together, run again only the failed and affected cases, and run the whole
  case list once, in the QA step, when the code and the scripts are final. A
  case that fails in a run and passes alone needs its cause found, not another
  run or a longer wait. The rule goes word for word into the context of every
  workflow with QA, so it also reaches the steps that Failure recovery adds.
  Existing workflows do not change. No change to the hub, the API or the MCP
  tools.
- **No Start button on a paused Target.** While a Target is paused its Start is blocked with
  `target_paused`, and the page shows no Start Target button; the Target shows as paused and its Queued wakes
  say that it is paused. The route's answer (`409 target_start_blocked`) is unchanged.

- **A standing yes for Target planners to use `bypassPermissions`.** A line in
  the "Hard rules" of the memory can now say that Target planners may use
  `bypassPermissions` and accept its risk. With it, a planner sends
  `acceptBypassRisk` for its own milestones' workflows and their standalone
  steps; without it, nothing changes: it never sends it. The Target's
  instructions win when they are stricter, and the yes covers neither
  `run-command` nor sandbox `host` in a docker workflow. Only the skills
  (version 18), the MCP tool descriptions and the docs change; the hub still
  asks for the flag as before. See `docs/targets.md`.
- **Pipeline writes use `client.pipelines.*`.** On a linked hub, create, edit,
  delete, import and export of pipelines were gated by `client.workflows.manage`.
  They now use `client.pipelines.create`, `.edit`, `.delete`, `.import` and
  `.export`, as TCPs use `client.tcp-tools.*`. Approval keeps
  `client.workflows.manage` because it is a trust decision. The sync trigger
  accepts `client.pipelines.sync`. An owner who had only `client.workflows.manage`
  needs the matching `client.pipelines.*` IDs to write pipelines again.

- **Client permission IDs are `client.*`, not `remote.*`.** The hub gate, UI
  types, tooltips and `docs/hub-permissions.md` now use IDs such as
  `client.workflows.execute` and `client.workflows.manage`. Semantics are
  unchanged: pause still accepts execute or manage; disconnect and Remote
  Sync still need manage. The old `remote.*` prefix is only mentioned here
  as the previous name.
- **Workflow list filters redesigned.** The filter toolbar of the workflow
  rail and the All workflows page no longer shows four unlabeled chip groups.
  - **Status tabs.** The All workflows page shows `All N` plus one tab per
    status with its count; a status with no matches is dimmed and disabled
    instead of disappearing. The compact rail has search and a Filters button
    only, with the status choices inside the popover.
  - **Filters popover.** One `Filters` button (a bottom sheet on phones) with
    three labeled sections that are always present: **Show** (Open / Archived),
    **Created** (Anywhere / Local / Remote) and **Scheduling** (Any / Upcoming
    runs / Past runs). The button shows `Filters · N` only when non-default
    filters are applied, so nothing is highlighted at rest. Escape and an
    outside click close it, and focus returns to the button.
  - **Counts.** Every option shows how many workflows it would match, computed
    with all the other active filters applied; options with no matches stay,
    greyed with `(0)`.
  - **Applied filters.** A `Showing:` row of removable chips with a `Clear all`
    link appears whenever a filter, a status or a search is applied.
  - **Renamed labels.** `Active` is now `Open`, `Scheduled` is now `Upcoming
    runs` and `Scheduled Runs` is now `Past runs`. Filtering behavior is
    unchanged. See `docs/workflow-filters-redesign.md`.

### Added

- **Linked-owner permissions on the local hub.** A hub that is not linked to
  a server is unchanged: every local action still works. Once it is linked,
  target-server already sends the owner's `client.*` role on register and
  heartbeat; the hub now stores that snapshot, expires it after
  `max(30s, 3 × sync)`, and applies it. Mutating HTTP routes answer 403 with
  the missing permission instead of doing the work. GET reads stay open
  (exports are the exception). The UI greys the same controls and names the
  missing id rather than hiding the button. Settings shows the granted list
  and says this is governance, not a security boundary: the admin token, the
  CLI, `~/.target/target.db` and `device-link.json` still sit on the machine.
  See [`docs/hub-permissions.md`](docs/hub-permissions.md).

- **Token usage on the workflow detail page, in the Conversation panel.** A
  workflow now shows the same readout its operator's client shows for the same
  session: a `Context 202.0k / 1.0M` bar with the percentage, then
  `143 turns · in 16.0M · out 98.6k · incl. subagents`. Same words, same
  abbreviations, so the two can be held side by side and compared digit for
  digit — which is the only way to notice they have drifted apart again. It is
  stated once, in the panel that describes the session it belongs to; a separate
  "Token usage" panel under the steps was tried first and only meant the page
  printed the same context bar twice, one directly above the other.

- **Slack notifications no longer need the official plugin.** Delivery used to
  have exactly one route — an OAuth login for the Slack MCP, stored by
  `claude /mcp` in `~/.claude/.credentials.json` — so anyone using a different
  Slack MCP got silence, whatever they had configured: the hub read only that
  one file, spoke only HTTP MCP, and called two tool names only that plugin
  exposes. It now also reads a Slack web session from the environment
  (`TARGET_SLACK_XOXC_TOKEN` + `TARGET_SLACK_XOXD_TOKEN`, with the
  `SLACK_MCP_*` and `SLACK_*` names a third-party MCP may already use accepted
  too) and posts to `slack.com/api` directly, with no MCP anywhere in the path.
  That route is tried first, because two variables in `.env` are a deliberate
  choice while a stored OAuth token is whatever a past `/mcp` login left behind.
  It is a preference, not a commitment: the transports are tried in turn, so a
  `d` cookie that expired overnight falls through to the MCP instead of costing
  the notification, and only when every route has failed is one lost. When that
  happens the log now carries Slack's own words (`send-failed:
  chat.postMessage: invalid_auth`) instead of a bare `send-failed` — the point
  being that expired client tokens announce themselves rather than turning into
  notifications that quietly stop arriving.

- **Templates travel between machines as a file.** A template was always pure
  data — a name, tags and an ordered step list, with no path, secret or session
  id anywhere in it — but it had no way out of the SQLite file it was born in.
  Export writes one (or every) template as a versioned `target.templates`
  bundle, import reads one back: the same `.json` a teammate can be handed, kept
  in a repo, or diffed by hand before it is used. An imported template is a new
  template, never an overwrite — it is given a fresh id, and a name already
  taken on this machine gets the same `Clone - ` prefix a cloned workflow does.
  Because import reuses the normalizers the CRUD routes already trusted, a
  bundle written before a step field existed still lands with that field's
  default rather than being rejected.

- **Subagent boxes on the canvas.** A step whose work is delegated now has a box
  wired into the left of its card, opposite the judge circle: the two branches
  are the two questions the list only answers in words — who runs this step, and
  what its result has to pass. The box wears the step's own state, so during a
  run it says there is a subagent on that step *right now*; a step with no box
  runs inline. The legend names it.
- **The step list says how every step will run.** Each row now carries a
  `subagent` badge as well as the existing `manual review` one, so both facts an
  operator checks before pressing Start are on the row. Previously only the
  non-default choice (`inline`) was shown, and a silent row meant both
  "delegated" and "nobody decided".

### Fixed

- **A step failed, reset or restarted during its retry wait is no longer
  dispatched when the wait ends.** A retry after a judge reject or a manual-run
  judge reject could start a step that had been failed or reset while it waited,
  and a timeout or a command-step retry could start one that had been reset by
  hand. The wait now ends with a check: the step must still be `pending` with the
  wait that was scheduled. If it is not, the retry is cancelled, the cancellation
  is logged, and the workflow is paused if nothing else is in flight. An edit made
  during the wait is not detected yet (see
  [`docs/timeout-retries.md`](docs/timeout-retries.md), Retry wait).

- **A hub restart during a retry wait no longer leaves the workflow running with
  nothing in flight.** The wait's timer dies with the process, so the hub now
  clears the stored wait at startup and logs that it was interrupted. It does not
  start the step again: press Start to run it. A running workflow with nothing in
  flight is paused, so the operator resumes it on purpose.

- **The hub's HTTP latency no longer blocks on availability probes.** The
  agent-CLI and docker probes ran `spawnSync` on the event loop, so every
  `GET /api/runners`, sync heartbeat and workflow create stalled the whole hub
  for up to a second (about 900 ms of timer lag on the dev box, more with Docker
  Desktop), and `GET /health` waited behind them. The probes are asynchronous now,
  with the same timeouts and the same "can't answer means not installed" rules.
  Their answers are cached and refreshed at startup and every 60 s. `GET
  /api/runners` and the sync payload read the cache, and the create route probes
  only the runner or docker it selected, and only when the cache doesn't already
  say it is available. The 400 answers are unchanged.

- **The hub no longer re-announces every workflow to the report server on each
  restart.** `announceWorkflows()` ran once per daemon start and
  unconditionally re-sent every known workflow's `workflow.updated` and
  `workflow.plan` events, because the in-memory dedup `reportPlan` uses
  (`lastPlanDigest`) starts out empty in a fresh process — so traffic (and
  every old, completed workflow's dashboard timestamp jumping to "updated
  15m ago") grew with total workflow history on every restart. Each
  workflow's `reported_meta_digest` and `reported_plan_digest` (new, nullable
  `workflows` columns) now persist a digest of what was last successfully
  queued, so a restart only re-announces a workflow whose metadata or plan
  actually changed since — or one that was never announced at all, which
  upgrades exactly once rather than forever.
  - **Pre-existing workflows are never sent even once.** The naive version of
    the fix above still sent the operator's entire workflow history to the
    report server one last time on the first post-upgrade restart (every
    pre-existing row starts with a NULL digest, which reads as "never
    announced"). The migration that adds the digest columns now also captures
    the ids of every workflow that existed at that exact moment; the first
    `announceWorkflows()` afterwards persists their current digest directly,
    without ever calling `reportEmit`, so they are marked as already
    announced and silently skipped. A workflow created after the upgrade was
    never on that list, so it is still announced for real the first time.

- **Claude Code now actually loads the `target` MCP server.** `sync-mcp` wrote
  it to `~/.claude/settings.json`, which Claude Code ignores for `mcpServers`,
  so it reported "synced" while `claude mcp list` showed nothing. The
  claude-code destination is now `~/.claude.json` (the user-scope file
  `claude mcp add --scope user` writes); verified on a throwaway HOME with
  `claude mcp list` / `claude mcp get target` showing `Connected`.
  - **Migration.** A `target` entry stamped `managedBy: "target"` in
    `~/.claude/settings.json` is removed on the next sync (only that key; other
    entries such as user-added servers are untouched, and an unstamped `target`
    stays). `sync-mcp --remove` cleans both files.
  - **Absolute node path.** The generated `command` is `process.execPath`
    instead of a bare `node`, so Claude Desktop launched from a GUI and
    IDE-launched CLIs, which do not inherit the shell PATH (nvm installs),
    can start the server.
  - **Unreadable configs are never overwritten.** A destination that exists but
    is not a JSON object is skipped with `unreadable_config` instead of being
    replaced by `{"mcpServers":{}}`. Writes are atomic (temp file + rename) and
    keep the file mode, which matters for `~/.claude.json` (0600, rewritten
    often by Claude Code).
  - **Verified writes.** Each destination is re-read after writing; if
    `mcpServers.target` is not what was written the action is `failed`
    (printed on stderr) rather than `synced`.
  - **Claude Desktop must be restarted** to pick up the entry; the sync report
    says so (`restart Claude Desktop to load it`). Desktop itself was not run
    for this change.

- **The token numbers the server reports now match the ones the operator's own
  client shows.** The hub reported a session's `input_tokens` as the bare
  `usage.input_tokens` field of each assistant turn. With prompt caching on
  almost every input token is a cache *read*, so that field measures next to
  nothing: a real 143-turn session on this machine billed **416** uncached input
  tokens against **16,015,192** total (1,605,396 cache creation + 14,409,380
  cache read), and the report server's "INPUT TOKENS" tile duly read `416` next
  to a client reading `in 16.0M`. Output tokens had always agreed (98,599 either
  way), which is what made the input column look like a display bug rather than
  a different number. `usage.snapshot` now leads with that total — the same one
  the client calls "in" — and carries the components beside it
  (`input_tokens_uncached`, `cache_creation`, `cache_read`) so the headline
  stays auditable and the three rates can still be priced apart. It also carries
  what the server previously had no notion of at all: `context_tokens`,
  `context_window` and `context_pct` (how full the window is), `model`, `turns`,
  and `includes_subagents` — a step's real work runs in a subagent, so totals
  that fold those transcripts in are unexplainable unless they say so.

### Changed

- **A workflow created from a conversation now RUNS ON that conversation.**
  Picking one no longer condenses it into the workflow's context — a summary
  with turns cut out of the middle, delivered to a brand-new session. The
  workflow adopts the session itself, so its first step is a `claude --resume` /
  `free-code --session` of that exact conversation and the agent starts with the
  whole history, nothing truncated. Because the harness resumes a session
  relative to the directory it ran in, the create form now *takes* the working
  directory from the chosen conversation (read-only, and the runner follows the
  agent filter); the API refuses a request asking for different ones instead of
  overriding them silently. A restart returns to the adopted conversation rather
  than to a blank session, and a clone deliberately gets a fresh session of its
  own — two workflows must not interleave turns in the operator's thread. The
  new "Say this first" box replaces the old import note: one turn delivered in
  that conversation before step 1, for what should change from here on. See
  `docs/createFromConversation.md`.

- **Start switches the steps to the canvas.** Once a run is in flight the
  question stops being "what is in this workflow" and becomes "where is it now",
  so the run control shows the canvas without being asked (Alt/Shift+S too). The
  List/Canvas toggle takes it straight back.
- **The canvas opens at 60% zoom**, with a longer ladder to move along
  (15 / 30 / 45 / 60 / 75 / 90 / 100 / 115 / 135%), so it shows the shape of the
  workflow rather than opening as a scrollbar — while a card still reads. The
  drawing is now laid out at its zoomed size, so zooming out no longer strands
  the picture in the corner of an empty scroll area.

## [0.2.0] - 2026-08-09

### Added

- **Activity reporting to a central server.** Each instance can report its
  activity — workflow lifecycle, step transitions, token usage and (optionally)
  conversation digests — to a server for monitoring. Events are queued durably
  in a new `report_events` table and flushed in batches by the daemon.
- **Activity reporting configuration.** The report destination and behaviour are
  managed from **Settings → Activity reporting** (URL, token, interval, conversation
  privacy). Legacy process-env overrides remain for tests/advanced ops. With no URL
  configured, reporting is fully disabled.
- **Client versioning.** `hub/version.ts` exposes `TARGET_VERSION` (sourced from
  `package.json`); it is included in every report so the server sees which
  version each user runs.

## [0.1.0]

- Initial internal version: workflows made of sequential steps, each running as
  a job against one dedicated agent + hook on a shared Claude session.
