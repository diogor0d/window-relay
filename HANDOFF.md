# HANDOFF — WindowRelay

Updated: 2026-12-04.

## State

Deployed to diogoserver on 2026-11-22 (about 14:46 UTC): runner `window-relay:2e610d2`, worker `codex-window-claude-worker:2e610d2`. Two commits on top of `babfd8b`:

1. `cbeb6f2` **Access JWT verification**: `src/access-auth.mjs`, decision record `docs/decisions/2026-11-16-verify-access-jwt.md`. Production sets none of `ADMIN_EMAILS`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `ACCESS_SERVICE_TOKENS`, so authorization behaves as before (Cloudflare Access only). JWT verification is unit-tested only; never enabled or tested against a real Access token.
2. `2e610d2` **Memory and disk IO reduction**: batched compact store writes, unstored streaming notifications, deduped stderr, 500-event activity cap, slower auth probes and Claude polls, bash healthcheck, log rotation.

Verified after deploy: health/page/status 200, cross-site POST 403, 4 accounts, Claude available, app-server running, scheduler enabled, runner healthy with the bash probe, both containers on rotated json-file logs, store compact (1.21 MB, was 2.87 MB), no runner error lines.

Rollback: `docker-compose.override.yml.rollback-babfd8b` on the server (images `window-relay:babfd8b`, `codex-window-claude-worker:87d0b22`), store checkpoint `/data/app/store.json.pre-2e610d2` in the runner volume.

Steady state after deploy (15:01–16:56 UTC, excluding startup), per 15 min:

- Runner container block IO: about 83 MB written, 85 MB read (before: about 500 MB and 610 MB).
- Runner node: about 22 MB written. The 60 s batch fires almost every minute because activity arrives about 76 times per hour.
- Codex app-servers: about 3.5 MB each, into their internal `logs_2.sqlite` log database. Each wrote about 90 MB in its first minutes after start (a one-off startup burst, no restarts since).
- Claude worker: about 115 MB read, one CLI launch per 20-minute poll (before: about 500 MB).
- Part of the container figures is swap and page-cache refaults charged to the cgroup (about 240 MB swapped out since start), not file writes.

12-day totals (2026-11-22 14:44 to 2026-12-04 19:29 UTC, 60 s save window), per day:

- Runner node: about 0.9 GB written (before: about 11.7 GB).
- Runner container block IO: about 3.8 GB written, 4.0 GB read (before: about 48 GB and 58 GB).
- Codex app-servers: about 5 GB written in total across the three over the 12 days.
- Claude worker: about 4.2 GB read (before: about 50 GB).
- Host IO PSI "full" avg300 0.40 % and memory PSI "full" 0 % at the time of reading (before: about 40 % and 12–18 %). Other services may have changed too, so this is not attributable to WindowRelay alone.

2026-12-04 19:30 UTC: production override sets `STORE_SAVE_DELAY_MS: "300000"` for the runner (5-minute batch window; up to 5 min of background state lost on a crash). Runner recreated, same image `window-relay:2e610d2`. Verified: env value 300000, health/page 200, cross-site POST 403, 4 accounts, Claude available, app-server running, no runner error lines. Rollback: `docker-compose.override.yml.rollback-store-delay-60s`, store checkpoint `/data/app/store.json.pre-store-delay`.

## Production measurements before the IO change (2026-11-22)

- Runner node process: about 70 GB written in 6 days (about 120 MB per 15 min), all `store.json` rewrites (2.87 MB, pretty-printed, roughly every 20 s).
- Claude worker: 447 GB block reads in 9 days, consistent with two Claude CLI launches every 10 minutes being re-read from disk under memory pressure.
- Host: 3 GB RAM, 3.3 GB swap in use, memory PSI "full" 12–18 %, IO PSI "full" about 40 %. dockhand (420 MiB, 1.6 TB read) and homeassistant (1.5 TB read) are larger IO consumers than WindowRelay.
- One Codex account repeatedly gets `401 Unauthorized` refreshing its model list (about 15 stderr lines per hour) while its quota reads still work. Not investigated.

## Next steps

- After a few days: check runner node `write_bytes` per day with the 5-minute window (expected about 0.2 GB/day).
- Investigate the Codex model-refresh 401s.
- Host-level: dockhand and homeassistant memory/IO on diogoserver.
