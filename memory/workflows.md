# Target workflow memory

The operator's standing rules for building and running Target workflows. Every agent reads it (Target MCP tool `read_memory`, or `GET /api/memory/workflows`) before deciding how to do something a skill or a step does not spell out. It is the operator's decision: it overrides a skill's defaults, but not the safety rules (secrets, production data, merge gates).

One bullet per entry: `- <rule> (YYYY-MM-DD; why: <reason>)`, in English. Write names and rules, never workflow, task or step IDs, secrets or personal data. Only the build-workflow and create-workflow skills add entries, after the operator approved the exact line; the operator edits this file in Catalog → Memory. The six sections below are fixed and cannot be removed.

## Hard rules

Rules that hold in every workflow, whatever a skill or a step suggests.

- Never use `run-command` in a step without the operator's approval for that step (2026-12-13; why: inline shell in a step bypasses the reviewed templates and pipelines and cannot be reused or checked).
- When no template or pipeline fits a role, draft a pipeline with `create_pipeline` and ask the operator before using it (2026-12-13; why: a new pipeline stays untrusted until the operator approves it in Catalog → Pipelines).

## Agent settings

Which agent, model, sandbox, permission mode, subagent and Failure recovery settings to use, by kind of work.

## Roles → templates and pipelines

Which template or pipeline fills each role of a workflow (checkout, install, lint, test, build, serve, QA, stop, PR, merge).

## When a pipeline or template is missing

What to do when no template or pipeline fits a role, or when one named here no longer exists.

## Lessons

Corrections from earlier workflows that apply to new ones.

## Projects

One subsection per project (`### <project name>`): its repositories, branches, commands and the rules that apply only there.
