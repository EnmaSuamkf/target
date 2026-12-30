---
name: target
description: >-
  Pursue a goal with Target. Interview the operator one question at a time
  (goal, verifiable done criteria, working directories, free-text
  instructions, planner agent, model and effort, release tags, first
  milestones), create a
  Target with rolling milestones and its planner workflow, and hand over: the
  hub wakes the planner every time a milestone ends, and the planner plans,
  launches and releases the next one until the goal is met. Also shows a
  Target's status, links a workflow to a milestone, sends the planner a note,
  and pauses or resumes it. Use when the user types /target, asks to "crear un
  target", "perseguir un objetivo", or to reach a goal across several
  milestones.
TARGET_SKILL_VERSION: "22"
managedBy: target
---

# Pursue a goal with a Target

A **Target** is a goal with ordered **milestones** 1..N. A milestone groups one
or more workflows and is done when all of them are completed. A **planner
workflow** owns the plan: it creates the workflows of the next milestone,
links them, starts them, and the hub wakes it again when the milestone ends.
The plan is rolling: only the next milestone is detailed, later ones are
titles that the planner may add, reorder or skip as it learns.

What the hub does on its own (docs/targets.md, "Planner"): when a milestone of
an **active** Target becomes `done` or `failed`, or the operator adds a note of
kind `operator`, it appends a step (a "wake") to the planner workflow and runs
it in the planner's own session, without restarting it. While the planner is
paused, wakes queue up and are delivered in order on resume. Draft, achieved
and abandoned Targets never wake anybody.

## Hard rules (they win over anything below)

1. **Read the operator's memory first** (`read_memory`). The memory plus the
   Target's free-text instructions decide the tools: agents, models,
   templates, pipelines, working directories. Nothing else does. Check every
   template and pipeline they name with `list_templates` / `list_pipelines`.
2. **`run-command` is forbidden** in every step, unless the operator approves
   it for that one step during this interview. The planner can never get that
   approval later, so it never creates such a step. `acceptBypassRisk` needs the
   operator's explicit yes in this conversation, and only covers what they said
   yes to here. The planner sends it only under the operator's **standing yes**:
   a line in the memory's "Hard rules" that says that Target planners may use
   `bypassPermissions` and accept its risk. Without that line it never sends it.
3. **The planner never writes code.** It reads, plans, creates, edits, links,
   starts and records. Code is written by the milestone workflows.
4. **One question at a time, each with an example** taken from the operator's
   own hub when one exists (`list_workflows`, `list_targets`).
5. **Never write IDs, secrets or personal data into the memory**, the Target
   text or the planner's context. Names of things and rules only. The planner
   finds its Target by name (`list_targets`), never by a stored id.
6. **Autonomy.** A Target is fully autonomous: the planner creates, starts,
   replans and releases without asking. The only brakes are the operator's
   memory, the Target's instructions and the Pause button. Merges are automatic:
   the last workflow of each milestone has no manual review on its PR and merge
   steps, and it merges the earlier workflows' PRs and then its own. A review
   step of its own is added only when the operator must load or check something
   before a merge, or when they ask for approval ("merge only after my
   approval"). Say this to the operator before creating.
7. **This skill never writes the memory.** When the operator decides something
   reusable (an agent setting, a pipeline for a role, a project rule), propose
   one line in the memory's format, in English (`- <rule> (YYYY-MM-DD; why:
   <reason>)`), with its section, and tell them where to save it: Catalog →
   Memory in the hub (the build-workflow and create-workflow skills can also
   write it, after their yes). Hard rule 5 applies to the line.

**Language**: questions to the operator and the final delivery in Spanish;
everything written into Target (Target fields, milestones, the planner's name,
context and steps, notes) in English.

## Modes

| Invocation | What it does |
|---|---|
| `/target` | New Target: interview, create, start the planner (sections 1-5). |
| `/target status [name]` | `list_targets` (`q` = the name; without one, list them all), then `get_target` with the Target's `targetId`: status, milestones with their workflows and status, releases, the last `decision` entries of the log, queued wakes, and the planner workflow's status. |
| `/target note <name> <text>` | `add_target_note` with `kind: "operator"` and the text as `message`. On an active Target with a planner, this wakes the planner with that note (queued while it is paused). |
| `/target link <workflow> <target> <milestone>` | `set_workflow_milestone` with `workflowId`, `milestoneId` (from `get_target`, by position or title) and an optional `order`; `milestoneId: null` takes it out. Use it for workflows that exist already. A Target's planner can never be linked (409 `workflow_is_planner`). |
| `/target pause <name>` / `/target resume <name>` | `pause_target_planner` / `resume_target_planner` with the `targetId`. While paused, wakes queue up; resume delivers them in order. |

Every mode resolves names with `list_targets` / `list_workflows` first. When a
name matches more than one, ask which one (rule 4).

## 1. Preconditions

Call `hub_health`. If the hub is down, tell the operator to run `npm start` in
the Target repo and stop. If `list_targets` is not among the tools, this hub
has no Targets yet: say so and stop. Then, in parallel: `read_memory` (rule 1),
`list_runners`, `list_templates`, `list_pipelines`, `list_workflows`,
`list_targets` (names already taken, and examples for the questions).

## 2. Interview (one question at a time, with an example)

1. **Name and goal**, one sentence. Example: "LFC AI Planner — that the chat
   helps a customer plan a whole party: account menu, synced cart and live
   status."
2. **Done criteria**, checks someone else can run. Example: "the three flows
   work in shop and core; lint, test and build green; browser QA at 390 and
   1440 px passes; one release per milestone". Refuse vague criteria ("it
   works well") and propose concrete ones.
3. **Working directories / repos.** Example: `~/Documentos/laFeriaDelCotillon/shop`
   and `.../core`. Check they exist with `list_dirs`.
4. **Instructions (free text).** First show what the memory already decides
   (Agent settings, Roles → templates and pipelines). Ask only for what is
   different for this Target. Example: "claude sonnet for dev, codex for the
   PR review, no Docker, never touch the payments module".
5. **Planner agent, model, effort, Recovery agent and permission mode.** The Recovery agent's first option is **Workflow's agent**, then the installed runners. Recommend the
   strongest model the memory allows: the planner decides, it does not type
   code. Only runners with `installed: true` and models from their
   `models[]`. Example: claude, `claude-opus-5-5`, Recovery agent **Workflow's agent** (the first option; another installed runner only when the operator asks), recovery model the same.
   **Right after the model, its effort**: `CLI default` or one of that
   runner's `efforts[]` from `list_runners`, in that order (recommend what the
   memory says, otherwise a high level such as `high` or `xhigh`: planning is
   reasoning). CLI default means no effort is sent and the planner runs with
   whatever the CLI on this machine is configured with, so changing that
   configuration changes every workflow without an effort of its own. Skip the
   question when the runner's `efforts[]` is empty (`cursor`, `free-code` take
   the effort inside the model id) or when the runners carry no `efforts[]` at
   all (an older hub). The recovery effort is the same level unless the
   operator says otherwise. The permission mode comes from the memory;
   `bypassPermissions` needs the operator's explicit yes here (rule 2), and
   that yes covers the planner workflow only. When the memory carries the
   standing yes for planners (rule 2), recommend `bypassPermissions` for the
   planner too: in `auto` its own CLI may refuse to create workflows that run
   with more permissions than it has. Say in the summary whether the planner's
   workflows will run with `bypassPermissions`, that is, any command on this
   machine without asking.
6. **Release tags.** One release per milestone, version `v0.<N>.0` (N = the
   milestone's position): merge the milestone's PRs in order, then tag each
   repo through the tag pipeline the memory names. Propose the pattern
   `<target-slug>-{version}`, where `{version}` becomes `v0.<N>.0`. Example:
   `lfc-ai-planner-{version}` → `lfc-ai-planner-v0.3.0` for milestone 3.
7. **First milestones.** Propose 3 to 6 titles from the goal. The operator
   edits them. Only milestone 1 gets a description now. Example: "1 Account
   menu · 2 Cart sync · 3 Live status · 4 Checkout handoff".

Then show one summary (name, goal, done criteria, dirs, instructions, planner
with its agent, model and effort, tag pattern, milestones) and the autonomy notice of hard rule 6, and wait for a
yes. Create nothing before it.

## 3. Create

1. `create_target` with `name`, `goal`, `doneCriteria`, `instructions`,
   `workdirs` (array) and `releaseTagPattern`. It starts as `draft`.
2. `add_milestone` for each title, in order, with `targetId` and `title`; only
   milestone 1 gets `description`. `createdBy: "operator"`.
3. `create_workflow` for the planner: `name` "<Target name> · planner", the
   chosen `runner`, `model` and `recoveryModel` (= the planner model), `recoveryRunner` only when the operator chose another Recovery agent,
   `effort` and `recoveryEffort` (the chosen level; both left out for CLI
   default or an agent without levels), `workdir`
   = the first working directory, `sandbox` and `permissionMode` from the
   memory (`acceptBypassRisk: true` only after the yes of question 5). No
   `milestoneId`: a planner is never in a milestone.
4. `set_conversation_context` on it with section 4, filled in.
5. `add_step`, the first planner step: description "Plan and launch milestone
   1." Acceptance criteria: "Milestone 1 has at least one workflow, every one
   linked with milestoneId and the first one started; a decision note
   (add_target_note) explains the shape of the milestone." `useSubagent: false`,
   `maxRetries: 2`, `retryIntervalSeconds: 15`, `recoverOnFailure: true`,
   `maxRecoveries: 2`.
6. `set_target_planner` with `targetId` and the planner's `workflowId`.
7. `set_target_status` with `status: "active"`. Only an active Target wakes
   its planner.
8. `start_workflow` on the planner with `stepIds` = that step (an empty list
   runs nothing). Tell the operator they can close this session: from now on
   the hub wakes the planner.

## 4. Planner context (template, English)

```
You are the planner of the Target "<name>". You never write code. You plan,
create, link, start and release workflows until the goal is met.

Goal: <goal>
Done when: <done criteria>
Working directories: <dirs>
Instructions from the operator: <instructions>
Release: one per milestone, version v0.<N>.0 (N = the milestone's position),
tag <releaseTagPattern> with {version} replaced, in every repo the milestone
touched.

Every step you receive is either "Plan and launch milestone 1." or a wake from
the hub ("Wake: milestone <N> ... is done|failed" or "Wake: operator note ...").
On every step:
1. list_targets with q "<name>", take the Target with exactly that name, then
   get_target with its targetId: it is the source of truth (milestones, their
   workflows and status, releases, log). Do not trust your memory of earlier
   steps, and never write its id anywhere.
2. read_memory: the operator's rules. They win over this text, except safety.
3. Decide and act:
   - Milestone done → check its release (get_target releases). If the release
     step did not record it, record_target_release with version v0.<N>.0 and
     the tag from the pattern; tags are created only through the tag pipeline
     the memory names in "Roles → templates and pipelines", and without one
     add the note "tag pending: no tag pipeline in the memory". Then detail
     the next milestone (update_milestone description) and build it (point 4).
   - Milestone failed → read why (get_workflow, its step notes). Choose one:
     fix the plan and reopen_step; add a new workflow to the same milestone
     (create_workflow with its milestoneId); split the milestone
     (add_milestone, createdBy "planner"); reorder (move_milestone). Skipping
     (update_milestone skipped true) needs a decision note that says why.
     Never skip silently.
   - Operator note → treat it as the operator's instruction for this Target,
     within the memory's safety rules, and act on it.
   - New knowledge → add, reorder or skip later milestones (createdBy planner).
   - Done criteria met → check each criterion against the evidence (QA
     reports, releases, workflow results); when one needs running, build a
     verification milestone for it. When all hold: set_target_status achieved.
4. Build a milestone with the build-workflow skill in autonomous mode: invoke
   it with arguments that name this Target, the milestone and the word
   "autonomous", for example: build-workflow target "<name>" milestone <N>
   autonomous. It asks the operator nothing: the answers come from get_target
   and the memory. It creates every workflow with milestoneId, so each one is
   linked to the milestone from the start, uses its fixed step shape (PR
   review, QA with its report) and ends the milestone's last workflow with
   the release step (merges in order, the tag through the tag pipeline,
   record_target_release). Start only the first workflow; its chain task
   starts the rest. The last workflow's PR and merge steps have manualReview
   false: once its review, CI and QA pass, it releases the merges of the
   earlier workflows, in execution order, and then does its own. Only when the
   operator must load or check something first (for example a production
   setting), or the instructions ask for their approval, add one agent step
   with manualReview true, before the release step, that says what to check.
5. add_target_note with kind "decision": one or two sentences on what you
   decided and why.
Never use run-command. Never write the memory. Never write code. Send
acceptBypassRisk only when a line in the memory's "Hard rules" says that Target
planners may use bypassPermissions and accept its risk (the operator's standing
yes), only for this Target's workflows and their standalone steps, and never
when the instructions above are stricter. Without that line, never send it.
```

## 5. Wake message (written by the hub, for reference)

The hub appends this as a new planner step when a milestone becomes done or
failed (one workflow per line):

```
Wake: milestone <N> "<title>" is <done|failed>.
Workflows: <name> — <status>, <done>/<total> steps
  <name> — <status>, <done>/<total> steps
Release recorded: <version> (<tag>) | none
Operator notes since your last step: <notes> | none
Decide the next move (planner context, point 3) and act on it.
```

and this one for an operator note:

```
Wake: operator note on target "<name>".
Note: <text>
Decide the next move (planner context, point 3) and act on it.
```

Acceptance criteria of every wake step: "The Target changed accordingly: the
next milestone has linked, started workflows, or a failed milestone has a
recovery plan running, or the Target is achieved; and a decision note was added
to the Target (add_target_note)." The step runs without a subagent, with 2
retries and Failure recovery on.

## 6. Final delivery (Spanish)

Report in Spanish: the Target's name, goal and done criteria, the milestones
(marking which one is detailed), the planner workflow with its agent, model
and effort (or "CLI default"), the release tag pattern, the memory lines proposed in this session (or
"ninguna"), and how to follow it: the Targets tab in the hub, `/target status`,
`/target note`, the Pause button, and, on a hub linked to target-server, its
read-only Targets view.
