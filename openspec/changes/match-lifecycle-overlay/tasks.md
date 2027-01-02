# Tasks: match-lifecycle-overlay

## Implementation

- [x] 1. **Config & validation (`src/config.ts`):** Add `overlayHost` (`PLUGIN_OVERLAY_HOST`, loopback-validated default `127.0.0.1`), `overlayPort` (`PLUGIN_OVERLAY_PORT`, optional `1..65535`, reject collision with `controlPort`), and `overlayMatchTitle` (`OVERLAY_MATCH_TITLE`, trimmed bounded default `'Community Chess'`).
- [x] 2. **Adapter live-gate & matchmaking hooks (`src/adapters/types.ts`, `src/adapters/chesscom.ts`, `src/adapters/lichess.ts`):** Add optional `isLive?(): Promise<boolean>` and optional `onPhase?: (phase: 'matchmaking') => void` parameter on `startMatch` and `rematch`; emit `matchmaking` during seek/wait loops; ensure `ChessComAdapter` never reports a non-live board as ready for voting.
- [x] 3. **Engine lifecycle gate (`src/engine.ts`):** Add `'matchmaking'` to `MatchPhase`, emit live vote progress events (`vote_popup`, `tally`) when provided, enforce pre-record live gate (`status === 'ongoing'`, `turn === myColor`, and `adapter.isLive()` when defined), and refresh `adapter.getState()` after `empty_window` before retrying `recordWindow`.
- [x] 4. **Gateway live vote preview (`src/gateway.ts`, `scripts/fake-gateway.ts`):** Add best-effort parallel `GET /v1/chats/stream?event=chat` preview listener option to `recordWindow` (aborted cleanly on window close, ignored on error so authoritative `POST /v1/recordings` never regresses); update `fake-gateway.ts` to emit `event: chat` on `inject()`.
- [x] 5. **OBS overlay server & safe DOM UI (`src/overlay.ts`):** Implement `OverlayHub` + `startOverlayServer` bound to loopback (`GET /overlay`, `/overlay.css`, `/overlay.js`, `/overlay/events`, `/healthz`), strict Host/Origin/Sec-Fetch-Site checks, strict CSP (no `'unsafe-inline'`), bounded popup/client caps, `textContent`/`createTextNode`-only rendering, and OBS transparent dark theme covering all lifecycle fields.
- [x] 6. **Runtime wiring (`src/control.ts`, `src/index.ts`):** Wire `OverlayHub` into `RuntimeController` and standalone `MatchEngine`, start/stop `startOverlayServer` when `overlayPort !== null`, and log the `/overlay` URL on startup.
- [x] 7. **Docs & release sync (`.env.example`, `README.md`, `CAVEATS.md`, `package.json`):** Document new env vars, OBS Browser Source usage, CSP/loopback/no-Playwright-banner decisions, and bump `package.json` + `CAVEATS.md` SemVer version (`0.1.0-beta.2`).

## Verification

- [x] 8. **Config & engine tests (`tests/config.test.ts`, `tests/engine.test.ts`):** Verify `PLUGIN_OVERLAY_*` parsing/port collision checks and prove zero `recordWindow` calls during `starting`, `matchmaking`, `waiting_turn`, `game_over`, `rematch`, `!isLive()`, and post-`empty_window` game-over/abort transitions.
- [x] 9. **Gateway & fake-gateway tests (`tests/gateway.test.ts`, `tests/fake-gateway.test.ts`):** Verify live chat preview callbacks during open windows, graceful fallback when chat SSE fails, and `fake-gateway` `event: chat` broadcast.
- [x] 10. **Overlay HTTP/SSE & security tests (`tests/overlay.test.ts`):** Verify `/overlay` HTML + CSS + JS responses, strict CSP header, `403` on bad `Host`/`Sec-Fetch-Site: cross-site`/foreign `Origin`, `405` on non-GET, `snapshot` on SSE connect, live `vote_popup` / `tally` / `countdown` / `empty_window` / `game_over` / `rematch` events, static grep check confirming zero `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`, and zero secret leakage.
- [x] 11. **Full check:** Run `bun test` and `bunx tsc --noEmit` (plus `gitleaks` if available) and confirm clean pass.
