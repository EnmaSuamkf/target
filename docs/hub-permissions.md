# Hub owner permissions

This is the local counterpart of `target-server/docs/rbac.md`. The server
already decides which `client.*` IDs a linked owner has. The hub caches that
role and applies it to its own HTTP API and UI. The catalogue is the same
`client.*` list; the hub does not invent local permission IDs.

## Modes

`resolvePermissionMode()` in `hub/owner-permissions.ts` answers one of three
modes:

| Mode | When | Effect |
| --- | --- | --- |
| `unrestricted` | Device link is `local_unconfigured` | Every permission is granted. An unlinked hub is a local machine. |
| `enforced` | Linked, with a live owner snapshot younger than the grace window | Only the IDs in the snapshot are granted. |
| `read_only` | Linked without an owner, snapshot stale, `relink_required`, or `awaiting_authorization` | Every mutation is refused. |

Grace is `max(30s, 3 × syncIntervalMs)` (D2). Disk loads after a process
restart start stale until the next live register/heartbeat. Work that is
already running is not aborted when the role is lost or goes stale.

`GET` reads (except exports) stay open in every mode (D1). `/api/auth/*` and
the step callbacks (`POST /api/steps/:id/started`, `POST /api/steps/:id/result`)
are not role-gated.

## Operator decisions

| Id | Decision | Why |
| --- | --- | --- |
| D1 | GET reads are never blocked, except export bundles. | A greyed button that still lets you inspect local data is honest; hiding the list looks like a crash. Exports are a write of the catalogue onto another machine, so they take `.export`. |
| D2 | After `max(30s, 3 × syncIntervalMs)` without a live heartbeat the hub goes `read_only`. Running work finishes. | Same TTL the server already uses for presence. Killing an in-flight step because the owner packet is late would be worse than waiting. |
| D3 | Unlinked = `unrestricted`. Linked with `owner: null` = `read_only`. | No server, no role. A link that never received an owner is not a licence to mutate. |
| D4 | Use the server's `client.*` catalogue (same IDs that used to be `remote.*`). | One vocabulary on both sides. The hub does not mint `hub.*` IDs. |
| D5 | While linked, `DELETE /api/device-link` and `PUT /api/settings/sync` require `client.workflows.manage`. | Unlinking or flipping Remote Sync is a governance action, not a local preference. |
| D6 | `POST /api/workflows/:id/pause` accepts `client.workflows.execute` **or** `client.workflows.manage`. | Stopping dispatch is both a run control and a manage action. Either role can hold the line. |

## `GET /api/permissions`

Protected by the operator gate (`isAdmin`: session cookie or admin bearer)
and **not** by `requirePermission` — this is how the UI learns the role.

```json
{
  "mode": "unrestricted" | "enforced" | "read_only",
  "linkState": "local_unconfigured" | "awaiting_authorization" | "connected" | "…",
  "ownerId": "owner_…" | null,
  "permissions": ["client.read", "client.workflows.execute"],
  "granted": { "groups": [{ "id": "…", "scope": "…", "label": "…", "description": "…", "permissions": [{ "id": "…", "label": "…", "description": "…" }] }] },
  "receivedAt": "2026-09-23T08:00:00.000Z" | null,
  "staleAfter": "2026-09-23T08:00:30.000Z" | null
}
```

When the mode is `unrestricted` or `read_only`, `permissions` is `[]` and
`ownerId` may be `null`. `granted` is never omitted (`{ "groups": [] }` if
the server sent nothing). The body never includes a device secret or private
key — the same rule as `GET /api/device-link`.

A 403 from a gated route is `{ "error": "forbidden", "permission": "<first id>", "mode": "enforced"|"read_only" }`.

## Route → permission

`requirePermission` replaces the old per-route `isAdmin` check on mutating
paths and on export GETs. Unrestricted hubs still pass. The first id in the
list is the one a 403 names.

### Device link and settings

| Method | Path | Permission |
| --- | --- | --- |
| `DELETE` | `/api/device-link` | `client.workflows.manage` (D5) |
| `PUT` | `/api/settings/sync` | `client.workflows.manage` (D5) |

Other `/api/settings/*` writes stay operator-gated only (`isAdmin`). Linking
(`POST /api/device-link/start`, `POST /api/device-link/poll`) is operator-gated
and not role-gated: there is no owner yet.

### Catalog sync

| Method | Path | Permission |
| --- | --- | --- |
| `POST` | `/api/catalog/sync` | any of `client.templates.sync`, `client.tcp-tools.sync`, `client.rci.sync`, `client.pipelines.sync` (and `enforced`; `409 not_linked` otherwise) |
| `GET` | `/api/catalog/sync/status` | operator gate only. No session and no admin token is `401 {"error":"unauthorized"}` (not `login_required`). The UI poll treats that as an empty snapshot and does not toast. |

`POST` calls the linked server's `GET /api/sync/catalog`. An old server that
404s that path becomes `502 { "error": "catalog_sync_unsupported" }`. The hub
upserts TCP/RCI then templates in one SQLite transaction, then prunes copies
that lost the `catalog` source.

### Synced copies (`origin` / `sync_source` / `revoked`)

Templates, TCP packs and resource sets store:

- `origin`: `local` or `server`
- `sync_source`: `workflow`, `catalog`, or `workflow,catalog` (a row can arrive
  both from a remote workflow attach and from a catalog pull)
- `revoked`: `1` when the catalog drop could not delete the row because a
  workflow still references it

Local PATCH/DELETE of an `origin=server` row returns `409 { "error":
"server_managed" }` (templates included — the same rule TCP/RCI already had).
GET export bundles omit `origin=server` rows. Sync command handlers write the
store directly and skip the HTTP usage gate.

List and detail include `usable: boolean` (local rows are always `true`) so
the MCP sees the same flag as the UI.

### Enabled / Disabled (`canUseServerResources`)

A server copy is **usable** only when `canUseServerResources()` is true and
`revoked` is not set. `canUseServerResources()` is true only in `enforced`
mode when the owner has any of `client.workflows.create`,
`client.workflows.steps.add`, `client.workflows.steps.edit`, or
`client.workflows.manage`. Unrestricted and `read_only` hubs mark every
server copy Disabled.

Operator HTTP returns `403 { "error": "server_resource_disabled", "resourceId" }`
when creating a workflow from a server template, appending a server template,
**adding** a server TCP/RCI to a workflow or a local template, or referencing
them from `POST`/`PATCH` `/api/templates`. Removing an already-attached server
TCP/RCI stays allowed.

### Workflows

| Method | Path | Permission |
| --- | --- | --- |
| `POST` | `/api/workflows` | `client.workflows.create` (an optional `milestoneId` links the new workflow; no other permission) |
| `DELETE` | `/api/workflows/:id` | `client.workflows.manage` |
| `POST` | `/api/workflows/:id/clone` | `client.workflows.create` (the clone is in no milestone unless `milestoneId` is sent) |
| `PATCH`/`PUT` | `/api/workflows/:id/milestone` | `client.targets.manage` **or** `client.workflows.manage` |
| `PATCH`/`PUT` | `/api/workflows/:id/name` | `client.workflows.manage` |
| `PATCH`/`PUT` | `/api/workflows/:id/docker-mounts` | `client.workflows.manage` |
| `PATCH`/`PUT` | `/api/workflows/:id/tcps` | `client.workflows.manage` |
| `PATCH`/`PUT` | `/api/workflows/:id/resourcesets` | `client.workflows.manage` |
| `PATCH`/`PUT` | `/api/workflows/:id/context` | `client.workflows.manage` |
| `PATCH`/`PUT` | `/api/workflows/:id/agent` | `client.workflows.manage` (the agent, its model and its effort together) |
| `DELETE` | `/api/workflows/:id/agent` | `client.workflows.manage` (cancels the pending change) |
| `PATCH`/`PUT` | `/api/workflows/:id/recovery-agent` | `client.workflows.manage` (the Failure recovery's agent) |
| `POST` | `/api/workflows/:id/attachments` | `client.workflows.manage` when `field` is `context`; otherwise `client.workflows.steps.edit` |
| `DELETE` | `/api/attachments/:id` | same rule as the attachment's field |
| `POST` | `/api/workflows/:id/open-terminal` | `client.workflows.execute` |
| `POST` | `/api/conversations/open-terminal` | `client.workflows.execute` |
| `POST` | `/api/workflows/:id/steps` | `client.workflows.steps.add` |
| `POST` | `/api/workflows/:id/steps/from-template` | `client.workflows.steps.add` |
| `PATCH` | `/api/workflows/:id/steps/:stepId` | `client.workflows.steps.edit` |
| `DELETE` | `/api/workflows/:id/steps/:stepId` | `client.workflows.manage` |
| `POST` | `/api/workflows/:id/steps/:stepId/notes` | `client.workflows.steps.edit` |
| `PATCH` | `/api/workflows/:id/steps/:stepId/notes/:noteId` | `client.workflows.steps.edit` |
| `DELETE` | `/api/workflows/:id/steps/:stepId/notes/:noteId` | `client.workflows.steps.edit` |
| `POST` | `/api/workflows/:id/steps/:stepId/run` | `client.workflows.execute` |
| `POST` | `/api/workflows/:id/steps/:stepId/continue` | `client.workflows.execute` |
| `POST` | `/api/workflows/:id/steps/:stepId/abort` | `client.workflows.execute` |
| `POST` | `/api/workflows/:id/steps/:stepId/open-terminal` | `client.workflows.execute` |
| `POST` | `/api/workflows/:id/steps/:stepId/status` | `client.workflows.manage` |
| `POST` | `/api/workflows/:id/steps/:stepId/retry-agent` | `client.workflows.steps.edit` and `client.workflows.execute`; scope `"workflow"` also `client.workflows.manage` |
| `POST` | `/api/workflows/:id/steps/:stepId/move` | `client.workflows.manage` |
| `POST` | `/api/workflows/:id/status` | `client.workflows.manage` |
| `PUT`/`PATCH` | `/api/workflows/:id/selection` | `client.workflows.manage` |
| `POST` | `/api/workflows/:id/start` | `client.workflows.execute` |
| `POST` | `/api/workflows/:id/resume` | `client.workflows.execute` |
| `POST` | `/api/workflows/:id/restart` | `client.workflows.execute` |
| `POST` | `/api/workflows/:id/pause` | `client.workflows.execute` **or** `client.workflows.manage` (D6) |
| `POST` | `/api/workflows/:id/archive` | `client.workflows.manage` |
| `POST` | `/api/workflows/:id/unarchive` | `client.workflows.manage` |
| `POST` | `/api/tcps/execute` | `client.workflows.execute` (skipped when the caller is a `queued` or `running` step with its current callback token; a dead or idle step's token is `403 step_not_running`) |

### Targets

Targets (`hub/targets-store.ts`) have one ID for every write,
`client.targets.manage`, defined in the server catalogue like
`client.memory.edit`. Reads take any authenticated caller and are never
blocked. Linking a workflow to a milestone is both a Targets and a workflow
edit, so that route accepts either ID. There is no `client.targets.sync`:
Targets are not part of the synced catalog.

| Method | Path | Permission |
| --- | --- | --- |
| `GET` | `/api/targets` (`?q=`, `?archived=exclude\|include\|only`) | any authenticated caller |
| `GET` | `/api/targets/:id` | any authenticated caller |
| `POST` | `/api/targets` | `client.targets.manage` |
| `PATCH` | `/api/targets/:id` | `client.targets.manage` |
| `DELETE` | `/api/targets/:id` | `client.targets.manage` |
| `POST` | `/api/targets/:id/milestones` | `client.targets.manage` |
| `PATCH` | `/api/targets/:id/milestones/:mid` | `client.targets.manage` |
| `DELETE` | `/api/targets/:id/milestones/:mid` | `client.targets.manage` |
| `PUT` | `/api/targets/:id/milestones/order` | `client.targets.manage` |
| `POST` | `/api/targets/:id/releases` | `client.targets.manage` |
| `POST` | `/api/targets/:id/log` | `client.targets.manage` |
| `PUT` | `/api/targets/:id/planner` | `client.targets.manage` |
| `POST` | `/api/targets/:id/planner/pause` | `client.targets.manage` |
| `POST` | `/api/targets/:id/planner/resume` | `client.targets.manage` |
| `POST` | `/api/targets/:id/start` | `client.targets.manage` **and** `client.workflows.execute` (Start Target: it changes the Target and runs the planner's work; a missing one is a 403 naming it) |
| `POST` | `/api/targets/:id/pause` | `client.targets.manage` **and** `client.workflows.execute` (Pause Target: nothing new starts until it is resumed; a missing one is a 403 naming it) |
| `POST` | `/api/targets/:id/resume` | `client.targets.manage` **and** `client.workflows.execute` (Resume Target: ends the pause and releases the held work; a missing one is a 403 naming it) |
| `PATCH`/`PUT` | `/api/workflows/:id/milestone` | `client.targets.manage` **or** `client.workflows.manage` |

Without a session or the admin token every route is `401 login_required`.
Refusals carry the store's codes: `400 invalid_target` (with `errors`),
`404 unknown_target` / `unknown_milestone` / `unknown_workflow`,
`409 milestone_not_empty` (with `workflowIds`) / `workflow_is_planner` /
`workflow_in_milestone`.

### Templates

| Method | Path | Permission |
| --- | --- | --- |
| `POST` | `/api/templates` | `client.templates.create` |
| `PATCH`/`PUT` | `/api/templates/:id` | `client.templates.edit` |
| `DELETE` | `/api/templates/:id` | `client.templates.delete` |
| `POST` | `/api/templates/import` | `client.templates.import` |
| `GET` | `/api/templates/export` | `client.templates.export` |
| `GET` | `/api/templates/:id/export` | `client.templates.export` |

### TCP tools

| Method | Path | Permission |
| --- | --- | --- |
| `POST` | `/api/tcps` | `client.tcp-tools.create` |
| `PATCH`/`PUT` | `/api/tcps/:id` | `client.tcp-tools.edit` |
| `DELETE` | `/api/tcps/:id` | `client.tcp-tools.delete` |
| `POST` | `/api/tcps/import` | `client.tcp-tools.import` |
| `GET` | `/api/tcps/export` | `client.tcp-tools.export` |
| `GET` | `/api/tcps/:id/export` | `client.tcp-tools.export` |

### RCI

There is no RCI bundle export. Scan is a create: it reads a folder and
returns resources without storing them; saving the set is a later
`create` or `edit`.

| Method | Path | Permission |
| --- | --- | --- |
| `POST` | `/api/resourcesets` | `client.rci.create` |
| `POST` | `/api/resourcesets/scan` | `client.rci.create` |
| `PATCH`/`PUT` | `/api/resourcesets/:id` | `client.rci.edit` |
| `DELETE` | `/api/resourcesets/:id` | `client.rci.delete` |

The catalogue also lists `client.rci.import` and `client.rci.export`. The hub
has no routes for those IDs today.

### Pipelines

Pipelines follow the TCP precedent: each write has its own `client.pipelines.*`
ID. Approval is the exception, and keeps `client.workflows.manage`, because it
is a trust decision (a pipeline runs on the host) and TCPs have no such step.

| Method | Path | Permission |
| --- | --- | --- |
| `POST` | `/api/pipelines` | `client.pipelines.create` |
| `POST` | `/api/pipelines/validate` | `client.pipelines.create` or `client.pipelines.edit` (saves nothing) |
| `PATCH`/`PUT` | `/api/pipelines/:id` | `client.pipelines.edit` |
| `DELETE` | `/api/pipelines/:id` | `client.pipelines.delete` |
| `POST` | `/api/pipelines/import` | `client.pipelines.import` |
| `GET` | `/api/pipelines/export` | `client.pipelines.export` |
| `POST` | `/api/pipelines/:id/approve` | `client.workflows.manage` (and a browser session) |

The sync trigger accepts `client.pipelines.sync` with the other `client.*.sync`
IDs. Reads (`GET /api/pipelines`, `GET /api/pipelines/:id`) are never blocked.
Server copies (`origin: server`) refuse edit and delete with `409 server_managed`
and allow approval. Sync removes them, not the operator.

### Memory

The operator's workflow memory (`targetDir()/memory/<name>.md`, see
`docs/memory.md`) follows the pipeline precedent: one ID, `client.memory.edit`,
for every write. Reads take any authenticated caller (a session or the admin
token) and are never blocked. The memory is local to each hub: it is not part of
the synced catalog, so there is no `client.memory.sync`.

| Method | Path | Permission |
| --- | --- | --- |
| `GET` | `/api/memory` | any authenticated caller |
| `GET` | `/api/memory/:name` (`?section=<heading>`) | any authenticated caller |
| `GET` | `/api/memory/:name/history` | any authenticated caller |
| `GET` | `/api/memory/:name/history/:id` | any authenticated caller |
| `PATCH` | `/api/memory/:name` (section operations) | `client.memory.edit` |
| `PUT` | `/api/memory/:name` (whole file, from the UI) | `client.memory.edit` |
| `POST` | `/api/memory/:name/history/:id/restore` | `client.memory.edit` |

`source` and `operatorApproved` on a PATCH are not a permission: the admin
token can send anything. They record who wrote what in the history and make
the rule explicit (a `build-workflow` or `create-workflow` write without
`operatorApproved: true` is a 400).

## UI

The UI polls `GET /api/permissions` on the existing 2s tick. Controls are
**disabled**, not hidden, with a `title` that names the missing id
(`Requires client.workflows.execute`). Settings → **Your role permissions**
shows the mode, the server origin, the `granted` list the server already
trimmed, and the read-only warning. Disconnect and the Remote Sync switch
require `client.workflows.manage` (D5). Settings → **Catalog navigation**
shows a **Sync resources** button when the mode is `enforced` and the owner
has any `client.*.sync` permission; it polls `GET /api/catalog/sync/status`
on the same 2s tick and toasts the per-domain added/updated/removed/revoked
counts (or “The server does not support resource sync”). A signed-out poll is
`401 unauthorized`; the hook clears the snapshot and does not toast or treat
the session as lost. Template, TCP and RCI lists filter All / Own / Synced
and show a Synced badge plus an
Enabled/Disabled pill. Unusable server templates appear as disabled options
suffixed “ — Disabled”; unusable TCP/RCI checkboxes stay off unless they are
already selected (so they can still be removed).

## This is not a security boundary

This is UI governance of the local API, **not a security boundary**.

Anyone with a shell on this machine can skip it:

- the **adminToken** stored in `~/.target/config.json` (it is not printed
  when the daemon starts, and `npm start` does not print it either) authorizes
  every `/api` route as the operator;
- `hub/cli.ts` talks **directly to the SQLite database**, not through
  `requirePermission`;
- editing `~/.target/target.db` (or `$TARGET_HOME/target.db`) writes the same
  rows the API would have refused;
- deleting `device-link.json` returns the hub to `unrestricted`.

The real boundary remains target-server: it is the one that issues the owner
payload and can revoke the device. The hub only mirrors that decision for
operators who stay inside the UI and the HTTP API.
