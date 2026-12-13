# The Target memory

The operator's standing rules for building and running Target workflows, kept
by the hub and read by every agent: which agent settings to use, which template
or pipeline fills each role, what to do when one is missing, lessons from
earlier workflows, and per-project notes.

Without it those rules lived in one agent's private memory, so the same
`build-workflow` skill gave good programs with one agent and weak ones with
another. The memory moves them into Target, where every agent reads them through
Target, and only the operator decides what goes in.

## Where it lives

- `~/.target/memory/workflows.md` (that is `targetDir()/memory/`, so
  `$TARGET_HOME/memory/` when `TARGET_HOME` is set). The folder is mode `0700`,
  the files `0600`. Only `workflows` exists today; the API takes a name so more
  files can be added later. Names match `^[a-z0-9-]{1,40}$`; nothing outside the
  folder is read or written and no symlink is followed.
- The seed is `memory/workflows.md` in this repository: generic for any
  installation, with the six sections, one line under each, and the two hard
  rules below. `ensureMemory()` (`hub/memory.ts`) copies it when the file is
  missing, at hub boot and in the install's post step (`scripts/install.ts`, next
  to `sync-skills`). It **never overwrites** an existing file.
- Each hub has its own memory. It is not part of the catalog synced with
  target-server.

## Format

Markdown with six fixed level-2 sections, in this order. A write that removes,
repeats or reorders one is refused:

1. `## Hard rules`
2. `## Agent settings`
3. `## Roles → templates and pipelines`
4. `## When a pipeline or template is missing`
5. `## Lessons`
6. `## Projects`, with one `### <project>` subsection per project

Each entry is one bullet, in English:

```markdown
- <rule> (YYYY-MM-DD; why: <reason>)
```

Rules are written as text: names of templates, pipelines, agents and projects,
never workflow, ClickUp or step IDs (they stop existing), secrets or personal
data.

The seed's hard rules:

- Never use `run-command` in a step without the operator's approval for that step.
- When no template or pipeline fits a role, draft a pipeline with
  `create_pipeline` and ask the operator before using it.

## Who reads it

| Reader | How |
|---|---|
| The `build-workflow` and `create-workflow` skills | `read_memory` before their first question. Its content is the operator's decision and overrides the skills' defaults, except the safety rules. |
| Agent steps | The hub closes the background of the context step's prompt with one line naming `read_memory` and `GET <hub>/api/memory/workflows` (before the "no tools, no work" suffix of that turn). The line is added to the prompt only, never stored in the workflow's `conversationContext`. A workflow without a context step gets it after the background when the context is prepended (and again after a compaction); a workflow with no background at all gets it alone on its first turn. |
| Standalone steps | The same line ends every standalone step's prompt, retries included. |
| The Failure recovery agent | Request 0 of its prompt: `GET /api/workflows/:id/recovery/memory` with its recovery token, and the rule "Follow its hard rules and lessons when you change the plan (for example: never replace a pipeline step by `run-command`)." See [failure-recovery.md](failure-recovery.md#the-operators-memory). |
| The operator | Catalog → Memory in the hub UI. |

The pointer line:

> The operator keeps standing rules for Target workflows in the Target memory:
> read it with the Target MCP tool `read_memory` (or
> `GET <hub URL>/api/memory/workflows` with the hub's admin token) before
> deciding how to do something the step does not spell out.

## Who writes it

- **The `build-workflow` and `create-workflow` skills**, and only after asking
  the operator. When the operator corrects them or decides something reusable,
  they propose one entry (section, exact line, why). Before that they read the
  memory again and look for a line on the same subject that says something
  different; if there is one they show both ("Already written (section, date):
  … / New: …") and the operator chooses: replace it, keep both with their scope,
  or save nothing. They write with `update_memory`, `operatorApproved: true` and
  their own name as `source`.
- **The operator**, in Catalog → Memory (whole-file edits and restores).

No other agent writes it. `source` and `operatorApproved` are not a security
boundary (the admin token can send anything): they make the rule explicit and
record in the history who wrote what. The hub refuses a `build-workflow` or
`create-workflow` write without `operatorApproved: true`.

## HTTP API

All routes need an authenticated caller (a session or the admin token; `401`
otherwise). Writes also need `client.memory.edit` on a linked hub
([hub-permissions.md](hub-permissions.md#memory)).

| Method | Route | What |
|---|---|---|
| `GET` | `/api/memory` | `{ files: [{ name, bytes, updatedAt, version }] }` |
| `GET` | `/api/memory/:name` | `{ name, version, bytes, content, sections: [{ heading, level, text }], warning? }`. `?section=<heading>` returns only that section (`content` and `sections` hold it; `version` and `bytes` stay the whole file's). |
| `PATCH` | `/api/memory/:name` | Section operations, below. |
| `PUT` | `/api/memory/:name` | Whole-file save: `{ baseVersion, content, reason }`. Recorded with source `ui`. |
| `GET` | `/api/memory/:name/history` | `[{ id, at, source, reason, version }]`, newest first. |
| `GET` | `/api/memory/:name/history/:id` | The entry with its `content` and `bytes`. |
| `POST` | `/api/memory/:name/history/:id/restore` | `{ baseVersion, reason }`. Brings the entry back; recorded with source `restore`. |
| `GET` | `/api/workflows/:id/recovery/memory` | Read-only, for that workflow's running recovery only (its recovery token; `401` without a token, `403` for any other, the admin token included). Same body as `GET /api/memory/workflows`. |

`version` is the first 16 hex characters of the sha256 of the content. Every
write sends the `baseVersion` it was based on, and a non-empty `reason` (at most
500 characters). Writes answer with the GET body plus `historyId`.

### Section operations (`PATCH`)

```json
{
  "baseVersion": "0123456789abcdef",
  "reason": "The operator chose the QA pipeline for API modules",
  "source": "build-workflow",
  "operatorApproved": true,
  "ops": [
    { "action": "append", "section": "Roles → templates and pipelines", "text": "- QA of an API module: the target-qa-stack pipeline (2026-12-13; why: it starts a throwaway hub)" }
  ]
}
```

- `source`: `build-workflow`, `create-workflow` or `ui`. The first two need
  `operatorApproved: true`.
- `section`: a level-2 heading (`Agent settings`) or `Projects / <project>`.
- `append` adds `text` at the end of the section (before its subsections). An
  append to a missing `Projects / <project>` creates that subsection.
- `replace` turns the one line equal to `find` (compared without surrounding
  spaces) into `text`. `remove` deletes it; a project subsection left empty goes
  with it.
- `find` must appear exactly once in that section. `find` and `text` are single
  lines and never headings.
- All operations apply or none: the first failing one is a `400` naming its
  index (`op`), and nothing is written.

Operations write the file in one normalized layout (one blank line around each
heading), so adding a line and removing it again gives back the same version.

### Errors

Every refusal is `{ error, message, … }` and writes nothing.

| Status | `error` | When |
|---|---|---|
| 400 | `invalid_name` | The name does not match `^[a-z0-9-]{1,40}$`. |
| 404 | `unknown_memory` / `unknown_section` / `unknown_history_entry` | No such file, section or entry. |
| 400 | `invalid_op` (with `op`) / `unknown_section` / `fixed_heading` | A bad operation: unknown action, `find` absent or present more than once, a multi-line or heading text. |
| 400 | `fixed_heading_missing` (with `missing`) / `fixed_heading_repeated` / `fixed_heading_order` | The result would lose, repeat or reorder a fixed section. |
| 400 | `operator_approval_required` | `build-workflow` or `create-workflow` without `operatorApproved: true`. |
| 400 | `invalid_source`, `reason_required`, `reason_too_long`, `base_version_required`, `content_required`, `invalid_history_id` | Missing or invalid fields. |
| 409 | `stale_version` (with `version`) | `baseVersion` is not the current version: someone wrote meanwhile. Read again and redo the change. |
| 413 | `memory_too_large` (with `bytes`, `limit`) | The file would pass 24 KiB. |
| 401 / 403 | `login_required` / `forbidden` | No authentication / no `client.memory.edit`. |

## MCP tools (`mcp/target-mcp.mjs`)

- `read_memory { name?: "workflows", section? }`: `content`, `version`,
  `bytes`, the sections' headings and, above 20 KiB, the size `warning`.
- `update_memory { name?, baseVersion, reason, source, operatorApproved, ops }`:
  the section operations above. `source` is `build-workflow` or
  `create-workflow` (any other is refused by the tool, without calling the hub),
  and `operatorApproved` is sent as `true` only when the agent passed exactly
  `true`. The hub's refusals come back as tool errors with their status, code,
  message and fields (`version` on a 409, `op` on a bad operation) and a hint.

## History

Before every write (a skill's operations, a save from the UI, a restore) the hub
copies the current file to `memory/.history/<name>/<timestamp>-<source>.md` with
a JSON sidecar `{ at, source, reason, version }`. So an entry is **the text as it
was before** the change made at `at` by `source` for `reason`, and `version` is
that text's version. Restoring an entry undoes everything after it. The last
100 entries are kept; older ones are pruned. The very first entry of a fresh
install holds the seed.

## Size

A file larger than 24 KiB (24,576 bytes, UTF-8) is refused with `413` and a
message asking to condense it. Above 20 KiB, reads (`GET`, `read_memory`) and
writes carry a `warning`, and the UI's size bar turns amber.

## Catalog → Memory (UI)

The **Memory** tab of the catalog nav (desktop tabs and the phone's bottom bar):

- the file rendered by sections, its version, the last change (date, source,
  reason) and a size bar against 24 KiB;
- **Edit**: the whole file in a monospace editor. **Save** asks for a short
  reason and sends `PUT` with the version the editor was opened with. If someone
  else wrote meanwhile (409), the page says so, keeps the typed text in the
  editor and offers **Reload**, which shows the current file and keeps the typed
  text on the page. The hub's other refusals (a removed fixed section, the
  24 KiB cap) are shown with its own message;
- **History**: date, source and reason of every change. Opening one shows its
  text and a line diff against the current file, with **Restore** (which needs a
  reason and is itself recorded in the history).

Editing needs `client.memory.edit` on a linked hub. It works at 390 px and
1440 px.
