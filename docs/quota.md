# Subscription quota readings

Before a launch, the hub needs to know how much of the **subscription** of the
Claude, Codex or GitHub Copilot account a runner uses is already spent. Milestone 1 of
"Target · Usage protection" reads that and serves it over the hub API (most of
this page). Milestone 2 uses those readings to hold agent launches above the
threshold and resume them by themselves: see [Dispatch gate and
quota_wait](#dispatch-gate-and-quota_wait) at the end. The UI / target-server
display of a wait (milestone 3) builds on both. Milestone 5 adds GitHub
Copilot: what is different for it is in one place, [Copilot](#copilot), and
everything else on this page applies to it too.

What a reading is, and what it is not:

- **Subscription usage**: the plan's five-hour window, weekly window and any
  model-scoped weekly window, each with the percentage used and when it resets.
- **Not context tokens**: the context meter of a session (`transcript.ts`,
  `usage.snapshot`) is a different thing and stays as it is.
- **Local and read-only**: the hub reads the login Claude Code / Codex already
  keep on this machine and uses it only to ask the provider itself. It never
  sends credentials anywhere else, never logs or returns them, and never
  writes, refreshes or rotates a credential file.
- **Unknown is not limited**: a reading that could not be made says so with a
  reason code. Only a window's `usedPercent` in an `ok` reading is a confirmed
  usage the gate acts on; a `stale` reading shows the last good windows but
  never blocks a launch (since milestone 6).

Code: `hub/quota.ts` (types, core, simulation; the public entry),
`hub/quota-shared.ts` (reason codes and helpers shared with the providers),
`hub/quota-codex.ts` (the Codex provider), `hub/quota-claude.ts` (the Claude
provider), `hub/quota-copilot.ts` (the Copilot provider), the routes in
`hub/server.ts`. Tests: `hub/quota.test.ts`,
`hub/quota-codex.test.ts`, `hub/quota-claude.test.ts`,
`hub/quota-copilot.test.ts`, `hub/quota-routes.test.ts`; fixtures in `hub/fixtures/quota/`.

## Sources and what was verified

| Runner | Source id | Where the numbers come from | Account |
| --- | --- | --- | --- |
| `codex` | `codex-app-server` | JSON-RPC `account/rateLimits/read` of a short-lived `codex app-server` child (stdio), started with the runs' `CODEX_HOME` | `$CODEX_HOME/auth.json` (default `~/.codex`) |
| `claude` | `claude-oauth-usage` | `GET https://api.anthropic.com/api/oauth/usage` with Claude Code's local OAuth access token: the endpoint Claude Code's own usage screen reads | `$CLAUDE_CONFIG_DIR/.credentials.json` (default `~/.claude`) and `~/.claude.json` |
| `copilot` | `copilot-account-quota` | JSON-RPC `account.getQuota` of a short-lived `copilot --headless --stdio` child | the login a Copilot launch uses (see [Copilot](#copilot)) |
| any | `simulated` | `quota-simulation.json` (QA only, see below) | the simulated account id |

Codex and Claude were confirmed once, read-only, against the real local accounts on
2026-12-19; only shapes, percentages, window lengths and reset times were
recorded (sanitized fixtures in `hub/fixtures/quota/`):

- **Codex** (codex-cli 0.179.0, Plus): the method and handshake are as
  expected (`initialize` → `initialized` → `account/rateLimits/read`, JSON
  lines without a `jsonrpc` member). `rateLimits.primary` is the 300-minute
  window, `secondary` the 10080-minute one, `usedPercent` a number, `resetsAt`
  epoch seconds, `planType` present. The answer also carries an `accountId`
  (never read) and a multi-bucket `rateLimitsByLimitId`.
- **Claude** (Claude Code 2.1.353, Max): `five_hour` and `seven_day` carry
  `utilization` (0–100, **rounded** by the provider: 53 for 52.9) and
  `utilization_precise` (the unrounded value); `resets_at` is ISO 8601 with
  `+00:00`. The model-scoped weekly window is **not** in
  `seven_day_opus` / `seven_day_sonnet` (both `null`) but a row of a newer
  `limits[]` array with `kind: "weekly_scoped"` and the model in `scope_key`.
  Claude Code's own code classifies these rows on `kind` (`session`,
  `weekly_all`, `weekly_scoped`), and so does the hub.

## The reading (QuotaReading)

`readQuota(runner, { refresh? })` and the HTTP API return a `QuotaReading`
(the TypeScript type is exported from `hub/quota.ts`):

| Field | Type | Meaning |
| --- | --- | --- |
| `runner` | `"claude" \| "codex" \| "copilot"` | The runner (`QUOTA_RUNNERS`; `isQuotaRunner()` tells whether a runner has quota readings). |
| `accountKey` | `string \| null` | Opaque, stable per account: 32 hex chars of SHA-256 over the runner and the account id. `null` when nobody is logged in. Never an email, id, token or path. |
| `plan` | `string \| null` | Non-secret plan name (`max`, `pro`, `plus`, …) from the provider's answer or the local login, else `null`. Only a name: a value shaped like an identifier or secret is dropped (`isQuotaPlan`). |
| `status` | `"ok" \| "stale" \| "unavailable"` | See below. |
| `reason` | reason code or `null` | `null` when `ok`; otherwise one of the reason codes. |
| `source` | `"codex-app-server" \| "claude-oauth-usage" \| "copilot-account-quota" \| "simulated"` | Where the windows come from. |
| `fetchedAt` | ISO 8601 UTC or `null` | When the provider answered for the windows shown. `null` when no windows are shown. |
| `ageSeconds` | number or `null` | Whole seconds since `fetchedAt` when the reading is returned. |
| `windows` | array | The windows the provider reported. |
| `entitlement` | `"limited" \| "unlimited" \| "unknown"` | Copilot readings only; the field is absent for Claude and Codex. |

Each window:

| Field | Type | Meaning |
| --- | --- | --- |
| `kind` | `"five_hour" \| "weekly"`; for Copilot `"premium_requests" \| "ai_credits"` | The window. |
| `scope` | `string \| null` | `null` for the account-wide window; a model family (e.g. `"opus"`) for a model-scoped one. Only a name (`isQuotaScope`): never an identifier or secret. |
| `usedPercent` | number | Exactly as the provider reports it: no rounding, no clamping (90 stays 90, 90.4 stays 90.4, above 100 is kept). |
| `resetsAt` | ISO 8601 UTC or `null` | When the window resets; `null` only when the provider gives none. |
| `windowMinutes` | number or `null` | 300 for five hours, 10080 for a week, when known; `null` for Copilot (a month has no fixed length). |

Statuses:

- `ok`: the provider answered (now, or within the cache TTL). `reason` is `null`.
- `stale`: the last refresh failed; the windows are the last good ones of the
  **same** account, shown until they are 10 minutes old. `reason` says why the
  refresh failed.
- `unavailable`: no usable reading. `windows` is `[]`, `fetchedAt` and
  `ageSeconds` are `null`, `reason` says why.

Rules:

- A window the provider does not report is left out, never invented and never
  shown as 0 %. Only window lengths of exactly 300 minutes (five hours) and
  10080 minutes (a week) map to a kind (`windowKindForMinutes`); any other
  length is left out.
- An `ok` Claude or Codex reading has at least one window (a Copilot one only
  when its entitlement is `limited`). An answer with no usable window
  (none reported, or only unsupported lengths) is `malformed`, so it never
  replaces the last good reading that can still be served `stale`.
- `plan` and `scope` are names only: letters first, no UUID-like, long hex or
  long digit runs, no token prefixes (`sk-`, `ghp_`, `eyJ`, …), no `@`, `/` or
  `\`. A plan that fails this is dropped; a window whose scope fails it makes
  the answer `malformed` (a provider's own unusable bucket name is left out).
- Reset times given as strings must be ISO 8601 date-times with a time zone
  (`Z` or `±hh:mm`); anything else (`"0"`, `"tomorrow"`, a bare date) is
  `malformed`.
- (Copilot's window lengths, reset times and empty readings follow their own
  rules: see [Copilot](#copilot).)
- Windows are sorted: five-hour first, then weekly; account-wide before
  model-scoped, model-scoped by name.

**A confirmed limit is only a window's `usedPercent` in an `ok` reading.** A
`stale` reading keeps the last good windows for display, but the gate treats it
as unknown (since milestone 6; before, a stale Claude or Codex reading blocked
like an `ok` one). Every reason code means "unknown", never "limited".

## Reason codes

A reason code means **unknown, never limited**: it says why there is no
(fresh) reading, not that the account is out of quota.

| Code | Meaning |
| --- | --- |
| `not_logged_in` | No account is logged in for the runner on this machine (`accountKey` is `null`). |
| `token_expired` | The login exists but its token is expired (checked locally for Claude) or was rejected (HTTP 401/403, or an auth error from codex). |
| `unsupported_auth` | A login without plan windows (API key, non-subscription login). |
| `cli_missing` | The runner's CLI is not installed or cannot be started. |
| `timeout` | The provider did not answer within the timeout. |
| `malformed` | The provider answered something that does not validate. |
| `http_error` | The provider answered an HTTP error other than 401, 403 and 429 (also a redirect). |
| `rate_limited` | The provider's usage endpoint answered HTTP 429, or said it is rate limited. |
| `provider_error` | Anything else: a network failure, an unexpected provider error, or an invalid simulation file. |

## Cache, deduplication, timeout and stale readings

| Setting | Default | Meaning |
| --- | --- | --- |
| TTL | 60 s | A reading is served from the cache of its account for this long. `refresh: true` (`?refresh=1`) bypasses it. |
| Stale limit | 10 min | After a failed refresh, the last good reading of the same account is `stale` until its `fetchedAt` is this old; then `unavailable`. |
| Timeout | 10 s | Each provider call is aborted after this long (`timeout`); its child process or request is cleaned up. |

- Every read of an account while a provider call for it is in flight shares
  that one call, plain or `refresh: true`, even when the cached reading is
  still within its TTL (a plain read then gets the refreshed value).
- Failures are cached for the TTL too (no hammering of a failing provider).
  Whether a cached failure shows as `stale` or `unavailable` is decided when
  the reading is returned.
- A login the provider cannot be asked for (nobody logged in, unsupported
  auth, a token known to be expired locally) gives an answer without a
  provider call and is not cached.
- `readQuota` never throws for provider problems.
- Only the simulation file can shorten these values (for QA).

## Account identity and isolation

- The effective account is the one the runner's runs use on this machine:
  Claude from the hub process's `CLAUDE_CONFIG_DIR` (default `~/.claude`, plus
  `~/.claude.json`), Codex from `CODEX_HOME` (default `~/.codex`). Docker runs
  mount the same directories, so host and docker runs of a runner share one
  account and one reading. Copilot's do not: see [Copilot](#copilot).
- The account id is read from those local files on **every** read, before
  the cache lookup (cheap, never the network). A change of logged-in account
  therefore never serves the previous account's reading, stale or not.
- `accountKey` = the first 32 hex chars of SHA-256 over
  `"target-quota\0" + runner + "\0" + accountId`. It is stable per account,
  differs between Claude and Codex even for the same id, and cannot be turned
  back into the id. The id itself is never returned or logged.
- The cache is keyed by runner, source and `accountKey`. Claude and Codex,
  different accounts, and simulated vs real readings never share a cache entry,
  an in-flight call or an error.

## HTTP API

Both routes use the same authentication as every other operator route: the
admin bearer token (`Authorization: Bearer <adminToken>` from the hub's
`config.json`) or a login session cookie. Without one: `401
{"error":"login_required"}`, before any provider is asked.

| Route | Answer |
| --- | --- |
| `GET /api/quota` | `200 {"readings": [<claude reading>, <codex reading>, <copilot reading>]}`, always all three, in that order |
| `GET /api/quota/:runner` | `200 <reading>` for `claude`, `codex` or `copilot`; `404 {"error":"quota_unsupported_runner"}` for any other runner (`cursor`, `free-code`, unknown names) |

- `?refresh=1` (or `?refresh=true`) bypasses the 60 s cache. Concurrent
  reads of one account still share one provider call.
- `GET /api/quota` answers when every reading is there, and ages them all as of
  that moment (`ageQuotaReading`): a reading that was ready early (while the
  other runner timed out) has the right `ageSeconds`, and a `stale` one that
  reached the stale limit meanwhile is sent as `unavailable`.
- A provider problem is never a 5xx: it is a `200` reading with status
  `unavailable` (or `stale`) and a reason code.
- No body contains a token, API key, email, account id, credential file path
  or raw provider output, and the routes log nothing; the only log line is
  the core's one line per provider call (below).
- Both routes are listed in the route comment at the top of `hub/server.ts`.

Example: Claude fresh and Codex not logged in (the copilot reading, third, is
left out here; it is shown in [Copilot](#copilot)).

```sh
curl -s -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:8893/api/quota?refresh=1"
```

```json
{
  "readings": [
    {
      "runner": "claude",
      "accountKey": "5c1e0f6a9b2d4c7e8f0a1b2c3d4e5f60",
      "plan": "max",
      "status": "ok",
      "reason": null,
      "source": "claude-oauth-usage",
      "fetchedAt": "2026-12-19T15:40:02.311Z",
      "ageSeconds": 0,
      "windows": [
        { "kind": "five_hour", "scope": null, "usedPercent": 52.9, "resetsAt": "2026-12-19T17:40:00.000Z", "windowMinutes": 300 },
        { "kind": "weekly", "scope": null, "usedPercent": 81.3, "resetsAt": "2026-12-22T14:00:00.000Z", "windowMinutes": 10080 },
        { "kind": "weekly", "scope": "opus", "usedPercent": 0.2, "resetsAt": "2026-12-22T14:00:00.000Z", "windowMinutes": 10080 }
      ]
    },
    {
      "runner": "codex",
      "accountKey": null,
      "plan": null,
      "status": "unavailable",
      "reason": "not_logged_in",
      "source": "codex-app-server",
      "fetchedAt": null,
      "ageSeconds": null,
      "windows": []
    }
  ]
}
```

Example: one runner, a failed refresh after a good reading (stale).

```sh
curl -s -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:8893/api/quota/codex?refresh=1"
```

```json
{
  "runner": "codex",
  "accountKey": "9a7b3c1d2e4f5a6b7c8d9e0f1a2b3c4d",
  "plan": "plus",
  "status": "stale",
  "reason": "timeout",
  "source": "codex-app-server",
  "fetchedAt": "2026-12-19T15:31:10.004Z",
  "ageSeconds": 412,
  "windows": [
    { "kind": "five_hour", "scope": null, "usedPercent": 29, "resetsAt": "2026-12-19T19:19:19.000Z", "windowMinutes": 300 },
    { "kind": "weekly", "scope": null, "usedPercent": 9, "resetsAt": "2026-12-22T22:22:41.000Z", "windowMinutes": 10080 }
  ]
}
```

Example: errors.

```sh
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8893/api/quota/cursor   # 404 {"error":"quota_unsupported_runner"}
curl -s http://127.0.0.1:8893/api/quota                                            # 401 {"error":"login_required"}
```

## Providers

Each runner has one provider (`QuotaProvider` in `hub/quota.ts`):

- `identify()`: who is logged in, from local files only (cheap, never the
  network). Returns the account id (hashed into `accountKey`), a plan when
  known, a reason when the provider cannot be asked, and a provider-private
  `credential` the core never reads, logs or returns.
- `fetchRaw(identity, signal)`: asks the provider and returns its
  provider-shaped answer, or fails with `QuotaFailure(reason)`. The signal is
  aborted on timeout and once the core is done with the call: the provider
  releases its child process or request on it.
- `parse(raw)`: turns the provider-shaped answer into windows (and a plan).
  The core then validates every window (kind, scope, finite `usedPercent` ≥ 0,
  valid `resetsAt`, `windowMinutes` matching the kind) and copies only the
  contract fields. Anything that does not validate is `malformed`.
- `httpStatusReason(status)` (optional): reason for an HTTP error. The default
  maps 401 → `token_expired`, 429 → `rate_limited`, anything else →
  `http_error`.

The shared values (reason codes, `QuotaFailure`, `httpStatusReason`,
`windowKindForMinutes`, `isoFromProviderTime`, `isQuotaScope`) live in the leaf
module `hub/quota-shared.ts`, so providers can use them without an import
cycle; `hub/quota.ts` re-exports them.

### Codex (`hub/quota-codex.ts`, source `codex-app-server`)

**Call.** The hub starts a short-lived `codex app-server` child over stdio
(newline-delimited JSON-RPC without a `jsonrpc` member) with the runs'
`CODEX_HOME`, and sends:

1. `initialize` with `{ clientInfo: { name: "target_hub", … }, capabilities: { experimentalApi: false, requestAttestation: false } }`,
2. the `initialized` notification,
3. `account/rateLimits/read` with `{ excludeResetCreditDetails: true }`.

The child is closed in every case (answer, error, timeout): stdin is ended,
its process group gets SIGTERM, and two seconds later the group gets SIGKILL,
even when codex itself has exited by then (something it started may still run
there and ignore SIGTERM). It runs in its own process group so nothing it
starts is left behind; an error on its stdout ends the read as
`provider_error`, never the hub. When the answer arrives, `auth.json` is read
again: if the logged-in account changed while codex was starting, the answer
is dropped (`provider_error`) instead of being filed under the previous
account's `accountKey`. Its environment holds only system basics, proxy/CA settings and the
`CODEX_*` / `OPENAI_*` variables codex itself reads, with `CODEX_HOME` set;
no credential is ever on its command line, and hub secrets are not passed.
stderr is discarded unread; stdout lines that are not protocol messages are
ignored. The binary is `codex` on `PATH`, else next to the node binary (an nvm
global install).

**Answer** (codex-cli 0.179.0, confirmed read-only; sanitized fixture in
`hub/fixtures/quota/codex-rate-limits-read.json`):

```
{
  ordinaryUsageAllowed: boolean | null,
  rateLimits: {                       // the account-wide bucket (limitId "codex")
    limitId, limitName, normalModelSlug,
    primary:   { usedPercent, windowDurationMins, resetsAt } | null,
    secondary: { usedPercent, windowDurationMins, resetsAt } | null,
    credits, individualLimit, spendControlReached,
    planType,                         // "plus", "pro", … or "unknown"
    rateLimitReachedType
  },
  rateLimitsByLimitId: { [limitId]: <same snapshot shape> } | null,
  rateLimitResetCredits: { … } | null,
  accountId: string | null,           // an identifier: never read
  rateLimitUpsell: … | null
}
```

`resetsAt` is epoch seconds; on a Plus account `primary` is the 300-minute
window and `secondary` the 10080-minute one.

**Mapping.**

- `rateLimits.primary` / `secondary` are the account-wide windows (scope
  `null`). At least one must be reported, else `malformed`.
- Windows map by `windowDurationMins`, never by position: 300 → `five_hour`,
  10080 → `weekly`. Any other length, or `null`, is left out.
- Every other bucket of `rateLimitsByLimitId` is model-scoped: its windows get
  the bucket's `normalModelSlug` (else `limitName`, else the limit id) as
  `scope`. A bucket whose name is not a safe scope (`isQuotaScope`) is left
  out; the `codex` bucket that mirrors `rateLimits` is not repeated.
- `usedPercent` is kept exactly; `resetsAt` becomes ISO UTC (epoch seconds,
  epoch milliseconds or an ISO string are accepted).
- `plan` is `rateLimits.planType` (not `"unknown"`), else the local plan.
- A non-numeric `usedPercent`, a non-numeric duration, an unparsable or
  missing `resetsAt`, a window that is not an object, or no `rateLimits` →
  `malformed`.
- Not part of the reading: `ordinaryUsageAllowed`, `rateLimitReachedType`,
  `spendControlReached` and the credits. (A later milestone may want
  `ordinaryUsageAllowed`: Codex says not to infer recovery from percentages
  alone.)

**Identity** (`$CODEX_HOME/auth.json`, read only, never written):

| auth.json | Result |
| --- | --- |
| missing | `not_logged_in`, `accountKey` null, codex is not started |
| `auth_mode` `"apikey"`, or only `OPENAI_API_KEY`, or another non-ChatGPT mode | `unsupported_auth`, `accountKey` null, codex is not started |
| ChatGPT login (`auth_mode` `"chatgpt"` / `"chatgptAuthTokens"` / absent, with `tokens`) | account id = `tokens.account_id`, else the id_token's `chatgpt_account_id` claim; plan = the id_token's `chatgpt_plan_type` claim |
| unparsable, or a ChatGPT login without an account id | `malformed` |
| a login codex would renew before answering: `tokens.access_token` (a JWT) expires within a minute, or `last_refresh` is 8 or more days old | `token_expired` with the `accountKey`, codex is not started |

Codex renews a ChatGPT login on its own when its access token has expired, and
proactively once the login is about a week old, rewriting `auth.json`. The hub
never lets a quota read be the reason: in those cases it answers
`token_expired` without starting codex (the next codex run renews the login,
as it always does). The hub itself never writes, refreshes or rotates the
file. What remains is a token the backend rejects although it looks fresh
locally: codex could then renew it during the read, exactly as it would during
a run. A login kept in the OS keyring instead of `auth.json` reads as
`not_logged_in`.

**Failures.**

| What happened | Reason |
| --- | --- |
| no executable `codex` found, or spawn `ENOENT`/`EACCES` | `cli_missing` |
| no answer within the timeout | `timeout` (child killed) |
| JSON-RPC error saying 429, "too many requests", "rate limited", "rate limit exceeded/reached" | `rate_limited` |
| JSON-RPC error about auth (401, unauthorized, expired/refresh token, sign in again, authentication required, …) | `token_expired` |
| any other JSON-RPC error (also on `initialize`), or the child ending without an answer | `provider_error` |
| an answer without `result`, more than 1 MiB of output, or a result that does not map | `malformed` |

The error text is only matched, never kept: the failure's message is the
reason code itself.

### Claude (`hub/quota-claude.ts`, source `claude-oauth-usage`)

**Call.** One `GET https://api.anthropic.com/api/oauth/usage` with
`Authorization: Bearer <local OAuth access token>` and
`anthropic-beta: oauth-2025-04-20`: the endpoint Claude Code's own usage
screen reads (its binary calls `/api/oauth/usage` with that beta header).
Read-only. The URL is fixed in the code: `ANTHROPIC_BASE_URL` or any other
setting can never send the token elsewhere, and redirects are not followed
(`redirect: "manual"`; a 3xx is an `http_error`). The body is read only to
parse it and is never logged or kept.

**Account and token** (read only, never written, refreshed or rotated):

| File | What is read |
| --- | --- |
| `$CLAUDE_CONFIG_DIR/.credentials.json` (default `~/.claude/.credentials.json`) | `claudeAiOauth.accessToken`, `expiresAt` (epoch ms; seconds understood), `subscriptionType` (the plan), `accountUuid` |
| `$CLAUDE_CONFIG_DIR/.claude.json` when `CLAUDE_CONFIG_DIR` is set, else `~/.claude.json` | `oauthAccount.accountUuid` (fallback for the account id), `primaryApiKey` (presence only) |

- The account id is `claudeAiOauth.accountUuid`, which sits next to the
  token and so is always the token's account; else `oauthAccount.accountUuid`.
  It is hashed into `accountKey`.
- An access token whose `expiresAt` has passed → `token_expired` without any
  request. The hub never refreshes it; Claude Code does on its next run.
- No OAuth login: `unsupported_auth` when the config holds an API key
  (`primaryApiKey`), else `not_logged_in` (`accountKey` null, no request).
- Unparsable credentials, or a login without an account id → `malformed`.
- A macOS keychain login (no `.credentials.json`) reads as `not_logged_in`.

**Answer** (confirmed read-only on 2026-12-19 with Claude Code 2.1.353, Max
plan; sanitized fixture in `hub/fixtures/quota/claude-oauth-usage.json`). The
windows come twice:

- `limits[]`, one row per meter: `{ kind, group, percent, percent_precise,
  resets_at, scope, scope_key, severity, is_active }`. `kind` is `session`,
  `weekly_all` or `weekly_scoped` (Claude Code's own code classifies rows on
  `kind`, never on a label). A model-scoped weekly window appears **here**
  (`weekly_scoped`, model in `scope_key` / `scope.model.display_name`); on the
  checked Max account `seven_day_opus` / `seven_day_sonnet` were `null`.
- The older fields `five_hour`, `seven_day`, `seven_day_<family>`:
  `{ utilization, utilization_precise, resets_at, … }` or `null`.

Percentages are already 0–100, not fractions. `utilization` / `percent` are
the provider's rounded values (53 for 52.9; 1 for 0.2); `utilization_precise` /
`percent_precise` carry the unrounded value. `resets_at` is ISO 8601 with
`+00:00`.

**Mapping.**

| Answer | Window |
| --- | --- |
| `limits` row `kind: "session"`, else `five_hour` | `five_hour`, scope `null`, 300 |
| `limits` row `kind: "weekly_all"`, else `seven_day` | `weekly`, scope `null`, 10080 |
| `limits` row `kind: "weekly_scoped"`, else `seven_day_opus` / `_sonnet` / `_haiku` | `weekly`, scope = model family (`scope_key`, else the model's display name, lower-cased), 10080 |

- `limits` rows come first; an older field fills in only a window (kind and
  scope) the rows do not give, so nothing is counted twice.
- `usedPercent` is `percent_precise` / `utilization_precise` when it is a
  number, else `percent` / `utilization`. It is never rounded or clamped
  here. The precise value is used so a window at 89.6% is not read as the
  rounded 90%.
- Left out: windows that are absent or `null` (never shown as 0%), other
  meter kinds, `seven_day_oauth_apps`, `seven_day_cowork`,
  `seven_day_omelette`, `extra_usage`, `spend`, `meter`,
  `seven_day_breakdown`, and a scoped row without a usable model name.
- Validation before the data is trusted: the body must be an object with
  `limits`, `five_hour` or `seven_day`; every reported window needs a finite,
  non-negative percentage and a `resets_at` that is a valid date (`null` or
  missing is not accepted). Otherwise the whole answer is `malformed`.
- `plan` is `subscriptionType` from the local credentials (the answer does not
  name it).

**Failures.**

| What happened | Reason |
| --- | --- |
| token `expiresAt` passed (no request made) | `token_expired` |
| HTTP 401 or 403 | `token_expired` |
| HTTP 429 | `rate_limited` |
| any other non-2xx (also a redirect) | `http_error` |
| network failure (DNS, refused, TLS, …) | `provider_error` |
| no answer within the timeout (request aborted) | `timeout` |
| body not JSON, over 256 KiB, or failing the validation above | `malformed` |

## Credentials and logs

Credentials are read only on this machine and used only to ask the provider
itself (the Codex child reads its own `CODEX_HOME`; the Claude token goes only
into the Authorization header of the fixed usage URL). The hub never writes,
refreshes or rotates a credential file. No reading, response body or log line
contains a token, API key, email, account id, credential file path or raw
provider output: providers fail with reason codes only, and the core copies
only the contract fields of a window.

The hub logs one line per provider call (never per cache hit), with at most
runner, accountKey, status, reason and duration, through the same redaction as
the hub's other log lines:

```
[info] quota runner=codex accountKey=9a7b3c1d2e4f5a6b7c8d9e0f1a2b3c4d status=ok reason=- durationMs=412
[warn] quota runner=claude accountKey=5c1e0f6a9b2d4c7e8f0a1b2c3d4e5f60 status=stale reason=rate_limited durationMs=233
```

## Simulation file (`quota-simulation.json`, QA only)

Automated tests inject fake providers and never touch real accounts, the
network or the real CLIs. For a throwaway QA hub, a file
`quota-simulation.json` in the hub's `TARGET_HOME` replaces the real provider
of each runner it names with a simulated one. The simulated answer goes
through the **same** parse, validation, identity, cache and timeout code as a
real answer, and the reading says `source: "simulated"`.

- **Where**: `<TARGET_HOME>/quota-simulation.json`. For the QA stack:
  `/tmp/target-qa-8993/target/quota-simulation.json`. The live hub's
  `~/.target` must have none.
- **Who creates it**: only the QA script, by hand. The hub never creates or
  writes it, and no HTTP route can set it; only `TARGET_HOME` is read, never a
  path from a request. QA deletes it at the end.
- **When it applies**: it is read on every `readQuota` call, so edits apply at
  the next refresh (use `?refresh=1` after a change). Without the file nothing
  changes, and its timing overrides apply only while it exists.
- **Invalid file**: a file that cannot be checked or read (only "not found"
  means "no simulation"; a permission, I/O or symlink-loop error does not) or
  that does not validate makes **every** runner answer `unavailable` /
  `provider_error` (source `simulated`): it never falls back to the real
  accounts. One warning is
  logged per file version, without its content. An invalid runner entry only
  affects that runner.

Fields (every field optional):

| Field | Meaning |
| --- | --- |
| `ttlSeconds` | Shortens the 60 s TTL (≥ 0; a larger value keeps 60). |
| `staleLimitSeconds` | Shortens the 10 min stale limit (≥ 0; a larger value keeps 600). |
| `timeoutMs` | Shortens the 10 s timeout (≥ 1; a larger value keeps 10000). |
| `claude`, `codex`, `copilot` | One entry per runner to simulate. A runner not named keeps its real provider, so a QA file names all three: `GET /api/quota` reads every runner. |
| `<runner>.accountId` | The simulated account id (string, 1–200 chars), hashed into `accountKey`. Two values simulate two accounts. Absent: nobody logged in (`not_logged_in`). |
| `<runner>.plan` | The plan the local login reports (the answer's plan wins when it has one). |
| `<runner>.answer` | The provider-shaped answer, exactly what the real provider's `fetchRaw` returns; it goes through that provider's `parse`. For `codex`: the `result` of `account/rateLimits/read` (`hub/fixtures/quota/codex-rate-limits-read.json` is a valid one). For `claude`: the body of the usage endpoint (`hub/fixtures/quota/claude-oauth-usage.json` is a valid one). For `copilot`: `{ "quotaSnapshots": …, "tokenBasedBilling"?: boolean }` (`hub/fixtures/quota/copilot-get-quota.json` is a valid one). |
| `<runner>.failure` | Answer with a failure instead: `not_logged_in` (at the identity, `accountKey` null), `timeout` (never answers; the core's timeout fires), `malformed` (answers a payload that is not provider-shaped, which still goes through `parse`), or any other reason code (`token_expired`, `unsupported_auth`, `cli_missing`, `http_error`, `rate_limited`, `provider_error`). |
| `<runner>.httpStatus` | Fail as an HTTP error with this status (400–599), mapped like the real provider maps it: 429 → `rate_limited`, 401 → `token_expired` (and 403 for Claude), anything else → `http_error`. |
| `<runner>.delayMs` | Wait this long (0–120000 ms) before answering or failing. Longer than the (shortened) timeout → `timeout`. |
| `<runner>.credentials` | Fake credential strings (token, email, account id) carried as the identity's private credential. They must never appear in a reading, a response body or a log line; the QA checks that. |

Examples (each is a whole file; use `?refresh=1` after writing it):

A valid Codex answer, shortened timings, a second account and fake secrets:

```json
{
  "ttlSeconds": 3,
  "staleLimitSeconds": 8,
  "timeoutMs": 1500,
  "codex": {
    "accountId": "QA-account-A",
    "plan": "plus",
    "credentials": { "accessToken": "QA-SECRET-token-1", "email": "qa-user@example.invalid", "accountId": "QA-ACCOUNT-ID-1" },
    "answer": {
      "rateLimits": {
        "limitId": "codex", "limitName": null, "normalModelSlug": null,
        "primary":   { "usedPercent": 42, "windowDurationMins": 300,   "resetsAt": 1797714000 },
        "secondary": { "usedPercent": 91, "windowDurationMins": 10080, "resetsAt": 1797966000 },
        "credits": null, "individualLimit": null, "spendControlReached": false, "planType": "plus", "rateLimitReachedType": null
      },
      "rateLimitsByLimitId": null, "rateLimitResetCredits": null, "accountId": null, "rateLimitUpsell": null, "ordinaryUsageAllowed": true
    }
  }
}
```

A valid Claude answer with a model-scoped window (older fields; `limits[]` rows work too):

```json
{
  "claude": {
    "accountId": "QA-account-A",
    "plan": "max",
    "answer": {
      "five_hour":      { "utilization": 90,   "resets_at": "2026-12-19T19:00:00+00:00" },
      "seven_day":      { "utilization": 90.4, "resets_at": "2026-12-22T14:00:00+00:00" },
      "seven_day_opus": { "utilization": 95,   "resets_at": "2026-12-22T14:00:00+00:00" }
    }
  }
}
```

One example per failure kind (`<runner>` is `claude` or `codex`):

| Failure | Entry | Reading |
| --- | --- | --- |
| not logged in | `{ "codex": { "failure": "not_logged_in" } }` (or no `accountId`) | `unavailable`, `not_logged_in`, `accountKey` null |
| expired token | `{ "claude": { "accountId": "QA-account-A", "failure": "token_expired" } }` | `unavailable` (or `stale`), `token_expired` |
| malformed payload | `{ "codex": { "accountId": "QA-account-A", "failure": "malformed" } }`, or an `answer` with a non-numeric `utilization`, a missing `resets_at`, or a Codex `rateLimits` with `primary` and `secondary` both `null` | `unavailable` (or `stale`), `malformed` |
| HTTP 429 | `{ "claude": { "accountId": "QA-account-A", "httpStatus": 429 } }` | `rate_limited` |
| HTTP 500 | `{ "codex": { "accountId": "QA-account-A", "httpStatus": 500 } }` | `http_error` |
| timeout | `{ "timeoutMs": 1500, "codex": { "accountId": "QA-account-A", "failure": "timeout" } }` or `"delayMs": 5000` | `timeout` after about 1.5 s |
| slow answer | `{ "codex": { "accountId": "QA-account-A", "delayMs": 800, "answer": { … } } }` | `ok` after 0.8 s; concurrent refreshes share it |
| CLI missing | `{ "codex": { "accountId": "QA-account-A", "failure": "cli_missing" } }` | `cli_missing` |
| unsupported auth | `{ "claude": { "accountId": "QA-account-A", "failure": "unsupported_auth" } }` | `unsupported_auth` |

A failure for an account that had a good reading less than the stale limit ago
is `stale` (with that reason and the last good windows); otherwise
`unavailable`.

## What later milestones can rely on

M2 (blocking above 90 %, `quota_wait`, automatic resume) and M3 (UI, settings,
target-server) are planned against these, and they are stable: changing any
of them is a contract change.

- **Q1**: the `QuotaReading` / window shape above, field names and types, in
  TypeScript (`hub/quota.ts`) and in JSON. Milestone 5 added the copilot
  runner, its two window kinds and its `entitlement`; Claude and Codex
  readings did not change.
- **Q2**: `QUOTA_RUNNERS` (`["claude", "codex", "copilot"]`), `isQuotaRunner(runner)`,
  `readQuota(runner, { refresh? })`, which never throws for provider problems.
- **Q3**: per-account cache (60 s TTL), one shared call per account (also with
  refresh), 10 s timeout, stale for up to 10 minutes after a failed refresh of
  the **same** account, identity resolved before the cache lookup, runners and
  accounts isolated.
- **Q4**: the reason codes above. Every one means "unknown", never "limited".
- **Q5**: the simulation file format above.
- **Q6**: the two routes, their auth, `?refresh=1`, the 404 body, and no 5xx
  for provider problems.

Notes for M2 and M3:

- A confirmed limit is a window's `usedPercent` in an `ok` reading (a `stale`
  one is unknown for the gate since milestone 6). Decide per window, and decide
  whether a model-scoped window (`scope` set) applies to the step's model.
- `usedPercent` is the provider's unrounded value (Claude `*_precise`), so a
  threshold of "above 90 %" compares against 89.6, not a rounded 90.
- A `stale` reading is the same account's last good one; `ageSeconds` tells
  how old it is. It is shown, but never blocks a launch.
- Not in the reading (yet): Codex's `ordinaryUsageAllowed` (Codex says not to
  infer recovery from percentages alone) and Claude's `meter` thresholds
  (`show_from` 70, `warning` 75, `critical` 90 on the checked account).
- Known limits: a macOS keychain login (Claude) or an OS-keyring login (Codex)
  reads as `not_logged_in`; a Claude access token that expired since the last
  Claude run reads as `token_expired` until Claude Code refreshes it on its
  next run (the hub never refreshes it). Likewise a Codex login that codex
  would renew (expired access token, or last refreshed 8+ days ago) reads as
  `token_expired` until a codex run renews it.

## Copilot

Milestone 5. Copilot has a monthly allowance instead of time windows, may have
no limit at all, and can answer a reset time that is wrong. Everything on this
page applies to it unless this section says otherwise; Claude and Codex are not
affected by anything here. Code: `hub/quota-copilot.ts` (the provider),
`hub/quota-gate.ts` (its gate rules), `hub/workflow.ts` (its recheck rule).
Tests: `hub/quota-copilot.test.ts`, `hub/quota-copilot-gate.test.ts`,
`hub/quota-copilot-wait.test.ts`. QA: `QA/usage-protection-m5/`.

**Call.** The hub starts a short-lived `copilot --headless --no-auto-update
--log-level none --stdio` child, the server Copilot's own SDK talks to
(JSON-RPC 2.0 framed with `Content-Length`), and sends `connect`,
`account.getCurrentAuth` and `account.getQuota`. It opens no session and calls
no model, so a read spends nothing. The child is closed like the Codex one
(stdin ended, SIGTERM to its group, SIGKILL two seconds later). The shapes come
from the CLI's own schema (`@github/copilot` 1.0.89) and the handshake was
checked with a logged-out CLI; no real account's answer has been recorded.

**Account.** The one a Copilot launch uses, resolved from local data in the
CLI's own order:

1. `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN` in the hub's environment;
2. the login in `$COPILOT_HOME/config.json` (default `~/.copilot`). Its token
   stays in the OS keyring; the hub never reads it;
3. the GitHub CLI's github.com user.

A launch in a **Docker** sandbox cannot use the host's login: it gets the token
the hub resolves (environment, Settings, `gh auth token`), so the gate reads the
quota of that token's account. Settings → Quota and `GET /api/quota` show the
host's account, so a Docker launch can wait on an account that is not in the
table (its wait has another `accountKey`).

`accountKey` hashes the login, or the token when the login is not known. Before
the quota is asked for, the child says which login it is really using: if it is
not the one resolved here, the answer is dropped (`provider_error`). A custom
model provider (`COPILOT_PROVIDER_BASE_URL`) or a classic `ghp_` token is
`unsupported_auth`; a login the CLI cannot authenticate is `token_expired`.

If the login (or a Docker token) changes while the quota is being asked, the
read is made again once, for the account that is logged in when it ends: a
reading never keeps the account that was logged in before the call. Claude and
Codex are not re-read this way.

**Entitlement.** Only `quotaSnapshots.premium_interactions` counts, the
allowance a Copilot CLI run spends (`chat` and `completions` are left out):

| `entitlement` | When | `windows` | A launch |
| --- | --- | --- | --- |
| `limited` | an allowance above 0, with its percentage | one: `premium_requests`, or `ai_credits` for an account on usage-based billing. `usedPercent` is 100 minus the remaining percentage | waits above the threshold |
| `unlimited` | the provider says so (`isUnlimitedEntitlement`, or an entitlement of −1) | none | never waits |
| `unknown` | no such snapshot, no amount in it, or an amount of 0; also every `unavailable` reading | none | never waits |

Unlimited and unknown are `ok` readings with no window: they never show as 0 %
used.

```json
{
  "runner": "copilot",
  "accountKey": "e07b02bcbeb2931098018d9e78a96b7f",
  "plan": null,
  "status": "ok",
  "reason": null,
  "source": "copilot-account-quota",
  "fetchedAt": "2026-12-19T15:40:02.311Z",
  "ageSeconds": 0,
  "windows": [
    { "kind": "premium_requests", "scope": null, "usedPercent": 95, "resetsAt": "2027-01-01T00:00:00.000Z", "windowMinutes": null }
  ],
  "entitlement": "limited"
}
```

**Threshold.** The same setting and the same rule: strictly above blocks (90
starts, 90.4 and 91 wait). Three things differ from Claude and Codex:

- Only a fresh reading blocks. A `stale` one counts as unknown for every
  runner, and for Copilot so does an `ok` one older than the 60 s cache: the
  launch goes ahead.
- Only a `limited` entitlement blocks.
- A window over the threshold blocks whatever its reset time says. For Claude
  and Codex a passed reset time ends the block; Copilot's cannot be trusted
  with that, because a "now" from a clock slightly ahead of the hub's looks
  like a renewal a moment away.

**`invalid_reset`.** Copilot can answer a `resetDate` that is not after the time
of the read. That is no renewal time. The reading keeps it as given; the wait:

- has `reason: "invalid_reset"` (the used percentage and the threshold are in
  `blockingWindows` and `thresholdPercent`, as always);
- shows the window with `resetsAt: null`;
- checks again after 15 minutes (`nextCheckAt`), and every 15 minutes while the
  reset time stays invalid. It never resumes on that time.

The API object and the report event keep their shape.

**Recheck and resume.** `nextCheckAt` is 60 s after a valid reset time, else 15
minutes away. A deferred Copilot launch resumes, once, only when a reading
**shows** quota: every applicable window at or below the threshold, or an
unlimited entitlement. A stale or unavailable reading, or an unknown
entitlement, keeps it waiting with a 5-minute backoff, also after the reset time
has passed. So an account that stays unreadable keeps its launch waiting; to
let it go, switch usage protection off (Settings → Quota) and press Recheck now,
or fix the login.

**Settings → Quota row.** The usage table has a Copilot row with its status (and
reason code), `entitlement limited`, `unlimited` or `unknown`, the window with
its used % and local reset time ("no valid reset time" for an invalid one), when
it was fetched and its age, and the shortened account key. Without windows it
says "Unlimited" or "Usage unknown" in words. The highlight follows the rules
above: a window over the threshold in a fresh reading is highlighted even when
its reset time is invalid or has passed; a stale one is not. The row shows no
token, email, login or account id.

## Dispatch gate and quota_wait

Milestone 2: before any **agent** launch the hub checks the selected account's
quota; above the threshold the launch is deferred into a persisted **quota
wait**, the workflow shows `quota_wait`, and the hub launches the same
operation exactly once when the quota allows it. Milestone 6 (the bridge part)
closes the two holes this leaves — a run that waited in the broker's queue and
a run the provider's usage limit cut while it was working: see [Queued runs and
runs cut by the usage limit](#queued-runs-and-runs-cut-by-the-usage-limit). Code: `hub/quota-gate.ts`
(settings and the decision), `hub/quota-wait.ts` (the gate at a launch, the
stored waits, the API object, the report event), `hub/runner.ts` (`dispatchStep`)
and `hub/workflow.ts` (entering, rechecking and resuming a wait, the operator
controls), `hub/daemon.ts` (boot and the tick). Tests:
`hub/quota-gate.test.ts`, `hub/quota-settings-routes.test.ts`,
`hub/quota-wait-deferral.test.ts`, `hub/quota-wait-resume.test.ts` and the end
to end `hub/quota-wait-e2e.test.ts`.

### The threshold and its settings

- A window **blocks** only when its `usedPercent` is **strictly greater** than
  the threshold: at 90, 90 is allowed and 90.4 or 91 blocks (the unrounded
  value is compared, see `usedPercent` above).
- Settings, stored with the other hub settings (key `quota`): a global switch
  and default threshold (on, 90 by default) and, per harness (`claude`,
  `codex`, `copilot`), an `enabled` and a `threshold` override, `null` =
  inherit the global value (milestone 6, contract row K3). A valid threshold is
  an integer from 1 to 100. A launch is checked with its **effective
  harness**'s values — the runner it really runs on, a standalone step's own
  included: checked only while the global switch is on and the harness is not
  switched off, against the harness's threshold or else the global one. Global
  off lets every launch through without reading anything and keeps every
  per-harness value for when it comes back on. A settings row saved before
  milestone 6 (`{ enabled, thresholdPercent }`) reads as every harness
  inheriting. An unreadable stored value reads as the defaults, so protection
  is never switched off by accident.
- `GET /api/settings/quota` → `{ enabled, threshold, thresholdPercent,
  harnesses }` (`thresholdPercent` repeats `threshold` for older clients), each
  harness `{ enabled, threshold, effectiveEnabled, effectiveThreshold, source }`
  with `source` `"override"` or `"inherit"`. `PUT /api/settings/quota` with any
  part of that shape, or the old `{ enabled, thresholdPercent }` → the saved
  settings; a bad value (`0`, `101`, `90.5`, `"x"`, an unknown harness, a
  non-boolean `enabled`, an empty body) is `400 {"error":"invalid_quota_settings",
  "message": …}` and saves nothing. Same operator auth as every route (401
  `login_required`); the PUT needs the same permission as pausing a workflow
  (`client.workflows.execute` or `manage`).
- The settings in force at each check are used, and a change re-evaluates the
  pending waits it affects at once: see [Rechecks](#rechecks-the-tick-boot-and-sleep).

### Per-harness settings and the K3 API

Milestone 6, contract row K3 (target-server relies on these names). Code:
`hub/quota-settings.ts` (model, validation, effective resolution), `hub/db.ts`
(storage), `hub/workflow.ts` `applyQuotaSettingsUpdate` (the PUT with its
recheck).

**`GET /api/settings/quota`** returns `{ enabled, threshold, harnesses: { claude, codex, copilot } }`:

```json
{
  "enabled": true,
  "threshold": 90,
  "thresholdPercent": 90,
  "harnesses": {
    "claude":  { "enabled": null,  "threshold": 85,   "effectiveEnabled": true,  "effectiveThreshold": 85, "source": "override" },
    "codex":   { "enabled": null,  "threshold": null, "effectiveEnabled": true,  "effectiveThreshold": 90, "source": "inherit" },
    "copilot": { "enabled": false, "threshold": null, "effectiveEnabled": false, "effectiveThreshold": 90, "source": "override" }
  }
}
```

- `enabled` is the global switch; `threshold` is the global default (90
  initially). `thresholdPercent` repeats `threshold` for the clients written
  before K3; new clients read `threshold`.
- Each harness object is `{ enabled, threshold, effectiveEnabled, effectiveThreshold, source }`:
  - `enabled`: `true`, `false` or `null`; `threshold`: an integer from 1 to
    100, or `null`. **`null` means inherit the global value.**
  - `effectiveEnabled`: whether launches on this harness are checked —
    `global enabled AND (harness enabled ?? true)`. It is `false` for every
    harness while the global switch is off, whatever the harness says; the
    harness's own values are kept and apply again when the global switch is
    back on.
  - `effectiveThreshold`: the harness's own threshold, else the global default.
  - `source`: `"override"` when the harness sets `enabled` and/or `threshold`
    itself, `"inherit"` when both are `null`.
- Defaults: global on / 90, every harness inheriting. A settings row saved
  before milestone 6 (`{ enabled, thresholdPercent }` only) reads as every
  harness inheriting, with the same effective values as before.

**`PUT /api/settings/quota`** accepts the same shape partially:
`{ enabled?, threshold?, harnesses?: { <harness>: { enabled?, threshold? } } }`.

- A field left out keeps its stored value, at every level; `null` on a harness
  field sets it back to inherit. The read-only harness fields of GET
  (`effectiveEnabled`, `effectiveThreshold`, `source`) are ignored, so a GET
  object can be sent back as it is.
- Old clients that send only `{ enabled, threshold }` — or the pre-K3 names
  `{ enabled, thresholdPercent }` — keep working: they change the global values
  and leave every harness as it was. `threshold` and `thresholdPercent` may both
  be sent when equal.
- The answer is the saved settings, as GET.
- Validation: every threshold (global or per harness) is an integer from 1 to
  100 (`0`, `101`, `90.5`, `"90"` are refused); `enabled` is a boolean (`null`
  only on a harness); `harnesses` is an object whose keys are `claude`,
  `codex` or `copilot` (an unknown harness is refused) and whose values carry
  only `enabled` and/or `threshold`; at least one field must be given. A bad
  body answers `400 { "error": "invalid_quota_settings", "message": "<the field and why>" }`,
  e.g. `harnesses.claude.threshold must be an integer from 1 to 100, or null to inherit (got 101)`
  or `unknown harness "cursor": usage protection has settings for claude, codex or copilot`,
  and **nothing is saved**.
- Auth: the operator (401 `login_required` without one); the write needs
  `client.workflows.execute` or `client.workflows.manage` (403 `forbidden`).
- A change that moves a harness's effective values re-evaluates that harness's
  pending waits once, after the answer (see [Rechecks](#rechecks-the-tick-boot-and-sleep)).

**Which harness a launch uses.** Its effective runner: a standalone step's own
runner (and model), a ▶ run's, the recovery agent's for a recovery, the
workflow's otherwise. A standalone Codex step in a Claude workflow is checked
against Codex's effective threshold. Runners without quota readings (`cursor`,
`free-code`, …) have no harness and are never checked.

**Every `quota_wait` carries its harness and effective threshold.** The
workflow's `quotaWait` object has `harness` (the launch's effective runner) and
`effectiveThreshold` (the threshold the wait was last checked against, equal to
`thresholdPercent`); the `workflow.quota_wait` event and a plan's `quota_wait`
carry `harness`, `effective_threshold` (the payload's snake_case) and
`effectiveThreshold` (K3's name; the same value as `threshold_percent`).

### Which windows apply, and the decision

The gate (`evaluateQuotaGate`) takes the launch's **effective** runner and
model and that runner's reading:

- The account-wide `five_hour` and `weekly` windows always apply.
- A model-scoped window (`scope` set, e.g. `opus`) applies only when the
  effective model belongs to that family: the scope name appears in the model
  id or alias, ignoring case (`claude-opus-5-5`, `opus`, `Claude-Opus-5-5[1m]`
  match `opus`; `haiku` and `sonnet` do not). No model, `default` or a model of
  another family gets the account-wide windows only.
- A window whose own `resetsAt` has already passed no longer blocks: its usage
  was reset at that time.
- **allow** — a runner without quota readings (`cursor`, `free-code`, …), the gate switched off, or no applicable window over the
  threshold.
- **wait** — an `ok` reading with at least one applicable window
  over the threshold. `nextCheckAt` is the latest `resetsAt` among the
  blocking windows plus 60 s, or now + 15 minutes when a blocking window has
  none.
- Copilot is stricter about what counts as a confirmed reading: see
  [Copilot](#copilot).
- **unknown** — an `unavailable` or `stale` reading (any reason code, any
  runner) or none at all. A `stale` reading's windows are the last good ones
  of a failed refresh: they say nothing certain about now, so since milestone
  6 they never block (before, a stale Claude or Codex reading blocked like an
  `ok` one). An unknown quota is not a limit: the launch goes ahead, and the
  hub logs one line without secrets, e.g.
  `quota unknown: runner=claude reason=timeout (step …, workflow …, exec) — launching anyway`.

### Which launches are gated

Every agent launch, for its effective runner and model, before anything of
the launch happens:

| Launch | Path | Checked on |
| --- | --- | --- |
| the engine's next step, a Target planner's wake step | `advance` → `dispatchStep` | the workflow's runner and model |
| a ▶ run | `runStep` → `dispatchStep` | same |
| a judge (engine or ▶) | `onStepResult` / `onManualRun` → `dispatchStep` | same |
| a retry after a judge's rejection (engine or ▶) | `onJudgeVerdict` / `onManualJudgeVerdict` → `dispatchStep` | same |
| a retry after a timeout | `retryTimedOutStep` → `dispatchStep` | same |
| a command step's on-success / on-failure agent (also after a failed attempt's pipeline retry) | `startBranchAgent` → `dispatchStep` | same |
| a standalone step (its launch, judge and retries) | `dispatchStep` | the step's OWN runner and model (`launchRuntime`) |
| the Failure recovery agent | `beginRecovery` | the workflow's runner with its **recovery** model |

A command step's **pipeline** is never gated: it runs in the hub, not on an
account. Its branch agents are agent launches and are gated.

### Entering a wait

Entering a wait starts nothing: no token rotation, no standalone hook, no
session reset, no hook call, no `step.started` event, no retry consumed, no
failure, no Failure recovery, no timeout. What it does:

- the step is never left `running` or `queued`: a deferred judge or branch
  agent goes back to `pending` keeping its phase, its exec result or pipeline
  report, its session and its retry count; a deferred retry (after a judge's
  rejection or a timeout) gives back, while it waits, the retry its rejection
  or timeout counted — a retry is consumed when it launches, so `retryCount`
  is what it was before — and loses its retry timer, so the boot check for
  orphan retry timers ignores it (its resume counts the retry, once, as it
  launches); a
  deferred ▶ run leaves the step untouched (its reset happens when it runs); a
  deferred recovery leaves the step `failed`, as it already was;
- one row is stored in `quota_waits` (at most one active per workflow), with
  the G3 fields below plus the replay data: dispatch mode, `resumeSession`, the
  retry reason, the timed-out flag, the manual flag, the branch and its task,
  the recovery's failure kind and reason (its recovery id once it has
  launched), the step's and the workflow's status when it was deferred;
- the workflow becomes `quota_wait` (a workflow the operator paused stays
  `paused` and its wait is marked `pausedByOperator`);
- `workflow.quota_wait` (state `waiting`) and the usual
  `workflow.status_changed` (`to: "quota_wait"`) are queued.

While a wait holds a workflow, Start and ▶ answer
`409 {"error":"quota_wait"}`, a step the hub appends (a Target wake) queues
behind it, and a step added by hand comes in unticked, as during a run.
Nobody can force a workflow INTO `quota_wait`.

### The wait on the API

Every workflow object of `GET /api/workflows` and `GET /api/workflows/:id`
carries `quotaWait` (null when there is none), without the replay data:

```json
{
  "id": "4f0c…",
  "runner": "claude",
  "harness": "claude",
  "model": "haiku",
  "accountKey": "5c1e0f6a9b2d4c7e8f0a1b2c3d4e5f60",
  "stepId": "8b1d…",
  "operation": { "kind": "exec", "phase": "exec", "manual": false, "branch": null },
  "reason": "claude five_hour 91% > 90%",
  "thresholdPercent": 90,
  "effectiveThreshold": 90,
  "blockingWindows": [
    { "kind": "five_hour", "scope": null, "usedPercent": 91, "resetsAt": "2026-12-19T17:40:00.000Z" }
  ],
  "since": "2026-12-19T15:40:02.311Z",
  "lastCheckAt": "2026-12-19T15:40:02.311Z",
  "nextCheckAt": "2026-12-19T17:41:00.000Z",
  "checks": 1,
  "pausedByOperator": false
}
```

`operation.kind` is `exec`, `judge`, `retry` (after a judge's rejection),
`timeout_retry`, `branch` or `recovery`; `phase` is `exec`, `judge`,
`on_success` or `on_failure`; `manual` marks a ▶ run; `branch` is set only for
`branch`. `harness` and `effectiveThreshold` (milestone 6, K3) are the
harness whose settings deferred the launch (its effective runner) and the
threshold it was last checked against (equal to `thresholdPercent`).

`origin` (optional, milestone 6 bridge) is present only on the two newer kinds
of wait: `"queued"` — a run already sent to the broker was deferred when its
turn came — and `"usage_limit"` — the provider's usage limit cut a run while it
was working. An ordinary wait has no `origin` (it means the gate deferred the
launch before it was sent), so its object is exactly the one above, and an
older hub never sends it. See [Queued runs and runs cut by the usage
limit](#queued-runs-and-runs-cut-by-the-usage-limit).

### Rechecks, the tick, boot and sleep

- **A recheck** reads the effective runner again **with refresh** and
  evaluates every applicable window with the current settings.
  - Still over: the wait's `reason`, `blockingWindows`, `thresholdPercent`
    (the settings in force), `lastCheckAt`, `nextCheckAt` and `checks` are
    updated and nothing launches.
  - Quota available: the wait is **claimed** in one statement (only while it
    is active, unclaimed and not paused) and only the caller that wins launches
    the deferred operation, **once**, with its stored options and through the same
    path it was deferred from, without the gate (a resume never loops back into
    a wait). Nothing that already happened is done again: no pipeline before a
    branch agent, no exec before a judge, no retry consumed, no kill or retry
    interval before a timeout retry. The workflow first gets the status the
    operation needs: `running`, `recovering` for a recovery, a ▶ run's own
    badge. The wait is cleared (`resumed`) only once the launch is done; a
    hub that stops in between finds it still claimed at boot, holds the step
    again and re-arms the wait, due at once. A resumed recovery's id is
    recorded on the cleared wait.
  - A launch whose runner or model changes while its quota is being read
    (an edited standalone step) is read again for the one it now uses; an
    engine step deselected meanwhile is not launched, and the engine goes on
    with what is still selected.
  - Unavailable or stale reading (both unknown): the wait is kept, with a
    **5-minute backoff**, until every blocking window's own `resetsAt` has
    passed; after that such a reading lets it resume (the confirmed limit has reset by its
    own reset time). Not for Copilot, which always needs a reading that shows
    quota: see [Copilot](#copilot).
  - Concurrent rechecks of a wait share one recheck, and the claim keeps the
    launch single even when they do not: the API, the tick and the boot pass at
    the same moment launch once.
- **The tick**: every 30 s (unref'd) the hub rechecks every unpaused wait whose
  `nextCheckAt` has come. It compares the wall clock with the stored time on
  each tick — no long timer — so a laptop that slept past `nextCheckAt`
  rechecks on its first tick after waking, once.
- **Boot**: waits are persisted, so boot re-arms them and never clears them
  (unlike retry waits, whose timers die with the process). Each workflow's
  badge is put back in line with its wait, and the waits whose time passed
  while the hub was down are rechecked right after boot.
- **A settings change** (milestone 6): a `PUT /api/settings/quota` that
  changes a harness's *effective* enabled flag or threshold re-evaluates the
  pending waits of that harness once, right after the save — the same recheck
  as any other (trigger `settings` in the log), so a wait whose reading is now
  within the new threshold, or whose harness is no longer checked, resumes
  once on the same step, phase and session; one still above keeps waiting with
  its new threshold and next check; one the operator paused is only recorded
  as checked (Resume launches it). Waits of other harnesses are not read or
  touched. The affected waits are made due in the save's own transaction, so a
  hub that stops before the recheck rechecks them at boot, once. A recheck
  already in flight when the change lands is let finish, then the wait is
  rechecked afresh with the new values.
- **A reading in flight while the settings change** is decided with the
  settings in force when it *arrives*, not when it was asked for: an initial
  launch never enters a wait on a threshold the operator already raised, and a
  recheck never resumes (or keeps) a wait on one the operator already changed.
- **Global protection off**: the tick and the boot pass recheck nothing, so a
  pending wait does not resume by itself and no new wait is created; an
  automatic recheck (tick, boot, settings change) whose reading was in flight
  when protection was switched off does not resume it either. The operator's
  Recheck now or Resume still launches it. Switching protection back
  on re-evaluates every pending wait once.

### A paused Target

A workflow of a Target paused by the whole-Target pause ([Pausing a Target](targets.md#pausing-a-target))
keeps its wait, as it is. While the Target is paused:

- the wait is **only checked**: a due recheck records its check and claims nothing,
  so no launch of the wait happens, whatever the usage now reads;
- Recheck now, the tick, a Resume of the workflow and a settings change that makes
  the wait due launch nothing; the wait stays until the Target is resumed;
- the operator's own mark on a wait (paused by hand) is not used for this: the
  Target's pause is the one that holds it;
- a run cut by the usage limit during the pause still creates its wait, as it does
  otherwise (`origin: "usage_limit"`), and that wait is held the same way;
- after a restart the boot re-arms the waits as before and launches none of them
  for a paused Target.

Resume Target ends the pause ([Resuming a Target](targets.md#resuming-a-target)).
From the resume on a wait's checks work again, as for any Target; a wait the
operator paused stays paused. A launch that the release makes is launched as any
launch is: one over the usage limit becomes a quota wait and counts as released.

### The operator

| Action | What happens to the wait |
| --- | --- |
| Pause | the workflow goes `paused`, the wait is kept with `pausedByOperator: true`; nothing resumes on its own (the tick skips it; a recheck only records the reading) |
| Resume | immediate recheck: still blocked → back to `quota_wait` (no longer paused); otherwise the deferred operation runs once |
| Abort the deferred step | cleared without launching; the step ends `failed` (`aborted`) and the workflow fails (a ▶ run's gets its badge back) |
| Restart | cleared without launching; the restarted run is gated on its own |
| Delete | cleared without launching, then removed with the workflow |
| Archive | a `quota_wait` workflow can be archived: the wait is cleared without launching and the badge says what the steps add up to |
| Edit, remove or force the status of the deferred step; untick it (any launch: the engine's, a ▶ run's, a recovery's) | cleared without launching; the engine continues as after Resume. An edit that leaves a deferred judge's or branch agent's completed work valid (same work, same agent: e.g. retry settings, criteria, the branch task) continues that phase through the gate — it runs once or waits again — and never re-runs the work or the pipeline |
| Force the workflow's status | `paused` keeps the wait (paused); any other status clears it |
| Change the agent (`PATCH /api/workflows/:id/agent`, or a retry from here on) | the wait ends and the work it held goes on once with the new agent: a first attempt or a retry in a new conversation, a judge in its own session reading the saved result, a recovery with the recovery's agent. A new agent over its own limit is an ordinary new wait. A workflow the operator paused stays paused and uses the new agent when resumed |
| Continue a manual review, schedules | unaffected: a quota wait never approves, skips or re-opens a review |

A cleared wait queues `workflow.quota_wait` with state `cleared` and outcome
`resumed` or `cancelled`; the row stays as history (deleted with its
workflow).

### Recheck route

`POST /api/workflows/:id/quota-wait/recheck` (same permission as Resume) reads
with refresh and evaluates every applicable window:

- `200 {"resumed": false, "quotaWait": {…}}` — still blocked (updated), or
  paused by the operator (only the reading is recorded; the confirmed
  blocking windows are kept for an unavailable reading at Resume);
- `200 {"resumed": true, "quotaWait": null}` — the deferred operation was
  launched;
- `409 {"error":"no_quota_wait"}` — the workflow has no wait (also a recheck
  that arrives after another one resumed it); `404 {"error":"unknown_workflow"}`.

```sh
curl -s -X POST -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8893/api/workflows/$ID/quota-wait/recheck
```

### Report events

`workflow.quota_wait` (snake_case, like the other events) with data
`{ state: "waiting" | "cleared", outcome: null | "resumed" | "cancelled", runner, harness, model, step_id, operation, reason, threshold_percent, effective_threshold, effectiveThreshold, blocking_windows: [{ kind, scope, used_percent, resets_at }], since, next_check_at, last_check_at, checks, paused_by_operator }`
(`harness`, `effective_threshold` and `effectiveThreshold` since milestone 6, K3;
the last two equal `threshold_percent`; plus the optional `origin`, `"queued"` or
`"usage_limit"`, only on those waits — the same field as on the API object),
queued when a wait starts, when a recheck changes it, when the operator pauses
or resumes it, when boot re-arms it, and when it clears — exactly one per
change, none for what changes nothing (contract row S1). The workflow's
`workflow.status_changed` events carry `quota_wait` as a plain status.

### Sync to target-server

Milestone 3 (contract rows S1–S4; the server side is target-server's). Nothing
here carries a token, an email, an account id, a credential path or raw
provider output.

- **S1 — events.** `workflow.quota_wait` (above) on every change of a wait:
  start, each recheck that keeps it, operator pause and resume (the resume's
  immediate recheck is one more), one per wait at each boot re-arm (an
  interrupted claim included), and the clear (`resumed` or `cancelled`). A
  pause of a wait already paused, the same launch deferred twice, or a tick
  with nothing due emits none.
- **S2 — the plan.** The `workflow.plan` snapshot (`planPayload` in
  `workflow.ts`) gains `quota_wait`: `null`, or the event's data object with
  `state: "waiting"` (`quotaWaitSnapshot`). Every wait change ends in one
  plan, deduplicated like every plan, so the server's latest snapshot alone
  tells the current wait. From the moment a recheck claims a wait to launch
  it, the plan reads `null` (the workflow is `running` again); the `cleared`
  event follows once the launch is done. A plan without a wait digests as it
  did before the field existed (`planDigest`), so the first boot of an upgraded
  hub does not re-send every workflow's plan; a hub older than this sends no
  `quota_wait` at all, which the server reads as `null`.
- **S3 — remote command `workflow.quota_recheck`.** In `SYNC_COMMAND_TYPES`,
  so the hub's advertised `capabilities.commands` list it. Addressed by the
  workflow's `remote_id` with `workflow.resume`'s payload (`{}` or
  `{"step_keys": [...]}`, accepted and ignored) and its permission: the server
  decides who may send it; the hub checks nothing beyond the device's
  `sync:write` scope, as for every command. It runs the recheck of the route
  above (`recheckQuotaWait`, trigger `remote`) and acknowledges with
  `result: { resumed, quota_wait }` (`quota_wait`: the S2 object or `null`); a
  workflow without a wait is acknowledged `failed` with
  `error: { message, code: "no_quota_wait" }`. Racing the tick, the route or
  another recheck, the deferred operation launches once (the claim). The
  `command.ack` event carries the error's `code`, not the result data.
- **S4 — MCP.** `recheck_quota_wait` `{ workflowId }` calls
  `POST /api/workflows/:id/quota-wait/recheck` and returns its JSON; a 409
  `no_quota_wait` (or 404) is the tool's error. `get_workflow` returns
  `quotaWait`.

The report contract (`docs/report-server.es.html`, §7.6) documents the same
for the server. Tests: `hub/quota-wait-sync.test.ts` (S1–S3, the command's as
"sync executor: workflow.quota_recheck …") and `mcp/target-mcp.test.mjs`
(`recheck_quota_wait …`).

### Elsewhere in the hub

- Milestones (`targets-store.ts`) treat a `quota_wait` workflow as active: a
  milestone is never `failed` or `done` because of it, and the planner gets no
  failure wake.
- The scheduler counts `quota_wait` as busy: a series whose previous instance
  waits for quota skips its next run (`busy`) instead of firing a second one.
- The sync heartbeat counts it as busy and active.
- The hub UI shows it as a neutral "Quota wait" badge and offers it as a status
  filter while something has it; the wait panel, its controls and Settings →
  Quota are described in "Hub UI" below.

### Hub UI

Milestone 3 (contract row S5). Everything below reads the API objects above
(`quotaWait`, `GET /api/quota`, `GET`/`PUT /api/settings/quota`); the UI polls
every ~2 s, so a change made elsewhere (the tick, target-server, the MCP)
shows within two polls. Nothing on these screens is a secret: no token, email,
account id, credential path or raw provider output; the account key is an
opaque hash.

**Workflow detail → "Quota wait" panel.** Shown while the workflow's
`quotaWait` is set (also while the operator has it paused), below the Failure
recovery banner and above the steps. A lead line names the deferred step and
what of it waits, and says in plain words which kind of wait it is
(`quotaWaitLead`, milestone 6 bridge):

- an ordinary wait: "Step 2: its judge waits until the account's quota is back
  under the threshold. The hub launches it once, by itself, when the quota
  allows.";
- a queued run deferred when its turn came (`origin: "queued"`): "Step 2: its
  work was deferred when its turn came — it was queued behind another run, and
  by then the account's quota was over the threshold, so it was not started.
  The hub starts it once, by itself, when the quota allows.";
- a run cut by the usage limit (`origin: "usage_limit"`): "Step 2: its work was
  cut by the provider's usage limit while it was running. It will continue
  where it stopped: the agent first checks what it already did and finishes
  only what is missing. The step is not started over. The hub continues it
  once, by itself, when the limit resets." (a judge "simply runs again"; a
  branch agent's pipeline "is not run again"; a recovery continues as "the same
  recovery").

While the operator has it paused the last sentence reads "Nothing resumes on its
own until Resume." The panel keeps its layout; the lead carries
`data-quota-wait-origin` (`launch`, `queued` or `usage_limit`). Then:

| Field | Meaning |
| --- | --- |
| reason | The gate's one line, e.g. `claude five_hour 95% > 90%`, or `invalid_reset` with a short explanation (see [Copilot](#copilot)). |
| Runner, Model | The launch's effective runner and model (a standalone step's own, the recovery model for a recovery); "CLI default" when none. |
| Threshold | "above 90%": a window must be strictly above it to block. |
| Checks | How many times the quota was read for this wait (1 when it started). |
| Since | When the launch was deferred (local time, with seconds). |
| Last check | When the quota was last read for it. |
| Next check | When the hub reads it again by itself, with a live countdown that updates every second ("in 1h 59m", "in 4m 05s", "in 12s", then "due — the hub checks within 30 s"); while paused, "paused: not checked until Resume". |
| Blocking windows | Each window over the threshold: kind and scope (`five_hour`, `weekly · opus`), the exact used % (90.4 is never shown as 90) and when it resets. |
| "Paused by operator" | A badge in the panel's title while the operator has the wait paused. |

Buttons:

- **Recheck now** — `POST /api/workflows/:id/quota-wait/recheck` (needs
  `client.workflows.execute`). Still over: "Still waiting: next check …",
  with Checks and Last check updated; the quota allows it: "Resumed: …", the
  deferred step starts once and the panel goes away with the wait; a wait that
  ended meanwhile (409 `no_quota_wait`) just refreshes the view; other errors
  are shown in words. On a paused wait it only records the reading.
- **Pause / Resume** — the workflow's own controls (the header's Stop button
  pauses a `quota_wait` workflow too). Pause keeps the wait, marked paused by
  the operator, and nothing launches on its own; Resume rechecks at once:
  still blocked → back to `quota_wait`, otherwise the deferred step runs once.

**Step label.** The deferred step (`quotaWait.stepId`) reads "Waiting for
quota" in neutral grey in the step list, with a short note, and on the canvas
its card is grey and dashed with the same label and no pulsing dot — never
"running" or "failed", even for a deferred recovery (its step stays `failed`
underneath) or a deferred judge (`pending`).

**List badge.** In the workflow lists a waiting workflow's badge reads
"Quota wait · next check HH:MM" (local time of `nextCheckAt`); plain "Quota
wait" from a hub that sends no `quotaWait`. "Quota wait" is a status filter
while some workflow has it.

**Targets hint.** A milestone that links a `quota_wait` workflow stays active
(its status comes from the hub, which never fails or finishes a milestone
because of a wait) and shows the hint "waiting for quota", or "waiting for
quota (paused)" while the operator has that wait paused.

**Settings → Quota.** A section of Settings, right after "Agent models":

- **Enabled** — the global switch: usage protection on (launches are checked
  against the selected account's quota) or off (every launch goes ahead without
  a reading; each harness keeps its own settings for when it is back on).
- **Default threshold %** — a whole number from 1 to 100, used by every
  harness that inherits it; a window strictly above it makes launches wait.
- **Per harness** (milestone 6, K3) — one row each for Claude, Codex and
  GitHub Copilot:
  - **Protection**: `Inherit (on|off)` (the global switch), `On` or `Off`;
  - **Threshold %**: a whole number from 1 to 100, or empty to inherit the
    default (the placeholder says which, e.g. "Inherit (90)");
  - **In force**: the effective value the hub reports for the harness ("On ·
    85%" or "Off", with why: global protection off, or switched off for this
    harness) and its source as a badge, **Inherited** or **Overridden**, with
    the detail field by field ("protection inherited · threshold overridden
    (85%)"). It shows the saved values — what launches are checked with now —
    and follows the hub's answer after Save.
- Validation: an empty or out-of-range default, or a harness threshold of 0,
  101, 90.5 or a non-number, is refused inline under its own field (a harness
  row's message names the harness) and **nothing is sent**; a 400
  `invalid_quota_settings` from the hub is shown inline too, with the hub's
  message. **Save** sends through `PUT /api/settings/quota` — K3 only
  (`{ enabled, threshold, harnesses }`) — only the fields the operator changed
  against the settings last read or saved, so what another operator saved
  meanwhile for a field this form did not touch is never overwritten, and an
  unchanged default threshold saved before thresholds became integers (e.g.
  85.5) stays as it is while other fields change ("Nothing to save" when
  nothing changed). It needs `client.workflows.execute` or
  `client.workflows.manage`.
- A help line: launches wait while a usage window is above the threshold and
  resume by themselves; a stale or unavailable reading never blocks a launch.
- **Usage** table from `GET /api/quota`, one row per runner (Claude, Codex,
  Copilot; what the Copilot row adds is in [Copilot](#copilot)):
  the status (`ok`, `stale` in amber, `unavailable` in neutral grey — unknown
  is not a limit), the reason code with a short explanation when not `ok`
  (e.g. `timeout`), the plan and the shortened account key only when the API
  returns them, each window (kind, scope, used %, local reset time; a window
  of an `ok` reading above its harness's saved effective threshold and not yet
  reset is highlighted "above threshold"; a `stale` reading's windows never
  are), when the reading was fetched and its age ("42 s ago", counting
  on between reads), and "simulated" for a reading from
  `quota-simulation.json`. **Refresh** reads them all again past the 60 s cache
  (`?refresh=1`) and shows "Refreshing…" meanwhile; the table is read once when
  the page opens, never polled.

Both screens fit a phone: at 390 px the panel's facts drop to two columns
with the buttons side by side, and the usage table and the per-harness rows
become one labelled block per runner / harness.

Code: `hub/ui/src/views/QuotaWaitPanel.tsx` and `hub/ui/src/lib/quotaWait.ts`
(panel, step label, list badge, Targets hint),
`hub/ui/src/components/QuotaSection.tsx`, `hub/ui/src/lib/quotaUsage.ts` and
`hub/ui/src/lib/quotaSettings.ts` (Settings → Quota; the per-harness rows
since milestone 6). Tests: `hub/ui-quota-wait-panel.test.ts` (the lead of
each kind of wait included) and `hub/ui-quota-settings.test.ts`. QA of milestone 6 (per-harness settings, K3):
`QA/usage-protection-m6/api-cases.mjs` (the API side of cases C1–C8) and its
report. QA: `QA/usage-protection-m3/` — the browser
cases at 390 px and 1440 px in `report.html`, and the API side (settings round
trip, wait/recheck/renewal/pause, queued report events, advertised commands,
the MCP tool) in `api-cases.mjs`, run against the throwaway hub only.

### What milestone 3 may rely on (G1–G6)

- **G1** — `WorkflowStatus` (hub and UI) includes `quota_wait`: a workflow is
  `quota_wait` while a launch is deferred for quota and it is not paused by the
  operator. Step statuses are unchanged; the deferred step is never `queued`
  or `running` while waiting.
- **G2** — `hub/quota-gate.ts` exports `getQuotaSettings()`,
  `applicableWindows(reading, model)` and `evaluateQuotaGate(input)` with the
  decision shape and rules above.
- **G3** — the persisted wait (`quota_waits`, at most one active per workflow)
  and the `quotaWait` object above on every workflow of the API.
- **G4** — `GET`/`PUT /api/settings/quota` and
  `POST /api/workflows/:id/quota-wait/recheck` as described.
- **G5** — the `workflow.quota_wait` event and `quota_wait` in the status
  events.
- **G6** — entering a wait starts nothing; resume happens exactly once per
  wait; waits survive restarts and follow the wall clock; the operator
  interplay, milestones and scheduler as described above.

## Queued runs and runs cut by the usage limit

Milestone 6, the bridge part (rules H1 and H2; the agent-webhook-bridge's
contract rows B1–B3). The dispatch gate above checks the quota before a run is
sent to the awb broker. Two holes were left, and the hub now closes both
without blindly repeating side effects:

1. **Queued.** The broker serialises runs on one working folder: a run can wait
   a long time for its turn after the check, and the quota may be used up by
   then.
2. **Running.** A run the provider's usage limit stops halfway used to be an
   ordinary failure.

Code: `hub/quota-preflight.ts` (the run record, the answer and its time budget),
`hub/awb-capabilities.ts` (what the broker supports), `hub/runner.ts` (the
`preflightUrl`, the continue prompt and the warning), `hub/workflow.ts`
(`preflightStepRun`, `preflightRecoveryRun`, `holdRunCutByUsageLimit`,
`resumeCutOperation`) and the routes in `hub/server.ts`. Tests:
`hub/quota-preflight.test.ts` and `hub/quota-usage-limit.test.ts`. QA:
`QA/usage-protection-bridge/hub-cases.mjs` (cases C1–C9).

### What the bridge provides (B1–B3)

- **B3 — capabilities.** The broker's `GET /health` lists
  `"capabilities": ["preflight", "failure_kind"]`. The hub asks it before EVERY
  run it sends (concurrent asks of one broker share one request; nothing is
  cached), so a broker replaced at the same address — rolled back to an older
  bridge — never gets a `preflightUrl` because of an earlier answer.
- **B1 — the pre-start check.** An event may carry `preflightUrl` (loopback).
  Once the run holds its workdir lock and before the agent executes, the broker
  POSTs `{ "preflight": true, "jobId" }` to it and waits up to 20 s.
  `{ "proceed": false, "reason": "<code>" }` (status 200) means the agent never
  executes, no `started` callback is sent, and the result callback is
  `{ "ok": false, "notStarted": true, "reason" }`. Any other answer, an error or
  a timeout starts the run.
- **B2 — the usage limit.** A failed run stopped by the provider's usage limit
  carries `"failure": { "kind": "usage_limit", "resetsAt": <ISO or null> }`, with
  its `session_id` when the CLI reported one (Claude Code and Codex today; a
  transient 429, an authentication error or an ordinary error never carry it).

### An older bridge

A broker whose `/health` has no `capabilities` (or that cannot be asked) gets
exactly the event body it got before — `jobId`, `input`, `callbackUrl`,
`startedCallbackUrl`, no `preflightUrl` — and the hub behaves as before this
milestone. This matters beyond the check itself: an older bridge renders every
unknown body field into the agent's prompt (`{{payload}}`), so a `preflightUrl`
(which carries the run's callback token) must never reach it. An older bridge
never sends `failure` either, so a usage-limit cut there is an ordinary failure.

### Deferred when its turn came (H1, `origin: "queued"`)

Every agent run sent to a broker that supports it — a step, a judge, a retry
(after a judge's rejection or a timeout), a branch agent, a ▶ run, a standalone
step, a Target planner's step and a Failure recovery — carries
`preflightUrl`: `POST /api/steps/:id/preflight?token=…` or
`POST /api/recoveries/:id/preflight?token=…`, authenticated with **that run's
own** callback token. The answer:

- the same gate as before the dispatch — the run's effective harness and model,
  that harness's effective enabled flag and threshold. A run whose turn comes
  within 5 s of its dispatch is checked on the reading its dispatch took (no
  second provider call); one that waited longer in the broker's queue on a
  FRESH reading (the dispatch's may still be in the 60 s cache and say nothing
  of now);
- **above the threshold** (91 with the default 90): `{ "proceed": false,
  "reason": "quota_wait" }`. Before answering, the hub stores ONE quota wait for
  exactly that operation (`origin: "queued"`), as a deferral at the dispatch
  would: the workflow is `quota_wait` (a paused one stays paused, its wait
  paused by the operator), the step is taken out of flight (not started, not
  failed), no retry or recovery is used, and session, phase, selection and
  review gates are kept. What the dispatch consumed is given back so the resume
  sends the same prompt: the pipeline / standalone reports it delivered, the
  "interrupted by the operator" note and the compaction marker. A recovery is
  KEPT, held by the wait (its watchdog skips it): one that never ran gives its
  recovery back to the step's budget while it waits, and the resume relaunches
  that same recovery (a new conversation, a new recovery token and run
  credential), taking the recovery again;
- **`{ "proceed": true }`** at or under the threshold, with an unavailable or
  stale reading, with protection off for the harness or globally, on an internal
  error, or when no decision is reached within the 12 s budget (the rule is 15
  s; a reading that arrives later can no longer create a wait). A run the hub no
  longer has in flight (aborted, restarted) proceeds without a wait too;
- **a stale or unknown token** is a `401`, which the broker reads as "start the
  run": it never defers anything.

What the hub keeps for this is the **run record** of the step's last dispatch
(`steps.run_record`: the operation, a hash of its token, what it consumed), so a
hub restart between the dispatch and the check still defers exactly that
operation. Callbacks:

- the broker's later `notStarted` result is a no-op (`200 { ok: true, ignored:
  "not_started" }`), whatever the order or repetition, also after a restart;
- the same run asking again gets the same answer and never a second wait;
- once the wait resumed, the resumed run has a new token: the cancelled run's
  callbacks are `401`;
- a run whose `started` callback already came is never deferred (its agent
  executes);
- a run whose `started` callback comes while its check is reading the quota is
  never deferred either (the record is checked again after the reading);
- should the broker start a run the hub deferred (its answer was lost: the hub
  stopped right after storing the wait), that run's `started` or result callback
  drops the wait and the hub follows that run, so it never runs twice — a
  recovery too (it was kept, so its callbacks still authenticate).

The resume is the ordinary one: when the quota allows, the operation launches
once, with its original prompt and session.

### Cut by the usage limit (H2, `origin: "usage_limit"`)

A failed run whose result carries `failure.kind: "usage_limit"`, with usage
protection on for its harness (a standalone step's own runner, the recovery
model's for a recovery), puts the workflow in `quota_wait` instead of failing:
**no retry, no Failure recovery, no on-failure agent**, no `step.failed`. The
wait holds exactly the operation that was cut (`origin: "usage_limit"`); the cut
run's `session_id` stays the step's (and, for the shared conversation, the
workflow's). The wait is stored at once — before the broker's callback is
answered, with no reading awaited — so a hub that stops right after keeps it and
its session. Its next check:

- the provider's `resetsAt` plus the usual 60 s margin;
- else the reset of a window a fresh reading shows over the threshold (that
  reading, taken right after the wait is stored, also adds the windows it shows
  over the threshold, without counting as a check);
- else the bounded recheck, 15 minutes later.

At a recheck an unavailable reading lets it resume once that time has passed (the
limit's own reset, or the 15 minutes), so a cut never waits forever for a
reading. The **resume continues the cut work, it never repeats it blindly**:

| What was cut | The resume |
| --- | --- |
| a step's work (engine, ▶ run, standalone), a retry, a timeout retry — `session_id` known | continues that SAME conversation with a short prompt: the previous turn was cut by the usage limit; look first at what you already did (files, git state, notes, workflows, messages); finish only what is missing. The step's prompt is never sent again. A step with attached TCP tools or Resource Sets gets their catalogs again after it, with this run's execution URL (each run has a new credential: the cut turn's URL no longer works). |
| the same, no `session_id` | a NEW conversation gets the step's task, the workflow's background and the same warning |
| a judge | runs again (it has no side effects), with the same prompt; the step's work is not re-run |
| a branch agent | continues as above; its pipeline, which already ran, never runs again |
| the Failure recovery agent | the same recovery continues: its row stays `running` while it waits (its watchdog skips it) and its conversation still holds its token; without a session, a new conversation gets the recovery prompt with a new recovery token and the warning |

A retry that was cut stays the attempt it was: its continuation neither gives a
retry back nor takes another. **The cut limit:** after **3** resumes of the same
operation cut by a limit (`MAX_USAGE_LIMIT_RESUMES`), the fourth cut fails as
any failed run does today, with the error "cut by the provider's usage limit
again after 3 resumes of this run — not resumed again, so it cannot loop" (a
recovery gives up with it). The count is per operation: the judge after a
resumed exec starts from zero; a deferral of the continuation when its turn
comes (H1) is not a cut.

**As before:** with protection off for the harness or globally, a cut run fails
exactly as today; an ordinary failure, a transient 429 and any other
`failure.kind` are ordinary failures.

### Both kinds of wait and the rest of the hub

They are quota waits like the others: one per workflow, the same G3 object
(plus `origin`), the same `workflow.quota_wait` events and plan, the same
rechecks, tick and claim, and the same operator controls (Pause, Resume,
Recheck now, Abort, Restart, Delete, Archive, a manual review, schedules and
Targets milestones treat them as the existing ones). Clearing a wait that holds a
recovery without launching it settles that recovery as gave up, so it is never
left running.

**A hub restart at any point neither loses the wait nor launches twice.** A
resume records the step's run token when it claims the wait; its dispatch
rotates that token before the run is sent. A hub that stops after the claim
finds, at boot, either the same token — nothing went out: the wait is re-armed,
due now — or another one — the run may have reached the broker: it is NOT
launched again; the wait is cleared as resumed, and an exec-kind run whose
acceptance was never recorded is put `queued` so its callbacks settle it (should
the broker never have received it, the queued safety net fails it). A held
recovery's relaunch is marked sent before its request, with the same effect.

target-server needs no change: it reads `workflow.quota_wait` events, a plan's
`quota_wait` and a recheck's `quota_wait` as JSON, by the fields it knows, and
ignores `origin`; the operation kinds and every existing field are unchanged.
