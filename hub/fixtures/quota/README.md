# Quota fixtures

Provider-shaped answers used by the quota tests (`hub/quota*.test.ts`). Tests
never call a real provider; these files stand in for one.

## codex-rate-limits-read.json

The `result` of the Codex app-server JSON-RPC method `account/rateLimits/read`
(codex-cli 0.179.0), captured once, read-only, on 2026-12-19 from a Plus
account, then sanitized: `accountId` set to `null` and the credits `balance`
replaced by `"0"`. It holds no id, email or token. The percentages, window
lengths (300 and 10080 minutes) and reset times (epoch seconds) are the real
shape and values of that read.

The same object is what `quota-simulation.json` takes as `codex.answer`.

## claude-oauth-usage.json

The body of `GET https://api.anthropic.com/api/oauth/usage` (the endpoint
Claude Code's usage screen reads), captured once, read-only, on 2026-12-19
from a Max account with Claude Code 2.1.353, then sanitized. Kept as
answered: every field name, every number, every `resets_at` (ISO with
`+00:00`), and the `limits[].kind` values `session`, `weekly_all` and
`weekly_scoped` (the meter kinds Claude Code's own code names). Replaced by
placeholders, because they were not recorded: free-text and enum strings
(`currency` → `XXX`, `disabled_reason`, `disclaimer`, `credits_can_pay`,
`severity`, the `seven_day_breakdown` row keys and names and its two
timestamps) and the model of the scoped weekly row, shown as `opus` / `Opus`
(the real one is a five-letter model family). It holds no id, email, org name
or token.

The same object is what `quota-simulation.json` takes as `claude.answer`.

## copilot-get-quota.json

What the Copilot provider reads: the result of the Copilot CLI's JSON-RPC
method `account.getQuota` plus `tokenBasedBilling` (the account's
`token_based_billing` flag from `account.getCurrentAuth`; `true` means AI
credits instead of premium requests). **Written by hand** from the CLI's own
`schemas/api.schema.json` (`@github/copilot` 1.0.89, definition
`AccountQuotaSnapshot`), not captured: no Copilot account was read for it, so
every number is made up. Only `premium_interactions` becomes a window.

The same object is what `quota-simulation.json` takes as `copilot.answer`.
