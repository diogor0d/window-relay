# AGENTS.md — WindowRelay

Stable context for agents. Last updated: 2026-12-13.

- One Node 22 server, `src/server.mjs`, serving the dashboard in `public/` and a JSON API under `/api`. No build step. Tests: `npm test` (`node --test test/*.test.mjs`).
- Providers: Codex (`codex app-server`), Claude Code (optional `claude-worker` over Unix socket), and Antigravity (`agy` CLI directly inside `codex-window-runner` with per-account isolated `HOME` directories under `ANTIGRAVITY_ACCOUNTS_DIR`).
- Deployed behind Cloudflare Access. Authorization for `/api` is `src/access-auth.mjs`: with `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` set it verifies the Access JWT (Node crypto, no dependency) and allows e-mails in `ADMIN_EMAILS` and service-token Client IDs in `ACCESS_SERVICE_TOKENS`; with both unset it only compares the Access e-mail header with `ADMIN_EMAILS`. Reasons: `docs/decisions/2026-11-16-verify-access-jwt.md`.

## Resource use on diogoserver

The host has 3 GB RAM and swaps heavily, so disk IO and process launches are the scarce resources.

- `saveStore()` rewrites the whole `store.json` (about 1–3 MB). Await it only for user actions and the Telegram outbox. Background state (activity, quota readings, metrics) calls `markStoreDirty()`, which batches into one write per `STORE_SAVE_DELAY_MS` (code default 60 s; production sets 300000 in the server's `docker-compose.override.yml`; tests set it lower).
- Codex streaming notifications (`*/delta`, `thread/tokenUsage/updated`, `mcpServer/startupStatus/updated`) are broadcast live but not stored; a repeated app-server stderr line is stored once per hour per account.
- Every `codex login status`, Claude CLI, or `agy` call launches a large binary. Background Codex auth probes run at most every 5 minutes; Claude and Antigravity quota polls run every 20 minutes and reuse a successful auth check for an hour.

## External client: Nest

The Nest iOS app (`../nest`, `diogor0d/nest`) is planned as a native client of this API (status, accounts, usage, activity, run now, pause and resume). Two consequences:

- Nest authenticates with a Cloudflare Access service token, which carries no e-mail. It is admitted through `ACCESS_SERVICE_TOKENS`, which needs JWT verification on. Written and unit-tested on 2026-11-16; not deployed, and not tested against a real Access token.
- Nest tracks `src/server.mjs`. After changing an `/api` route or the shape of its answer, run `python3 scripts/check_integrations.py` in the Nest checkout and update its Relay module.
