# Targets

A **Target** is a goal with ordered milestones 1..N. Each milestone groups one
or more workflows and is done when all of them are completed. A Target can name
a **planner workflow** that plans and launches the next milestone; the hub will
wake it every time a milestone ends (phase 2, see [Phases](#phases)).

This page is the reference for Targets. The design and the decisions behind it
are in `docs/targets-plan.es.html`. The `/target` skill, which interviews the
operator and creates a Target with its milestones and its planner workflow, is
[`skills/target/SKILL.md`](../skills/target/SKILL.md); `target sync-skills`
installs it in every agent harness with the other Target skills.

## Concepts

| Term | What it is |
| --- | --- |
| Target | A goal: name, goal text, done criteria, free-text instructions, workdirs and a release tag pattern. Status `draft`, `active`, `achieved` or `abandoned`. |
| Milestone | One step of the plan, at a position 1..N without gaps. Created by the operator or by the planner (`createdBy`). Its status is **derived** from its workflows; only `skipped` is set by hand. |
| Linked workflow | A workflow that belongs to a milestone, at an order 1..k inside it. A workflow belongs to at most one milestone; its Target is the milestone's. |
| Planner | The workflow named in `planner_workflow_id`. It plans one Target and is never in a milestone. |
| Paused | Not a status. Two pauses, both kept apart from `status`: the planner-only pause (`planner_paused`, Pause planner) and the whole-Target pause (`paused_at`, [Pausing a Target](#pausing-a-target)). A Target that is `active` with either one **shows** as `paused` (`displayStatus`). |
| Release | A milestone's release: version, tag, notes and links (`[{label, url}]`). |
| Log | The Target's timeline: entries of kind `wake`, `decision`, `release`, `fail` or `operator`. Recording a release adds a `release` entry. |

## Storage

`hub/targets-store.ts` owns five tables, created on first use by
`ensureTargetsSchema()` (the pattern of `tcp-store.ts` and `rci-store.ts`):

| Table | Columns |
| --- | --- |
| `targets` | `id`, `name`, `goal`, `done_criteria`, `instructions`, `workdirs` (JSON array), `release_tag_pattern`, `status` (default `draft`), `planner_workflow_id` (nullable), `planner_paused` (0/1), `paused_at` (the Target pause's time, nullable: [Pausing a Target](#pausing-a-target)), `resumed_at` (the resume's time, nullable: set while the Target resumes, see [Resuming a Target](#resuming-a-target)), `created_at`, `updated_at`, `archived_at` (nullable), `reported_digest` (nullable, see [Reporting](#reporting)), and the Start attempt of [Start Target](#start-target): `start_phase`, `start_step_id`, `start_cause`, `start_at` and `start_plan` (JSON: the ticked steps and the planner's status before the launch), all nullable; added in place by `ensureTargetsSchema()` |
| `milestones` | `id`, `target_id`, `position`, `title`, `description`, `created_by` (`operator`/`planner`), `skipped` (0/1), `created_at`, `updated_at` |
| `target_releases` | `id`, `target_id`, `milestone_id`, `version`, `tag`, `notes`, `links` (JSON `[{label, url}]`), `created_at` |
| `target_log` | `id`, `target_id`, `milestone_id` (nullable), `kind`, `message`, `created_at`, `reported_at` (nullable, see [Reporting](#reporting)) |
| `target_wakes` | `id`, `target_id`, `milestone_id` (nullable), `reason` (`milestone_done`/`milestone_failed`/`operator_note`), `message`, `status` (`pending`/`delivered`), `created_at`, `delivered_at` (nullable), `planner_step_id` (nullable). The planner's durable wake queue, see [Planner](#planner). |
| `target_held` | `id`, `target_id`, `workflow_id`, `step_id` (nullable: the engine's turn has none), `step_key` (the step id, or `''` for the turn: unique per workflow and step), `kind` (`exec`, `judge`, `retry`, `timeout_retry`, `pipeline`, `branch`, `recovery`), `replay` (JSON: what the quota wait's replay stores, so a later resume can launch it as it would have been launched), `held_at`. The operations a pause of the Target held, in the order they were held: [Pausing a Target](#pausing-a-target). |

`steps.retry_reason` (the judge's rejection reason of a retry still owed, or null for a timeout or a pipeline retry) is added in place too, and a step's run record (`run_record`) ends with the attempt it belongs to: a retry, a reopen or a restart clears it. A step that is `pending` carries a record only for its own dispatch.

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
  workflow (the archive flag, whatever its status), unless the planner has live
  work: a run in progress, a manual-review gate, a Failure recovery or an armed
  schedule. That one is only unlinked, and `archivedPlannerId` is null.
- A milestone with linked workflows cannot be deleted: `409 milestone_not_empty`.
- A Target's planner cannot be linked to a milestone: `409 workflow_is_planner`.
  A workflow plans at most one Target (`409 workflow_is_planner`), and a workflow
  that is in a milestone cannot become a planner (`409 workflow_in_milestone`).
  Neither can an archived workflow or the armed instance of a schedule (`400
  invalid_target`, field `workflowId`): either would refuse every wake.
- **Auto-archive skips the planner** of a `draft` or `active`, unarchived
  Target: it sits `completed` between wakes, often for longer than
  `archive_after_days`. The operator can still archive it by hand.
- A release's `links` take only `http://` and `https://` URLs (`400
  invalid_target`): the Targets tab renders them as links.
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

## Start Target

`POST /api/targets/:id/start` (no body) launches the planner's first work and
makes the Target active. The rule is in `hub/target-start.ts`, the launch in
`dispatchStep` (`hub/runner.ts`) and the engine's side of a launch in
`hub/workflow.ts`; the button is in the Target's detail.

**Permissions.** `client.targets.manage` **and** `client.workflows.execute`
(both are asked for; a missing one is a 403 naming it).

**Answers.**

| Status | Body | When |
| --- | --- | --- |
| 200 | `{ target, started, activated }` | The planner was launched, or it was already at work and the Target is now active. `target` is the detail (with `start`). `started` is true only for the request that launched the planner's steps; a launch that a quota wait holds counts as launched. `activated` is true only for the request that made the Target active. |
| 404 | `unknown_target` | No such Target. |
| 409 | `target_start_blocked`, `reason`, `message` | A prerequisite is missing (the `start` field, below), or the Target is `achieved` (`target_achieved`) or `abandoned` (`target_abandoned`). Nothing changed, nothing ran. |
| 502 | `planner_launch_failed`, `message` | The launch was refused: the broker certainly did not take it. The Target keeps its status and the planner is as it was before the click. State `failed`. |
| 502 | `planner_launch_unconfirmed`, `message` | The launch may have reached the broker and got no answer in time. State `unconfirmed`. |

**What it does.**

1. Checks that Start applies (the `start` field, below).
2. Claims the Target for one launch. A second request while the first runs waits
   for it and answers 200 with `started: false` (the check and the claim are one
   synchronous step). A Start on the planner's own page, or a wake, that is
   already launching is waited for first, so a Target is never activated on a
   launch that is about to be refused.
3. Launches the planner's ticked pending steps, in order, in the planner's own
   conversation, as Start on the planner's page does. It never ticks a step the
   operator left unticked, never resets a finished step and never drops the
   session. The context step is the first of them when it is ticked.
4. Makes the Target `active` once the broker accepted the launch (or a quota
   wait holds it). Until then it stays `draft`.
5. Delivers the Target's pending wakes after the initial work, in order.
6. Writes one log entry of kind `wake`: `Target started → planner (step <n>)`,
   or `Target started → planner already at work (no step launched)`. A refused or
   unconfirmed launch writes one entry of kind `fail` with its reason.

It touches no other Target, no milestone and no linked workflow. Exactly once is
kept by the engine as well: a second dispatch of the same planner step is refused
while its launch is in flight (`engineLaunchInFlight` in `hub/workflow.ts`).

**The `start` field** of the detail, `{ state, reason, message, at } | null`:

- `null`: Start does not apply. The Target is achieved or abandoned; or it is
  active and has no planner, or its planner already began its work.
- `ready`: it can be pressed. Its message says what it launches, or, when the
  planner is already at work, that it only makes the Target active.
- `blocked`, with its `reason` and a message that says what is missing and what to
  do:
  - `target_archived`: the Target is archived. Unarchive it.
  - `no_planner`: create the planner with `/target`.
  - `planner_archived`: the planner workflow is archived. Unarchive it.
  - `planner_scheduled`: the planner is the armed instance of a schedule. Cancel the schedule.
  - `planner_paused`: the planner-only pause (Pause planner). Start never lifts it: Resume planner.
  - `planner_workflow_paused`: the planner workflow was paused. Resume it on its page.
  - `planner_failed`: a step of the planner failed. Reopen or restart it on its page.
  - `no_pending_work`: no pending step besides the context.
  - `nothing_selected`: there are pending steps and none is ticked.
- `starting`: a launch is under way (this hub's, or the planner's own launch).
- `failed`: the last launch did not start (see below). `at` is when. Start can be
  pressed again.
- `unconfirmed`: the last launch may have reached the broker and gave no answer.
  Start asks the broker to cancel that run first (below).

A blocker that appeared since a failed or unconfirmed launch wins over it. An
active Target whose planner never began its work gets the same checks as a draft
one, so a Target activated by hand can still be started.

**A failed launch (`failed`) and an unconfirmed one (`unconfirmed`).** Both are
stored on the Target (`start_phase` and the columns of [Storage](#storage)), so
they survive a restart.

- *Refused* (`failed`): the broker certainly did not take the run: it is stopped,
  refuses the connection, answers an HTTP error, or the hook, sandbox image or
  token is missing. The launch's failed steps go back to pending and the planner's
  status is restored. The launch changes no tick, so the ticks are as the operator
  left them; the context step and the session are untouched. The next Start
  launches everything once, and the failure is cleared. An active Target stays active.
- *Unconfirmed* (`unconfirmed`): no answer within the time limit (10 s, the
  dispatch time limit of `hub/runner.ts`), or the connection broke after the request
  went out. The launched step stays `failed`, so the stale-step sweep cannot launch
  it again, and keeps its run token. A late `started` or `result` callback of that
  run, with that token, is followed: the Target becomes active and the planner goes
  on. A run that reports in before the time limit is taken as launched at once (its
  callbacks are not dropped while the answer is out), and the Start answers 200.
  Any other failed step's late callbacks are still dropped. A new Start first
  asks the broker to cancel that run (`POST /hook/<name>/abort`): `killed`,
  `cancelled_queued` or `not_running` lead to one launch; any other answer, or an
  unreachable broker, is 502 `planner_launch_unconfirmed` and nothing is launched.
  The cancel goes to the hook that run was dispatched to (a standalone step has its
  own hook). A late callback that arrives while that cancel is being asked is
  followed too, and the Start then launches nothing: the run is not launched twice.
- *Broker lost between the context and the first real step*: the context was
  taken, so the Target is active; the state is `failed`; the next Start runs only
  the steps that never ran, in the same conversation.
- *A hub that stops at any moment of a launch*: the boot resolves the launch that
  was left in flight from what was stored, and dispatches nothing. A launch whose
  request was sent is `unconfirmed`; one that was not sent is `failed` (the planner
  goes back); a launch the broker accepted whose Target was not yet active is
  activated. No Target is left in `starting`.
- An attempt stays open until the first real step of the planner is taken. A
  failure before that is the Start's (`failed` or `unconfirmed`); a failure after
  it is an ordinary planner failure, and Start is not offered. Once the Target is
  active the attempt is `launched`, and a restart never activates that Target
  again, even when the operator has set it back to `draft`.
- The planner's own work supersedes a failed or unconfirmed attempt: its Start on
  the planner's page, a step of a wake, or a command step closes the attempt, and
  the wakes held meanwhile go on. The run of an unconfirmed attempt is not
  cancelled by that; only a Start Target does, so it may still be on the broker.
- Changing the planner ends the attempt: it is about the planner it launched.

**Start Target and activating by hand.** PATCH to `active` only changes the
status. It never starts the planner, and it delivers the pending wakes, as it did
before. Start Target is the one that launches the planner's first work, then
activates the Target.

**The button** (the Target's detail, first in its actions): *Start Target* is the
primary button when the state is `ready`, `failed` or `unconfirmed`. It is
disabled and says *Starting…* while the state is `starting` or its request runs,
so a second press sends nothing. When `blocked` it is disabled and its message is
shown on the page, with an *Open the planner* link where the way out is the
planner; for `no_planner` only the `/target` hint is shown. A `failed` or
`unconfirmed` launch shows an alert with its message and its time, and it goes
away when a start works. A missing permission disables it and its tooltip names
the missing one. A detail without `start` (an older hub) shows no button and no
error. Achieved, abandoned and unknown Targets have no button. A paused
Target has no Start button either: Start is blocked with `target_paused` (the route
answers 409) while it is paused. While it resumes, Start goes on, and a launch the pause
held is released in order ([Resuming a Target](#resuming-a-target)). The page shows the Target as paused, with its
queued wakes. Pause planner and Resume planner are unchanged.

**Reporting.** `target.snapshot` and the other `target.*` events keep their keys
and meanings. The launch and its state are not reported.

**Time limit.** 10 s (`dispatchTiming.timeoutMs` in `hub/runner.ts`). Tests lower
it; normal use keeps it.

## Pausing a Target

A pause stops a whole Target: nothing new starts in its planner or in its linked
workflows until the Target is resumed ([Resuming a Target](#resuming-a-target)).
It is an operator action, and the Target's page has a **Pause Target** button
(see *The page* under [Resuming a Target](#resuming-a-target)).

**The operation.** `POST /api/targets/:id/pause`, with an empty or `{}` body. It
needs both `client.targets.manage` and `client.workflows.execute`; a missing one
is a 403 that names it. It takes effect at once, with nothing awaited, so once it
answers no launch of that Target can pass.

| Answer | Meaning |
| --- | --- |
| 200 `{ target, paused: true }` | the request that paused it. `target.pause.at` is the time of the pause. |
| 200 `{ target, paused: false }` | a repeated request, or a concurrent one that lost. It changes nothing, not even the time. |
| 404 `unknown_target` | no such Target. |
| 409 `{ error: "target_pause_blocked", reason, message }` | the Target is a draft (`target_draft`), achieved (`target_achieved`), abandoned (`target_abandoned`) or archived (`target_archived`). Nothing changed. |

The pause kills nothing and cancels nothing. It changes no workflow's status,
step, selection or session, and the Target stays `active`. It writes one log
entry of kind `wake`: `Target paused: nothing new starts until it is resumed`.
A pause that arrives while a resumed Target is still releasing its held work
holds what has not been launched yet ([Resuming a Target](#resuming-a-target)).

**The detail.** `GET /api/targets/:id` has two fields for the pause:

- `pause` is `null` when the Target is not paused, else `{ state, at, running,
  held, message }`.
  - `state` is `pausing` while something launched before the pause is still in
    flight, `paused` when nothing is, and `resuming` while the work the pause held
    is being released. It is worked out when the detail is read; the only stored
    part is the resume's time (`resumed_at`).
  - `at` is the time of the pause, or of the resume while `resuming`.
  - `running` lists what is still in flight, `{ workflowId, workflowName, stepId,
    stepNumber, kind }`, with `kind` one of `step`, `judge`, `pipeline`, `branch`
    or `recovery`. A launch the broker has not answered yet, and a run queued on
    the broker, count. It is empty while `resuming`.
  - `held` lists what the pause held, in the order it was held, `{ workflowId,
    workflowName, stepId, stepNumber, kind, at }`.
  - `stepNumber` is the step's place in its workflow, counted from 1 as the pages
    count it; `null` for the engine's next step.
  - `message` says why a `resuming` Target waits (the broker does not answer), and
    is `null` in the other two states.
- `pauseAction` is what the page may offer: `pause` when Pause Target applies now
  (an active, not archived Target that is not paused, and also while it is
  `resuming`), `resume` while the operator's pause holds (`pausing` or `paused`),
  else `null`. A detail from an older hub has neither field; its page shows no
  Pause Target and no Resume Target button.

`plannerPaused` keeps meaning only the planner-only pause. `displayStatus` is
`paused` while the operator's pause holds (`pausing` or `paused`), and the
planner-only pause shows it too. From the resume on it is no longer `paused`, unless
the planner-only pause is on.

**What is held.** Every launch of the Target's planner and of its linked workflows
is held: the linked ones of a milestone, skipped milestones included. A scheduled
run that comes due is held through its series. The check is made at the last
moment before a launch has any effect, after everything it awaited, and before
the quota is read. A launch that passed the check is in flight and finishes; one
that did not leaves no trace: no `step.started`, no token, no run record, no
pipeline run, no call to the broker, no quota wait, no retry and no recovery.

The operation is stored in `target_held`, with its Target, workflow, step, kind,
its order and the replay data of the quota wait, so that a resume can launch it
as it would have been launched. At most one is held per workflow and step, and the
same event twice holds it once. When the engine was about to run the next step,
what is held is the engine's **turn**, with no step: a selection, an edit, a new
step or a deletion made meanwhile counts when the turn is taken.

| Held | What it is |
| --- | --- |
| `exec` (turn) | the engine's next step (an agent's, or a command step's pipeline) |
| `judge` | the judge of a finished step |
| `retry` | the retry after a judge's rejection, with the judge's reason |
| `timeout_retry` | the retry after a timed-out run |
| `pipeline` | the retry of a failed pipeline |
| `branch` | the on-success or on-failure agent, with the pipeline's report |
| `recovery` | the Failure recovery of a step that failed for good |

What was in flight finishes: its result, session, report and usage are saved as
they are without the pause, and only what would follow it is held. A step without
a judge becomes `done`, a manual review waits for its approval, a last step
completes its workflow and its milestone, and a final failure fails it. A retry
that was already waiting its interval is held by the pause itself, at once: its
timer does nothing when the interval ends. Every retry and every recovery counts
once; a held retry gives its count back while it is held.

A run queued on the broker when the pause came does not start. Its pre-start check
answers `{ "proceed": false, "reason": "target_paused" }`, what its dispatch had
consumed is given back, and the operation is held. The same check gets the same
answer again. If the broker started the run anyway, the hub follows it and nothing
stays held.

Start, Resume, Restart, the approval of a manual review, the ▶ run of a step and a
scheduled run that comes due are answered as they are without the pause, and their
effect (the selection, the approval, the status) is stored. Only their launch is
held. ▶ is refused while the Target is paused (`409 target_paused`, and nothing changes).
While it resumes, a ▶ is held like the other launches and released in order, except for a
step that already holds work of the Target: its ▶ is refused (`409 target_paused`) until
that work is released. Aborting a
running step works as it does today. Aborting, resetting, deleting or forcing the
status of a step with a held operation drops that operation.

**Wakes.** No wake is delivered while the Target is paused, whichever path asks
for it: a milestone, an operator note, an edit, a new planner, Resume planner, the
unarchiving of the Target, or a boot. They stay queued, in order, and show in the
detail's `queuedWakes`. Resuming delivers them after the held work is released
([Resuming a Target](#resuming-a-target)).

**Start.** Where Start would otherwise be ready, failed or unconfirmed, its reason
is `target_paused` while the Target is paused (not while it resumes), and its route
answers `409 target_start_blocked`. A Start launch
that the pause held is not a refusal: it counts as launched, goes on once the
Target is resumed, and is not sent again by a second Start. After a restart it is
accepted, not rolled back.

**Refused meanwhile.** These answer `409 target_paused` with a message, and nothing
changes: another status for the Target (draft, achieved, abandoned), archiving or
deleting it, replacing or clearing its planner (naming the planner it already has
is not a change), unlinking one of its workflows, deleting its planner or one of
its milestone's workflows (each would clear the planner or unlink a workflow), and
moving one to another Target. Editing the texts, adding milestones, notes and
releases, linking new workflows and moving a workflow between milestones of the
same Target all work as before. While the Target is `resuming` the archiving, the deletion,
the planner and the link changes answer `409 target_resuming` instead, and its status can change
([Resuming a Target](#resuming-a-target)).

**Independent of the other pauses.** The planner-only pause (`planner_paused`,
Pause planner) is a separate flag: it can be turned on and off during the pause and
stays as the operator left it. A workflow the operator paused by hand keeps its
status and its own pause, and a manual review that waits keeps waiting. None of
them is held by the Target, and the Target's pause holds only what is listed
above. Unlike the operator's pause of one workflow, the Target's pause holds the
judge, the retries, the branch agents and the recovery as well.

**The quota.** An existing quota wait stays as it is. While the Target is paused
its checks are only recorded: nothing is launched from a recheck, a Resume or a
settings change, and a run cut by the usage limit during the pause still gets its
wait. See [`docs/quota.md`](quota.md#a-paused-target).

**After a restart.** The pause, its time and the held operations are stored. A hub
that stops and starts again keeps them, in the same order, and its boot launches
nothing for a paused Target: no wake, retry, quota wait, scheduled run or next
step. A retry held before the stop is still held (and its workflow is not made
`paused`). A run in flight on the broker reports in after the restart, and what
follows it is held. A pipeline the stop killed fails its step and its workflow, as
before, and is never run again by itself. A hub with no paused Target boots as it
did before.

**Reporting.** `target.snapshot` keeps its keys. `planner_paused` is true while the
operator's pause holds (`pausing` or `paused`), and false while the Target is
`resuming`, unless the planner-only pause is on. `status` stays `active`. No new
event kind is reported.

## Resuming a Target

Resume Target ends the operator's pause of a whole Target and continues exactly the
work the pause held: each operation once, in the order it was held, in the same
session. The operator does it from the Target's page, with **Resume Target**.

**The operation.** `POST /api/targets/:id/resume`, with an empty or `{}` body. It
needs both `client.targets.manage` and `client.workflows.execute`, like Start Target
and Pause Target; a missing one is a 403 that names it. It answers at once:

| Answer | Meaning |
| --- | --- |
| 200 `{ target, resumed: true }` | the request that ended the pause. `target` is the Target's detail. |
| 200 `{ target, resumed: false }` | a repeated or concurrent request, or a Target that is not paused, whatever its status. Nothing changes. |
| 404 `unknown_target` | no such Target. |

It works while the Target is still `pausing`: what was in flight goes on as an
ordinary run. The resume is one transaction with nothing awaited: the pause ends
(`resumed_at` is set), what is held is marked to be released, and one log entry of
kind `wake` is written: `Target resumed: the held work goes on`. It changes no
workflow's status, step, tick, session or result, and no other pause.

**Resuming.** When the pause held nothing, the Target is settled at once and `pause`
is `null`. Otherwise `pause` is `{ state: "resuming", at, running: [], held,
message }` until the held work is released: `at` is the time of the resume, `held`
is what is left, and `message` says why it waits. The Target's pause is still set
during that time, so the launch guard holds every launch of the Target that is not
the release's own, and such a launch joins the held list in its place. The queued
wakes stay queued.

**The release.** The hub launches the held operations one after another, in the
order they were held. Each one goes through the function that launches its kind
today, with the replay data stored when it was held:

- the engine's turn picks the next step by the ticks, edits, new steps and deletions
  of now. A turn whose workflow no longer runs by the engine (paused by the operator,
  waiting for a review, draft, failed or completed) is dropped: that workflow's own
  control launches its next step later;
- a judge judges the saved result, and its step does not run again;
- a retry after a rejection carries the judge's reason; a retry after a timeout
  carries the timeout; a retry that was waiting its interval is launched without
  waiting it again; a pipeline's retry runs that pipeline once more;
- an on-success or on-failure agent gets its task and the pipeline's report;
- a recovery that already had a row goes on as the same recovery; a new recovery
  starts as one.

Every retry and every recovery counts once in all. A held retry gives its count
back while it is held and takes it again when it is launched. A held operation
leaves the list only when its launch was accepted, became a quota wait, failed the
way a launch fails today, or was dropped (the turn above, an abort, a reset, a
deletion or a forced status). A failed launch does not stop the ones after it.

The release never changes a workflow's status: a workflow the operator paused stays
`paused` while its held judge or retry runs. A launch that is over the usage limit
becomes a quota wait, and counts as released. A callback, Start, Resume, Restart or
an approval that reaches a held operation's work first is the one that goes on: the
release does not launch it again, so a step never has two runs. Callbacks of a
stopped run change nothing.

**What Resume never releases.** A manual review that waits; a workflow the operator
paused, before or during the pause; the planner-only pause (Pause planner stays
on); a quota wait (its own checks work again, and a wait the operator paused stays
paused); a schedule that is not due; steps that are not ticked; draft, failed or
completed workflows.

**The broker.** Before each operation the hub asks the broker whether it answers. At
the resume, at a boot and on each try, nothing is launched while it does not answer,
and nothing fails: `pause` stays `resuming` with its `message`, and the hub tries
again by itself every 3 seconds. There is one timer per Target. It ends when nothing
is left, when the Target is paused again, or when the hub stops. A retry or a
recovery is not counted while it waits.

**Wakes after the release.** The queued wakes are delivered once the held work is
released, in their order, each once, with one log entry each. The planner's own
held step comes before any wake. A wake that arrives while the Target resumes goes
behind them. With the planner-only pause on they stay queued until it is lifted. A
repeated resume sends none again.

**Pause again.** A pause while the Target resumes holds what was not launched yet,
with the same replay data and in the same place in the order. What was launched is
in flight. Any quick sequence of pause and resume, also from two requests at once,
loses nothing and repeats nothing.

**A run the pre-start check stopped.** A run the broker's pre-start check stopped
(`target_paused`) and that the broker started anyway is followed, and its hold is
dropped, if its operation was not launched again yet. After the new launch, the
callbacks of the old run change nothing.

**Restart.** Stopped before the resume was stored: still paused. Stopped after it:
the boot finishes the release once the server listens and the broker answers, and
the wakes go out after that, once each. An operation whose request may have reached
the broker is followed and never sent twice; one that was not sent is launched.
While the Target resumes, the boot's repairs for waiting retries and for running
workflows leave what is held alone. A hub with no paused or resuming Target boots as
it did before.

**Refused while resuming.** What the pause refuses for the Target's own existence and
links (the archive, the deletion, the planner, the workflow links) is refused with
`409 target_resuming` and a message until nothing is left to release. The Target's
status can change in the meantime.

**The page.** Pause Target and Resume Target sit next to Start Target, and the page
shows the Target's `pauseAction` only:

- `pause` shows **Pause Target**; `resume` shows **Resume Target** as the primary
  button; `null`, or no field, shows neither. Never both.
- A press sends one request, also when it is pressed twice. The button says
  **Pausing…** or **Resuming…** meanwhile. Without `client.targets.manage` or
  `client.workflows.execute` it is disabled, and its tooltip names what is missing.
  After an error the message is shown and the state is read again. There is no
  confirmation: both can be undone.
- A block under the actions says the state in words. **Pausing**: nothing new starts,
  and what is still finishing. **Paused**: since when, and what goes on at the resume.
  **Resuming**: what is still to be launched, and the message when it waits. Each
  line names its workflow, which opens it, and what it is (`step 3 · judge`, `next
  step`). Pausing and paused also say that Resume does not approve reviews or lift
  other pauses.
- The pill of the Target says **Pausing**, **Paused** or its status.
- A workflow of a paused Target (a linked one, or its planner) has one line that
  says nothing new starts there until the Target is resumed, with a link to the
  Target.
- Start Target keeps its own rule. Pause planner and Resume planner keep their labels
  and work in every state.

A detail without `pauseAction` (an older hub) gives the page as it was before: no
Pause Target or Resume Target button and no error.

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
| `POST` | `/api/targets/:id/log` | `{ kind, message, milestoneId? }` | 201 `{ entry, target }`; kind `operator` wakes the planner ([Planner](#planner)) |
| `PUT` | `/api/targets/:id/planner` | `{ workflowId }` (null clears it) | `{ target }` |
| `POST` | `/api/targets/:id/planner/pause` | | `{ target }`; wakes queue until resume |
| `POST` | `/api/targets/:id/pause` | `{}` or empty | `{ target, paused }`; 404 `unknown_target`; 409 `target_pause_blocked` (draft, achieved, abandoned, archived): [Pausing a Target](#pausing-a-target) |
| `POST` | `/api/targets/:id/resume` | `{}` or empty | `{ target, resumed }`; 404 `unknown_target`; `resumed: false` for a Target that is not paused: [Resuming a Target](#resuming-a-target) |
| `POST` | `/api/targets/:id/planner/resume` | | `{ target }`, after the queued wakes are delivered in order |
| `POST` | `/api/targets/:id/start` | (none) | `{ target, started, activated }`; 404, 409 `target_start_blocked`, 502 `planner_launch_failed` or `planner_launch_unconfirmed` ([Start Target](#start-target)) |
| `PATCH` | `/api/workflows/:id/milestone` | `{ milestoneId, order? }` (null takes it out) | `{ workflow }` |

The detail (`GET /api/targets/:id`) is `{ id, name, status, displayStatus,
plannerPaused, goal, doneCriteria, instructions, workdirs, releaseTagPattern,
planner: { workflowId, name, status } | null, milestones: [{ id, position,
title, description, createdBy, skipped, status, workflows: [{ id, name, status,
order, progress }], release: { id, version, tag, createdAt } | null }],
releases, log, queuedWakes: [{ id, milestoneId, reason, summary, createdAt }], start: { state, reason, message, at } | null, pause: { state, at, running, held, message } | null, pauseAction: "pause" | "resume" | null, createdAt, updatedAt, archivedAt }`. The pause fields are in [Pausing a Target](#pausing-a-target).
Releases and log are newest first; the log returns at most 200 entries. `start`
is what [Start Target](#start-target) would answer now, computed by the same
function the start route uses.

`POST /api/workflows` and `POST /api/workflows/:id/clone` take an optional
`milestoneId` (an unknown one is a 404 before anything is created). Every
workflow the API returns carries `target: { id, name, paused } | null`, `milestone: {
id, position, title, status } | null`, `milestoneOrder` and `plannerOf: { id,
name, paused } | null`. `paused` is true while that Target's operator pause holds (`pausing` or `paused`), and absent on a hub that predates it.

Errors are `{ error: "<code>", ... }`:

| Status | Code |
| --- | --- |
| 400 | `invalid_target`, with `errors: [{ field, message }]` |
| 401 | `login_required` (no session and no admin token) |
| 403 | `forbidden`, with `permission` (a linked hub whose owner lacks it) |
| 404 | `unknown_target`, `unknown_milestone`, `unknown_workflow` |
| 409 | `milestone_not_empty` (with `workflowIds`), `workflow_is_planner`, `workflow_in_milestone`, `target_start_blocked` (with `reason` and `message`; the start route only), `target_pause_blocked` (with `reason` and `message`; the pause route), `target_paused` and `target_resuming` (with `message`; a change refused while the Target is paused or resuming) |
| 502 | `planner_launch_failed` (refused: nothing was launched), `planner_launch_unconfirmed` (no answer: the broker may have the run); the start route only |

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
permission. Start Target (`POST /api/targets/:id/start`) needs **both**
`client.targets.manage` and `client.workflows.execute`: it changes a Target and
runs the planner's work. A missing one answers 403 with `permission` naming it.
Creating or cloning a workflow with `milestoneId` needs only the create
permission. Pause Target and Resume Target (`POST /api/targets/:id/pause` and
`POST /api/targets/:id/resume`) need both as well. The full table is in
[`docs/hub-permissions.md`](hub-permissions.md#targets).

## UI

- **Targets tab**, right after Workflows (desktop tabs and the phone's bottom
  bar). The list has search, New, a "Show archived" switch and, per Target, its
  display status, "n of m milestones · M<k> title" and a segment bar coloured by
  each milestone's status (skipped ones are left out). An empty hub shows what a
  Target is and a New target button.
- **Target detail**: **Start Target** first in the actions (see [Start
  Target](#start-target)), then **Pause Target** or **Resume Target** ([Pausing a Target](#pausing-a-target),
  [Resuming a Target](#resuming-a-target)), then Pause or Resume planner (or the hint "Create the
  planner with /target" when there is none), Add milestone, Edit goal, Archive and
  Delete; the facts Planner, Agent (the planner's agent, model and reasoning
  effort, e.g. "claude · claude-opus-5-5 · high effort"), Progress and Release
  tags; Goal, Done when
  and Instructions; the milestones with their number, derived status, release,
  "n/m workflows · created by …" and, expanded, their workflows (status and
  steps), Link workflow (only workflows in no Target are offered), Move up, Move
  down and Skip; Releases; the Planner log, newest first. Clicking a workflow
  opens it in the Workflows view. While wakes wait for the planner, a "Queued
  wakes (n)" block lists them (oldest first) and the Planner fact says
  "paused · n queued"; Resume delivers them and the block goes away. The block under the actions says the
  Target's pause in words (Pausing, Paused, Resuming), and the pill says Pausing, Paused
  or the status.
- **Workflow header**: a Target block under the facts. Linked: Target ›
  M<n> · title (both open the Targets tab there), the milestone status,
  "Milestone n of m · workflow i of k" and a chip per workflow of the milestone.
  Change opens Target, Milestone and Position selects. Not linked: "Add to a
  target". A planner: "Planner of <target>". A workflow of a paused Target has one line that
  says nothing new starts there until the Target is resumed, with a link to the Target.
- **Workflow card**: in the Flat view of All workflows, under the directory,
  the Target name and "M<n> · title" with "i/k" on the right; a planner's card
  has a violet "Planner of this target" line. In the rail and the Grouped view
  the card sits in its Target's section instead: numbered by its place in the
  milestone, the module of its name as the title, no Target line; the planner
  is a card labelled "Planner", without a number.
- **Grouped views**: the rail shows a section per milestone with open work
  (`Target · <name> · M<n>`), plus a done milestone for 24 hours after its last
  workflow finished; the planner sits last in the current milestone's section.
  On the All workflows page a Target is one panel: a track with a segment per
  milestone (skipped ones left out), "x of y milestones", "Planner: <status>"
  (and "paused"), the milestones still going with their cards, "Next: M<n>
  title · k more planned", the planner's card and the finished milestones
  folded. The Target stays under Open until it is achieved or abandoned. The
  page reads `GET /api/targets` at most every 10 s while it is Grouped and
  visible, and `GET /api/targets/:id` for an unfolded Target with planned
  milestones; without them it builds the panel from the workflows. See the
  README, "The Workflows view: the rail and All workflows".
- **Filters**: a Target section (All, each Target, Not in a target) with
  faceted counts. A planner is counted under its Target. In the grouped views
  a filter keeps the Target's group whole and dims the workflows that do not
  match.
- **New workflow**: optional Target and Milestone. **Clone**: "Add to the same
  milestone", unchecked by default.

Every write control is disabled, not hidden, when the role lacks the
permission, with the permission as its tooltip.

## Planner

A Target's **planner** is a normal workflow (any agent, model and reasoning
effort) whose conversation context is the Target's charter. Its effort is its
workflow's `effort` (set at creation, then with the workflow page's Effort or
`set_workflow_effort`); left empty it is the CLI default, so the planner reasons
as much as the CLI on that machine is configured to, and changing that
configuration changes it. The levels depend on the planner's agent: `claude`
and `codex` take `low`, `medium`, `high`, `xhigh`, `max`; `copilot` takes
`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; `cursor` and
`free-code` take none, because their effort goes inside the model id (Cursor:
`claude-opus-4-8[effort=high]`, added as a custom model). See
[runners](runners.md#choosing-the-reasoning-effort) for the flag each one gets.
The planner's agent changes the same way as any workflow's: the Agent control on
its page, `PATCH /api/workflows/:id/agent` or the MCP tool `set_workflow_agent`.
A change made while the planner's step runs is applied at the next step, and the
Target page shows the planner's current agent. A held launch of a paused Target
goes out with the new agent when the Target is resumed (see
[runners](runners.md#changing-the-agent)).
It is never in a milestone. It
plans: it creates the workflows of the next milestone (with the
`build-workflow` skill in autonomous mode, every workflow created with
`milestoneId`), starts them, adds, reorders or skips later milestones, records
releases and leaves a `decision` note on every step. It never writes code,
never uses `run-command`, and sends `acceptBypassRisk` only under the operator's
standing yes (below); its brakes are the
operator's memory, the Target's instructions and the Pause button. Between its
steps it sits `completed` with no process alive: the hub **wakes** it.

### The standing yes for `bypassPermissions`

Creating a workflow with `bypassPermissions`, or a standalone step that asks for
more than its workflow has, needs `acceptBypassRisk: true`, the operator's
explicit yes. Nobody can answer a planner, so by default it never sends it and
its workflows run in `auto` or `acceptEdits`. There a standalone review on Codex
has no network, so it cannot comment on the pull request itself.

The operator can give planners a standing yes: a line in the "Hard rules" of the
[memory](memory.md) that says that Target planners may use `bypassPermissions`
and accept its risk. From then on:

- The planner creates its milestones' workflows with `bypassPermissions` when the
  memory's agent settings ask for it. Their standalone steps inherit it.
- **Their agents can run any command on the machine without asking**, in
  workflows that start without the operator.
- It covers the permission mode only: not sandbox `host` in a docker workflow,
  and not `run-command`.
- A Target whose instructions are stricter ("no bypass", `auto`) stays as it is.
- Removing the line takes the yes back for the workflows created from then on.

A planner that runs in `auto` itself may still be refused by its own CLI when it
creates such a workflow; it then falls back and says so in the Target's log. The
hub does not read the memory to decide: the skills and the MCP tool descriptions
carry the rule, and the hub only checks that the flag is there.

### What wakes it

`hub/target-wake.ts` registers one listener on the engine's status writes
(`setWorkflowStatusListener` in `hub/workflow.ts`), so it sees every real
workflow status change: the engine's, the run controls' and the operator's
status override (a re-write of the same status is not a change). When the
workflow is in a milestone, it derives the milestone's status before and after
the change:

- into `done` (from any other status) → a wake with reason `milestone_done`;
- into `failed` → a wake with reason `milestone_failed`, plus a `fail` log entry
  naming the failed workflow(s);
- `POST /api/targets/:id/log` with kind `operator` (the `add_target_note` tool
  with `kind: "operator"`) → a wake with reason `operator_note`.

A milestone's status also moves without any workflow changing its own: a
workflow is linked, moved, unlinked or deleted, or `skipped` is set or cleared.
`hub/targets-store.ts` reports those changes too (`setMilestoneStatusListener`),
and the same two rules apply: unlinking the last running workflow of a milestone
whose others are completed makes it `done` and wakes the planner.

An operator note sent through the Target MCP (`X-Target-Client: mcp`) while the
planner is answering another operator note wakes nobody: it may be the planner's
own, and waking on it could go on forever. It stays in the log, followed by a
`wake` entry that says so. Notes from the Targets tab or the API always wake.

While a Start attempt is in flight, failed, unconfirmed or being cancelled, the
wakes wait. They are delivered when the attempt closes: when its launch is taken,
when the planner's own work supersedes it, or after the Start that retries it
([Start Target](#start-target)).

Only an `active`, unarchived Target with a planner wakes it. Draft, achieved and
abandoned Targets never do (a `fail` entry is still logged), and a Target
without a planner has nobody to wake. Each transition is seen once, so it
queues one wake: a milestone that goes done → running → done wakes twice; the
same transition never twice.

### The queue and pause

Every wake is a `target_wakes` row, written synchronously with the status
change (inside its transaction when it has one), `pending` until a planner
step carries it. Delivery happens right
after, one Target at a time and in queue order; the step and the `delivered`
mark (`delivered_at`, `planner_step_id`) are written together, so a crash never
duplicates a wake. At boot the hub delivers what the previous process left
pending (once it is listening).

While `planner_paused` is 1 (`POST …/planner/pause`), wakes stay pending and
the log gets a `wake` entry `wake queued (planner paused): <reason>` (for
example `milestone_done (M3 "Live status")` or `operator_note`); the detail
lists them in `queuedWakes`. `POST …/planner/resume` delivers them in order
before it answers. Setting a planner (`PUT …/planner`) or editing the Target
(`PATCH`, for example back to `active`) also delivers what is pending. A wake
that cannot be delivered (the planner is archived, say) stays first in the
queue and the log says `wake not delivered: <reason>`, once for as long as the
reason is the same. Unarchiving the planner, or cancelling its schedule,
delivers what it was refusing.

On delivery the log gets a `wake` entry: `M<n> done → planner (step <k>)`,
`M<n> failed → planner (step <k>)` or `operator note → planner (step <k>)`.

**Target pause.** While the whole Target is paused ([Pausing a Target](#pausing-a-target))
no wake is delivered, whichever path asks for it. Each one stays `pending`, in
order, and the log gets `wake queued (Target paused): <reason>` once for it. Resuming delivers
them, in order, once the held work is released ([Resuming a Target](#resuming-a-target)).

### The wake step

The hub appends this step (one workflow per line; the headline, workflows and
release are captured when the milestone changed):

```
Wake: milestone <N> "<title>" is <done|failed>.
Workflows: <name> — <status>, <done>/<total> steps
  <name> — <status>, <done>/<total> steps
Release recorded: <version> (<tag>) | none
Operator notes since your last step: <notes> | none
Decide the next move (planner context, point 3) and act on it.
```

"Operator notes since your last step" lists the `operator` notes written after
the planner's last finished step that did not wake it on their own. For an
operator note the step is:

```
Wake: operator note on target "<name>".
Note: <text>
Decide the next move (planner context, point 3) and act on it.
```

Its acceptance criteria are always: "The Target changed accordingly: the next
milestone has linked, started workflows, or a failed milestone has a recovery
plan running, or the Target is achieved; and a decision note was added to the
Target (add_target_note)." It is an agent step without a subagent, with
`maxRetries: 2`, `retryIntervalSeconds: 15`, `recoverOnFailure: true` and
`maxRecoveries: 2`.

### appendAndRun

`appendAndRun(workflowId, step)` in `hub/workflow.ts` (internal, no route)
appends that step and runs it in the planner's **same session**, without
resetting any earlier step. What it does depends on the planner's status:

| Planner status | What happens |
| --- | --- |
| `completed` or `failed` | Only the pending steps are selected (the new one, and any left unrun), the workflow goes `running` and the engine advances. A failed step stays failed. |
| `running`, `waiting` or `recovering` | The step is ticked into the selection and runs after the current step, the manual-review gate, or whatever the recovery relaunches. |
| `draft` (never started) | The workflow starts with all its pending steps. |
| `paused` (by the operator) | The step is appended and ticked; nothing runs until Resume. |

`startWorkflow` still refuses a completed or failed workflow ("use restart
instead"): a restart resets steps and drops the session, which a wake must
never do. An archived planner refuses the wake (it stays queued).

### The /target skill

[`skills/target/SKILL.md`](../skills/target/SKILL.md) (skills version 17)
creates a Target with the operator, one question at a time: goal, done
criteria, workdirs, instructions, the planner's agent, model and effort (the
live levels of that agent, skipped for Cursor and free-code), the release tag
pattern and the first milestones. Then it creates the Target, its
milestones and the planner workflow (with the planner context), sets the
planner, makes the Target `active` and starts the planner's first step, "Plan
and launch milestone 1.". From then on the hub wakes the planner and the
operator's session can close. It also has `/target status`, `note`, `link`,
`pause` and `resume`. Each milestone's last workflow records the release
(`record_target_release`, version `v0.<N>.0`, the tag from the pattern), with
git tags created only through a tag pipeline named in the memory
(`build-workflow`, §5.5).

## Reporting

The hub reports its Targets to target-server through the activity report
(`/ingest`, [`docs/report-server.es.html`](report-server.es.html) §7), so the
server's dashboard can show them. The events go through the same durable queue
as every other event (`hub/reporter.ts` `emit`, flushed by the daemon) and are
decided by the **effective** report config (`loadEffectiveReportConfig()` in
`hub/remote-config.ts`): a device-linked hub reports to its linked server, an
unlinked one to its legacy URL, and nothing is queued while reporting is off.
The code is `hub/target-report.ts`.

| Kind | `workflow_id` | `data` | When |
| --- | --- | --- | --- |
| `target.snapshot` | `null` | the Target as the dashboard shows it (below) | its snapshot differs from the last one queued |
| `target.log` | `null` | `{ target_id, milestone_id (or null), kind, message, created_at }` | once per `target_log` row |
| `target.removed` | `null` | `{ target_id }` | the Target is deleted |
| `workflow.updated` | the workflow | the existing metadata plus `target_id`, `milestone_id` and `recovery_agent` (an agent id, or `null` for the workflow's own agent) | as before, and when the workflow joins, moves to or leaves a milestone, or when its agent is applied |
| `workflow.agent_changed` | the workflow | `{ from, to, model, effort, step_id, step_number }` (no `agent` key; `step_id` and `step_number` are the first step that runs with the new agent, both `null` when none is pending) | once per applied change, right after `workflow.updated`; never for a pending or cancelled change, nor for a retry of one step |

`session_id` is `null` on the three `target.*` events.

### target.snapshot

```json
{
  "target_id": "…",
  "name": "Example Planner",
  "status": "active",
  "planner_paused": false,
  "goal": "…",
  "done_criteria": "…",
  "planner_workflow_id": "… or null",
  "release_tag_pattern": "example-planner-v0.N.0",
  "milestones": [
    {
      "milestone_id": "…",
      "position": 1,
      "title": "Live status",
      "status": "done",
      "created_by": "planner",
      "skipped": false,
      "workflow_ids": ["…", "…"],
      "release": { "version": "v0.1.0", "tag": "example-planner-v0.1.0", "created_at": "…" }
    }
  ],
  "updated_at": "…"
}
```

- `status` is the Target's stored status (`draft`, `active`, `achieved`,
  `abandoned`); paused is the separate `planner_paused` flag. `planner_paused` is true while either pause is on: the planner-only pause, or the
  operator's whole-Target pause (`pausing` or `paused`, see [Pausing a Target](#pausing-a-target)).
  Under the whole-Target pause no wake reaches the planner. It is false while the
  Target resumes, unless the planner-only pause is on ([Resuming a Target](#resuming-a-target)). `status` stays `active`; the keys do not change.
- Milestones come in position order. Each `status` is the
  [derived status](#derived-milestone-status), `workflow_ids` lists its
  workflows in milestone order, and `release` is its latest release or `null`.
- `updated_at` is the Target's own `updated_at`.
- **Never reported:** `instructions` and `workdirs`. Free-text instructions can
  carry paths and internal rules. Neither are the milestones' descriptions, the
  releases' notes and links, or the wake queue.
- `goal` and `done_criteria` are cut to **600** characters. A cut text ends
  in `…`, which counts as one of the 600.

**When it is sent.** The daemon runs one report pass (`reportTargets`) on every
report tick, right before the flush. It builds every Target's snapshot and
queues the ones that changed. A Target changes in many places: its routes, the
planner's MCP calls, the wakes, a linked workflow's status, a workflow that is
deleted. One pass that compares sees all of them, so there is no emit at each
change. Several changes between two ticks make one snapshot.

**Deduplication.** A snapshot goes out only when the SHA-256 of its data differs
from the last one queued. The digest is kept in memory (the fast path) and in
`targets.reported_digest`, so an unchanged Target is not re-sent after a
restart either. The digest is written in the same transaction as the queued
event, so a snapshot that could not be queued goes out on the next pass (a
`target.log` row's `reported_at` works the same way). Changes that move `updated_at` (a log entry, for example) do
change the snapshot.

### target.log

One event per `target_log` row: the operator's notes, the planner's decisions,
releases, wakes and failures alike. `message` is cut to **500** characters
(ending in `…` when cut). A row is marked `reported_at` once queued and never
sent again. The pass queues at most 500 rows per tick, oldest first. Rows
written while reporting was off, and the rows of a hub that had Targets before
reporting existed, go out on the first pass after reporting is on.

### target.removed

Queued by `DELETE /api/targets/:id` right after the delete, with
`{ target_id }`. The workflows the delete unlinked get a `workflow.updated` with
`target_id` and `milestone_id` both `null`. A Target deleted while reporting is
off is not announced later; the server keeps its last snapshot.

### workflow.updated

`workflowReportMeta` (`hub/workflow.ts`) adds two fields to the existing ones
(`name`, `agent_name`, `agent`, `sandbox`, `image`, `recovery_model`,
`recovery_effort`):

| Field | Value |
| --- | --- |
| `target_id` | the Target of the milestone the workflow is in, or `null` |
| `milestone_id` | that milestone, or `null` |

A Target's planner is in no milestone, so it reports both `null`; the snapshot
names it in `planner_workflow_id`. The event is queued, if the metadata changed,
when `PUT /api/workflows/:id/milestone` links, moves or unlinks the workflow,
when a workflow is created (or cloned) into a milestone, and for the workflows a
Target's deletion unlinks. The startup announce compares against the same
persisted digest (`reported_meta_digest`). Adding the two fields changed every
workflow's digest, so the **first daemon start after the upgrade re-announces
every workflow once**, and then only the ones that change.

### workflow.plan on a linked hub

`reportPlan` (`hub/workflow.ts`) now decides with the effective config too. It
used to read the legacy one, so a hub linked only by device link (no legacy
URL) never sent `workflow.plan`, and the dashboard drew its workflows (a
Target's among them) without steps. An unlinked hub behaves as before.

## Phases

1. **Targets kept by hand**: the model, the API, the MCP tools, the Targets tab
   and the workflow link.
2. **The planner and `/target`** ([Planner](#planner)): the hub wakes the
   planner when a milestone ends (`appendAndRun`), with a queue while it is
   paused; the `/target` skill and the release step of `build-workflow` record
   releases.
3. **target-server**: the read-only Targets view on the server and the
   `target.*` report events (the hub side is [Reporting](#reporting)).
