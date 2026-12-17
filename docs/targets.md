# Targets

A **Target** is a goal with ordered milestones 1..N. Each milestone groups one
or more workflows and is done when all of them are completed. A Target can name
a **planner workflow** that plans and launches the next milestone; the hub will
wake it every time a milestone ends (phase 2, see [Phases](#phases)).

This page is the reference for what exists today (phase 1: Targets kept by hand).
The design and the decisions behind it are in `docs/targets-plan.es.html`, and the
`/target` skill that creates a Target with its planner is drafted in
`docs/targets-skill.draft.md`.

## Concepts

| Term | What it is |
| --- | --- |
| Target | A goal: name, goal text, done criteria, free-text instructions, workdirs and a release tag pattern. Status `draft`, `active`, `achieved` or `abandoned`. |
| Milestone | One step of the plan, at a position 1..N without gaps. Created by the operator or by the planner (`createdBy`). Its status is **derived** from its workflows; only `skipped` is set by hand. |
| Linked workflow | A workflow that belongs to a milestone, at an order 1..k inside it. A workflow belongs to at most one milestone; its Target is the milestone's. |
| Planner | The workflow named in `planner_workflow_id`. It plans one Target and is never in a milestone. |
| Paused | Not a status: the separate `planner_paused` flag. A Target that is `active` with its planner paused **shows** as `paused` (`displayStatus`). |
| Release | A milestone's release: version, tag, notes and links (`[{label, url}]`). |
| Log | The Target's timeline: entries of kind `wake`, `decision`, `release`, `fail` or `operator`. Recording a release adds a `release` entry. |

## Storage

`hub/targets-store.ts` owns four tables, created on first use by
`ensureTargetsSchema()` (the pattern of `tcp-store.ts` and `rci-store.ts`):

| Table | Columns |
| --- | --- |
| `targets` | `id`, `name`, `goal`, `done_criteria`, `instructions`, `workdirs` (JSON array), `release_tag_pattern`, `status` (default `draft`), `planner_workflow_id` (nullable), `planner_paused` (0/1), `created_at`, `updated_at`, `archived_at` (nullable) |
| `milestones` | `id`, `target_id`, `position`, `title`, `description`, `created_by` (`operator`/`planner`), `skipped` (0/1), `created_at`, `updated_at` |
| `target_releases` | `id`, `target_id`, `milestone_id`, `version`, `tag`, `notes`, `links` (JSON `[{label, url}]`), `created_at` |
| `target_log` | `id`, `target_id`, `milestone_id` (nullable), `kind`, `message`, `created_at` |

The link lives on the workflow: `workflows.milestone_id` and
`workflows.milestone_order` (both nullable, indexed on `milestone_id`), added by
`open()` in `hub/db.ts` with `addWorkflowColumn` and carried on the `Workflow`
type. Ids are `crypto.randomUUID()`.

Edge rules:

- **Deleting a workflow** takes its link with it (the link is a column of its
  row), renumbers the milestone's remaining workflows 1..k, and clears the
  Target's `planner_workflow_id` if it was the planner. No row points at the
  deleted id afterwards.
- **Cloning never copies the link.** A clone (and so every scheduled run, which
  is a clone) joins a milestone only when `milestoneId` is passed.
- **Deleting a Target** deletes its milestones, releases and log, unlinks its
  workflows (they keep existing, in no Target) and archives its planner
  workflow (the archive flag, whatever its status).
- A milestone with linked workflows cannot be deleted: `409 milestone_not_empty`.
- A Target's planner cannot be linked to a milestone: `409 workflow_is_planner`.
  A workflow plans at most one Target (`409 workflow_is_planner`), and a workflow
  that is in a milestone cannot become a planner (`409 workflow_in_milestone`).
- Positions stay 1..N: adding at a position moves the later ones down, deleting
  closes the gap, and a reorder must list exactly the Target's milestones.

## Derived milestone status

Never stored. `deriveMilestoneStatus(skipped, workflowStatuses)` applies the
first rule that matches:

1. `skipped`: the skip flag is set;
2. `planned`: no linked workflows;
3. `failed`: some workflow is `failed` and none is `running` or `recovering`;
4. `done`: all are `completed`;
5. `waiting`: some is `waiting` (a manual-review gate);
6. `ready`: all are `draft`;
7. `running`: anything else (some running, recovering or paused; or a mix of
   completed and not started).

Archived workflows still count: they are still in the milestone. In the list,
`milestonesDone` counts `done` milestones and `currentMilestone` is the first
milestone, by position, that is neither `done` nor `skipped`.

## HTTP API

In `hub/server.ts`, after the operator gate. GET routes are never
permission-gated; every write needs `client.targets.manage` (see
[Permission](#permission)). Writes answer with the Target's whole detail.

| Method | Path | Body | Answer |
| --- | --- | --- | --- |
| `GET` | `/api/targets` (`?q=`, `?archived=exclude\|include\|only`) | | `{ targets: [{ id, name, status, displayStatus, plannerPaused, plannerWorkflowId, milestoneCount, milestonesDone, milestoneStatuses, currentMilestone, updatedAt, archivedAt }] }` |
| `POST` | `/api/targets` | `{ name, goal?, doneCriteria?, instructions?, workdirs?, releaseTagPattern?, status? }` | 201 `{ target }` |
| `GET` | `/api/targets/:id` | | `{ target }` (detail, below) |
| `PATCH` | `/api/targets/:id` | same fields as POST, all optional, plus `archived?` | `{ target }` |
| `DELETE` | `/api/targets/:id` | | `{ ok, unlinkedWorkflowIds, archivedPlannerId }` |
| `POST` | `/api/targets/:id/milestones` | `{ title, description?, position?, createdBy? }` | 201 `{ milestone, target }` |
| `PATCH` | `/api/targets/:id/milestones/:mid` | `{ title?, description?, skipped? }` | `{ milestone, target }` |
| `DELETE` | `/api/targets/:id/milestones/:mid` | | `{ ok, target }`; 409 `milestone_not_empty` with `workflowIds` |
| `PUT` | `/api/targets/:id/milestones/order` | `{ milestoneIds }` (exactly the Target's milestones) | `{ target }` |
| `POST` | `/api/targets/:id/releases` | `{ milestoneId, version, tag?, notes?, links? }` | 201 `{ release, target }` |
| `POST` | `/api/targets/:id/log` | `{ kind, message, milestoneId? }` | 201 `{ entry, target }` |
| `PUT` | `/api/targets/:id/planner` | `{ workflowId }` (null clears it) | `{ target }` |
| `POST` | `/api/targets/:id/planner/pause` | | `{ target }` |
| `POST` | `/api/targets/:id/planner/resume` | | `{ target }` |
| `PATCH` | `/api/workflows/:id/milestone` | `{ milestoneId, order? }` (null takes it out) | `{ workflow }` |

The detail (`GET /api/targets/:id`) is `{ id, name, status, displayStatus,
plannerPaused, goal, doneCriteria, instructions, workdirs, releaseTagPattern,
planner: { workflowId, name, status } | null, milestones: [{ id, position,
title, description, createdBy, skipped, status, workflows: [{ id, name, status,
order, progress }], release: { id, version, tag, createdAt } | null }],
releases, log, createdAt, updatedAt, archivedAt }`. Releases and log are newest
first; the log returns at most 200 entries.

`POST /api/workflows` and `POST /api/workflows/:id/clone` take an optional
`milestoneId` (an unknown one is a 404 before anything is created). Every
workflow the API returns carries `target: { id, name } | null`, `milestone: {
id, position, title, status } | null`, `milestoneOrder` and `plannerOf: { id,
name } | null`.

Errors are `{ error: "<code>", ... }`:

| Status | Code |
| --- | --- |
| 400 | `invalid_target`, with `errors: [{ field, message }]` |
| 401 | `login_required` (no session and no admin token) |
| 403 | `forbidden`, with `permission` (a linked hub whose owner lacks it) |
| 404 | `unknown_target`, `unknown_milestone`, `unknown_workflow` |
| 409 | `milestone_not_empty` (with `workflowIds`), `workflow_is_planner`, `workflow_in_milestone` |

## MCP tools

In `mcp/target-mcp.mjs`, each mapped to its route:

| Tool | Route |
| --- | --- |
| `list_targets {q?}` | `GET /api/targets` |
| `get_target {targetId}` | `GET /api/targets/:id` |
| `create_target {name, goal?, doneCriteria?, instructions?, workdirs?, releaseTagPattern?}` | `POST /api/targets` |
| `update_target {targetId, …same fields}` | `PATCH /api/targets/:id` |
| `set_target_status {targetId, status}` | `PATCH /api/targets/:id` |
| `add_milestone {targetId, title, description?, position?, createdBy?}` | `POST …/milestones` |
| `update_milestone {targetId, milestoneId, title?, description?, skipped?}` | `PATCH …/milestones/:mid` |
| `move_milestone {targetId, milestoneId, direction: up\|down}` | reads the Target, then `PUT …/milestones/order` |
| `set_workflow_milestone {workflowId, milestoneId\|null, order?}` | `PATCH /api/workflows/:id/milestone` |
| `record_target_release {targetId, milestoneId, version, tag?, notes?, links?}` | `POST …/releases` |
| `add_target_note {targetId, message, kind? (default decision), milestoneId?}` | `POST …/log` |
| `set_target_planner {targetId, workflowId\|null}` | `PUT …/planner` |
| `pause_target_planner {targetId}` / `resume_target_planner {targetId}` | `POST …/planner/pause` / `…/resume` |

`create_workflow` and `clone_workflow` accept `milestoneId`. There is no
`delete_target`: like a pipeline, deleting a Target is the operator's, in the
hub UI.

## Permission

One id for every write, `client.targets.manage`, defined in the target-server
catalogue like `client.memory.edit`. On an unlinked hub every permission is
granted. Reads take any authenticated caller and are never blocked. Linking a
workflow (`PATCH /api/workflows/:id/milestone`) is both a Targets and a workflow
edit, so it accepts `client.targets.manage` **or** `client.workflows.manage`.
Creating or cloning a workflow with `milestoneId` needs only the create
permission. The full table is in [`docs/hub-permissions.md`](hub-permissions.md#targets).

## UI

- **Targets tab**, right after Workflows (desktop tabs and the phone's bottom
  bar). The list has search, New, a "Show archived" switch and, per Target, its
  display status, "n of m milestones · M<k> title" and a segment bar coloured by
  each milestone's status (skipped ones are left out). An empty hub shows what a
  Target is and a New target button.
- **Target detail**: Pause or Resume planner (or the hint "Create the planner
  with /target" when there is none), Add milestone, Edit goal, Archive and
  Delete; the facts Planner, Agent, Progress and Release tags; Goal, Done when
  and Instructions; the milestones with their number, derived status, release,
  "n/m workflows · created by …" and, expanded, their workflows (status and
  steps), Link workflow (only workflows in no Target are offered), Move up, Move
  down and Skip; Releases; the Planner log, newest first. Clicking a workflow
  opens it in the Workflows view.
- **Workflow header**: a Target block under the facts. Linked: Target ›
  M<n> · title (both open the Targets tab there), the milestone status,
  "Milestone n of m · workflow i of k" and a chip per workflow of the milestone.
  Change opens Target, Milestone and Position selects. Not linked: "Add to a
  target". A planner: "Planner of <target>".
- **Workflow card**: under the directory, the Target name and "M<n> · title"
  with "i/k" on the right; a planner's card has a violet "Planner of this
  target" line.
- **Filters**: a Target section (All, each Target, Not in a target) with
  faceted counts. A planner is counted under its Target.
- **New workflow**: optional Target and Milestone. **Clone**: "Add to the same
  milestone", unchecked by default.

Every write control is disabled, not hidden, when the role lacks the
permission, with the permission as its tooltip.

## Phases

1. **Targets kept by hand** (this page): the model, the API, the MCP tools, the
   Targets tab and the workflow link.
2. **The planner and `/target`**: the hub wakes the planner when a milestone
   ends (`appendAndRun`), with a queue while it is paused; the `/target` skill
   and the release step of `build-workflow` record releases.
3. **target-server**: the read-only Targets view on the server and the
   `target.*` report events.
