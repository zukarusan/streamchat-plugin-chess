# Design: match-lifecycle-overlay

## 1. Trust Boundary Separation (`/config` vs `/overlay`)

`src/control.ts` serves mutating runtime administration (`GET /config`, `POST /config`) protected by an ephemeral or configured Bearer token (`PLUGIN_CONTROL_TOKEN`) and strict `Origin` rejection. OBS Studio Browser Source cannot attach custom `Authorization: Bearer` headers to a page URL or `EventSource` request, and embedding tokens in query strings leaks credentials into OBS logs/screenshots.

Therefore, the overlay runs as a **separate read-only loopback server** (`startOverlayServer` in `src/overlay.ts`) controlled by `PLUGIN_OVERLAY_HOST` (default `127.0.0.1`) and `PLUGIN_OVERLAY_PORT` (opt-in, or recommended `18082` in `.env.example`), distinct from `PLUGIN_CONTROL_PORT`:

- **Methods allowed:** `GET` and `HEAD` only (`405 Method Not Allowed` with `Allow: GET, HEAD` otherwise).
- **Routes:**
  - `GET /overlay` — self-contained HTML shell (no inline `<script>` or `<style>` tags).
  - `GET /overlay.css` — transparent dark OBS-friendly stylesheet.
  - `GET /overlay.js` — client script using `EventSource('/overlay/events')` and `textContent` / `createTextNode` DOM updates only.
  - `GET /overlay/events` — SSE stream emitting `snapshot` on connect and incremental lifecycle/vote events.
  - `GET /healthz` — `200 OK` `{ "ok": true }`.
- **CSRF / DNS-rebinding guards:**
  - Bind host validated by `validateControlHost` (`127.0.0.1`, `localhost`, `::1`).
  - `Host` header checked against `127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>` (`403` otherwise).
  - `Sec-Fetch-Site: cross-site` rejected (`403`).
  - Foreign `Origin` header (any `Origin` not matching `http://<allowed-host>`) rejected (`403`); same-origin or absent `Origin` allowed so OBS CEF and local browsers work cleanly.
- **Port conflict check:** `loadConfig` rejects `PLUGIN_OVERLAY_PORT === PLUGIN_CONTROL_PORT` when both are non-null.

## 2. Live-Game Lifecycle Gate (`MatchEngine` + `BoardAdapter`)

```
idle -> starting -> matchmaking -> (waiting_turn | voting -> submitting)* -> game_over -> (rematch -> matchmaking)*
```

Before every `gateway.recordWindow()` (`POST /v1/recordings`) call:
1. `state.status === 'ongoing'` must hold.
2. `state.turn === state.myColor` must hold.
3. If `adapter.isLive` is defined, `await adapter.isLive()` must return `true`; if `false`, `MatchEngine` emits `matchmaking` (or refreshes via `waitForUpdate`) and does **not** call `recordWindow`.
4. After an `empty_window` (0 valid votes), `MatchEngine` refreshes `state = await adapter.getState()` and re-runs checks (1)–(3) before starting another `POST /v1/recordings` window, preventing wasted recordings if the opponent resigned, timed out, or the game aborted while voting was open.

To surface `matchmaking` without breaking existing `BoardAdapter` signatures:
- `startMatch(timeControl, signal?, onPhase?)` and `rematch(signal?, onPhase?)` accept an optional `onPhase?: (phase: 'matchmaking') => void` callback (and `BoardAdapter` exposes optional `isLive?(): Promise<boolean>`).
- `ChessComAdapter` invokes `onPhase?.('matchmaking')` upon entering `waitForGameLive` and implements `isLive()` delegating to `page.isGameLive()`.
- `LichessBotAdapter` invokes `onPhase?.('matchmaking')` while waiting in `waitForGameStart` and implements `isLive()` checking `this.state?.status === 'ongoing'`.

## 3. Dual-Stream Live Vote Pop-ups + Authoritative Recording

- **Authoritative winner (`POST /v1/recordings`):** `GatewayClient.recordWindow(durationSeconds, filter, signal, opts?)` remains the sole authority for deciding `tally.winner` and triggering `adapter.submitMove()`.
- **Live in-window pop-ups (`GET /v1/chats/stream?event=chat`):** When an `onVoteProgress` callback is provided to `recordWindow` (only when the overlay or a live vote listener is active), `GatewayClient` opens a parallel best-effort SSE stream to `/v1/chats/stream?event=chat` (including `platform` / `channel` CSV query params from `filter` and `Authorization: Bearer` if `adminToken` is set).
  - Incoming `chat` messages are checked with `tallyVotes` incrementally against the active `fen` and `votePrefix`.
  - Valid moves emit `vote_popup` (voter `@username`, platform, move token/SAN) and updated `tally` (top candidates + `validVotes`) to the overlay SSE hub.
  - On window close, the preview stream is aborted immediately (`AbortController`), and the authoritative `recording` messages produce the final `tally` and `move_submitted` (or `empty_window`).
  - If the preview stream fails to connect or drops mid-window, `recordWindow` ignores the preview error and completes normally using the authoritative recording path.

## 4. Bounded SSE Fan-Out & State Projection (`src/overlay.ts`)

- `OverlayHub` maintains a sanitized `OverlaySnapshot` in memory plus a bounded set of active SSE subscriber controllers (`MAX_OVERLAY_CLIENTS = 16`, `MAX_POPUPS = 8`, `MAX_TALLY_ROWS = 6`).
- On `GET /overlay/events`, the server immediately sends `event: snapshot\ndata: <JSON>\n\n` so an OBS Browser Source opened mid-game renders full current state right away.
- Subsequent updates emit typed SSE events (`snapshot` or specific event types: `match_state`, `countdown`, `vote_popup`, `tally`, `empty_window`, `game_over`) with `try/catch` around `controller.enqueue` so disconnected/stalled clients are evicted without blocking `MatchEngine`.
- Countdown updates: `OverlaySnapshot` carries `voteEndsAtMs: number | null` and `countdownSeconds: number`. The server sets `voteEndsAtMs = Date.now() + durationSeconds * 1000` on `vote_window_start` (and clears it on window close), and the overlay client runs a local 250ms display tick clamped to `[0, durationSeconds]` while keeping in sync with server events.
- `RuntimeController` forwards `EngineEvent`s to `OverlayHub` when both `controlPort` and `overlayPort` are active, updating `boardAdapter` and resetting transient vote/game-over state cleanly on adapter switch.
