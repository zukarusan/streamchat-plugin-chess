# Proposal: match-lifecycle-overlay

## Goal

Deliver a single-source OBS Browser Source overlay for the full chess match lifecycle (`idle` -> `starting` -> `matchmaking` -> `waiting_turn` / `voting` -> `submitting` -> `game_over` -> `rematch`), real-time in-window viewer vote pop-ups and running move tallies, and a strict live-game recording gate that prevents wasted `POST /v1/recordings` calls before a game is live or after a game ends/aborts.

## Scope

1. **Overlay config (`src/config.ts`):** Add loopback-validated `PLUGIN_OVERLAY_HOST`, opt-in `PLUGIN_OVERLAY_PORT` (rejecting collisions with `PLUGIN_CONTROL_PORT`), and bounded `OVERLAY_MATCH_TITLE`.
2. **Adapter live-game & matchmaking hooks (`src/adapters/types.ts`, `chesscom.ts`, `lichess.ts`):** Expose optional `isLive()` and `onPhase('matchmaking')` hooks on `startMatch` / `rematch` while preserving headed-only Chromium and zero anti-bot/CAPTCHA bypass boundaries.
3. **Engine live-game recording gate (`src/engine.ts`, `src/vote.ts`):** Extend `MatchPhase` with `'matchmaking'`, gate every `gateway.recordWindow()` call on `status === 'ongoing'`, `turn === myColor`, and `adapter.isLive()`, refresh `adapter.getState()` after `empty_window`, and emit incremental `vote_popup` and `tally` events.
4. **Best-effort live vote preview (`src/gateway.ts`, `scripts/fake-gateway.ts`):** Add an optional parallel `GET /v1/chats/stream?event=chat` listener during open vote windows while keeping `POST /v1/recordings` + `event: recording` (`GET /v1/recordings/{id}` fallback) authoritative; broadcast `event: chat` on `fake-gateway.ts` `inject()`.
5. **Read-only loopback OBS overlay server (`src/overlay.ts`, `src/control.ts`, `src/index.ts`):** Serve `/overlay`, `/overlay.css`, `/overlay.js`, `/overlay/events`, and `/healthz` with strict loopback `Host`/`Origin`/`Sec-Fetch-Site` guards, strict CSP (zero `'unsafe-inline'`), safe `textContent`-only DOM rendering, bounded client/popup/tally caps, live FEN chessboard rendering (`?board=0` toggle), and clean startup/shutdown/adapter-switch wiring.
6. **Docs & release sync (`.env.example`, `README.md`, `CAVEATS.md`, `package.json`):** Document overlay setup and bump version to `0.1.0-beta.2`.

## Non-Goals

- Injecting an overlay banner into the headed Chess.com Playwright DOM (explicitly deferred to protect Chess.com DOM/CSP integrity and avoid Fair Play / anti-bot interference).
- Outbound chat announcements via `POST /v1/admin/send`.
- Exposing any secret tokens (`LICHESS_TOKEN`, `PLUGIN_CONTROL_TOKEN`, `GATEWAY_ADMIN_TOKEN`) to the overlay or allowing mutations on the overlay server.

## Acceptance Criteria

- Zero `gateway.recordWindow()` calls during non-live/non-turn phases (`starting`, `matchmaking`, `waiting_turn`, `submitting`, `game_over`, `rematch`, `!adapter.isLive()`, or post-`empty_window` game-over/abort transitions).
- Overlay server enforces loopback `Host`, `Origin`, `Sec-Fetch-Site: cross-site` (`403`), `GET`/`HEAD` only (`405`), strict CSP without `'unsafe-inline'`, zero unsafe DOM sinks in `src/overlay*`, and zero secret leakage.
- SSE `/overlay/events` delivers initial `snapshot` plus incremental lifecycle, countdown, `vote_popup`, `tally`, `empty_window`, `move_submitted`, and `game_over` updates; UI renders live FEN board and supports `?board=0`.
- `bun test` and `bunx tsc --noEmit` pass cleanly.
