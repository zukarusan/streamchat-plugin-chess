# plugin-lichess (delta)

## ADDED Requirements

### R1 Official Bot API & safety boundaries (unchanged, restated)
- `LichessBotAdapter` uses only the official Lichess Bot API (`LICHESS_TOKEN` via `Authorization: Bearer <token>` header).
- Zero Playwright usage, zero DOM scraping, zero CAPTCHA/anti-bot bypass, and zero `Math.random` in move submission paths.
- Existing `LICHESS_TOKEN`, `LICHESS_API_URL`, `LICHESS_OPPONENT`, and `LICHESS_REMATCH` configuration and `previewUrl()` behavior remain unchanged.

### R2 Typed lifecycle errors
- Export typed errors mirroring the clean-room Chess.com adapter pattern:
  - `LichessNotYourTurnError` — `submitMove` called when `state.turn !== state.myColor`.
  - `LichessMoveNotAppliedError` — move POST returned `2xx`, but the NDJSON stream did not confirm the ply increase (or terminal status) within the bounded confirmation timeout.
  - `LichessGameStartTimeoutError` — rematch challenge (or optional bounded `startMatch`) did not receive `gameStart` within its timeout.
- All errors include actionable context (move UCI, game ID, or timeout duration) and never include `LICHESS_TOKEN`.

### R3 Live-game readiness & color verification
- On `gameFull`, verify that `this.botId` matches either `white.id` or `black.id` (case-insensitive). If neither matches, throw an error rather than silently defaulting to `'white'`.
- `myColor` is re-read on every `gameFull` (each new game/rematch), never leaked from the previous game.
- Empty `LICHESS_OPPONENT` continues to accept incoming `standard` challenges on `/api/stream/event` until `gameStart` arrives. No `LICHESS_MANUAL_START` env var is added.

### R4 Turn guard, legality check, and bounded move confirmation
- `submitMove(uci, signal?)` MUST validate before issuing `POST /api/bot/game/{id}/move/{uci}`:
  1. Active game exists and `state.status === 'ongoing'`.
  2. `state.turn === state.myColor` (otherwise throw `LichessNotYourTurnError`).
  3. Move `uci` (`from`, `to`, optional `promotion`) is legal in `state.fen` via `chess.js` (otherwise throw an error naming the illegal UCI).
- After a `2xx` response, wait until `state.moves.length > prevCount || state.status !== 'ongoing'` within a bounded abortable timeout (`confirmTimeoutMs`, default `10_000`).
- If the stream updates without advancing the ply count while remaining `ongoing`, keep waiting until the deadline rather than returning stale state.
- On timeout without confirmation, throw `LichessMoveNotAppliedError`.
- Always honour `signal` (AbortSignal) during the wait.

### R5 Strict game-over status mapping
- `mapLichessStatus(status)` maps known Lichess statuses explicitly:
  - `'created' | 'started'` -> `'ongoing'`
  - `'mate'` -> `'checkmate'`
  - `'resign'` -> `'resign'`
  - `'timeout' | 'outoftime'` -> `'timeout'`
  - `'draw' | 'stalemate' | 'insufficient' | 'repetition' | 'fiftyMove' | 'agreement' | 'unknownFinish'` -> `'draw'`
  - `'aborted' | 'noStart'` -> `'aborted'`
  - Any other unknown status string -> `'aborted'` (do NOT silently report unknown terminal states as `'draw'`).

### R6 Bounded rematch & decline handling
- When `rematchEnabled` is `false` or `lastOpponent` is empty, `rematch()` returns `null` immediately.
- When issuing a rematch challenge, listen on `/api/stream/event` for both:
  - `gameStart` -> start game stream and return the new `GameState`.
  - `challengeDeclined` (matching the opponent or issued challenge) -> return `null` cleanly instead of hanging.
- Enforce a bounded abortable timeout (`rematchTimeoutMs`, default `30_000`). On timeout, abort the event stream cleanly and return `null`.
- One challenge attempt per `rematch()` call; never loop-retry.
- `close()` remains idempotent and aborts any active event/game streams and pending waiters.

## Explicit Deferrals (LIVE-CHECK reference only)
- A browser/Playwright adapter for `lichess.org` is **not** implemented in this change.
- If a future change explores headed manual-start anonymous play on `lichess.org`, every DOM selector is unverified (`LIVE-CHECK`) until confirmed by a human against live `lichess.org` (no web access was used in this spec pass): board container, orientation class, move list nodes, game-over banner, promotion picker, and rematch/new-game buttons.

## Acceptance criteria (Tester)
1. Unit tests in `tests/adapters.test.ts` cover:
   - `myColor` mismatch error on `gameFull` when neither player matches `botId`.
   - `submitMove` rejects with `LichessNotYourTurnError` without calling `fetch` when not our turn.
   - `submitMove` rejects illegal UCI without calling `fetch`.
   - `submitMove` confirms move only after `moves.length > prevCount` (ignores unrelated `gameState` that doesn't advance ply).
   - `submitMove` throws `LichessMoveNotAppliedError` when confirmation times out.
   - `submitMove` honours `AbortSignal` during confirmation wait.
   - `mapLichessStatus` maps known draw statuses to `'draw'` and unknown status strings to `'aborted'`.
   - `rematch` returns `null` on `challengeDeclined`.
   - `rematch` returns `null` on `rematchTimeoutMs` timeout without hanging.
   - `close()` cancels pending waits cleanly and is idempotent.
2. Existing `LichessBotAdapter` tests continue to pass unchanged.
3. No `Math.random` in `src/adapters/lichess.ts`.
4. `bun test` and `bunx tsc --noEmit` pass; no new env vars; no secrets logged.
