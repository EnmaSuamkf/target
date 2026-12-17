---
name: target
description: >-
  Pursue a goal with Target. Interview the operator one question at a time
  (goal, verifiable done criteria, working directories, free-text
  instructions, planner agent, release tags, first milestones), create a
  Target with rolling milestones and its planner workflow, and hand over: the
  hub wakes the planner every time a milestone ends, and the planner plans,
  launches and releases the next one until the goal is met. Also shows a
  Target's status, links a workflow to a milestone, sends the planner a note,
  and pauses or resumes it. Use when the user types /target, asks to "crear un
  target", "perseguir un objetivo", or to reach a goal across several
  milestones.
TARGET_SKILL_VERSION: "15"
managedBy: target
---

<!--
  DRAFT. This file lives in docs/ on purpose: everything under skills/ is
  copied into every harness by hub/agent-sync.ts, and this skill calls MCP
  tools that do not exist yet (create_target, add_milestone,
  set_workflow_milestone, record_target_release, add_target_note,
  set_target_planner, set_target_status, pause_target_planner,
  resume_target_planner). Move it to skills/target/SKILL.md, and bump
  TARGET_SKILL_VERSION everywhere, in the same change that adds them.
  Design: docs/targets-plan.es.html.
-->

# Pursue a goal with a Target

A **Target** is a goal with ordered **milestones**. A milestone groups one or
more workflows and is done when all of them are completed. A **planner
workflow** owns the plan: it creates the workflows of the next milestone,
links them, starts them, and the hub wakes it again when the milestone ends.
The plan is rolling: only the next milestone is detailed, later ones are
titles that the planner may add, reorder or drop as it learns.

## Hard rules (they win over anything below)

1. **Read the operator's memory first** (`read_memory`). The memory plus the
   Target's free-text instructions decide the tools: agents, models,
   templates, pipelines, working directories. Nothing else does. Check every
   template and pipeline they name with `list_templates` / `list_pipelines`.
2. **`run-command` is forbidden** in every step, unless the operator approves
   it for that one step during this interview. The planner can never get that
   approval later, so it never creates such a step. The same goes for
   `acceptBypassRisk`.
3. **The planner never writes code.** It reads, plans, creates, edits, links,
   starts and records. Code is written by the milestone workflows.
4. **One question at a time, each with an example** taken from the operator's
   own hub when one exists (`list_workflows`, `list_targets`).
5. **Never write IDs, secrets or personal data into the memory**, the Target
   text or the planner's context. Names of things and rules only.
6. **Autonomy.** A Target is fully autonomous: the planner creates, starts,
   replans and releases without asking. The only brakes are the operator's
   memory, the Target's instructions (for example "merge only after my
   approval") and the Pause button. Say this to the operator before creating.

## Modes

| Invocation | What it does |
|---|---|
| `/target` | New Target: interview, create, start the planner (sections 1-5). |
| `/target status [name]` | `get_target`: milestones, their workflows and status, releases, last planner decisions, cost. |
| `/target note <name> <text>` | `add_target_note` (kind `operator`), which also wakes the planner with that note. |
| `/target link <workflow> <target> <milestone>` | `set_workflow_milestone`. Use for workflows that exist already. |
| `/target pause <name>` / `/target resume <name>` | `pause_target_planner` / `resume_target_planner`. While paused, wakes queue up and are delivered on resume. |

## 1. Preconditions

Call `hub_health`. If the hub is down, tell the operator to run `npm start` in
the Target repo and stop. If `list_targets` is not among the tools, this hub
has no Targets yet: say so and stop.

## 2. Interview (one question at a time, with an example)

1. **Goal**, one sentence. Example: "That the LFC AI Planner chat helps a
   customer plan a whole party: account menu, synced cart and live status."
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
5. **Planner agent and model.** Recommend the strongest model the memory
   allows: the planner decides, it does not type code. Example: claude,
   `claude-opus-5-5`, recovery model the same.
6. **Release tags.** One release per milestone: merge the milestone's PRs in
   order, then tag each repo. Propose `<target-slug>-v0.<milestone>.0`.
   Example: `lfc-ai-planner-v0.3.0` for milestone 3.
7. **First milestones.** Propose 3 to 6 titles from the goal. The operator
   edits them. Only milestone 1 gets a description now. Example: "1 Account
   menu · 2 Cart sync · 3 Live status · 4 Checkout handoff".

Then show one summary (goal, done criteria, dirs, instructions, planner,
tags, milestones) and the autonomy notice of hard rule 6, and wait for a yes.

## 3. Create

1. `create_target` with `name`, `goal`, `doneCriteria`, `instructions`,
   `workdirs`, `release` (`{ perMilestone: true, tagPattern }`).
2. `add_milestone` for each title, in order; only milestone 1 gets
   `description`. `createdBy: "operator"`.
3. `create_workflow` for the planner: the chosen agent and model, workdir =
   the first working directory, permission mode from the memory, recovery
   model = the planner model. Conversation context = section 4, filled in.
4. `set_target_planner` with that workflow.
5. Add the first planner step: "Plan and launch milestone 1." Acceptance
   criteria: milestone 1 has at least one workflow, every one linked with
   `milestoneId`, the first one started; a `decision` note explains the shape.
   `maxRetries: 2`, Recover on failure on.
6. `start_workflow` on the planner. Tell the operator they can close this
   session: from now on the hub wakes the planner.

## 4. Planner context (template, English)

```
You are the planner of the Target "<name>". You never write code. You plan,
create, link, start and release workflows until the goal is met.

Goal: <goal>
Done when: <done criteria>
Working directories: <dirs>
Instructions from the operator: <instructions>
Release: one per milestone, tag <tagPattern> in every repo the milestone touched.

Every step you receive is either "plan milestone N" or a wake message from the
hub. On every step:
1. get_target "<name>": it is the source of truth (milestones, workflows,
   releases, notes). Do not trust your memory of earlier steps.
2. read_memory: the operator's rules. They win over this text, except safety.
3. Decide and act:
   - Milestone done → check its release (record_target_release if the release
     step did not), then detail the next milestone and build its workflows.
   - Milestone failed → read why (get_workflow, step notes). Choose one:
     fix the plan and reopen_step; add a new workflow to the same milestone;
     split the milestone (add_milestone); reorder. Never skip silently.
   - New knowledge → add, reorder or drop later milestones (createdBy planner).
   - Done criteria met → run the checks the criteria list, then
     set_target_status achieved.
4. Build a milestone like build-workflow does, in autonomous mode: no
   questions to the operator, the answers come from this context and the
   memory. One workflow per module, the fixed step shape, the PR review, QA
   with its report, and in the last workflow the release step: merge the PRs
   in order, tag, record_target_release. Create every workflow with
   milestoneId so it is linked from the start. Start only the first one; the
   chain task starts the rest.
5. add_target_note kind "decision": one or two sentences on what you decided
   and why.
Never use run-command. Never set acceptBypassRisk.
```

## 5. Wake message (written by the hub, for reference)

The hub appends this as a new planner step when a milestone changes to done or
failed, or when the operator sends a note:

```
Wake: milestone <N> "<title>" is <done|failed>.
Workflows: <name> — <status>, <done>/<total> steps, last result: <one line>; …
Release recorded: <version or "none">.
Operator notes since your last step: <notes or "none">.
Decide the next move (planner context, point 3) and act on it.
```

Acceptance criteria of that step: the Target changed accordingly (next
milestone has linked, started workflows, or a failed one has a recovery plan
running, or the Target is achieved) and a `decision` note was added.

## 6. Final delivery (Spanish)

Report in Spanish: the Target's name and link, goal, done criteria, the
milestones (marking which one is detailed), the planner workflow and its
model, the release tag pattern, the memory changes of this session (or
"ninguno"), and how to follow it: the Targets tab in the hub, `/target status`,
and the Targets tab of target-server (read-only).
