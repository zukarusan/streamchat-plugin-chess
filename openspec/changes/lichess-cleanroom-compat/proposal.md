# Proposal: lichess-cleanroom-compat

Issue: https://github.com/zukarusan/streamchat-plugin-chess/issues/14
Depends on: PR #13 (`feat/chesscom-cleanroom-spec`, HEAD `055891f`, `openspec/changes/chesscom-cleanroom-play/`)

## Problem

`LichessBotAdapter` (`src/adapters/lichess.ts`) already implements the official Lichess Bot API, but it lacks several lifecycle guarantees established by the clean-room ChAAnt-style flow in PR #13:

- `submitMove` posts directly to Lichess without checking turn or move legality first.
- `submitMove` waits for *any* stream version bump with no bounded timeout and does not confirm `moves.length` grew (or game ended).
- `myColor` defaults silently to `'white'` if neither `white.id` nor `black.id` matches `this.botId`.
- `mapLichessStatus` maps any unknown status string silently to `'draw'`.
- `rematch` waits indefinitely on `/api/stream/event` with no `challengeDeclined` handling and no timeout.
- Errors are untyped `Error` instances rather than typed lifecycle errors.

## Decision: Path (a) vs Path (b)

| Option | Assessment | Decision |
| --- | --- | --- |
| **(a) Harden official Lichess Bot API (`src/adapters/lichess.ts`)** | Zero CAPTCHA/ToS risk, officially supported, zero DOM brittleness, zero browser overhead, smallest diff. Preserves existing `LICHESS_TOKEN` flow completely. | **Selected (primary path)** |
| **(b) Reuse headed Playwright flow on `lichess.org`** | Automating the web UI adds brittle `LIVE-CHECK` selectors, browser setup overhead, and ToS risk where an official Bot API already exists. | **Deferred / out of scope** |

If a future ticket ever requests headed manual-start anonymous web play on Lichess, it must be scoped separately as an opt-in adapter with explicit ToS ack, `headless: false`, no CAPTCHA/anti-bot bypass, and no `Math.random` jitter. All Lichess web DOM selectors are unverified (`LIVE-CHECK`).

## Goals / Non-goals

- **Goals:**
  - Bring `LichessBotAdapter` to full parity with the clean-room lifecycle invariants from PR #13: typed errors, verified color assignment, turn/legality guard, bounded move-applied confirmation, strict game-over mapping, bounded rematch with `challengeDeclined` -> `null`.
  - Keep existing `LICHESS_TOKEN`, `LICHESS_API_URL`, `LICHESS_OPPONENT`, and `LICHESS_REMATCH` behavior intact.
  - Keep safety boundaries strict: no Playwright, no DOM scraping, no CAPTCHA/anti-bot bypass, no `Math.random` in move paths.
- **Non-goals:**
  - New `lichess-web` Playwright adapter.
  - New `LICHESS_MANUAL_START` env var (empty `LICHESS_OPPONENT` already waits for incoming challenges via `/api/stream/event`).
  - Automatic NDJSON stream reconnect backoff (tracked separately in `CAVEATS.md`).
  - Gateway, proto, or `src/engine.ts` / `src/config.ts` / `src/index.ts` changes.

## Impact

- **Repo:** `streamchat-plugin-chess` only.
- **Files expected to change (implementation):**
  - `src/adapters/lichess.ts`
  - `tests/adapters.test.ts`
  - `CAVEATS.md` (document new lifecycle guarantees and note Bot API path decision)
  - `package.json` (sync pre-release tag version when shipping, if bumped)
- **Config / env vars:** None added or renamed.
- **Gateway / proto / control server:** No changes.
- **Safety / licensing:** Official Bot API only; zero new dependencies; zero secrets in code/docs.

## Relevant CAVEATS

- `Lichess Bot token`: requires dedicated bot account token in `LICHESS_TOKEN`.
- `No Lichess stream reconnect backoff`: single NDJSON stream per game; unexpected EOF rejects pending waiters rather than hanging.
- `Read-only MVP`: no chat announcements (`POST /v1/admin/send`).
