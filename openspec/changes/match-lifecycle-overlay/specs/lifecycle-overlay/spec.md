# lifecycle-overlay (delta)

## ADDED Requirements

### R1 Live-Game Lifecycle Gating (Zero Wasted Recordings)
- `MatchPhase` MUST include `idle`, `starting`, `matchmaking`, `waiting_turn`, `voting`, `submitting`, `game_over`, and `rematch`.
- `MatchEngine` MUST emit `matchmaking` while an adapter is seeking/waiting for a live match to start (via optional `onPhase('matchmaking')` hook in `startMatch` and `rematch`), and MUST NOT call `gateway.recordWindow()` (`POST /v1/recordings`) during `idle`, `starting`, `matchmaking`, `waiting_turn`, `submitting`, `game_over`, or `rematch`.
- Immediately before opening any `gateway.recordWindow()` call, `MatchEngine` MUST verify:
  1. `state.status === 'ongoing'`
  2. `state.turn === state.myColor`
  3. If `adapter.isLive` is present, `await adapter.isLive() === true` (if `false`, skip `recordWindow`, emit `matchmaking`, and await `adapter.waitForUpdate` / re-check state rather than opening a recording).
- When a voting window completes with zero valid votes (`empty_window`), `MatchEngine` MUST refresh `state = await adapter.getState()` and re-verify R1 conditions before opening a retry `recordWindow` call. If the refreshed state is no longer `ongoing` or no longer the plugin's turn, it MUST transition directly to `game_over` or `waiting_turn` without issuing another `POST /v1/recordings`.
- `ChessComAdapter` MUST NOT mask a non-live board (`!isGameLive()`) as `waiting_turn` inside `startMatch`; if `page.isGameLive` is defined, `startMatch` and `rematch` MUST confirm `isGameLive()` before returning an `ongoing` state on the plugin's turn.

### R2 Overlay Configuration & Loopback Server
- `loadConfig` MUST parse:
  - `PLUGIN_OVERLAY_HOST` (default `127.0.0.1`, validated strictly to loopback `127.0.0.1`, `localhost`, or `::1` via `validateControlHost`).
  - `PLUGIN_OVERLAY_PORT` (optional integer `1..65535`; `null` when unset/empty; throws on invalid port or if equal to `PLUGIN_CONTROL_PORT` when both are configured).
  - `OVERLAY_MATCH_TITLE` (optional string, trimmed, bounded length e.g. `<= 80` chars, default `'Community Chess'`).
- When `overlayPort !== null`, `main()` in `src/index.ts` MUST start the loopback overlay HTTP server (`startOverlayServer`) regardless of whether `PLUGIN_CONTROL_PORT` is enabled, log the exact `/overlay` URL on startup, and stop the overlay server cleanly on `SIGINT`/`SIGTERM` or shutdown.
- The overlay server MUST support `GET` and `HEAD` only on:
  - `/overlay` (`text/html; charset=utf-8`)
  - `/overlay.css` (`text/css; charset=utf-8`)
  - `/overlay.js` (`application/javascript; charset=utf-8`)
  - `/overlay/events` (`text/event-stream; charset=utf-8`)
  - `/healthz` (`application/json`)
- All other methods MUST return `405` (`Allow: GET, HEAD`); unknown routes MUST return `404`; malformed URLs MUST return `400`.

### R3 Overlay Security Boundaries (CSP, Safe DOM, No Secrets)
- Every request to the overlay server MUST enforce:
  - `Host` header against the bound loopback allowlist (`127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>`), returning `403` otherwise.
  - `Sec-Fetch-Site: cross-site` rejected with `403`.
  - Any `Origin` header not matching `http://<allowed-host>` rejected with `403` (absent `Origin` and same-origin `Origin` permitted for OBS Browser Source and `EventSource`).
- `GET /overlay` MUST include strict security headers:
  - `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`
  - `X-Content-Type-Options: nosniff`
  - `Referrer-Policy: no-referrer`
  - `Cache-Control: no-store`
- `overlay.js` MUST render all dynamic values strictly with `textContent` / `document.createTextNode` (zero `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, or `new Function`).
- Overlay snapshots and SSE payloads MUST NEVER include secrets (`LICHESS_TOKEN`, `PLUGIN_CONTROL_TOKEN`, `GATEWAY_ADMIN_TOKEN`, env dumps, or local filesystem paths).

### R4 Overlay Lifecycle UI & SSE Event Stream
- `GET /overlay/events` MUST emit an initial `event: snapshot` containing current state immediately on connection, plus periodic SSE keepalives (`: ping\n\n`), and MUST cap concurrent clients and per-window toast history (bounded memory; slow/closed clients evicted without blocking `MatchEngine`).
- The overlay UI and SSE payload MUST expose and render:
  1. `match_title` (from `OVERLAY_MATCH_TITLE`) and `time_control` (`bullet` | `blitz` | `rapid`) plus adapter kind (`lichess` | `chesscom`).
  2. Current `phase` (`idle`, `starting`, `matchmaking`, `waiting_turn`, `voting`, `submitting`, `game_over`, `rematch`) and side/turn metadata (`myColor`, `turn`, `moveCount`).
  3. Live `countdown` (`durationSeconds` / remaining seconds) while `phase === 'voting'`.
  4. Live `vote_popup` feed items (`username`, `platform`, `san`, `uci`) streamed during an open voting window as valid moves arrive.
  5. Running `tally` (top candidate moves with SAN and vote counts + `validVotes` total) updated live during `voting` and finalized on `move_submitted`.
  6. Explicit `empty_window` fallback banner when a voting window finishes with zero valid votes (`"No valid votes — retrying..."` or equivalent clear indicator).
  7. `game_over` banner (game result `status` + `winner` when present) and `rematch` status banner (`"Seeking rematch..."` / rematch outcome).
- Visual styling (`overlay.css`) MUST use an OBS-friendly transparent dark card layout (`background: transparent` body with high-contrast semi-opaque dark cards) so streamers can composite a single Browser Source cleanly over their stream.

### R5 Live Vote Preview Stream & Graceful Degradation
- `GatewayClient.recordWindow` (or an accompanying opt-in hook) MUST support an optional live vote preview stream via `GET /v1/chats/stream?event=chat` (with `platform` / `channel` filter params and optional `Authorization: Bearer` header) while the voting window is open.
- Incoming chat lines MUST be parsed/validated against the current `fen` and `votePrefix` via `tallyVotes` (`src/vote.ts`) so invalid/illegal chat spam does not pollute `vote_popup` or `tally`.
- `POST /v1/recordings` + `event: recording` (with `GET /v1/recordings/{id}` fallback) MUST remain the sole authoritative source for the final move tally and `submitMove`. If the live chat preview SSE stream fails, disconnects, or is filtered out by `hub.publish_filter`, `recordWindow` MUST NOT fail or throw.
- `scripts/fake-gateway.ts` MUST also broadcast `event: chat` on `inject()` to active `/v1/chats/stream` subscribers so local testing exercises live pop-ups end-to-end.

### R6 Playwright Top-Banner Injection (Explicitly Deferred)
- Injecting an overlay banner into the headed Chess.com Playwright DOM is explicitly **out of scope / not implemented** to preserve Chess.com DOM/CSP integrity and avoid Fair Play / anti-bot interference.

### R7 Release Sync
- On ship, update `.env.example`, `README.md`, `CAVEATS.md`, and `package.json` version (`0.1.0-beta.2` or agreed SemVer tag) in sync.

## Acceptance Criteria (Tester)
1. **Live-game gating:** Unit tests prove `MatchEngine` makes zero `gateway.recordWindow` (`POST /v1/recordings`) calls during `starting`, `matchmaking`, `waiting_turn`, `submitting`, `game_over`, `rematch`, when `adapter.isLive()` returns `false`, or when `adapter.getState()` transitions to `game_over`/`aborted` after an `empty_window`.
2. **Overlay security:** Unit/integration tests verify loopback-only host validation, `403` on invalid `Host` / `Sec-Fetch-Site: cross-site` / foreign `Origin`, `405` on `POST /overlay`, strict CSP header with zero `'unsafe-inline'`/`'unsafe-eval'`, static source scan proving zero `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write` in `src/overlay*`, and zero secret tokens in `/overlay` or `/overlay/events` payloads.
3. **SSE & lifecycle projection:** Integration tests against `startOverlayServer` verify `snapshot` on connect, `match_title`, `time_control`, `phase` transitions (including `matchmaking`), `countdown`, live `vote_popup` and `tally` updates during an open window, `empty_window` banner, `move_submitted`, `game_over`, and `rematch`, plus clean client disconnect and server stop.
4. **Live vote preview fallback:** `GatewayClient` tests confirm existing `recordWindow` tests pass unchanged and that live preview SSE errors never fail `recordWindow`.
5. **Toolchain & docs:** `bun test` and `bunx tsc --noEmit` pass cleanly; `.env.example`, `README.md`, `CAVEATS.md`, and `package.json` are synced.
