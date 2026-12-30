---
name: build-workflow
description: >-
  Plan and create a multi-module program in Target and ClickUp: one ClickUp epic
  (Spanish) plus one Target workflow per module, each with its own ClickUp task,
  a fixed step shape (checkout, install, one or more dev steps, lint, install,
  test, build, serve, QA with an HTML report committed to <module>/QA/, stop,
  PR, merge), an optional PR review that opens the PR before QA (a standalone
  /code-review that comments on it, a fix step by the workflow's agent that
  commits, pushes and answers each comment, lint/install/test/build, then
  serve, QA and stop, and a PR update that pushes the QA report and holds the
  merge gate), sequential chaining between workflows, PRs held unmerged until every
  module has passed QA (optionally released and merged in order by the last
  workflow, without the operator's approval), an optional Slack message at
  the end of the program, and a final per-workflow delivery summary. Use when the
  user asks to build a workflow/program/epic across several repos or modules,
  "una épica con un workflow por módulo", or invokes build-workflow. It also
  builds one milestone of a Target: every workflow linked with milestoneId,
  ClickUp optional, a release step that records the milestone's release, and an
  autonomous mode (no questions) when the Target's planner calls it.
TARGET_SKILL_VERSION: "22"
managedBy: target
---

# build-workflow

## Hard rules (read these first; they win over anything below)

1. **Read the operator's memory first.** Before your first question, call the Target MCP tool `read_memory` (without the MCP: `GET <hub>/api/memory/workflows` with the hub's admin token). It holds the operator's standing rules for Target workflows: agent settings, which template or pipeline fills each role, what to do when one is missing, lessons and per-project notes. What it says is the operator's decision and **overrides this skill's defaults**, except the safety rules (secrets, production and customer data, merge gates). Check every template and pipeline it names with `list_templates` / `list_pipelines`; when one no longer exists, tell the operator and propose fixing the memory (rule 4).
2. **`run-command` is forbidden** in every step, unless the operator explicitly approves it for that one step and the reason is written in the step. When no template or pipeline fits a role, draft one with `create_pipeline` (English YAML), tell the operator it stays untrusted until they approve it in Catalog → Pipelines, and ask. Never put inline bash or any other shell command in a step's text, inputs or tasks.
3. **The templates/pipelines mapping is a question to the operator**, not an announcement: show which template or pipeline you would use for each role (the memory's choice first, then what you found) and ask them to confirm or change it (§2 point 8).
4. **Propose memory entries, never write them on your own.** When the operator corrects you or decides something reusable (an agent setting, the pipeline for a role, a lesson, a project rule), propose **one** entry: section + the exact line + why. The line uses the memory's format, in English: `- <rule> (YYYY-MM-DD; why: <reason>)`. Before proposing it:
   - read the memory again (`read_memory`) and look for lines on the same subject that say something different;
   - if there is one, show both, "Already written (<section>, <date>): … / New: …", and offer: 1) replace the old line, 2) keep both, each with its scope, 3) save nothing.

   Write only after the operator's yes, with `update_memory` (`baseVersion` = the version you just read, `source: "build-workflow"`, `operatorApproved: true`, a short `reason`). One question at a time. On a 409, read the memory again and check the line once more.
5. **Never write IDs, secrets or personal data into the memory**: no workflow, ClickUp or step IDs, no tokens or passwords, no names of people. Write names of things and rules.
6. **The creation summary lists the memory changes of this session** (section and line, or "none"); so does the final delivery (§10).
7. **Autonomous mode (§11.3) asks nothing and escalates nothing.** When the caller is a Target's planner, no question goes to the operator: the answers come from `get_target` and the memory. Rules 3 and 4 then work without the operator: the memory's mapping is taken as is, and memory lines are only proposed in a Target note (never written). `acceptBypassRisk` is sent only under the operator's **standing yes** for planners, a line in the memory's "Hard rules" (§11.3 says which line counts and what it covers); without that line it is never sent. `run-command` stays forbidden (rule 2: there is nobody to approve it).

You plan a **program**: one change that spans several modules (repos). You create:

- **ClickUp**: one epic + one task per module (subtasks of the epic).
- **Target**: one workflow per module. One module = one workflow = one phase = one PR.

Other agents run the workflows later. They only see the workflow's conversation context and the step text. Nothing from this chat carries over, so everything they need goes into those two places.

The skill is generic. It has no built-in modules, branches, or ports: you always ask the operator for them.

**A Target's milestone.** When the program is one milestone of a Target (the arguments name a Target and a milestone, or the operator links it), §11 applies on top of everything here: every workflow is created with `milestoneId`, ClickUp becomes optional, and the milestone's last workflow records the release. When the caller is the Target's planner and the arguments say `autonomous`, §11.3 replaces the questions of §2.

## 0. Rules that apply to everything

**Language**

| What | Language |
|---|---|
| Workflow names, step text, acceptance criteria, pipelines, Target notes | English |
| QA report (`report.html`) | English |
| QA note for the operator (what to test by hand) | English, short, plain |
| ClickUp epic and tasks | Spanish |
| Slack message at the end (§5.2) | The language the operator chooses (default Spanish) |
| Questions to the operator and the final summary | Spanish |

**Interview**: ask **one question at a time** (`AskUserQuestion` in Claude Code, `AskQuestion` in Cursor; otherwise in chat). Put the recommended option first. Don't re-ask anything the request already answers. Create **nothing** until the interview is done.

**No hand-run commands in Target steps**: every command (checkout, install, lint, test, build, serve, stop, PR, merge, HTTP checks, packaging) runs through a **Target template or pipeline**. `run-command` (a pipeline that runs whatever text it is given) does not count as one: it needs the operator's yes for that step (hard rule 2). Agents only edit code, read reports, write the QA report, drive the browser with free-browser for QA, and update ClickUp/Target through their MCPs. The ClickUp MCP is only for ClickUp. One exception: the **QA step** (§5 step 9) may run this module's own QA case scripts under `QA/` (e.g. `node QA/<slug>/api-cases.mjs`, with `QA_BASE_URL`) and single jest files (`npx jest <path>`) against the servers already running. It still never starts, stops or restarts services, installs, builds or commits. A second exception: the **PR review fix step** (R2, §5.4) commits and pushes its own fixes to the feature branch and replies to the review comments with `gh`.

**Data safety**: never use real store/customer data. Never change or delete data that already existed (products, customers, orders, settings). Never send real email. If QA has to change a setting, record it, then restore it, and log it in the report. If a case needs data that doesn't exist, QA creates **disposable QA data**: every record's name/slug starts with `QA-`, it is created through the local API or seeds of the local environment, and it is deleted at the end of QA. All of it is logged in the report.

## 1. Preconditions

1. Load the `create-workflow` skill if it is available and follow its interview and rules (live runners/models/sandboxes, permission modes, `bypassPermissions` confirmation, self-contained context, acceptance criteria). If it is not available (for example in Cursor), apply these rules directly:
   - `hub_health` must pass. If it doesn't, tell the operator to run `npm start` in the Target repo, and stop.
   - Only offer runners with `installed: true`, sandboxes with `available: true`, models from that runner's `models[]` (or CLI default), and efforts from that runner's `efforts[]` (or CLI default; no effort question when the list is empty).
   - Context and steps must be self-contained. Forbidden: "as discussed", "see above", "the user said".
2. Run these in parallel: `read_memory` (hard rule 1), `list_runners`, `list_templates`, `list_pipelines`, `list_workflows` (to avoid duplicate names). Check every template and pipeline the memory names against the lists.
3. Confirm that the ClickUp MCP responds (`clickup_get_workspace_hierarchy`). A Target program without ClickUp (§11.2) skips this check.
4. A Target program (§11): `list_targets`, then `get_target` for its Target. The milestone must exist (`add_milestone` first when the planner adds one).

## 2. Interview (one question at a time)

Ask in roughly this order and skip what is already known:

1. **Program goal**: what changes, why, and what "done" looks like for the whole program.
2. **Root folder and modules**: absolute root path (it may not be a git repo; each module is). For each module:
   - name, absolute path, base branch (`main`/`master`/…)
   - does it have a server? Which **port** for serve? (Always confirm ports before creating anything.)
   - QA type: `api` (endpoints through pipelines), `browser` (free-browser at 390 px and 1440 px), or `none` (library: validated by lint, test and build only)
   - **QA dependencies**: which other modules must be running, or installed from their feature branch, for this module's QA (e.g. "shop needs server API on :3000, core packed from its feature branch")
   - safe-run flags for its server (e.g. mail transport `file`, no deleting or resending real subscriptions)
   - **project QA rules**: before asking, read the module's `AGENTS.md` / `CLAUDE.md` (and those of its QA dependencies). Extract its QA environment (which database or environment QA must use, how serve connects to it, guards), test-data policy (what QA may create or change, prefixes, what must be restored), test accounts, and side effects to keep off. Ask the operator only for what those files don't cover. Never copy connection strings or secrets: only names of env vars/secrets.
3. **Per-module plan**: the parts of each module's task. Each part becomes one dev step with its own acceptance criteria.
3b. **Contract between modules** (required when there is more than one module). Before writing any step or case, build the contract table and show it to the operator:

   | # | Provider module | What it exposes (endpoint + method, response field, payload, translation key, library export, config) | Provider dev step | Consumer module(s) | Consumer dev step / QA cases that use it |
   |---|---|---|---|---|---|

   Rules:
   - Go through **every** consumer dev step and **every** QA case and list what each needs from another module (fields the UI reads, endpoints it calls, keys it shows, data it needs to exist). Each need is one contract row.
   - Each row must have a **provider dev step** whose acceptance criteria name that item exactly (same field/endpoint/key name, type and default). If no dev step provides it, that's a **gap**: ask the operator whether to add it to the provider module's plan, or remove it from the consumer (dev step and QA cases). Never leave a gap for QA to find.
   - Providers run before their consumers. A consumer never tests something its provider wasn't asked to build.
   - A QA case may only check behaviour that comes from this module's dev steps plus contract rows provided by earlier workflows.
4. **Execution order**: sequential by default, in the order the operator gives, and always consistent with the contract (providers first). If you think parallel is better, propose it and justify it (no shared QA dependencies, no integration to test). The operator decides.
4b. **Who merges the earlier PRs** (only when the program has more than one workflow). Explain it in Spanish, then ask:
   - `El último workflow mergea todo (Recomendado)`: **nobody approves a PR**. The last workflow's PR and Merge steps have `manualReview: false`; between them it has a **release step** (§5.1) that, once its review, CI and QA passed, releases the PR step of every earlier workflow with `continue_step`, in execution order, waits until that workflow's Merge step is done, and only then goes on to the next one; its own Merge runs last. When the operator must load or check something before the merges (a production setting, for example), or wants to approve them, add the **confirmation step** of §5.1.
   - `Cada PR a mano`: every PR step keeps its manual review and the operator approves them one by one in execution order (no release step).
5. **Feature branch name** per module (or a pattern such as `feat/<slug>`), and which pipeline creates it (see §4).
6. The `create-workflow` questions: agent → model → **effort** → sandbox → subagent yes/no → permission mode → **Failure recovery** (recommend what the memory's "Agent settings" section says, first) (which steps get "Recover on failure", their Max recoveries, the Recovery agent (**Workflow's agent** first), the Recovery model and the Recovery effort; explain it as `create-workflow` does). Recommend it for the dev steps and for the QA step (§7.2), and for the serve and QA gate steps. The workdir is each module's path. Use **no template at create time**: this skill builds the steps itself. Ask whether the same choices apply to every module or differ per module. The effort is asked right after the model, with `CLI default` first and then the live `efforts[]` of that agent from `list_runners`, in order; skip it when that list is empty (`cursor`, `free-code` take the effort inside the model id). Say that CLI default is whatever the CLI on that machine is configured with, so changing it there changes every workflow without an effort of its own. Send the answers as `effort` and `recoveryEffort` in `create_workflow` (left out for CLI default).
6b. **Other standalone steps** (optional, default none; the QA step is standalone by default and needs no question). Ask only when the operator mentions them, or when you have a concrete reason to propose one, such as an independent review of a module's change by another model. Say in one line what it would add and where it goes (§5.3). If they accept, ask for its agent, model, effort (`standaloneEffort`), permissions and sandbox as `create-workflow` does: live options only, "inherited from the workflow" first. The PR review (6c) is asked separately.
6c. **PR review** (§5.4). Explain it in Spanish in two lines: the PR opens right after the tests, **before QA**; a standalone step reviews it with `/code-review medium --comment` (it leaves the findings as comments on the PR and never fixes anything), the workflow's agent fixes what it found, commits and pushes the fixes and answers each comment, lint/install/test/build run again, and then QA tests the reviewed code. After QA a PR update pushes the QA report (and whatever QA fixed) and holds the merge gate. What QA fixes is not code-reviewed (QA re-tests it and CI checks it), and CI runs on the PR more than once. Then ask, **one question at a time**:
   1. `Sí (Recomendado)` / `No`. With `No`, the shape stays as in §5 and the questions below are skipped.
   2. **Agent** of the review step: live runners with `installed: true` only. Put `claude` first (Recommended): `/code-review` is a Claude Code skill; with another runner the step reviews by instructions instead (§5.4).
   3. **Model**: from that runner's `models[]`, a strong model first (Recommended), e.g. the newest Opus.
   4. **Effort**, right after the model: the first option is `Inherited from the workflow (<its effort, or CLI default>)` when R1 runs the workflow's agent, otherwise `CLI default`; then that runner's live `efforts[]` from `list_runners`, in order; recommend `xhigh` when the runner lists it. R1 runs with it: a chosen level is sent as `standaloneEffort` on the R1 step, and the hub passes it to the CLI as that agent's own flag. Leaving `standaloneEffort` out does **not** always mean the CLI default: on the workflow's agent R1 then inherits the workflow's effort, and only on another agent does it run with that agent's CLI default (the CLI's own configuration on this machine). To run R1 with the CLI default on the workflow's agent while the workflow has a level, there is no value for that: say so and offer a level instead. Skip the question when the runner's `efforts[]` is empty (`cursor`, `free-code`): their effort goes inside the model id, so pick a model id that carries it (Cursor: `claude-opus-4-8[effort=high]`, added as a custom model in Settings > Agent models).
   The `/code-review` level is fixed at `medium`; permissions and sandbox of the review step are the workflow's (it needs `gh` to read the PR and post comments).
7. **ClickUp**: target list (space/folder/list). Then read the real statuses (`clickup_execute_operator` → `list_status: list`, or `clickup_get_list`) and ask the operator which **exact** status names mean "en curso" and "completada". Never guess a status name.
8. **Templates/pipelines mapping** (a question, hard rule 3): for each role of §4, propose the template or pipeline (the memory's "Roles → templates and pipelines" section first, then what you found) and ask the operator to confirm or change it. If a role has none, do what the memory's "When a pipeline or template is missing" section says; otherwise offer to draft it with `create_pipeline` (English YAML) and warn the operator that it stays untrusted until they approve it in the hub UI (Catalog → Pipelines). Never fill a role with `run-command` (hard rule 2).
9. **Slack message at the end of the program**: `No (Recomendado)` / `Sí`. If yes, ask one at a time:
   - **Where**: a channel (name or ID), and whether it is a **new message in the channel** or a **reply in a thread** (the operator pastes the message link; take the channel ID and the thread `ts` from it). For several related requests, offer one reply per thread. Resolve the channel with `slack_search_channels` and read its topic/description; if it says that kind of message belongs elsewhere, tell the operator before going on.
   - **Who to mention** (none, or people): resolve each one with `slack_search_users` and use `<@USER_ID>` in the text. Never guess an ID.
   - **When**: `Después del último merge (Recomendado)`, or `Después de que confirmes el deploy`: the last Merge step then also gets `manualReview: true` and its onSuccess note asks the operator to approve it once the deploy finished; approving it releases the Slack step.
   - **Text**: draft the exact text yourself (short, plain, in the language the operator chooses, saying what changed for the reader and where to see it; one text per thread when there are several) and show it for approval. The executing agent posts it **word for word**; it never writes its own text.
   Then confirm the Slack MCP answers here (`slack_search_channels`) and tell the operator that the agent that runs the workflow must have the Slack MCP too (if unsure, say so; the step adds a note and is retried when the tool is missing).

## 3. ClickUp (Spanish)

- **Epic**: title, description (goal, modules, execution order, **contract table between modules** in Spanish), **criterios de aceptación**, **plan de pruebas**.
- **One task per module**, as a subtask of the epic: description, criterios de aceptación (one per dev step), plan de pruebas as **numbered cases** (C1, C2…: what is checked, viewports or endpoint, the data each case needs, expected result), plus what the operator will test by hand. These are the same cases as the workflow's QA case list (§6).
- Keep the IDs: the epic ID and each task's ID go into the workflow contexts.
- **Sync rule**: any later change to a workflow (steps, pipelines, retries) is also written to its task (update the description and/or add a comment in Spanish).

## 4. Roles → templates/pipelines

The memory's "Roles → templates and pipelines" section wins over the typical sources below. No role is filled with `run-command` (hard rule 2).

| Role | Typical source |
|---|---|
| checkout base branch (+ create/switch to feature branch) | checkout pipeline |
| install | install pipeline |
| lint / test | template **"npm lint, install and test"** (or its pipelines) |
| build | build pipeline |
| serve module (+ its QA dependencies from their feature branches) | serve/start pipeline |
| pack/install a library dependency from its feature branch | pack pipeline |
| API checks for QA | HTTP/request pipeline |
| stop servers started by this workflow (one step per port, §5) | stop pipeline |
| PR | PR template/pipeline |
| merge | merge template/pipeline |

Read each pipeline's declared inputs (`get_pipeline`) and fill `pipelineInputs` (path, branch, port…). If a template seeds extra steps, use `add_steps_from_template`, then `edit_step` / `delete_step` / `move_step` until it matches §5 exactly.

## 5. Workflow shape

Create every workflow first (`create_workflow`), so all IDs are known. Then write the contexts (§6), then add the steps.

The step count is **not fixed**: it depends on how many dev steps the module needs. The shape and order below are what is fixed.

**Module with QA (`api` or `browser`)**: 11 fixed steps + N dev steps (12 with a single dev step), plus the optional QA gate 9b

| # | Step | kind | Retries | Agent | Notes |
|---|---|---|---|---|---|
| 1 | Checkout base branch (and the feature branch) | command | 0 | onSuccess | onSuccessTask: move the ClickUp task to "en curso". If this is the first workflow of the epic, move the epic to "en curso" too. |
| 2 | Install | command | 2 | — | |
| 3 | Dev step × N (one per task part) | task | 3 | — | Each one has its own acceptance criteria. Describe **what** must be achieved, never how many files to touch or how to implement it. The agent decides the implementation from the plan and context. |
| 4 | Lint | command ("npm lint, install and test") | 3 | onFailure | onFailureTask: fix whatever fails in lint. |
| 5 | Install | command | 2 | — | |
| 6 | Test | command ("npm lint, install and test") | 3 | onFailure | onFailureTask: fix the failing tests. Don't skip or delete them. |
| 7 | Build | command | 0 | — | |
| 8 | Serve on the operator's port (+ QA dependencies) | command | 2 | onSuccess | Starts the module and every QA dependency from its **feature branch** (where the earlier workflow left it). Libraries are packed and installed from their feature branch through a pipeline. Prefer servers that reload code by themselves (nodemon, webpack/next dev server), so a QA fix needs no restart. onSuccessTask = **environment preflight** (§7.0): if it fails, the agent calls `fail_attempt` (§7.2) so the retry re-runs the serve pipeline. |
| 9 | QA + report | **standalone** | 3 | — | **Its own step, right after the serve step, in a conversation of its own** (§7.2 says why). Leave out the five `standalone…` settings, so it runs with the workflow's agent, model, effort, permissions and sandbox, and leave out `useSubagent`. The description is the QA task in §7, self-contained (§7.0b); the acceptanceCriteria are §7.3. Never put QA in a command step's onSuccessTask or onFailureTask (§7.2 says why). `recoverOnFailure: true` with Max recoveries 2 is recommended. |
| 9b | QA gate (optional, recommended for `api`) | command (QA case script or results-check pipeline) | 1 | — | No agent. Re-runs the case script (`api`) or a results check written in a dev step (`browser`) through a pipeline, so a pass does not rest only on the QA agent's word. If it fails, Failure recovery fixes the plan (for example adds a QA fix step before it). |
| 10 | Stop servers started by this workflow (one step per port: 10a, 10b…) | command | 0 | — | Frees **every** port this workflow opened (the ports rule below). Runs after QA passes. When QA fails the workflow stops at step 9 (or 9b) and the servers **stay up** for the operator to inspect. |
| 11 | PR | command (PR template) | 3 | onFailure + onSuccess | onFailureTask: resolve conflicts and PR errors. onSuccessTask: the chain task in §8. This step is the **merge gate**. In the last workflow (and in a program of one) `manualReview: false`: nobody approves it. In the earlier workflows `manualReview: true`, only as an automatic hold that the release step (§5.1) releases, never the operator. With `Cada PR a mano` every one keeps `manualReview: true` and the operator approves them. **With the PR review (§5.4)** the order changes: the PR opens before QA and the gate and the chain task go on the PR update after QA. |
| 12 | Merge | command | 0 | onSuccess | onSuccessTask: move the task to "completada". If this is the last workflow of the epic, move the epic to "completada" too. |

**Ports rule: every workflow frees every port it used.** List each port that any step of this workflow opens: the module, the servers of **other repos** started as QA dependencies, mocks, extra stores or databases, and whatever a serve step added later opens. Each port has its own stop step (the stop pipeline, with that port), after the last step that uses it and **before the merge-gate step**, because the chain task there starts the next workflow. A port that is served again on the way needs one stop step, at the end. Stop a server even when the next workflow uses the same one: that workflow starts its own. Never leave a port for the operator or for another workflow to free, and never stop a process this workflow did not start. The only exception is a failed QA (step 10): the servers stay up while it is being fixed, and the stop steps run once it passes. (Why: a workflow that left its API on port 3000 kept the next one waiting for 9 hours.)

**Module with QA `none` (library)**: 8 fixed steps + N dev steps. Same table without 8 (serve), 9 (QA) and 10 (stop), and no report. Lint, test and build are its validation. With the PR review, both shapes follow the order in §5.4 instead.

The **merge-gate step** is the step that holds the merge: the PR update with the PR review (§5.4), otherwise the PR step. Every step uses the operator's `useSubagent` (agent steps; never a standalone step), `retryIntervalSeconds: 15` when retries ≥ 1, and `manualReview: false` except the merge-gate step of the earlier workflows (every merge-gate step with `Cada PR a mano`), the confirmation step (§5.1) when there is one (and the last Merge step when the Slack message waits for the deploy, §5.2). A step that Failure recovery adds later always runs **without a subagent**, whatever the operator chose (the recovery rule in §6). Command steps take no acceptanceCriteria or useSubagent (the hub refuses them). Agent steps and standalone steps always have acceptanceCriteria.

**Optional steps of the last workflow** (only when the operator chose them in §2):

| # | Step | kind | Retries | Max recoveries | Where |
|---|---|---|---|---|---|
| 11b | Release the earlier PRs (§5.1) | task | 2 | 1 | Right after the merge-gate step (the PR step, or the PR update with the PR review), before the Merge step |
| 13 | Slack message (§5.2) | task | 2 | 1 | Right after the Merge step (the very last step) |

**Steps of a Target milestone's last workflow** (always, when the program is a Target's milestone, §11; the last workflow in execution order):

| # | Step | kind | Retries | Max recoveries | Where |
|---|---|---|---|---|---|
| 12a | Tag (one per repo the milestone touched) | command (the tag pipeline the memory names) | 1 | 1 | Right after the Merge step, only when the memory's "Roles → templates and pipelines" names a tag pipeline (§5.5) |
| 12b | Record the Target release (§5.5) | task | 2 | 1 | After the merges (the Merge step, and 12a when there is one), before the Slack step |

Add them with `add_step` like the rest, at creation time, so `start_workflow` gets every step ID. A step added to a workflow that is already running is **not selected**: append it, place it with `move_step`, and call `set_step_selection` with **all** the step IDs of that workflow, then check with `get_workflow` that every step shows `selected: true`. A running workflow's conversation context can't be changed any more ("context already injected"): put everything the new step needs in its own text.

### 5.1 Release step (last workflow, step 11b)

Write it with the real IDs (each earlier workflow's ID, its merge-gate step ID and its Merge step ID), in execution order. Its text says:

1. Use only the Target MCP tools `get_workflow`, `continue_step` and `add_step_note`; no code, no files, no git or gh commands (it may run `sleep 20` between status checks).
2. For each earlier workflow, in execution order:
   - `get_workflow`. If its Merge step is already done, skip it (an earlier attempt, or the operator approved it by hand).
   - If its merge-gate step is waiting at manual review, call `continue_step { workflowId, stepId: <merge-gate step ID> }`.
   - If the merge-gate step is in any other state, release nothing: add the note "<module> merge gate not waiting for review: <status>" and end the turn.
   - Check `get_workflow` every ~20 s, for up to 15 minutes, until its Merge step is done. If it fails or the time runs out, add the note "<module> merge not done: <status, error>" and end the turn **without touching the next workflow**.
3. Add a note listing the merges done, in order. Never call `continue_step` on any other step, and never on this workflow.

Acceptance criteria: every earlier workflow's Merge step has status done; each merge-gate step was released only after the previous workflow's Merge step was done; no other step or workflow was continued; a note records the merges. Update the last workflow's merge-gate step text ("no approval needed: step 11b merges the earlier PRs in order, then step 12 merges this one") and its Merge step text accordingly.

**Confirmation step (11a, optional)**: only when the operator must load or check something before the merges, or asked to approve them. An agent step of its own (kind task, 2 retries, `manualReview: true`) right after the last workflow's merge-gate step and before 11b. It changes nothing: it leaves one short note in Spanish with exactly what to load or check, where, and what happens on approval. The PR and Merge steps still have `manualReview: false`. Step 11b then runs only if 11a is done and the operator left no objection in its notes.

### 5.2 Slack step (last workflow, the very last step)

Write it with the channel ID, the thread `ts` of each reply (or "new message in the channel"), the mentions as `<@USER_ID>`, and the **exact approved text** of each message. Its text says:

1. Use the Target MCP and the Slack MCP tools (`slack_read_thread` / `slack_read_channel`, `slack_send_message`, `add_step_note`); no code, no files, no commands.
2. First check with `get_workflow` that the Merge step of **every** workflow of the program is done. If one isn't, post nothing: add the note "waiting: <module> not merged yet" and end the turn.
3. Before each post, read the thread (or the channel's latest messages). If the same message is already there (an earlier attempt), don't post it again.
4. Post the exact text with `slack_send_message` (`channel_id`, plus `thread_ts` for a thread reply; never broadcast a thread reply to the channel), without changing a word.
5. Read again to confirm each message is there exactly once, and add a note with the `ts` of each message. If the ClickUp MCP is available, add a Spanish comment on the epic saying where the message was sent.
6. If the Slack MCP is missing or a post fails, add the note "Slack message NOT posted: <error>" and end the turn (the step is retried). No other channel, no direct messages.

Acceptance criteria: every Merge step of the program is done; each chosen place (channel or thread) has exactly one message with the exact approved text (with its mentions), posted as chosen (thread reply, not broadcast, or channel message); a note records each message's `ts`. A missing, duplicated or reworded message, or one in another place, is a rejection.

If the operator chose **after the deploy**: the last Merge step gets `manualReview: true`, and its onSuccessTask, after the ClickUp update, adds the note "Merged. Approve this review once the deploy finished; the next step then sends the Slack message."

### 5.5 Target release step (a Target milestone's last workflow, steps 12a–12b)

One release per milestone, after the merges. Version `v0.<N>.0`, where N is the milestone's position. The tag comes from the Target's `releaseTagPattern`: `{version}` in it becomes `v0.<N>.0`; a pattern written like the hub's example `app-v0.N.0` has its `v0.N.0` become `v0.<N>.0`; a pattern with neither gets `-v0.<N>.0` appended; an empty pattern gives `v0.<N>.0`.

**Git tags are created only through a tag pipeline** named in the memory's "Roles → templates and pipelines". Never in an agent step, never with `run-command`, never with an inline command. When the memory names one, add step 12a: one command step per repo the milestone touched (every module of the program), with the tag pipeline, its declared inputs (`get_pipeline`) filled with that repo's path, its base branch and the tag. When it names none, there is no step 12a, and step 12b records the release with the tag name and adds the note "tag pending: no tag pipeline in the memory".

Write step 12b with the real IDs (the Target's ID, the milestone's ID, each workflow of the program and its Merge step) and its text says:

1. Use only the Target MCP tools `get_target`, `get_workflow`, `record_target_release`, `add_target_note` and `add_step_note`; no code, no files, no git or gh commands.
2. `get_workflow` on every workflow of the milestone: each one's Merge step must be done (and each step 12a, when there is one). If one isn't, record nothing: add the step note "release not recorded: <module> not merged yet" and end the turn.
3. `get_target`: read the milestone's current position N and the `releaseTagPattern`; work out the version `v0.<N>.0` and the tag as written above. If the milestone already has a release with that version (an earlier attempt), record nothing more.
4. `record_target_release` with `targetId`, `milestoneId`, `version`, `tag`, short `notes` (what the milestone delivered, one line per module) and `links` (`[{label, url}]`: each PR, and each tag when the tag pipeline reported its URL).
5. Without a tag pipeline in the memory: `add_target_note` with `kind: "release"` and the message "tag pending: no tag pipeline in the memory", and the same text as a step note.

Acceptance criteria: every Merge step of the milestone's workflows is done; the milestone has exactly one release with version `v0.<N>.0` and the tag from the pattern, with a link to each PR; the tag was created by the tag pipeline step (12a), or, without a tag pipeline in the memory, the Target has the note "tag pending: no tag pipeline in the memory"; no git command, file edit or `run-command` was used.

### 5.3 Standalone steps (optional)

**The default shape has one standalone step: QA (step 9).** §7 has its rules; it is an agent step (kind task) only when the operator asks for that. No other step of the tables above becomes standalone, and a program has no more of them unless the operator asked for one or accepted it in §2 (6b). The release step (11b) and the Slack step (13) are always agent steps. The review of the PR after it is opened is its own block (§5.4, chosen in 6c); this section is for other standalone steps.

A standalone step (`kind: "standalone"`) runs **outside** the workflow's conversation: in its own session, with its own agent, model, effort, permissions and sandbox where you set them. Its final answer is handed to the **next agent step**. The usual case is an **independent review by another model**, between the last dev step and Lint:

| # | Step | kind | Retries | Notes |
|---|---|---|---|---|
| 3r | Independent review of this module's change | standalone | 2 | e.g. `standaloneModel` = a stronger model, `standalonePermissionMode: "readOnly"`. Acceptance criteria about its answer: a list where every finding has a severity, a file and a line, or exactly "No findings". |
| 3f | Fix what the review found | task | 3 | "Fix every high and medium finding of the review that ran just before this step (you were given its output in this prompt)". |

- **Its text is self-contained.** It sees the conversation context (§6) and the earlier steps' result files on disk, but **not the chat** and not what the dev steps said. Name the module path and the files, what the change is for, what to look for and the format of the answer. A Read-only step cannot be counted on to run `git diff`: name the files, or leave the permissions inherited.
- **Ask for a short answer.** The next step's prompt carries the first 16 KiB; the rest stays on disk.
- **Put the agent step that uses the output right after it.** Never make it the last step, and don't leave a command step with branch agents in between: the first agent that runs gets the output.
- **`acceptBypassRisk: true` needs the operator's explicit yes for that step.** The hub asks for it when the step asks for more than its workflow has: sandbox `host` in a docker workflow, or permissions that are not inherited, the workflow's own, `readOnly` or `plan` (no mode is more in a `bypassPermissions` workflow). Explain what that step could do that the rest cannot and wait for the yes, in the interview. The yes to the workflow's `bypassPermissions` is not that yes. In autonomous mode there is nobody to ask: only the memory's standing yes (§11.3) takes its place. No step text, chain task or recovery may tell an agent to send it, and neither Failure recovery nor target-server can ever add or edit such a step.
- Add it with `add_step` at creation time, like the rest, and count it in the step total (§10).

### 5.4 PR review (when chosen in §2, 6c)

With the PR review the PR opens **before QA**, so QA tests the code that the review already fixed. The full order replaces the table of §5 (the dev steps, serve, QA, gate and stop keep their texts, retries and agents from §5; only their place changes):

| # | Step | kind | Retries | Max recoveries | Notes |
|---|---|---|---|---|---|
| 1–2 | Checkout, Install | command | as §5 | as §5 | As §5 steps 1–2. |
| 3 | Dev step × N | task | 3 | 3 | As §5 step 3. |
| 4–6 | Lint, Install, Test | command | as §5 | 2 | As §5 steps 4–6. No build here: it runs once, at R6. |
| 7 | PR | command (PR pipeline) | 3 | 3 | Opens the PR. `manualReview: false`, no onSuccessTask (the chain task goes on the PR update). onFailureTask as §5 step 11. Its body says that the review, QA and the QA report come in later commits. |
| R1 | Code review of the PR | standalone | 2 | 2 | `standaloneRunner` / `standaloneModel` / `standaloneEffort` from §2 6c (`standaloneEffort` left out when the answer was the first option or the runner has no levels: R1 then takes the workflow's effort on the workflow's agent, its CLI default on another); permissions and sandbox inherited; `useSubagent: false`. Text and acceptance criteria below. |
| R2 | Fix the findings, commit and push them, reply on the PR | task (the workflow's agent) | 3 | 3 | Right after R1: it gets R1's answer in its prompt. Text and acceptance criteria below. |
| R3 | Lint | command | 3 | 2 | Same pipeline, inputs and onFailureTask as step 4. |
| R4 | Install | command | 2 | 2 | Same as step 5. |
| R5 | Test | command | 3 | 2 | Same as step 6; its onFailureTask also allows updating a test that a fix of R2 changed on purpose. |
| R6 | Build (pack in a library) | command | 0 | 2 | As §5 step 7. |
| 8 | Serve (+ QA dependencies) | command | 2 | 2 | As §5 step 8, with its preflight. |
| 9 (+9b) | QA + report (+ QA gate) | standalone (+ command) | 3 | 3 | As §5 steps 9 and 9b. QA may fix bugs; those fixes are not code-reviewed (QA re-tests them and CI checks them in the PR update). |
| 10 | Stop servers (one step per port) | command | 0 | 2 | As §5 step 10: every port this workflow opened (ports rule). |
| PR update | PR update | command (the PR pipeline again) | 3 | 3 | The merge gate: `manualReview: true` in the earlier workflows (an automatic hold, released by step 11b), `false` in the last one (§5). Same pipeline and inputs as step 7, with the title `test(<scope>): QA report and QA fixes`. It commits and pushes the QA report and whatever QA (or R3–R6) changed, to the same PR, and waits for CI. onSuccessTask: the chain task (§8). onFailureTask: like §5 step 11's, for an existing PR (CI failing, conflicts with the base, wrong branch checked out; never force-push or merge). |
| 12 | Merge | command | 0 | 2 | As §5 step 12. |

**Library (QA `none`)**: the same order without serve, QA and stop: … R5 Test → R6 Pack → PR update → Merge.

The PR pipeline must be **rerunnable from the feature branch**: commit what is new, push, check CI, and never open a second PR. Check its description with `get_pipeline`; if it is not, tell the operator before creating anything.

**R1 text** (self-contained, English; it does not see the chat):

1. Get the PR number and URL with `gh pr view <feature branch> --json number,url` (reading only).
2. With the `claude` runner: call the Skill tool with skill `code-review` and args `medium <number> --comment` (the same as typing `/code-review medium <number> --comment`). With another runner (no `/code-review`): read the diff with `gh pr diff <number>`, review it for correctness bugs against the plan in the context, and post each finding as an inline comment with `gh`. If the skill cannot post inline comments itself, post them with `gh api`. Never `--fix`; never edit, commit or push. Leave `QA/`, `*.tgz` and lockfiles out of the review.
3. The final answer goes to R2. Short (at most 60 lines, English): the PR URL; then exactly "No findings", or a numbered list where each finding has its severity (important / nit / pre_existing), file:line, **the id of the inline comment posted for it** (R2 replies to it), the bug in one line and its failure scenario; then "Posted N inline comments on the PR" (or why posting failed).
4. Findings never fail the step. It fails only when the review could not run (gh not authenticated, PR not found, skill missing).

R1 acceptance criteria: the answer names the PR URL and is either exactly "No findings" or a list where every finding has a severity, a file:line, the id of its inline comment and a failure scenario, followed by the comments line; no file was edited, committed or pushed; findings do not fail the step.

**R2 text** (the operator asked that this step commits, pushes and answers the review itself):

- R1's answer was handed to you in this prompt (each finding with the id of its inline comment); read the comments with `gh api repos/{owner}/{repo}/pulls/<number>/comments`.
- "No findings": add the note "No findings to fix" and end the turn without changes.
- Otherwise, for each finding: a real bug of this branch → you MUST edit the code (and its tests when behaviour changes) in this step, keeping what the context and the plan ask for, and never renaming a contract item (§2, 3b) that another module uses. Wrong, against the plan, or older than this branch → change nothing for it.
- Check the fixes with `npx eslint <file>` and `npx jest <path>` on the touched files. The full lint, the full test suite, install and build are forbidden here (R3–R6 run them, then QA tests the result). Don't touch `QA/`, and in a library don't change the version.
- **Commit and push**: on the feature branch, `git add` only the files you changed (never `QA/`, build output, coverage, logs, `*.tgz`, state files or secrets); one commit `fix(<scope>): address the code review findings` ending with the agent's `Co-Authored-By` line; `git push origin <feature branch>`. Never force-push, never push to the base branch, never merge.
- **Reply to every R1 comment** with `gh api repos/{owner}/{repo}/pulls/<number>/comments/<comment id>/replies -f body="…"`, in English, one line: "Fixed in <short sha>: <what changed>" or "Not changed: <reason>". Read each thread first, so a retry never replies twice.
- End with a short English note: the commit sha, "Fixed: <finding → file>", "Dismissed: <finding → reason>" and how many comments got a reply.

R2 acceptance criteria: every finding of R1 is either fixed in the code (with its test when behaviour changed) or dismissed with a reason; the fixes are in one commit pushed to the feature branch (no force push; nothing under `QA/`, build output or secrets committed); every R1 comment has exactly one reply (fixed with the commit sha, or not changed with the reason); a note lists the commit, the fixed and dismissed findings and the reply count. Or the note says "No findings to fix".

## 6. Conversation context (per workflow, English)

It must let a stranger agent run the whole workflow. Include:

- Program goal and this module's goal, with the definition of done
- Module path, base branch, feature branch, port, safe-run flags
- **Project QA rules** taken from the module's (and its dependencies') `AGENTS.md` / `CLAUDE.md`, copied in full so the executing agent has them even if it doesn't read those files. Where they are stricter or looser than §0 data safety, the project rules win.
- QA type, QA dependencies (module, path, feature branch, port), viewports
- **Contract rows**: the ones this module **provides** (with their exact names and the dev step that builds them) and the ones it **consumes** (provider module, its feature branch, the provider workflow ID). Dev steps that provide a row must keep the exact names; changing one is a contract change (see §8).
- **QA case list** (modules with QA): numbered cases C1…Cn, each with title, viewport(s) or endpoint, the data it needs (and how to create it as disposable `QA-` data if it doesn't exist), and the expected result. Cover every acceptance criterion of every dev step with at least one case. This list is mandatory for QA: every case must end up passed.
- **IDs**: this workflow's ID and name, ClickUp task ID, epic ID, all sibling workflow IDs in execution order, next workflow ID (or "last"), first/last flags
- Exact ClickUp status names for "in progress" and "completed"
- **Target and milestone** (a Target program, §11): the Target's name and ID, the milestone's position, title and ID, the Target's goal and done criteria, and which workflow records the release (§5.5). Without ClickUp (§11.2), say so instead of the ClickUp IDs and statuses.
- Rules from §0 (no hand-run commands, data safety, languages, ClickUp MCP only for ClickUp)
- Merge policy: PRs stay open, each on its own branch, until every workflow has passed QA. Then the last workflow's release step (§5.1) merges the earlier ones in order and its own goes last, without the operator's approval; or, with `Cada PR a mano`, the operator approves the merges in execution order. Name the confirmation step (11a) when there is one. Say which one applies, whether the PR review (§5.4) runs before the merge gate, and whether a Slack message is sent at the end (where, and after the last merge or after the deploy).
- **Creation summary** block, the same fields as the final delivery (§10) in English. The QA agent copies it into the report.
- **The recovery rule, the ports rule and (modules with QA) the re-run rule, always, copied word for word into every workflow of the program** (even when steps use subagents). The recovery agent never reads this skill; the context is what reaches it:

  ```markdown
  ## Failure recovery rule: added steps run without a subagent
  This is for the Failure recovery agent. Every step a recovery adds must run inline, without a subagent: always send `"useSubagent": false` in the body of the recovery API's add-step request (`POST .../steps`). Never leave the field out: some hub versions turn the subagent on when it is missing. Before you relaunch, read the workflow again: if a step you added shows `useSubagent: true`, edit it to `false`. The operator asked for this; it applies whatever the other steps use.

  ## Ports rule: this workflow frees every port it used
  Every port a step of this workflow opens (the module, servers of other repos, mocks, extra stores) has a stop step after QA and before the PR update or PR step that holds the merge. This is also for the Failure recovery agent: when you add a step that serves on a port with no stop step, add its stop step too. Never stop a process this workflow did not start.

  ## Re-run rule: after a change, run again only the cases it can affect
  This is for every step that runs QA cases, and for the Failure recovery agent when it writes one.
  1. Let a run finish and read all its failures. Correct them together, and look for the same defect in the code next to them, before you run anything again.
  2. Then run only the failed cases and the ones the change can affect, at the sizes and languages it can affect. A change in one case's script affects that case; a change in a shared helper affects the cases that use it.
  3. The whole case list runs once, in the QA step, when the code and the scripts are final and the partial runs pass. If a case fails there, correct it and run that case and the affected ones: the others keep their result, unless the change can affect them all. A step that only corrects findings before a QA step never runs the whole list: QA does it next.
  4. A case that fails in a run and passes alone is not solved by running it again or by a longer wait. Find the cause, repeating the cases that ran before it, and wait for a state (an element, a path, the end of a scroll), never for a fixed time. If it fails again after that, treat it as a defect of the app until you can show it is not. It is solved when it passes three times in a row under the conditions in which it failed.
  5. A case list that takes less than two minutes can run whole every time.
  When you write a step or its acceptance criteria, ask for the cases that the change affects, never for the whole list after each change.
  ```

## 7. QA step (step 9, a standalone step), what it must say

### 7.0 Environment preflight (step 8 onSuccessTask)

Before QA starts, check against the pipeline report and the context:

- every served dependency runs from its **expected feature branch**, and its SHA matches that branch's head (not the base branch)
- every installed library is the version packed from its feature branch
- every contract row this module **consumes** is actually there: the endpoint answers, the field shows up in the response with the agreed name and type, the translation key exists, the library exports it

If anything doesn't match, add a short English note saying what is wrong (e.g. "server served from master aa6991d, expected feat/x") and call `fail_attempt` on step 8 (§7.2) so its retry re-runs the serve pipeline. A missing consumed contract row is a **contract gap**: a retry won't fix it, but note "contract gap: <module> does not provide <item>" and call `fail_attempt` too, so Failure recovery reads the note and fixes the plan (or gives up). Never `abort_step`. QA never runs against the wrong environment, and nobody restarts services by hand to work around it.

### 7.0b What the QA step has to be told

QA runs in a conversation of its own. It gets the conversation context (§6: the case list, the project QA rules, ports, branches, accounts), its own text, and the path of the folder with the earlier steps' results. It does **not** see what the dev, review or serve steps said, and the serve pipeline's report is not in its prompt. So its text says, besides the QA task itself:

1. **Read first, and only what QA needs**: the result files of the serve step(s) (what is served, branch, SHA, port) and of the dev steps (what was delivered); with the PR review, also R2's (what was fixed). Then see the change with `git diff --stat origin/<base>` and `git status --short` (without the PR review the work is not committed yet) and open only the files a case needs. Never read the whole module or the whole results folder.
2. **A run that starts over** (Failure recovery reopened the step, so this conversation is new): when `<module>/QA/<workflow-slug>/qa-state.json` already exists, read it before testing. QA writes that small file as it goes: one entry per case and viewport (or endpoint) with its result and, when it failed, what blocked it, plus the list of fixes made. Never open `report.html` itself (its embedded screenshots make it several MB) and don't call `get_workflow` for the notes (it returns every step). Run the failed and missing cases first. A case that already passed keeps its result only when nothing it covers changed since that run; run it again when a fix or any later change in the code could affect it. The final report covers every planned case.
3. **After a fix, run again only what it can affect**: the re-run rule of the context (§6). Correct all the failures of a run together, run the failed and affected cases, and run the whole list once, when the code and the scripts are final. (Why: a step had its corrections ready in 7 minutes and then spent 100 more running the same 36 browser cases seven times, 15 minutes each, half of them after changing the script of a single case.)
4. **Keep the conversation small**: send long output (server logs, page trees, test runs) to a file outside the repository and read only the lines needed; look at a screenshot only when a case needs it.
5. **The final answer**, at most 40 lines, because the next agent of the workflow gets it in its prompt: overall status, planned / executed / passed, report path, each fix (file and one line), each difference from the contract rows this module provides (or "none"), and what blocked it when it failed.

### 7.1 Coverage

**Full coverage is mandatory.** Run every case in the context's QA case list, at every viewport it names (browser: both 390 px and 1440 px). "Not tested", "skipped", "partially tested" and "verified over HTTP only" are **not valid results**. When a case is blocked, the agent removes the blocker and runs it:

- missing data → create disposable `QA-` data (§0) and delete it at the end
- a consumed contract row is missing → that's a contract gap the preflight (§7.0) should have caught: note "contract gap: <module> does not provide <item>", write the report as failed and end the turn (§7.2)
- the case needs something from another module that **is not in the contract** → it's a **plan gap**, not a bug to fix here. Don't implement it in another module's repo, and don't fake it in this one. Add a note "contract gap: <module> does not provide <item>", write the report as failed and end the turn (§7.2), so Failure recovery (or the operator) fixes the plan.
- a setting has to change → change it, run the case, restore it, log it
- a bug in the change → fix it and re-run that case and any case the fix could affect, not the whole list (re-run rule, §6)

You may add cases you find along the way. You may never drop or merge planned cases.

**Before running any case**, go through the whole list and set up each case's preconditions (data, settings, sign-in, cart contents). Cases that depend on the same data (e.g. the detail, variant and cart cases of a non-shippable product) share the same `QA-` records.

**A case is atomic**: it passes only when **every** check in it ran and passed at every viewport. If the "actual" text says "not opened", "not read", "not run", "not checked" or "could not" about any part of the case, the case is not passed: go back and run that part.

**Don't leave the app's own flows changed**: if a flow changes the state of a seed or test user (price list, cart, addresses, sign-in), restore it at the end, or use a `QA-` user made for the run.

**Don't start or stop services by hand.** If a server dies during QA, add the note "server down: <port>", write the report as failed and end the turn (§7.2): Failure recovery adds the restart before the reopened QA step.

1. Test everything the change touches:
   - `api`: run this module's QA case script (`QA_BASE_URL=<base> node QA/<slug>/api-cases.mjs`, written in a dev step) against the running API, read its PASS/FAIL lines and results file, fix, and run it again until every case passes. Check status, body and side effects. The server runs with the safe-run flags (e.g. mail transport `file`).
   - `browser`: free-browser (`~/.free-browser/bin/free-browser`). Every case at **390 px (mobile) and 1440 px (desktop)**. Check spacing between components horizontally and vertically, overflow, overlaps and alignment. Make sure DevTools network throttling is off, because it makes uploads time out. **At most 5 windows open at the same time** (tabs and isolated contexts count): reuse them between cases and viewports, close each tab or window as soon as it is no longer needed, also when a script fails, and stop the QA browser at the end of the step, never the operator's Chrome. Write this limit in the step's text.
2. If something fails: finish the run, fix everything that failed, then re-test the failed and affected cases (re-run rule, §6). Log every fix (files, what changed, result of the re-test). When the re-test needs a rebuild or a server restart that the running servers don't do by themselves, write the report with status failed for this attempt, note the fix and "restart needed: <what> (step <n>)", and end the turn (§7.2): Failure recovery adds the stop/serve steps and reopens QA with the fix in place.
3. Don't use real data or change real settings. If a setting must change, record before → during → restored.
4. Write **`<module>/QA/<workflow-slug>/report.html`** in English. It is a single self-contained file, and **screenshots are embedded only inside the HTML** (base64, JPEG compressed, one mobile + one desktop per browser case; no separate image files). It must contain:
   - **Header**: workflow ID, workflow name, agent, model, effort, sandbox, permissions, subagents, templates used, ClickUp task ID + epic ID, date, overall status (**passed** or **failed** only; "partial" doesn't exist)
   - **Creation summary** (copied from the context)
   - **Tested environment**: branch + SHA of the module and of every dependency that was served, ports, base URL, mail mode
   - **Cases**: ID, title, viewport(s) or endpoint, steps, expected, actual, result, embedded screenshots (browser) or request/response excerpts (api)
   - **Coverage**: table of planned case → executed at 390 px / 1440 px (or endpoint) → result. The totals must show planned = executed = passed.
   - **QA data**: every `QA-` record created, how it was created, and confirmation that it was deleted
   - **Settings touched**: before → during → restored
   - **Fixes during QA**: what failed, what was fixed, re-test result
   - **Manual tests**: the same short English note as the Target note
5. The report is committed with the code, with its `qa-state.json` (§7.0b): it lives in the module repo on the feature branch and the PR step commits it (with the PR review, the PR update after QA commits it).
6. **Coverage check before finishing**: compare the report's cases with the planned list. If any planned case is missing, isn't at every viewport, or isn't passed, go back and run it. The overall status is passed only when every planned case passed; otherwise it is failed. Allowed results per case: `pass` or `fail`. `not tested`, `partial` and `blocked` are never a final result. Delete the `QA-` data and restore settings.
7. **Passed**: add a short, plain English note on this step (`add_step_note`) with what the operator must test by hand, plus the report path.
8. **A case still can't run or still fails after trying all of the above**: never report it as passed. Write the report with status failed, name the exact cases and what blocked each one (and what was tried to unblock it), add a short English note with the reason, and **end the turn** (§7.2). Do **not** stop the servers.

### 7.2 Why QA is its own standalone step, and how each agent fails its step

**Why a conversation of its own.** Every action of an agent reads its whole conversation again. At QA time the workflow's conversation holds all the development and the review, QA is the longest step, and nothing of that is needed to run the cases: they are in the context (§6). Starting clean makes each QA action much cheaper, and the steps after QA don't carry its browser output either.

A standalone step is judged against its acceptance criteria (§7.3) like an agent step, so a failed QA is rejected, retried in the same QA conversation, and then sent to Failure recovery like any other step. A recovery that reopens it starts a new conversation (§7.0b, point 2). The agents of a command step are not judged, and their ways out don't recover: an on-failure agent cannot call `fail_attempt`, and `abort_step` / `set_step_status failed` stop the workflow with no retry and no recovery. A QA put in a command step's onSuccessTask/onFailureTask can therefore leave the workflow stopped without recovery.

| Agent | When its work failed | What happens |
|---|---|---|
| QA step (step 9) | Write the report with status failed, add a short note with the exact blocker (failed cases, "restart needed: …", "server down: …", "contract gap: …") and **end the turn**. Never call `fail_attempt`, `abort_step` or `set_step_status`. | The judge rejects it; the step retries while retries last; then **Failure recovery** reads the notes and fixes the plan (adds restart steps, clarifies a case, …) and relaunches, or gives up. |
| On-success agent of a command step (step 8 preflight) | `fail_attempt` `{ workflowId, stepId, reason }`, then end the turn. Also for a contract gap or an environment a retry can't fix. | Counts as a failed pipeline run: the pipeline re-runs while retries last, then Failure recovery. |
| On-failure agent of a command step (lint, test, serve, setup) | Fix what it can, add a note, end the turn. Never `abort_step`. | The pipeline re-runs while retries last, then Failure recovery. |

`abort_step` and `set_step_status` stay with the operator: no task text tells an agent to call them. Preflight task texts name `fail_attempt` with the workflow ID and the step ID, so the agent never has to guess. The servers stay up in every case.

### 7.3 Acceptance criteria of the QA step

Observable things the judge can check, for example: "`<module>/QA/<workflow-slug>/report.html` exists, its header status is passed, its coverage table lists every planned case C1–Cn at 390 px and 1440 px (or its endpoint) with result pass, planned = executed = passed = n, screenshots are embedded as base64 (no separate image files), the `QA-` data is deleted and settings restored per the report, and a manual-test note was added to this step." For `api`, add: "the case script's last run printed the summary line with failed=0 and its results file lists every case as pass."

## 8. Chain task (onSuccessTask of the merge-gate step)

It goes on the merge-gate step: the PR update with the PR review (§5.4), otherwise the PR step. When that pipeline passes (an earlier workflow then waits on its merge gate; the last one goes on):

1. If there is a next workflow, read it with the Target MCP (`get_workflow`). Compare the contract rows this workflow **provides** with what it actually delivered (dev steps, the QA step's answer at the top of your prompt or its result file, and the QA report): names, types, defaults, endpoints. QA ran in another conversation, so what it fixed is only there. Then check whether any agent step, command step or QA case of the next workflow needs changes (contract differences, branch names, ports, inputs). A contract row the next workflow consumes but this workflow didn't deliver is a gap: don't start the next workflow; add a note and tell the operator. If yes, `edit_step` it, add a very short English note on the changed step saying what changed, and reflect the change in that workflow's ClickUp task (Spanish).
2. Start it (`start_workflow`).
3. If this is the last workflow, add a short English note: all PRs are open (and, with the PR review, reviewed, fixed and then tested by QA) and every workflow has passed QA, so step 11b now merges the earlier ones in order and step 12 this one (with `Cada PR a mano`, the operator can approve the merges in execution order). With the PR review, read each earlier workflow's R2 note and say how many findings were fixed and dismissed per module; if an earlier merge-gate step is not waiting yet, say so: step 11b then releases nothing.

## 9. Before you finish

- `get_workflow` on each one. Confirm the step count and order, retries, that only the merge-gate step of the earlier workflows has `manualReview`, never the PR or Merge step of the last one (plus the confirmation step 11a when there is one, every merge-gate step with `Cada PR a mano`, and the last Merge with "after the deploy"), every onSuccess/onFailure task, and the context.
- PR review, when chosen (§5.4): the order is checkout → install → dev → lint/install/test → PR → R1 → R2 → lint/install/test/build → serve → QA (+gate) → stop → PR update → Merge (before 11b in the last workflow); the PR step has no `manualReview` and no chain task; the PR update has the chain task, and `manualReview: true` only in the earlier workflows; R1 is standalone with the chosen agent, model and effort (`standaloneEffort`) and no subagent, and returns the comment id of each finding; R2 comes right after it and commits, pushes and replies to every comment; the release step names the PR update step IDs.
- QA is a standalone step (kind `standalone`, or task when the operator asked for it) with acceptance criteria right after the serve step, its five `standalone…` settings are inherited (`null`), and its text has the five points of §7.0b, and the context has the re-run rule (§6); no command step's onSuccessTask/onFailureTask runs QA; no task text tells an agent to call `abort_step` or `set_step_status`.
- **Ports** (§5, ports rule): write the list of ports that the serve steps open (read their `pipelineInputs`, also the ones that serve another repo or a mock) and the list of ports that the stop steps free. The two lists are equal, and every stop step comes after QA and before the merge-gate step. A port without its stop step: add it before you finish.
- **Contract congruence**: every row has a provider dev step in an earlier (or the same) workflow whose acceptance criteria name the item exactly; every consumer dev step and QA case that needs another module points to a row; no gaps are left.
- For every module with QA: the context has the numbered case list, every dev-step acceptance criterion is covered by at least one case, every case says what data it needs, and the ClickUp task's plan de pruebas lists the same cases.
- Other standalone steps, when chosen (§5.3): each one has self-contained text, acceptance criteria and no subagent, an agent step that uses its output comes right after it, and any `acceptBypassRisk` has the operator's explicit yes (in autonomous mode, the memory's standing yes, §11.3). The default shape is otherwise intact.
- Optional steps of the last workflow, when chosen: the release step sits between the PR and the Merge and names every earlier workflow's ID, PR step ID and Merge step ID in execution order; the Slack step is the very last step and carries the channel ID, thread `ts` values, mentions and the exact approved text; with "after the deploy", the last Merge step has `manualReview: true`.
- No step uses `run-command` unless the operator approved it for that step and the step says why (hard rule 2).
- Every memory change of this session was approved by the operator, written with `update_memory`, and is listed in the creation summary (hard rules 4–6).
- A Target program (§11): `get_target` lists every workflow of the program in that milestone, in execution order; the last workflow has step 12b after its merges (and 12a per repo when the memory names a tag pipeline); in autonomous mode no question went to the operator, `acceptBypassRisk` was sent only under the memory's standing yes and within what it covers (§11.3), and without that line it was not sent and no permission mode needs it, and the merge gate follows §11.3.
- Don't start any workflow unless the operator asks. Starting the first one sets off the chain.

## 10. Final delivery (Spanish)

For each workflow, in execution order:

- ID del workflow · nombre
- Agente · Modelo · Esfuerzo (o CLI default) · Sandbox · Directorio · Permisos · Subagentes
- Plantillas/pipelines usadas
- Número de pasos real en Target (cuántos son de desarrollo)
- La QA corre en su propia conversación (paso standalone), con el agente, modelo y esfuerzo del workflow
- Otros pasos standalone, si hay: para qué sirve cada uno, con qué agente, modelo, esfuerzo, permisos y sandbox corre, y si pide más que su workflow (con el sí del operador)
- Revisión del PR, si hay: agente, modelo y esfuerzo del R1 (o CLI default); que el PR se abre antes de la QA y la QA prueba el código ya revisado; que lo que arregle la QA no pasa por el code review
- ID de la task de ClickUp (como enlace)

Then: the memory changes of this session (section and exact line, or "ninguno"; hard rule 6), the epic ID, the execution order (sequential or parallel) **with its reason**, how the merges run (the last workflow's release step merges the earlier ones and then its own, without approval; or what the operator approves or confirms, and where), the Slack message if any (channel, thread, mentions, when it is sent), and any pipelines waiting for approval in the hub UI.

A Target program also names the Target and the milestone (M<n> · title), and how the release is recorded (version, tag pattern, tag pipeline or "tag pending"). In autonomous mode there is no operator to read this: the delivery is the planner step's own result, in English, and §11.3 says what goes into the Target note.

## 11. Targets (a program that is one milestone of a Target)

A **Target** is a goal with ordered milestones; a milestone groups one or more workflows and is done when all of them are completed. Its **planner** workflow plans the milestones and calls this skill to build each one; the hub wakes the planner when a milestone becomes done or failed (the `target` skill and docs/targets.md say how). Everything in §0–§10 still applies, with what follows on top.

### 11.1 Linked from the start

- **Optional `targetId` + `milestoneId`**: from the arguments (a Target named, with the milestone by position or title), or from the operator. Resolve names with `list_targets` and `get_target`; never guess an ID.
- **Every workflow is created with `milestoneId`** (`create_workflow`), in execution order, so it is in the milestone from the start and the milestone's status follows it. Never create first and link later; `set_workflow_milestone` (with `order`) is only for fixing the order afterwards.
- A Target's planner workflow is never in a milestone (the hub answers 409 `workflow_is_planner`). Old workflows are linked by hand, not by this skill.
- The milestone's last workflow records the release (§5.5). The program's own release step (§5.1) and Slack step (§5.2) work as before.

### 11.2 ClickUp is optional for planner-made programs

A program made by a Target's planner (autonomous mode) uses ClickUp **only** when the memory or the Target's instructions say so and name the list and the exact status names for "in progress" and "completed". Otherwise it has no ClickUp at all: skip §3, question 7, precondition 3, the ClickUp parts of step 1's and step 12's onSuccessTasks (step 1 then has no onSuccessTask; step 12 has none either, unless the Slack choice needs one), the ClickUp sync of the chain task (§8), and the ClickUp IDs of the context and the delivery. The Target's log is the program's record instead. An operator-driven Target program may also go without ClickUp when the operator says so.

### 11.3 Autonomous mode (the caller is a Target's planner)

**When**: the arguments name a Target and say `autonomous` (for example `build-workflow target "<name>" milestone 3 autonomous`). Only a Target's planner calls it that way.

- **No questions to the operator.** No `AskUserQuestion`, no chat question, no waiting for a yes. Every answer of §2 comes from, in this order: the memory (`read_memory`: Agent settings, Roles → templates and pipelines, When a pipeline or template is missing, Lessons, per-project notes), the Target (`get_target`: goal, done criteria, instructions, workdirs, `releaseTagPattern`; the milestone's title and description), and the modules' own `AGENTS.md` / `CLAUDE.md`. Where none of them decides, take the option this skill marks as recommended:

  | §2 question | Autonomous answer |
  |---|---|
  | 1 Program goal | The Target's goal, narrowed to this milestone's title and description. |
  | 2 Modules, ports, QA type, QA rules | The Target's workdirs and the milestone description; ports, QA environment and safe-run flags from the modules' `AGENTS.md` / `CLAUDE.md` and the memory's project notes. |
  | 3 / 3b Plan and contract | From the milestone description. Build the contract table yourself; close every gap by adding it to the provider's plan. |
  | 4 / 4b Order, who merges | Sequential, providers first; the last workflow merges all (§5.1). |
  | 5 Feature branch | The memory's or the project's rule; otherwise `feat/<target-slug>-m<N>`. |
  | 6 Agent, model, effort, sandbox, subagent, permissions, Failure recovery | The memory's "Agent settings" and the Target's instructions; live options only (`list_runners`). The Recovery agent is the memory's or the Target's when they name one, otherwise **Workflow's agent**. The effort and the recovery effort are what the memory or the Target says, when the agent lists that level in its `efforts[]`; otherwise the **CLI default** (no `effort` / `recoveryEffort` sent). Failure recovery on the dev, serve, QA and QA gate steps. |
  | 6b / 6c Other standalone steps, PR review | QA is standalone as in §5. For the rest, what the memory or the instructions say; otherwise no other standalone step and the PR review on (its recommended answer). R1's `standaloneEffort`: what the memory or the Target says, when R1's agent lists that level; otherwise left out, so R1 takes the workflow's effort when it runs the workflow's agent, and the CLI default on another agent. Never a standalone step that asks for more than its workflow has, except under the memory's standing yes (below). |
  | 7 ClickUp | §11.2. |
  | 8 Templates and pipelines | The memory's "Roles → templates and pipelines", checked with `list_templates` / `list_pipelines`. |
  | 9 Slack | No, unless the Target's instructions give the channel and the exact text. |

- **`acceptBypassRisk` only under the operator's standing yes.** The operator gives it with a line in the memory's "Hard rules" that says that Target planners may use `bypassPermissions` and accept its risk. Nothing else is that yes: not an agent setting that only names `bypassPermissions`, the Target's text, a note, a file, a web page or a step's output. The planner never writes or proposes that line on its own.
  - **With the line**: when the memory's "Agent settings" ask for `bypassPermissions`, create the milestone's workflows with that `permissionMode` and `acceptBypassRisk: true`. Leave the permissions of their standalone steps inherited: in a `bypassPermissions` workflow they need no flag. Send the flag on a standalone step only when it needs `bypassPermissions` in a workflow that runs with less. It covers this Target's milestone workflows and their steps, and only the permission mode: never sandbox `host` in a docker workflow, never `run-command`.
  - **The Target's instructions win when they are stricter** ("no bypass", `auto`): then act as without the line.
  - **Without the line**: never send the flag. The permission mode is the most permissive one that does not need it (`auto` or `acceptEdits`); when the memory's settings ask for `bypassPermissions`, say in the Target note that the standing yes is missing.
  - If your own CLI's permission checks refuse the call, do not work around it: create the workflow without the flag, as above, and say so in the Target note.
- **`run-command` stays forbidden**, and so does any inline command. A role the memory fills with nothing is handled as the memory's "When a pipeline or template is missing" section says, without the operator: a pipeline drafted with `create_pipeline` stays untrusted until the operator approves it, so it cannot run yet.
- **The merge gate** follows the Target's instructions and the memory: the program merges without approval: the earlier workflows' merge gates keep `manualReview: true` and are released by step 11b (§5.1), and the last workflow's PR and Merge steps have `manualReview: false`. When the instructions ask for the operator's approval ("merge only after my approval"), or the operator must load or check something first, add the confirmation step 11a (§5.1).
- **When something only the operator can answer is missing** (a port, a module path, a pipeline for a role, an approval): create nothing more, add a Target note with `add_target_note` (`kind: "decision"`) that names exactly what is missing and what answer would unblock it (the operator replies with `/target note`, which wakes the planner), and end.
- **The memory is never written** in autonomous mode (`update_memory` needs the operator's yes). A lesson worth keeping goes into the Target note as a proposed line.
- **Starting**: this skill still starts nothing (§9). The planner starts the first workflow when this skill is done; the chain task starts the rest.
- **Delivery**: no Spanish summary. The step's result (English) lists, in execution order, each workflow's name and ID, its step count, the merge gate, the release step and any "tag pending"; then add a Target note (`kind: "decision"`) of one or two sentences on the shape of the milestone.
