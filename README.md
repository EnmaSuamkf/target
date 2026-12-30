# The Target Project

The Target Project is open source under the [MIT License](LICENSE). Everyone may try it and contribute: see [CONTRIBUTING.md](CONTRIBUTING.md).

Define **workflows** made of N sequential **steps**. It reuses agentmesh's
mechanism (agent = `agent-webhook-bridge` hook, step = async job with a
callback) but with a different goal: instead of a registry of shared agents +
a queue of loose jobs, each **workflow creates its own dedicated agent +
hook**, and its steps run one after another **on the same harness session**
(resume chained), like a single conversation that advances step by step.

Five runtimes are supported, the ones agent-webhook-bridge's spawn adapters run:
**Claude Code** (the default), **[free-code](https://github.com/EnmaSuamkf/free-code)**,
**Cursor Agent**, **OpenAI Codex** and **[GitHub Copilot CLI](https://docs.github.com/copilot/concepts/agents/about-copilot-cli)**.
Pick one per workflow with `--runner <claude|free-code|cursor|copilot|codex>` (or the **Agent
runtime** selector in the UI form). All share the same hook protocol
(secret, `callbackUrl`, `sessionId`), so steps, judges, retries, context
injection and session chaining behave identically — only the spawned CLI and
the session-id shape differ (a claude, cursor, codex or copilot uuid vs. a free-code
`.jsonl` path).

## Pieces reused from agentmesh

- `hub/awb.ts` — same as `agentmesh/hub/awb.ts`: creates/inspects
  `agent-webhook-bridge` hooks by writing `~/.agent-webhook-bridge/hooks.json`.
- Same zero-dependency stack: Node 24 + `node:sqlite` + TS run directly, same
  hand-written HTTP server pattern.
- Same async callback model: the hook answers `{ok:true}` immediately, and the
  result arrives later on `POST /api/steps/:id/result`.

## What changes relative to agentmesh

| agentmesh | The Target Project |
|---|---|
| Agent = reusable row in a registry | Agent = 1 per workflow, created automatically when the workflow is created |
| Job = loose task, optional session | Step = task of a workflow, chained to the previous session (a [standalone step](#standalone-steps) is the exception) |
| Parallel jobs, no order | Strictly sequential steps (the next one doesn't fire until the previous one finishes) |
| — | Progress in % (done/total), pause/resume, edit a step + restart the workflow |
| — | Every job carries an appended instruction about *where* it runs: by default resolve itself with a subagent (Task tool), because the main thread is reused for the whole workflow — or, with the step's **Use subagent** toggle off, solve it inline in the conversation |
| — | Status `.md` in `~/.target/<name-slug>-<id>.md`, rewritten on every change |

## Run it on your machine

Nobody has to ask for access to run Target on your own machine. Clone it, install it and start it:

```bash
git clone https://github.com/EnmaSuamkf/target.git
cd target
npm run target:install
npm start
```

The hub opens at http://127.0.0.1:8893. [Install](#install) describes what the installer builds and clones, and [Usage](#usage) the first-run setup.

The installer also runs `sync-skills` and `sync-mcp`: it installs Target's skills and adds a `target` MCP server to the configuration of each agent CLI it finds, such as `~/.claude.json` and `~/.cursor/mcp.json`. To undo that, run `node hub/cli.ts sync-skills --remove` and `node hub/cli.ts sync-mcp --remove` from the repository root.

To run your own target-server as well, open a second terminal and run it there:

```bash
git clone https://github.com/EnmaSuamkf/target-server.git
cd target-server
npm ci
npm run ui:install
export TARGET_DEVICE_LINKING_MODE=optional
npm start
```

The server answers at http://127.0.0.1:8900. Then, in the hub, open **Settings → Optional server connection → Connect with my server** and give it the server's address, http://127.0.0.1:8900. [Optional device link to target-server](#optional-device-link-to-target-server) explains the rest.

None of this needs access from anyone. [https://targetworkflows.com](https://targetworkflows.com) is a server that is already deployed: whoever prefers to use it instead of running one can ask for access there. Access is asked for only to use that server.

## Install

Needs **Node >= 24** (see `.nvmrc`; the installer activates it through nvm/fnm
if the node in your PATH is older). Runs on Linux, macOS and Windows —
"Open conversation" launches the terminal each one actually has (an X11
emulator, Terminal.app, or Windows Terminal / `cmd start`).

```bash
npm run target:install
```

One command from the repo root: installs the hub's dependencies, installs and
**builds the web UI** (`hub/ui` → `hub/ui/dist`), clones
`agent-webhook-bridge` into `vendor/` (gitignored), installs its own, and —
when docker is available — **builds the default agent images** so
[`--sandbox docker`](#containing-the-agent---sandbox) works out of the box.
It's idempotent — re-run it any time. Set `AWB_DIR` to point at an existing
`agent-webhook-bridge` clone instead of vendoring a second copy.

**Docker is optional.** With no docker (or no daemon running) the installer
says so and carries on: everything except container workflows works, and the
UI simply doesn't offer the Docker sandbox. Install/start Docker and re-run
the installer to enable it. Images that already exist are left alone, so
re-running costs nothing; `TARGET_REBUILD_IMAGES=1` forces a rebuild after you
edit a Dockerfile or want a newer agent CLI baked in, and
`TARGET_SKIP_IMAGES=1` skips the builds altogether — the hub builds whatever a
docker workflow needs the first time it dispatches one anyway.

The UI is the only part of the repo with a build step, so `npm start` refuses
to boot until `hub/ui/dist` exists. Rebuild it on its own with:

```bash
npm run ui:build
```

### Desktop app (optional)

`npm start` + the browser is the normal way to run this. The repo also ships
Electron wrappers that package the hub, the broker and the UI into one
double-clickable app, for when you'd rather not keep a terminal open.

**These are not published anywhere — no releases, no downloads.** You build
your own, and you can only build for the machine you are on: a `.dmg` needs
macOS, the Windows installer needs Windows.

```bash
npm run target:install       # first — see below, this one is not optional
npm --prefix desktop/linux install
npm run desktop:build:linux
```

Swap `linux` for `mac` or `windows`. (`npm run desktop:install` does all three
at once, but that downloads Electron three times — install just the one you
need.) What comes out lands in `desktop/<platform>/dist`:

| Platform | Artifacts |
|---|---|
| Linux | `Target for Linux-<version>.AppImage`, `.deb` |
| macOS | `Target for Mac-<version>.dmg` |
| Windows | `Target for Windows Setup <version>.exe` (installer), `Target for Windows <version>.exe` (portable) |

**`npm run target:install` has to come first.** The packager copies `vendor/`
and `hub/node_modules/` into the app, and those are what that command creates —
build without it and you get an app that starts and then fails looking for the
broker. Building on the wrong OS fails quietly the same way: ask for a `.dmg`
from Linux and electron-builder hands you a `.zip` instead.

**The app inherits the GUI session's environment, not your shell's.**
Variables you `export` in a terminal profile do not reach an app started from
the menu or dock. That no longer matters for Copilot in Docker: the in-app
**Sign in with GitHub CLI** / **Paste a token** flow (see
[Containing the agent](#containing-the-agent---sandbox)) gets the token without launching the app
from a terminal.

**The app bundles a snapshot of `hub/`, taken when you build.** It does not
track the repo afterwards, so an app built before a change keeps running the
old hub until you rebuild it. If you are testing a change you just made, use
`npm start` — same hub, current code, no packaging step.

macOS builds are unsigned (`"identity": null`), so Gatekeeper will refuse the
first launch: right-click the app → **Open** to get the one-time override.

## Usage

```bash
npm start
```

One command brings up **both** processes — the `agent-webhook-bridge` broker
(`127.0.0.1:8890`) and the hub (`127.0.0.1:8893`) — waits until both ports
answer, then opens the UI in your default browser. It stays in the foreground
holding both; press **Ctrl-C** to stop them together. If either is already
running it's reused rather than started twice.

The first browser visit lands on the **landing page**; from there, a one-time
**setup** creates this machine's single account (one password — plus a
**recovery token**, shown exactly once, that is the only way to reset a
forgotten password). After that, the UI is behind a sign-in and every `/api`
route answers `401 login_required` without the session cookie. See
[`docs/authentication.md`](docs/authentication.md) for the full story,
including the wipe-and-reinstall procedure for a lost password **and** token.

The admin token lives in `~/.target/config.json`. The hub log does not print
it (it is also the bundled Target Management pack's tool token), and `npm start`
does not print it either — the `Ready.` block names that config file. It keeps
working as a Bearer credential for scripts and automation, and the CLI talks
to the database directly.

```bash
node hub/cli.ts create "release-notes" [--workdir <dir>] [--permission-mode acceptEdits] [--runner <claude|free-code|cursor|copilot|codex>] [--sandbox docker] [--image <name>]
node hub/cli.ts set-context <workflowId> "<text>"   # set (or clear with "") the conversation context, on an existing workflow
node hub/cli.ts add-step <workflowId> "Read the CHANGELOG and put together a summary"
node hub/cli.ts add-step <workflowId> "Publish the summary to docs/release-notes.md"
node hub/cli.ts run <workflowId>       # start / continue
node hub/cli.ts pause <workflowId>
node hub/cli.ts resume <workflowId>
node hub/cli.ts restart <workflowId>   # resets every step and starts from scratch
node hub/cli.ts list
node hub/cli.ts show <workflowId>                    # also prints each step's id
node hub/cli.ts set-status <workflowId> completed    # set a status by hand (see below)
node hub/cli.ts set-step-status <workflowId> <stepId> done
```

Or from the UI at `http://127.0.0.1:8893`: create a workflow, add steps with
`Add step`, tick the steps to run, watch the progress bar, Start/Stop, and edit
a pending step before starting it over.

### The web UI

A React + Vite single-page app in `hub/ui`, served by the hub as static files
from `hub/ui/dist`. The hub itself stays dependency-free at runtime — it only
reads the built output.

| Path | What it is |
|---|---|
| `hub/ui/src` | Application source (components, views, API client) |
| `hub/ui/dist` | Build output the hub serves (gitignored) |
| `hub/ui/legacy-index.html` | The previous single-file UI, kept for reference |

Working on it:

```bash
npm run ui:dev     # Vite dev server on :5173, proxying /api to the hub
npm run ui:build   # production build into hub/ui/dist
npm run typecheck  # type-checks the hub and the UI
npm test           # hub test suite (node:test)
npm run test:sync  # remote-sync agent tests only
```

### UI catalog visibility (`/api/settings/ui`)

Operators can hide **TCP** and **RCI** (resource sets) in the UI: header catalog
tabs, workflow attach panels, and template attach sections. The hub API and MCP
are unchanged. When you write a curl template, each placeholder is filled once
and encoded for its position, and the request origin stays the one in the
template. A step credential authorises tool calls only while that step is
queued or running. Local `target://git-clone` and `target://git-push` stay
inside the workflow directory, do not run repository hooks or config, and do
not store the GitHub token in the clone. See [`docs/tcp-tools.md`](docs/tcp-tools.md).
Preferences live in the hub database (same `settings` table as notifications and
shortcuts).

| Method | Path | Auth | Body / response |
|--------|------|------|-----------------|
| `GET` | `/api/settings/ui` | session or admin Bearer | `{ "settings": { "showTcpCatalog": false, "showRciCatalog": false, "updatedAt": null \| ISO } }` |
| `PUT` | `/api/settings/ui` | admin Bearer | `{ "showTcpCatalog": boolean, "showRciCatalog": boolean }` → saved settings |

Both flags default to **`false`** (catalogs hidden) until the operator turns them
on in Settings. Saved preferences override that default. Hiding a catalog does
not remove stored selections on workflows or templates — it only hides the UI.

### The Workflows view: the rail and All workflows

The Workflows tab shows a **rail** of cards across the top and the selected
workflow underneath; **All workflows** opens every workflow on a page of its
own. Both group the workflows the same way (`hub/ui/src/lib/workflowGroups.ts`;
UI only, nothing is stored):

- **Target.** A workflow in a Target's milestone, or its planner, belongs to
  that Target, whatever its name says. Inside, the workflows go by milestone
  and then by their place in it.
- **Program.** Several workflows made together, read from their names:
  `<label> i/n · module (detail)`, for example
  `Docs revamp 2/3 · ui (adds the page)`. Workflows with the same label (case
  and repeated spaces ignored) and the same n form one program, numbered by i.
  A program needs at least two of them, archived ones included, so a lone
  `Docs revamp 2/5` is single. The link lives only in the names: **renaming a
  workflow can take it out of its program**.
- **Single.** Everything else, `1/1` included (and names such as
  `Fix 24/7 support`).

Inside a group a card shows its number, the module as its title and the detail
as a second line, without the Target line; the full name is its tooltip.

**The rail.** With no search and no filter it keeps to what needs you: Target
milestones and programs with open work (with all their workflows), single
workflows with open work, the planner while it is open, what finished in the
last 24 hours (for a milestone or a program, its last workflow), and the
workflow you have open. Open means any status but completed, so failed and
draft count. The cards sit in sections under a line with the kind and the
name (`Target · <name> · M2`, `Program · <name>`, `Single`), the most urgent
first; the rest is behind the last tile, **N more in All workflows**. A search
or a filter looks through everything and shows every match, still by group.
The heading counts every workflow on its side of the archive.

**All workflows** has a **Grouped / Flat** switch in its header. The browser
remembers the choice (`localStorage` key `targetWorkflowsView`); Grouped is the
default.

- **Grouped.** **Open**: a panel per Target or program with open work, with how
  many workflows are in each status, a track (one segment per milestone, or per
  workflow), `x of y milestones` or `k of n workflows`, how many are archived
  and, for a Target, the planner's status. A Target panel lists the milestones
  still going, then `Next: M<n> title`, the planner as a card, and its finished
  milestones folded. **Open single workflows** follow as cards, then
  **Finished**: one line per group or single workflow, latest first (10, then
  **Show 20 more**); a group unfolds in place. A row of chips picks
  **Everything**, **Targets**, **Programs** or **Single workflows**. The search
  and the filters keep a group whole: it shows when one of its workflows
  matches, and the others are dimmed. With **Show: Archived** everything is
  under Finished. The milestones come from `GET /api/targets` (at most every
  10 s, only while the page is Grouped and visible) and `GET /api/targets/:id`
  (an unfolded Target with planned milestones); without them the panels are
  built from the workflows alone.
- **Flat.** The page as it was: every card with its Target line, the most
  urgent first, 12 per page.

### Archiving workflows

Archiving is a flag (`archivedAt`), not a status: only a **completed** or
**failed** workflow can be archived, and it keeps that status. Running,
waiting, paused and draft workflows are never archived.

- **Automatic.** The daemon's 60s sweep archives completed/failed workflows
  whose last activity — the later of `updated_at` and the steps' latest
  `finished_at` — is older than `archive_after_days` (default 30, `0` turns it
  off; Settings → Auto-archive, or `/api/settings/archive`).
- **Manual.** Archive / Unarchive in the workflow detail, the routes below, or
  the MCP tools. Unarchiving bumps `updated_at`, so the sweep doesn't
  immediately re-archive it.
- **Listing.** `GET /api/workflows` hides archived workflows by default
  (`?archived=exclude`); `?archived=include` returns everything and
  `?archived=only` just the archive (anything else is a 400). The UI rail and
  All workflows page have an **Archived** filter; in the Grouped view it puts
  everything under Finished.
- **Refusals.** An archived workflow answers 409 `{"error":"archived"}` to
  start/resume/restart/step run until unarchived (enforced in the engine, so
  sync commands and MCP get the same refusal).

| Method | Path | Auth | Body / response |
|--------|------|------|-----------------|
| `POST` | `/api/workflows/:id/archive` | admin Bearer (`client.workflows.manage`) | → `{ "workflow" }` with `archivedAt`; 409 `not_archivable` unless completed/failed; 404 `unknown_workflow` |
| `POST` | `/api/workflows/:id/unarchive` | admin Bearer (`client.workflows.manage`) | → `{ "workflow" }` with `archivedAt: null` |
| `GET` | `/api/settings/archive` | session or admin Bearer | `{ "settings": { "archive_after_days": 30, "updatedAt": null \| ISO } }` |
| `PUT` | `/api/settings/archive` | admin Bearer | `{ "archive_after_days": 7 }` → saved settings; 400 unless a non-negative integer |

MCP: `archive_workflow`, `unarchive_workflow`, and `list_workflows { archived }`.

Archiving or unarchiving a remote-origin workflow (by hand or by the sweep)
queues a `workflow.archived` / `workflow.unarchived` sync event with the
workflow's `remote_id` and payload `{ "archived_at": ISO | null }` — only
when the linked server advertises that event type (see Remote sync below).
Local workflows never emit it.

### Scheduled workflows

A workflow can be scheduled to run on its own — **once** (a date and time),
**daily** (a time) or **weekly** (days of the week and a time) — in an explicit
IANA timezone. Recurrence is computed with `Intl` only (no date library). On a
daylight-saving change a time that doesn't exist runs at the moment the clocks
change (02:30 → 03:00), and a time that happens twice runs once, at its first
occurrence.

- **Series and instances.** A schedule is a **series**, and every execution is
  a workflow of its own (an **instance**). A series always has exactly one
  **armed** instance: the next execution, waiting for its `nextRunAt`. Each run
  shows up as a separate workflow with its own results, named
  `<series name> · YYYY-MM-DD HH:mm` in the schedule's timezone. Names never
  chain; the series' first instance keeps the name you gave it.
- **The armed instance.** It can't be run by hand: start, resume, restart and a
  step's ▶ run answer 409 `{"error":"scheduled_armed"}` on every entry point
  (HTTP, sync commands, MCP). It **is** editable — steps, context, TCP/RCI —
  and edits carry into every later run, because the next instance is cloned
  from it. It is never archived. Deleting it ends the series; past runs stay.
- **Firing.** The daemon ticks every 30s and once at boot, with the same logic
  both times, so a laptop waking from suspend behaves like a fresh boot. A due
  run is claimed atomically (armed → fired), so two processes on one DB never
  fire it twice. For a recurring series the **next instance is cloned first**,
  so a run that fails or hangs never ends the series. The run then starts with
  every task step selected, using restart semantics if its steps already ran
  (an existing completed workflow turned into a schedule).
- **Previous run.** With `includePrevious` (on by default) each run is told
  which instance ran before it, how that ended, and where its step results are
  on disk (`~/.target/steps/<agent>/`). This goes through the context step,
  never into the conversation context, so it doesn't pile up across runs. In a
  docker sandbox that folder is mounted into the container. awb has no
  read-only mount option, so the hub makes the folder and its files
  non-writable instead: a write from inside the container fails with EACCES.
- **Missed runs.** A run may fire up to 10 minutes late. Later than that it is
  **missed** and never runs late:
  - A recurring series moves on to its next future occurrence without creating
    any workflow, and records a notice such as "3 runs missed (…) because the
    hub was offline; next: …".
  - A **once** schedule becomes `missed` and offers **Run now** (the only
    manual run of a scheduled instance), **Reschedule** or **Dismiss**.
  - If the hub comes back within 10 minutes of the latest occurrence, that one
    still runs and only the earlier ones count as missed.
- **Overlap.** If the previous run of the series is still running, waiting or
  paused when the next one is due, the due run is **skipped** with a notice
  (reason `busy`) and the series re-armed at the following occurrence.
- **Permissions.** On a linked hub a run fires only if the device owner holds
  `client.workflows.execute`.
  - After a boot the hub waits up to 5 minutes for the first live heartbeat.
  - Without a live heartbeat it falls back to the last known owner snapshot if
    that is less than 7 days old.
  - Otherwise the run is skipped with a notice (reason `stale`, or `forbidden`
    when the permission is missing).
  - An unlinked hub always fires.
- **Broken series.** If the next instance can't be created, the current run
  still starts, the series is marked `broken`, and a critical notice is
  recorded.
- **Notices** (missed, skipped, broken, failed) are stored in the database and
  stay until acknowledged. Each one is also sent as a Slack DM through the
  existing notification settings (the same opt-in and destination as the
  "workflow finished" message). A scheduled run that ends `failed` is recorded
  as a `failed` notice and sent within one scheduler tick, once per failure. A
  failed workflow that isn't a scheduled run still sends nothing; only
  completions notify.
- **Restrictions.** Only a draft, completed or failed workflow can be
  scheduled. A workflow that continues an adopted conversation can't be
  scheduled, since every run is a clone and a clone can't continue someone
  else's thread. A series created from the server is managed there only
  (`managedBy: "server"`), and local schedule edits answer 409 `server_managed`.

| Method | Path | Auth | Body / response |
|--------|------|------|-----------------|
| `GET` | `/api/workflows/:id/schedule` | — | `{ "schedule": {…} \| null, "nextRunAt", "instances": [{ id, name, status, scheduleState, scheduledFor }] }` |
| `PUT` | `/api/workflows/:id/schedule` | admin Bearer (`client.workflows.execute` **and** `client.workflows.manage`) | `{ "spec", "timezone", "includePrevious"? }` → `{ "workflow" }`; 400 `invalid_schedule` with `fields: [{ field, message }]`; 409 `server_managed` |
| `DELETE` | `/api/workflows/:id/schedule` | same | cancels: the armed instance becomes a normal workflow (`state: "cancelled"`); 409 `server_managed` |
| `POST` | `/api/workflows/:id/schedule/run-now` | same | runs a **missed once**; 409 `not_missed` otherwise |
| `POST` | `/api/workflows/:id/schedule/reschedule` | same | `{ "spec", "timezone", "includePrevious"? }` re-arms a missed once; 409 `not_missed` / `server_managed` |
| `POST` | `/api/workflows/:id/schedule/dismiss` | same | releases a missed once as a normal workflow; 409 `not_missed` |
| `GET` | `/api/schedule-notices` | — | `{ "notices": [{ id, workflowId, seriesId, kind, reason, detail, createdAt, acknowledgedAt }] }`; `?unacknowledged=1`, `?seriesId=` |
| `POST` | `/api/schedule-notices/:id/ack` | admin Bearer | → `{ "notice" }`; 404 `unknown_notice` |
| `POST` | `/api/schedule/preview` | admin Bearer | `{ "spec", "timezone" }` → `{ "timezone", "occurrences": [{ at: ISO, local: "YYYY-MM-DD HH:mm" }] }` (the next 3) |

`spec` is `{ "kind": "once", "at": "YYYY-MM-DDTHH:mm" }`,
`{ "kind": "daily", "time": "HH:mm" }` or
`{ "kind": "weekly", "days": [1, 3, 5], "time": "HH:mm" }` (0 = Sunday). The
workflow DTO carries `schedule` (series id and name, spec, timezone,
`includePrevious`, `state` — `armed | fired | missed | cancelled | broken` —
`scheduledFor`, `managedBy`) and a top-level `nextRunAt`, which is set only
while the instance is armed. MCP: `get_schedule`, `set_schedule`,
`cancel_schedule`, `preview_schedule`, `list_schedule_notices`,
`acknowledge_schedule_notice`.

#### Scheduling from the UI

- **Schedule / Edit schedule** in a workflow's header opens the schedule dialog.
  It covers once (date + time), daily (time) or weekly (weekday chips + time),
  and a searchable timezone list that defaults to the browser's zone. It also
  has the **Include a reference to the previous run** toggle (on by default)
  and a live preview of the next 3 runs, computed by the hub
  (`/api/schedule/preview`), so DST rules are the scheduler's own.
  - It warns when a step has manual review, since a scheduled run stops there
    until someone presses Continue.
  - The same dialog changes the schedule or cancels it (**Cancel schedule**).
  - A server-managed series opens read-only.
  - A workflow on an adopted conversation can't be scheduled, and the button
    says why.
- **Badges.** Cards and the detail header show `Scheduled · next in 14h` on the
  armed instance (absolute time and zone in the tooltip), and
  `Run of <series> · <occurrence>` on a past run. A missed run or a broken
  series gets an orange warning badge.
- **Run gate.** On the armed instance Start and a step's Retry are disabled with
  "Scheduled — runs automatically". Editing stays possible.
- **Filters.** The rail and the All workflows page have
  **All / Scheduled / Scheduled runs**. **Scheduled** shows each series once,
  by its armed instance; **Scheduled runs** shows past runs. The filter
  combines with Archived, status and search.
- **Series panel.** The detail pane lists every instance of the series, newest
  first, marking the next run and the one that's open. Each row shows its
  status and links to that instance, archived runs included.
- **Notices banner.** A banner under the header lists every unacknowledged
  notice with **Acknowledge**. For a **missed once** the banner and the
  workflow's detail pane both offer **Run now**, **Reschedule** (the schedule
  dialog, saved through `/schedule/reschedule`) and **Dismiss**. Scheduling and
  these three actions need `client.workflows.execute` **and**
  `client.workflows.manage`.

![The schedule dialog: daily at 09:00 in Europe/Madrid, with the next three runs previewed](web-docs/ui-schedule-modal.png)

![A scheduled workflow: the "Scheduled · next in 14h" badge on its card and header, with Start disabled](web-docs/ui-scheduled-card.png)

![The Scheduled filter, leaving one card per series](web-docs/ui-scheduled-filter.png)

![The notices banner for a missed once, with Run now, Reschedule, Dismiss and Acknowledge](web-docs/ui-schedule-notice.png)

#### Remote series (scheduled from the server)

A linked target-server can schedule a remote workflow. The series is then
**managed by the server only** (`managedBy: "server"`): the hub shows it
read-only and answers 409 `server_managed` to local schedule edits, while the
scheduler fires it exactly like a local series.

- **Commands address the series, not a workflow.**
  - `workflow.set_schedule { series_id, spec, timezone, include_previous? }`:
    - For a series the hub doesn't know yet, the command's `remote_id` names
      the workflow that becomes its first armed instance, under the
      server's `series_id`.
    - Otherwise the command applies to the series' **current** armed instance,
      or to its missed once or broken instance, and `remote_id` is ignored.
      A command that races a fire still lands on the next run.
    - An invalid spec or timezone acks `failed` with the field errors.
  - `workflow.cancel_schedule { series_id }`: cancels the current armed
    instance. It is a no-op when nothing is live.
  - Both refuse a series the hub manages itself.
  - `step.add|edit|remove|move|run` aimed at an instance that has already
    fired ack `failed` with `instance_already_fired`. `step.abort` and
    `step.continue` still work on a running past run.
- **Later instances are remote too.**
  - When a server series fires, the clone gets a **hub-generated** `remote_id`
    (a UUID), the same `series_id` and `managed_by='server'`.
  - Its sync step map reuses the previous instance's `step_key`s, matched by
    position. A step added on the hub gets a fresh key.
- **Announcement (`schedule.instance_created`).**
  - Every sync tick announces each such instance whose `announced_at` is
    NULL. The event id is always `instance-created:<remote_id>`.
  - The payload is `series_id`, `previous_remote_id`, `name`,
    `scheduled_for`, `schedule {spec, timezone, include_previous}`, `agent`,
    `sandbox`, `conversation_context`, `steps [{step_key, description,
    acceptance_criteria, manual_review, use_subagent, max_retries,
    retry_interval_seconds}]`, `tcp_selections` and `resource_selections`.
  - `announced_at` is set only when the server returns the id in `accepted`
    or `duplicates`. A restart or a lost push simply re-announces, and the
    server answers `duplicate`.
  - An id in `rejected` breaks the series, with a critical `broken` notice
    and a Slack message carrying the server's reason.
  - The first instance, created by the server, is never announced back.
- **Other events.**
  - `workflow.schedule_changed { series_id, state, next_run_at }` is derived
    each tick from the series' current instance. It covers set, updated,
    cancelled, re-armed and broken. The first tick after a restart re-sends
    the current state.
  - `schedule.run_missed { series_id, occurrences }` and
    `schedule.run_skipped { series_id, reason, occurrence }` follow the
    scheduler's notices.
- All four event types are sent only when the server advertises them (see
  Remote sync below).

`ui:dev` gives hot reload while proxying API calls to a hub started separately
with `npm start`. Point it at a hub on another port with `TARGET_HUB_ORIGIN`.

Notes on behaviour worth knowing:

- **Admin token.** Stored in `localStorage` under `targetAdminToken` and sent as
  `Authorization: Bearer <token>`. Set it from the button in the header; the app
  warns while none is stored, since every mutating action would 401.
- **Step selection.** Start/Resume/Start-over dispatch exactly the ticked steps.
  Nothing ticked runs nothing, so the button is disabled rather than a silent
  no-op. A step unticks itself the moment it finishes **Done**, so the boxes keep
  meaning "what the next run should do"; a step that **failed** stays ticked,
  since that's the one to pick up. Tick a finished step again to re-run it.
  The boxes are synced to the hub on every toggle, not only at Start — so a step
  unticked mid-run really is skipped when the in-flight step finishes, and a
  pending one ticked mid-run really is picked up. For the same reason a step
  added while the workflow is running (or waiting at a review gate) lands
  **unticked**: nobody selected it, so it won't run until you tick it. The one
  exception is the correction step added from a step held at its review gate —
  it lands ticked, because the whole point is that Continue runs it next. And
  when the ticked steps have all finished while unticked pending steps remain,
  the run is over: the workflow settles back to **draft** (or **failed** if a
  step failed) instead of sitting **running** with nothing in flight — so you
  can tick the remaining steps and Start again.
- **One Start button.** It maps to the action that fits the status — `start`
  when draft, `resume` when paused, `restart` when completed or failed.
- **Clone.** Beside the run controls: copies the open workflow into a new one
  with **all of its steps** in the same order (criteria, review gates, subagent
  toggles and retry budgets included), its conversation context, its pinned
  images and the runtime its agent runs under — under an **agent and hook of its
  own**. Nothing a run produced is copied: the clone is a `draft` with every step
  `pending`, no session and no results. The original is left untouched, and the
  UI opens the copy.

  Clicking it opens the **new-workflow form**, seeded from the workflow being
  copied — proposed name `Clone - <name>`, and its directory, agent runtime,
  sandbox and permissions — so all of that can be changed before the copy is
  created rather than fixed up afterwards. Clearing a field means "the default"
  (its own sandbox, read-only permissions), not "keep the original's". The two
  fields the clone already answers are dropped from that form: the copy's
  context and steps come from the original, so there is nothing for the
  conversation picker or the template picker to decide.

  Over the API this is `POST /api/workflows/:id/clone`, whose body is optional
  and takes the same runtime fields as `POST /api/workflows` (`name`, `workdir`,
  `runner`, `sandbox`, `image`, `permissionMode`). A field left out of the body
  is inherited from the source; sent empty it means the default. No body at all
  clones as-is, as `Clone - <name>`.
- **Change.** Next to the workflow's name: opens a dialog to edit it, with
  **Cancel** (discards) and **Save** (`PATCH /api/workflows/:id/name`). Only the
  label changes — the agent name, the hook URL and the `.md` status file keep the
  slug they were created with, so renaming is safe even mid-run.
- **Set status…** A picker beside the run controls, and one per step, that sets
  a status by hand when the engine got it wrong. It runs nothing; see
  "Correcting a status by hand" below. Statuses set this way carry a pencil on
  their badge.
- **Reordering steps (↑ ↓).** Two arrows beside each step's number swap it with
  the step above or below, so a step is no longer stuck where it was created.
  One press is one place, and the other arrow undoes it. Only **pending** steps
  move, and only past other pending ones — a step that has run owns its position
  (its result was written to `<NN>-<slug>.md` under that index),
  so its arrows are greyed with a tooltip saying why rather than hidden. The
  conversation-context step has none: it is pinned before everything and isn't
  part of the ordering. Over the API this is
  `POST /api/workflows/:id/steps/:stepId/move` with `{"direction": "up"|"down"}`.
- **List / Canvas.** A toggle above the steps switches between the **list** and
  the **canvas** — the same steps drawn as a graph: a card each, arrows for what
  runs after what, and a **circle** on every step that has acceptance criteria,
  which is the step's judge. The circle spins while the judge is deciding (the
  card reads `judging` rather than `running`), settles green when the step
  passed and red when it didn't, and carries the retry count. A step with a
  retry budget also gets a **dashed loop back into itself** — the one arrow on
  the canvas that doesn't mean "and then" — because a reject re-runs the step
  rather than moving on. A step with no budget has no loop: there, a reject
  fails it outright.

  It is **read-only, by design**: there is no dragging, no connecting, no
  per-node menu. Everything about a workflow is still edited in the list, so
  there is one place to change it and one place to see its shape. Clicking any
  card or circle switches back to the list and scrolls to that step.

  While a workflow **runs**, the canvas is where the run is visible: it repaints
  on the same 2s poll, the in-flight card and the arrow feeding it animate, and
  the viewport follows the run — a running step first, then one held for review,
  then the next step that hasn't run — so a long workflow doesn't leave you
  scrolled to something that finished ten minutes ago. Cards carry the same
  status colours as the badges in the list, plus the flags that change how a
  step runs (`selected`, `manual review`, `inline`).
- **A held step's four actions.** A step `waiting` for a manual review offers
  Continue, Abort, Open conversation and Add step — approve, refuse, ask, or
  insert a correction that runs next. See "A step waiting for your review".
- **Live updates.** The hub has no streaming endpoint, so the UI polls every 2s.
  Polling pauses while the tab is hidden and resumes on focus.
- **Deep links.** The selected workflow is in the URL hash (`#/w/<id>`), so a
  reload or a shared link reopens it.

### Conversation context

A workflow runs as one continuous conversation on a shared Claude session
(every step after the first resumes the same session). A **conversation
context** is an optional preamble injected **before the first step** of a
fresh run, so every step inherits that background (audience, constraints,
definitions, a persona) without repeating it. It's injected once: later steps
resume the session, which already carries it in history, so it's never
re-injected automatically — **except after a compaction**, see below.
Restarting the workflow starts a new conversation and injects it again. Once
injected, the context is **locked** (the field becomes read-only and Save is
disabled) — to change it, restart the workflow first. You add it to an existing
workflow with `target set-context` (or the **Conversation context** block in the
detail panel).

### Standalone steps

A **standalone step** runs *outside* that one conversation: in a session of its
own, with its own agent, model, reasoning effort, permissions and sandbox where
you set them (anything left unset is the workflow's; its model and effort only
while it runs the workflow's agent). When it is done, its final answer is
handed to the next agent step, at the top of its prompt. The typical use is an
independent review: another model reviews the change without having seen how it
was made, and the next agent step fixes what it found.

It gets the workflow's conversation context and its own text, but **not the chat
history**, so write everything it needs in its description. It is the third kind
in the add-step form (**Standalone**), and `kind: "standalone"` in the API and
the MCP. A step that asks for more privileges than its workflow has needs the
operator's explicit agreement (`acceptBypassRisk`). Full description:
[`docs/standalone-steps.md`](docs/standalone-steps.md).

### Creating a workflow from a conversation

You can also start a workflow **from a conversation you're already having**. In
the new-workflow form, the **Agent runtime** selector filters the list under it
to that harness's sessions (`~/.claude/projects/…` for Claude Code,
`~/.free-code/…` and awb's own session tree for free-code,
`~/.copilot/session-state/<uuid>/` for Copilot); pick one and it
becomes the new workflow's conversation context, delivered by the context step
before the first real step. **Open in terminal** reopens the selected
conversation in a terminal window here, so you can confirm by eye that it's the
one you meant, and "Show what will be imported" renders the condensed transcript
first. The transcript is condensed, not copied — tool calls, tool results and
internal reasoning are dropped and the result is fitted to a budget, with the
header saying so. See `docs/createFromConversation.md`.

### When the conversation is compacted

A conversation that reaches the model's context limit is **compacted** by the
harness: its earlier turns are dropped and replaced by a summary. The session id
survives, so nothing looks broken — but the agent stops being able to see the
steps before it, and the conversation context injected at the top is gone with
them.

The hub detects the boundary in the harnesses' transcripts (Claude Code's
`compact_boundary` system record, free-code's `type: "compaction"` record,
which carries no token metadata at all, and Copilot's successful
`session.compaction_complete` event in its `events.jsonl`), records it on the workflow, and
re-states the conversation context on the next step — no restart, no progress
discarded. It shows up in the log, in the progress `.md` and in the
**Conversation** panel.

Independently of that, every completed step's **full** result is written to
`~/.target/steps/<agent-name>/<NN>-<slug>.md`, and every step prompt names that
directory, so the agent can read what step 3 actually produced instead of trying
to remember it. The files live under the hub's own `TARGET_HOME`, never inside
the workflow's workdir — the hub does not leave scratch directories in a project
it was pointed at — and a `sandbox: docker` workflow bind-mounts that one
directory into its container at the same absolute path, so the path in the
prompt is the path the agent opens either way. (The `~/.target/<name>-<id>.md`
progress file stays the operator-facing view, results still truncated to 500
chars.)

The Conversation panel's context meter reads each harness's own records — the
Claude Code and free-code transcripts, for Cursor the awb run logs plus its
agent-transcript, and for Copilot the `session.shutdown` event in
`~/.copilot/session-state/<id>/events.jsonl` — and measures them against the window of the model the
session actually ran on, not an assumed one. Cursor only reports usage summed
over every API call of a run, so its reading is an estimate and the meter marks
it `≈`. Copilot reports its current occupancy exactly (`currentTokens`), measured
against the model's `max_prompt_tokens`, so its reading is never marked `≈`.
Override a model's window with `modelContextWindows` (and the default
with `fallbackContextWindowTokens`) in `~/.target/config.json`. Full write-up,
including the model table and when the hub's number can differ from the agent's
own `/context` bar: [`docs/context-meter.md`](docs/context-meter.md).

### Status and progress bar always agree

The workflow badge is derived from the current state of its steps, the same
data the progress bar shows, so they can't disagree: a run that ends with a
step still `failed` ends the workflow `failed` (never `completed` with a red
bar), and every workflow read self-heals settled workflows — one whose steps
are all finished but whose badge is stale (e.g. stuck `running` at 100%
because its remaining pending steps were deleted) is reconciled to
`completed`/`failed`/`draft` on the next `GET`. Workflows that still have
pending or running steps are never touched by this heal.

### Correcting a status by hand

Sometimes the engine's verdict is simply wrong: the agent did the work, but the
run ran out of tokens, or its result callback never arrived, so the step is
`failed` — and the whole workflow reads `failed` with it. The **Set status…**
picker (on the workflow header, and on each step) sets the status yourself, and
so do `target set-status` / `target set-step-status` and
`POST /api/workflows/:id/status` / `POST /api/workflows/:id/steps/:stepId/status`.

Only settled statuses can be set — `done`/`failed`/`pending` for a step,
`completed`/`failed`/`paused`/`draft` for a workflow. `running`, `queued` and
`waiting` belong to the engine and the manual-review gate, and a step (or
workflow) with a job actually in flight is refused: abort it first.

An override **records a verdict, it never runs anything** — a step corrected to
`done` is not re-run and does not advance the workflow. The workflow's badge
still follows from its steps, so fixing the last failed step clears the
workflow's `failed` on its own; and a workflow status you set by hand is left
alone by the read-path heal until the engine writes one itself (Start, Stop,
Resume, Start over, or the next step callback). Statuses set this way are marked
with a pencil on the badge, and called out in the `.md` status file. Full
semantics: [`docs/status-override.md`](docs/status-override.md).

### A step waiting for your review

A step flagged **Manual review** stops the workflow when its work is accepted:
it goes `waiting`, the workflow goes `waiting` with it, and nothing else runs
until you say so. Saying so used to mean one thing — Continue — which made a
result you did *not* approve of a dead end. The held step now carries the whole
decision, on its own action row:

- **Continue** approves it: the step goes `done` and the run carries on with the
  next step (`POST /api/workflows/:id/steps/:stepId/continue`).
- **Abort** refuses it: the step is recorded `failed` and the workflow stops
  there — no further step is dispatched. Its result and session are kept, so you
  can still read what was rejected, and a later ▶ re-run clears the failure the
  usual way (`POST /api/workflows/:id/steps/:stepId/abort`, the same route that
  unsticks a hung dispatch; the hub reads it from the step's status).
- **Open conversation** opens a terminal resuming *that step's* session, so you
  can ask the agent what it did before deciding. Deliberately not the workflow's
  newest session, which is what the header's button resumes and may by then be a
  different step's (`POST /api/workflows/:id/steps/:stepId/open-terminal`).
- **Add step** opens a dialog that inserts a new step **directly after** the held
  one, pushing the rest down — so the correction is what Continue dispatches
  next, instead of running last (`POST /api/workflows/:id/steps` with
  `afterStepId`).

### Failure recovery

A step with **Recover on failure** (`recoverOnFailure`) does not stop the
workflow when it fails for good — its judge rejects it, its pipeline fails, or
it times out, with no retries left. The workflow goes `recovering` and the hub
sends a **recovery agent**, running with the workflow's **Recovery model** and
**Recovery effort** (`recoveryModel`, `recoveryEffort`; same runner, sandbox,
workdir and permissions; the recovery effort is its own and never the
workflow's: left unset it is the CLI default), through a
second awb hook `<agentName>-recovery`. The agent fixes the **plan, never the
code**: it can rewrite the failed step and the pending ones, add, delete and
move pending steps, then reopen the step and relaunch the workflow in its own
conversation — or give up, which leaves the workflow `failed`. Each step gets at
most `maxRecoveries` recoveries (default 1). Infrastructure failures (hook down,
usage limit, untrusted pipeline, an unreadable verdict, an abort) never trigger
it. Every change leaves a "Recovery: before → after" note on the step, and a
notification goes out when it relaunches or gives up. The agent talks to the hub
through a token-scoped recovery API, valid only for that workflow while the
recovery runs. Full description: [`docs/failure-recovery.md`](docs/failure-recovery.md).

### The Target memory (Catalog → Memory)

The operator's standing rules for Target workflows live in the hub, in
`~/.target/memory/workflows.md`: which agent settings to use, which template or
pipeline fills each role, what to do when one is missing, lessons and
per-project notes, in six fixed sections. Install and hub boot create it from the
repo's seed (`memory/workflows.md`) when it is missing and never overwrite it.
Every agent reads it: the `build-workflow` and `create-workflow` skills call the
MCP tool `read_memory` before their first question, agent and standalone steps
get a one-line pointer to it in their prompt, and the Failure recovery agent
reads it first through a route scoped to its token. Only those two skills write
it (`update_memory`), after checking the new line against what is already
written and only with the operator's yes; the operator reads, edits and restores
it in **Catalog → Memory**. Every write is kept in its history (last 100), it is
capped at 24 KiB, and the hub refuses a write based on a stale version or one
that removes a fixed section. Full description: [`docs/memory.md`](docs/memory.md).

### Targets (the Targets tab)

A **Target** is a goal with ordered milestones; each milestone groups one or
more workflows and is done when they all complete. The **Targets** tab (right
after Workflows) lists them with their progress and opens one to edit its goal,
add, reorder or skip milestones, link workflows that are in no Target yet, and
read its releases and log. A milestone's status is derived from its workflows,
never stored. Each workflow shows its Target and milestone in its header and on
its card (in the rail and the Grouped page the card sits inside its Target's
section instead), and the Filters popover narrows the list by Target. A Target can name
a planner workflow; it is never in a milestone. The same operations are MCP
tools (`list_targets`, `create_target`, `add_milestone`,
`set_workflow_milestone`, …), and writes need `client.targets.manage` on a
linked hub. Full description: [`docs/targets.md`](docs/targets.md).

The detail's first action is **Start Target**: it launches the planner's ticked
steps, in the planner's own conversation, and makes the Target active. It is
disabled, with the reason on the page, while the planner is not ready (an
archived planner, a paused one, a failed step, nothing ticked, and so on), and it
needs both `client.targets.manage` and `client.workflows.execute`. A launch that
the broker refused leaves the planner as it was and shows the cause; one whose
answer never came shows that the broker may have the run, and the next press asks
the broker to cancel it before launching again. Activating a Target by hand never
starts its planner. The rule is in [`docs/targets.md`](docs/targets.md#start-target).

### Stuck steps

A step whose dispatch never calls back (a hung exec or judge) stays
`running` or `queued` and blocks the workflow: ▶ won't re-run an in-flight
step and Restart is disabled while the workflow is `running`. Use the
**Abort** button on the step (or
`POST /api/workflows/:id/steps/:stepId/abort`) to force-fail just that step —
its session is preserved, so "Open conversation" still works, and the spawned
agent process is killed on the broker (SIGTERM/SIGKILL), freeing the workdir
lock so other workflows on the same repo can proceed — then ▶ re-run it.
(Otherwise you wait for the stale-step timeout, or pause + restart the whole
workflow.)

### Queued steps and a fair timeout clock

Runs are serialized per `workdir` with a file lock (`flock`), so a second step
on the same repo waits behind the first. A dispatched step is `queued` until
the broker fires its `started` callback (the instant the lock is acquired and
the run actually begins) — only then does it flip to `running` and its idle
clock start. So a step queued behind a long run isn't timed out while still
waiting its turn. The lock is held by the spawned process
itself, so it survives a broker restart (an orphaned child keeps holding it; a
new broker's run for that workdir blocks until the orphan exits). A separate
`queuedTimeoutMs` (default 6h) is the safety net for a dead broker that never
sends `started`.

### A step is timed out for going silent, not for taking long

A `running` step is no longer failed on a wall clock. The hub watches the
artifacts its harness writes (Claude Code transcripts — subagent transcripts
included — free-code session files, and awb's run log) and only declares a
timeout when **nothing has changed** for `stepIdleTimeoutMs` (default 10 min),
or when the step blows past the absolute ceiling `stepHardTimeoutMs` (default
6h) however busy it looks. A step that's genuinely working is left alone for
as long as it keeps working; a hung one is caught sooner than the old 20-minute
clock caught it.

Each step exposes an `activity` state (`running-active` / `running-idle` /
`stalled` / `timed-out-hard`), rendered in the UI next to the elapsed time as
"active 8s ago" / "no activity 6m", and the timeout error now says why:
`timeout (no progress for 12m; last signal: transcript at …)`. If no artifact
is found at all (remote hook, unknown harness) the watchdog degrades to the
old clock rather than blocking. The sweep runs on every workflow read and on a
60s interval in the daemon, so an unattended hub still frees a hung step's
workdir lock. See `docs/timeout-retries.md`.

### Timeouts consume the retry budget instead of failing outright

A step that times out (any clock) with retry budget left (`maxRetries`
minus retries already used) is **retried instead of failing the workflow**:
the timeout consumes one retry, the hung run is best-effort killed on the
broker (freeing the workdir lock), the step goes back to `pending` and is
re-dispatched on the same shared session with a note that the previous
attempt timed out — so the agent continues from partial progress. The step's
`retryIntervalSeconds` is honored before the re-run, exactly like a
judge-reject retry. Only when the budget is spent (or `maxRetries` is 0, the
default) does a timeout fail the step — and the workflow — for good.

### Agent permissions

By default a workflow's agent can answer but **cannot** write files or run
commands (the same conservative default as agentmesh phase 1). To let steps
actually write files in their dedicated sandbox
(`~/.target/sandboxes/<agent>/`), create the workflow with
`--permission-mode acceptEdits` (or pick it in the UI form).
`bypassPermissions` exists but requires explicit confirmation because it
enables unrestricted command execution.

### Choosing the runtime (`--runner`)

A workflow's agent spawns **Claude Code** by default. Create it with
`--runner free-code` (or pick **free-code** in the UI's Agent runtime
selector) to run every step on the free-code CLI instead:

```bash
node hub/cli.ts create "release-notes" --runner free-code --permission-mode acceptEdits
```

What changes and what doesn't:

- **Same engine.** Steps still run strictly in order on one shared session;
  judges, retries, conversation context and the progress `.md` all work the
  same. The hub writes `spawn:free-code` into the hook's `consumers`, and
  awb's free-code adapter does the rest.
- **Sessions are `.jsonl` paths.** free-code resumes by session-file path,
  not by uuid; awb keeps those files under
  `~/.agent-webhook-bridge/sessions/<agent>/` and reports the path as the
  `session_id`. "Open conversation" accounts for it: it opens a terminal
  running `free-code --session <path>` instead of `claude --resume <id>`.
- **Permissions map to `--tools`.** free-code has no `--permission-mode`;
  awb maps the hook's mode to a tool set (unset → read-only,
  `acceptEdits` → +write/edit, `bypassPermissions` → full incl. bash). Same
  opt-in risk model as claude.
- **Token usage still works.** The Conversation panel reads free-code's own
  transcript usage (`input`/`output`/`cacheRead`/`cacheWrite`) straight off
  the session file; there are no subagent transcripts to fold in.

The runner is the workflow's agent. It is chosen at creation and can be changed
later, on the workflow page or with `PATCH /api/workflows/:id/agent` (see
[Changing the agent](#changing-the-agent)). Only runners that are installed on
this machine **and** that the awb checkout the broker runs from has an adapter
for are offered (`GET /api/runners`); an outdated broker would otherwise store
the step's event and leave it hanging until its timeout.

#### `--runner codex`

Run `codex login` on the machine that executes the workflow. Target checks
`codex --version` and the bridge's `spawn:codex` adapter. For local development
with both repositories side by side, use `AWB_DIR="$(realpath ../agent-webhook-bridge)" npm start`.
For a persistent override, add `AWB_DIR=../agent-webhook-bridge` to the ignored
`.env.local` at the project root and restart both services. An exported AWB_DIR
takes precedence. The installer still uses `vendor/` by default.

```bash
node hub/cli.ts create "release-notes" --runner codex --permission-mode acceptEdits
```

The installer syncs the Target skills to `~/.agents/skills` and registers
the `target` stdio server with `codex mcp` if Codex CLI is installed.
For a later CLI installation, run `node hub/cli.ts sync-skills` and
`node hub/cli.ts sync-mcp`. Restart Codex to reload its tools. The MCP reads
the Hub token from the Target config at startup. Existing unmanaged entries
are preserved unless you request `--force`.

Agent steps resume the workflow thread. Standalone steps start separate
threads. The default, manual and plan modes use read-only access. The editing
modes use workspace-write. Only explicit bypassPermissions enables full access.
Docker runs use `target-agent-codex:latest` with the user's Codex home mounted
for login and session persistence. Use trusted workloads on that machine.

Usage is the last cumulative token snapshot in the session rollout. Cached
input and reasoning are already included in input and output respectively.
Window occupancy is estimated from the last request. See [QA](QA/codex/report.html).

#### `--runner copilot`

```bash
node hub/cli.ts create "release-notes" --runner copilot --permission-mode acceptEdits
```

- **Sessions are bare uuids.** The first step runs
  `copilot -p … --session-id=<uuid>` and every later step (and judge) runs
  `copilot -p … --resume=<id>`. "Open conversation" opens a terminal running
  `copilot --resume=<id>`. The session lives in
  `~/.copilot/session-state/<id>/`, and a resumed session keeps running in the
  directory it was **created** in, whatever directory the resume starts from.
- **Permissions map to tool flags**, passed on every call (they are not stored
  in the session). Copilot cannot ask in `-p`, so anything not approved is
  denied at once instead of hanging, and it still exits 0:

  | `--permission-mode` | Copilot flags | Effect |
  | --- | --- | --- |
  | unset, `manual`, `plan` | `--available-tools=view,grep,glob --deny-tool=write --deny-tool=shell` | read-only |
  | `acceptEdits` | `--allow-tool=write --deny-tool=shell` | edits yes, shell no |
  | `auto`, `dontAsk` | `--allow-all-tools` | all tools, paths limited to the workdir and `/tmp` |
  | `bypassPermissions` | `--allow-all` | everything: tools, any path, any URL |

- **Model.** Chosen per workflow (see [Choosing the model](#choosing-the-model));
  CLI default leaves it to the CLI (or its `COPILOT_MODEL` variable). Copilot's
  models can't be listed without spending requests, so add the ids your account
  has under Settings > Agent models. The model that ran is read back from the
  session.
- **Token usage** is read from `session.shutdown` in the session's
  `events.jsonl`. Copilot's `inputTokens` already **includes** the cache
  buckets, so the hub subtracts them before showing them separately instead of
  adding them a second time. Occupancy is exact (`currentTokens`). See
  [`docs/runners.md`](docs/runners.md) and
  [`docs/context-meter.md`](docs/context-meter.md).

### Changing the agent

A workflow's agent (`claude`, `codex`, `cursor`, `copilot` or `free-code`) can change in the middle of its work, for the whole workflow, for the retry of one failed step, and for its Failure recovery. The **Agent** control on the workflow page, `PATCH /api/workflows/:id/agent` (`{ runner, model, effort, recoveryModel, recoveryEffort }`, only `runner` required) and the MCP tool `set_workflow_agent` do it. The agent, its model and its effort change together, in one request, or not at all. It needs `client.workflows.manage`.

- **When it applies.** At rest (a draft, a manual review, a paused, failed or completed workflow, a quota wait, a paused Target) the change applies at once (`applied: true`). While work is in flight (a step running or queued, its judge, a retry waiting for its interval, a pipeline or a command step's agent, a Failure recovery) the change is stored (`applied: false`, `agentChange`): the page says "Changes to <agent> at the next step" and offers Cancel (`DELETE /api/workflows/:id/agent`, `409 no_agent_change` when none is pending). The step in flight ends with the old agent, judge and retries included; the next one starts with the new agent. A second change replaces the pending one, and the pending change survives a hub restart.
- **The current agent is refused** (`400`): its model and effort have their own controls. The values are checked as on create (an agent that is not installed, a model that is not enabled for it, a level it does not have, a sandbox or permission mode it cannot run with, copilot in docker without its token), each with the create route's message, and a refused change changes nothing.
- **What stays.** The name, the folder, the permission mode, the sandbox and the docker mounts. In docker the default image and the token variable become those of the new agent; a custom image stays.
- **A new conversation.** The new agent never resumes the earlier agent's conversation. Going back to an agent that already worked (claude, codex, claude) starts another new conversation. A restart after a change starts from zero on the current agent, with the context and no handoff. A clone and a scheduled run take the current agent, never a change that is still pending.
- **The handoff.** When the workflow has finished steps, the first prompt of the new conversation carries the workflow's context, a note that another agent worked here before (its conversation cannot be seen, its changes are in the folder, so the real state must be checked), an index of the finished steps (number, title, status, agent, path of the result), the results of the last three finished steps (16 KiB together, newest first, redacted, a cut one says where the whole file is), the path of the results folder, and the step's own prompt. It is sent once, and again only when the broker did not accept the run that carried it. A standalone step, a judge and a recovery never carry it.
- **The limits.** The new agent sees the results and the files, not the earlier conversation: its reasoning and the tool history of the old one are gone. Each step records which agent ran it (`ranWith`, shown on the step when more than one agent worked), and its conversation, tokens and compaction are read with that agent.

**Retrying a failed step with another agent.** The failed step's **Retry with another agent** control (or `POST /api/workflows/:id/steps/:stepId/retry-agent`, or `retry_step_with_agent`) runs it again with an agent the operator chooses each time: **Only this step** (a standalone run on that agent, the workflow keeps its agent and conversation) or **From here on** (the workflow changes to that agent, and the step and those after it run on it). Details in [`docs/standalone-steps.md`](docs/standalone-steps.md#retrying-a-failed-step-with-another-agent) and [`docs/runners.md`](docs/runners.md#changing-the-agent).

The Failure recovery has its own agent (`recoveryRunner`, null = the workflow's); see [`docs/failure-recovery.md`](docs/failure-recovery.md#the-recovery-agent).

### Choosing the model

Settings > **Agent models** lists, for each installed agent, the models a
workflow may use: the hub's built-in ids, the ones the CLI keeps on this machine
(Cursor's `cli-config.json`, free-code's `models.json`, Claude's aliases) and
any ids you add yourself (needed for Copilot). It is an allowlist only; it does
not pick a workflow's model, and until you save it every known id is enabled.

Each workflow then holds one model, or **CLI default** (the CLI decides and
nothing is written on the hook). Pick it under *Agent runtime* on the New
workflow / Clone form, with `--model`, or via MCP:

```bash
node hub/cli.ts create "release-notes" --runner cursor --model composer-2.5
```

The id is stored as `model` on the workflow's hook and passed to the CLI as
`--model <id>` by awb's spawn adapters. A model that isn't enabled for the
agent is refused with a 400. You can change it later without cloning (the
**Model** control on the workflow page, or `PATCH /api/workflows/:id/model`;
`""` clears it): it applies from the next spawn, can't change while a step is
running, and warns if the workflow already has a session because some CLIs keep
the original model on resume. Disabling an id in Settings never strips it from a
workflow that already uses it. See [`docs/runners.md`](docs/runners.md#choosing-the-model).

### Choosing the reasoning effort

Beside every model picker there is an **Effort** picker: how much the agent
reasons. The workflow (and so a Target's planner), its Failure recovery and each
standalone step can have one. The levels come from the agent (`efforts` of
`GET /api/runners`):

| Agent | Levels |
|---|---|
| Claude Code, OpenAI Codex | `low`, `medium`, `high`, `xhigh`, `max` |
| GitHub Copilot | `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| Cursor Agent, free-code | none: the effort goes inside the model id (Cursor: `claude-opus-4-8[effort=high]`), added as a custom model |

**CLI default** sends no effort: the agent runs with whatever the CLI on that
machine is configured with, so changing it there changes every workflow without
an effort of its own. Pick it on the New workflow / Clone form, on the workflow
page (Effort, Recovery effort), in the step forms, with `--effort` on
`target create`, or via MCP (`effort` / `recoveryEffort` on `create_workflow`,
`set_workflow_effort`, `set_recovery_effort`, `standaloneEffort` on steps):

```bash
node hub/cli.ts create "release-notes" --runner claude --model sonnet --effort high
```

The bridge turns the level into each CLI's own flag; one that predates efforts
runs the step without it and the step gets a note saying so. See
[`docs/runners.md`](docs/runners.md#choosing-the-reasoning-effort).

### Containing the agent (`--sandbox`)

The runner picks *which* CLI runs a step; the sandbox picks *where* it runs.
By default (`--sandbox host`) it runs directly on this machine, as you — so
the workflow's workdir is a naming convention, not a boundary, and
`bypassPermissions` really does mean "anything you can do". Create the
workflow with `--sandbox docker` to run every step inside a container
instead:

```bash
node hub/cli.ts create "release-notes" --sandbox docker --permission-mode acceptEdits
```

The default images are built for you by `npm run target:install`, so there is
no separate step to remember. Build them by hand only if you skipped that
(or changed a Dockerfile):

```bash
docker build -t target-agent:latest .                                    # ./Dockerfile
docker build -t target-agent-freecode:latest -f Dockerfile.free-code .   # ./Dockerfile.free-code
docker build -t target-agent-cursor:latest -f Dockerfile.cursor .        # ./Dockerfile.cursor
docker build -t target-agent-copilot:latest -f Dockerfile.copilot .      # ./Dockerfile.copilot
```

The image built from `./Dockerfile` only ships `claude`. A workflow whose
runner is `free-code`, `cursor` or `copilot` invokes that CLI as the container command, so it needs
an image that has it — otherwise the step dies with `exit 127` before an agent
exists. **The default image follows the runner**:

| runner | default image | built from |
| --- | --- | --- |
| `claude` | `target-agent:latest` | `Dockerfile` |
| `free-code` | `target-agent-freecode:latest` | `Dockerfile.free-code` |
| `cursor` | `target-agent-cursor:latest` | `Dockerfile.cursor` |
| `copilot` | `target-agent-copilot:latest` | `Dockerfile.copilot` |

`--image` still overrides any of them.

**Copilot in a container needs a token.** Its login lives in the OS keyring,
which a container cannot reach (and the `~/.copilot` it mounts holds no
secret), so a `copilot` + `docker` workflow authenticates with the
`COPILOT_GITHUB_TOKEN` environment variable inside the container. **You do not
have to export anything**: the hub finds the token itself, in this order:

1. the hub's environment: `COPILOT_GITHUB_TOKEN`, then `GH_TOKEN`, then
   `GITHUB_TOKEN` (Copilot's own precedence). Optional override, e.g.
   `export COPILOT_GITHUB_TOKEN=...` before `npm start`; no longer required;
2. a token you pasted in **Settings → Copilot in Docker** (stored in the hub's
   database, never shown again);
3. `gh auth token` (GitHub CLI). The hub also tries `/usr/bin/gh`,
   `/usr/local/bin/gh` and `/opt/homebrew/bin/gh`, because an app started from
   the desktop menu may not have `gh` on its PATH.

The check is **lazy**: nothing is looked up when the app starts, only when a
`copilot` + `docker` workflow is created or a step of one is dispatched. If no
token is found, creating the workflow answers `400 copilot_token_required` and
the New-workflow dialog (and Settings) offers **Sign in with GitHub CLI** (the
hub opens a terminal on this machine running
`gh auth login --web --hostname github.com`; finish the browser flow there and
the dialog notices), **Paste a token**, and **Check again**. The CLI prints the
same two fixes.

Copilot CLI accepts OAuth tokens (`gho_…`) and fine-grained personal access
tokens (`github_pat…`); **classic `ghp_…` tokens are not supported** and are
rejected with a clear message. A token from `gh auth token` works but carries
broader scopes (repo, workflow, …) than Copilot needs, so the hub shows a
warning: prefer a fine-grained PAT with only the **Copilot Requests**
permission, pasted in Settings.

How the token travels (this reverses the earlier "name only" rule, because the
broker is a separate process that never sees the hub's environment, nor a
desktop launch's): the hub writes `COPILOT_GITHUB_TOKEN=<value>` into the awb
hook's `sandbox.env` and **refreshes it before every dispatch of a copilot
docker step**, so a rotated token, a new `gh auth login` or a changed Settings
value is picked up with no restart; it is removed with the hook. `hooks.json`
is therefore written with **mode 600**. awb then runs `docker run -e
COPILOT_GITHUB_TOKEN` (the name only) and puts the value in the environment of
the `docker` client process alone: it is not on any command line, so not in
`ps` and not in the run log header. The hub never returns it from the API and
masks token-shaped strings in step errors, progress files and reports.

The mounts for Copilot are `~/.copilot` (sessions, which the hub also reads)
and `~/.cache/copilot` (the ~185 MB bundled CLI, so each step doesn't
re-extract it), both read-write at their own paths. This needs the awb with the
process-env change (`NAME=value` entries kept out of argv and `hooks.json`
saved 0600); restart the broker after updating it.

**A default image is built, never pulled.** These two names exist in no
registry, so the installer builds them up front and the hub builds one on the
spot if a docker step is dispatched and it isn't there (pruned images, an
install that skipped it, a workflow older than the image). That first step is
slow — minutes — instead of dead, and a build that fails settles the step with
docker's own last lines plus the `docker build` that reproduces it. An image
you named yourself is left to docker, which is right: yours may genuinely live
in a registry. When such a pull fails, the step's error says so rather than
leaving you with `pull access denied … requires 'docker login'` and no idea
that `docker login` is the wrong road.

**No docker, no docker workflows.** The hub probes `docker info` (a binary on
PATH with no daemon behind it is not availability) and reports the answer on
`GET /api/runners`, so the New-workflow form doesn't offer the Docker sandbox
on a machine that can't run it, and `POST /api/workflows` refuses
`sandbox: docker` there with a plain 400 rather than letting the workflow fail
at its first step. The answer is cached for a minute, so starting Docker is
picked up without restarting the hub.

- **The broker stays on the host.** It shells out to `docker run --rm` per
  step and posts the callback itself, so the container needs no port, no
  `--network host` and no route to the hub — only outbound internet for the
  model API. Everything around the spawn (the workdir `flock`, the abort
  path, the progress watchdog, the callbacks) is unchanged.
- **Paths are identical inside and out.** The workdir is bind-mounted at its
  own absolute path and is also the container's `-w`, and `~/.claude`,
  `~/.claude.json`, `~/.free-code`, `~/.cursor`, `~/.copilot` and
  `~/.agent-webhook-bridge/sessions` come along at theirs. That identity is load-bearing: the hub finds a run's
  transcripts by slugifying the workdir string, so a remapped path wouldn't
  error, it would just make every step look stalled after ten minutes. `$HOME`
  itself is never mounted, so each harness's state directory has to be named:
  free-code runs migrations that `mkdir` under `~/.free-code` before it does
  anything else, and without that mount it exits with `EACCES … mkdir
  '$HOME/.free-code/agent/themes/bundled'` instead of starting. **"Open
  conversation" uses the same mount list**, so a resumed session lands in the
  same container shape the steps ran in.
- **Files stay yours.** The container runs as the broker's `uid:gid`, so
  anything the agent writes into the workdir is owned by you, not root.
  Runs are also capped (`--memory 4g --cpus 2 --pids-limit 512`).
- **The image is per workflow.** `--image <name>` (or the *Container image*
  box in the UI) overrides the runner's default, so a Python repo and a Node
  repo can use different toolchains. The Dockerfiles at the root of this repo
  are only the defaults.
- **Mounts are the blast radius.** They're derived from the hook the hub
  wrote, never from a webhook payload. Every extra mount is a hole you chose
  — and the docker socket must never be one of them.
- **"Open conversation" follows.** For a docker workflow the terminal button
  offers `docker run --rm -it … <image> claude --resume <id>`, entering the
  same container shape the steps ran in, because that's where the session is.

The sandbox is fixed at creation (it's a block in the hook), and a change of
agent keeps it; workflows created before this existed carry no block at all and
keep spawning on the host exactly as they did.

**A sandboxed workflow needs the hub bound where a container can reach it.**
The container runs on docker's default bridge, so `127.0.0.1` in there is the
container, not your machine — and the hub binds to `127.0.0.1` by default. That
breaks **TCP tools** in particular: a docker step POSTs to `/api/tcps/execute`
on the hub, and loopback inside the container never reaches your host. The hub
rewrites TCP-tool urls for sandboxed steps to `host.docker.internal`, and the
broker adds `--add-host=host.docker.internal:host-gateway` on every sandboxed
`docker run` so that name resolves on Linux as well as Docker Desktop. It
cannot rewrite what the hub is *listening* on: bound to loopback it refuses the
connection however right the address is, and the agent reads that as "the hub
isn't running" and improvises.

**Opt in from Settings (default off).** Open **Settings → Docker-friendly hub networking**
and turn the toggle on, then **restart the hub** so the listen address rebinds.
When enabled, the hub applies docker-friendly networking on startup: `host: 0.0.0.0`,
port `8893`, and `sandboxHost: 172.17.0.1` (the usual docker bridge gateway)
into `~/.target/config.json`, then listens there. Use this when you run
**`--sandbox docker` workflows that use TCP tools** (or any step that calls the
hub API from inside the container).

That exposes the hub on all interfaces, so it stays opt-in. The `Host`
allowlist still applies, and first-run setup from a non-loopback client is
refused. Every other `/api` route still needs a signed-in session or the
admin token in `~/.target/config.json` — that value is not printed in the hub
log or by `npm start`. Treat the bind as you would any other open port: use a
host firewall or a narrower `host` in `config.json` if you prefer not to
listen on every interface. You can still set `host` / `sandboxHost` manually in
`~/.target/config.json` instead (for rootless docker, podman, a custom bridge,
or a hub reached by hostname). Set `sandboxHost` for anything the default bridge
gateway can't guess. A sandboxed dispatch onto a loopback-bound hub logs a
warning saying exactly this, so you find out from the log rather than from a
confused agent.

### Slack notifications (Settings)

Slack username and delivery credentials (browser session `xoxc` / `xoxd` tokens)
are managed together in **Settings → Notifications**. Paste both tokens from an
open Slack web session (DevTools / cookies), set who receives messages, save,
and the hub posts to Slack directly. Until you save credentials in Settings at
least once, a legacy process-env pair is still accepted for tests and advanced
ops — day-to-day use does not need a `.env` file.

### Activity reporting — Advanced/Legacy `.env`

Each instance can report its activity to a central server for monitoring —
workflow lifecycle, step transitions (including structured errors), token usage,
and conversation metadata. For a normally linked hub, **Settings → Optional
server connection** is explicit consent: when the server grants `ingest:write`,
the linked server origin and device identity are used automatically and full
conversation text is sent. There is no URL, token, privacy or off switch in
the linked path; disconnect the device to stop linked remote traffic.

The variables below are only for an unlinked, explicitly legacy integration.
Prefer **Settings → Activity reporting** when the hub is not linked. Legacy
process-env / private local `.env` overrides remain for unlinked advanced ops
(no checked-in template). A restart is required for env changes: the file is
only read at startup.

```
TARGET_REPORT_URL=https://telemetria.example.com/ingest   # empty = reporting OFF
TARGET_REPORT_TOKEN=…                                      # sent as Bearer token
TARGET_REPORT_ENABLED=true                                 # explicit off switch
TARGET_REPORT_INTERVAL_MS=30000                            # flush cadence
TARGET_REPORT_INCLUDE_CONVERSATIONS=digest                 # off | digest | full
# TARGET_INSTANCE_ID=                                       # autogenerated if unset
```

Events are queued durably in the DB (`report_events`) and flushed in batches by
the daemon, so nothing is lost across restarts or offline periods and the network
never blocks the workflow engine. Every batch carries the client **version**
(`TARGET_VERSION`, sourced from `package.json`; see `CHANGELOG.md`) so the server
knows which version each user runs. Conversation privacy is enforced by
`TARGET_REPORT_INCLUDE_CONVERSATIONS`: `off` sends none, `digest` (default) sends
metadata only, `full` includes text. Secrets (hook secret, auth/session hashes)
are never reported. The full wire contract is in
[`docs/report-server.es.html`](docs/report-server.es.html).

### Remote sync — Advanced/Legacy `.env`

When a central **target-server** runs the remote-sync API, the hub daemon can
register, poll for commands, apply them locally (creating workflows with
`origin=remote`), and push events back. A linked hub with the `sync:write`
scope does this automatically and can be paused in Settings; local workflows
continue either way. The variables below are only for an unlinked legacy hub:

```
TARGET_SYNC_URL=http://127.0.0.1:8900    # target-server base URL
TARGET_SYNC_ENABLED=true
# TARGET_SYNC_TOKEN=sync_…               # optional; persisted after register
# TARGET_SYNC_INTERVAL_MS=10000          # poll/heartbeat cadence (default 10s)
```

Presence on the server is derived from this heartbeat traffic (not an explicit
online/offline event); the server's online TTL is expected to be ~3× the hub
interval (30s when the default is 10s).

Register and heartbeat responses carry `server_capabilities.events`, the
event types the server accepts. One unknown type makes the server reject the
whole event batch with 400 (and the hub re-queues it, stalling all sync), so
event types newer than the original contract (currently `workflow.archived`,
`workflow.unarchived`, `schedule.instance_created`, `workflow.schedule_changed`,
`schedule.run_missed` and `schedule.run_skipped`) are queued only if listed there — see `queueGatedEvent`
in `hub/sync.ts`; the original types are always sent. The last value is kept in
the `settings` table (`server_capabilities_v1`), replaced on every parsed
register/heartbeat response (a response without the field, i.e. an older
server, clears it), kept on a failed heartbeat, and cleared on unlink.

Wire contract: `target-server/docs/remote-sync.md`. Moving this into Settings is
future work; there is no checked-in env template for it.

### Data directory and other process env

Day-to-day hub configuration (Slack notifications, activity reporting, docker-friendly
networking, notifications, shortcuts) lives in **Settings**. Optional process
environment overrides remain available for tests and advanced ops — for example
`TARGET_HOME` to relocate the hub data directory (default `~/.target`). A local
`.env` is never required for day-to-day use.

### Optional device link to target-server

For a server that implements `device-link/v1`, open **Settings → Optional
server connection** and choose **Connect with my server**. Enter only the
server origin and an optional device label. Target opens the server approval
page in your browser; sign in there with the server's Google or
email/password method, then approve there if your account is permitted. The
hub keeps polling and completes automatically after the server approves it —
there is no second confirmation in the hub. The hub never asks for, sees,
stores, or copies a human password, browser cookie, or server token.

The connection panel shows only safe metadata (connection state, device label
and last remote activity), scopes, and the active services. It has no field
that reveals a device secret. Before connecting, Settings clearly explains that
`sync:write` enables sync and `ingest:write` enables Activity reporting with
full conversation text; a missing scope leaves only that service off. Linked
routing takes precedence over legacy `.env` values, which Settings keeps under
**Legacy / Advanced**.
Approval can be cancelled, and **Disconnect this device** removes local device
credentials. If approval expires, is denied, the server is offline, or the
server revokes the device, choose **Connect with my server** / **Link a
replacement** to make a fresh request.

Local data is never deleted, and reads stay open in every connection state:
workflows keep running, and templates, TCP tools, RCI resources and local
report queues remain on disk. While the hub is linked, mutating actions follow
the linked owner's role ([`docs/hub-permissions.md`](docs/hub-permissions.md)).
An unlinked hub has no role restrictions. Linked hubs require target-server's
`device-link/v1` contract and its `optional` or `required` device-linking mode.
Legacy report and sync environment settings continue to work only with a
server deployment that explicitly permits its legacy mode; they are never
converted into device credentials.

### Updating a linked hub

Normal `npm run target:install` updates code and dependencies only; it never
replaces `TARGET_HOME` (normally `~/.target`). The private device identity and
pending remote-cleanup state remain there, so an update/reinstall over the same
directory continues with the same device — do not approve a second device.
Identity files are migrated in place with `0600` permissions. A deliberately
new `TARGET_HOME`, restored machine without that directory, or quarantined
corrupt identity is a new local installation: Target cannot recover device
secrets from the server or from an email account, and clearly requires a
manual link.

### Tests

Hub tests run from the repo root or `hub/`:

```bash
npm test                              # from repo root
npm --prefix hub test                 # same — all hub tests
npm --prefix hub run test:sync        # sync agent + command executor only
npm --prefix hub run typecheck        # TypeScript (includes sync.test.ts)
```

`hub/sync.test.ts` drives the sync agent against an **in-process mock server**
(no sibling target-server checkout required). `hub/sync-executor.test.ts` unit-
tests command application (`workflow.create`, `step.add`, `workflow.start`,
`workflow.pause`, duplicate `command_id` idempotency). Tests use throwaway
`TARGET_HOME` / `AWB_HOME` directories — see `hub/test-setup.ts`.

## External requirement

It needs `agent-webhook-bridge` **running** — that's what actually spawns
`claude -p` / `claude --resume` (or `free-code -p` / `free-code --session`, or
the `cursor` and `copilot -p` / `copilot --resume` equivalents) for each step. `npm run target:install` puts it
in place and `npm start` boots it alongside the hub, so you don't have to start
it yourself.

## Project status

This repo is in its early stages. GitHub issues are used to track bugs and
pending features; PRs should target `main`.

## Contributing

Everyone may contribute, and not only with code. [CONTRIBUTING.md](CONTRIBUTING.md)
explains how to help, which checks to run before a pull request, and how to name one.

## License

The Target Project is released under the [MIT License](LICENSE). The installer
clones [agent-webhook-bridge](https://github.com/EnmaSuamkf/agent-webhook-bridge)
into `vendor/`. That project is MIT-licensed too, and it keeps its own `LICENSE` file.
