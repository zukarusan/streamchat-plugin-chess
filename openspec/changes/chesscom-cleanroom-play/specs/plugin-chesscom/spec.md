# plugin-chesscom (delta)

## ADDED Requirements

### R1 Opt-in and safety (unchanged, restated)
- Adapter runs only if `BOARD_ADAPTER=chesscom` and `CHESSCOM_ACK_TOS_RISK=true`; always headed, persistent profile.
- On login, verification or CAPTCHA gate: abort with `ChessComGateError`; never solve, wait out or script around it.
- Input is plain: click square centre. No random jitter, no timing humanisation.

### R2 Board detection
- Locate the board by an ordered selector list: custom element `wc-chess-board` (LIVE-CHECK: current primary), then `chess-board`, then `.board`. Use the first visible match.
- Square size = board bounding box / 8 (not a child piece width, so an empty/early board works).
- If no board within a timeout, throw a typed error (not hang) and leave the page untouched.

### R3 Color / orientation
- Orientation is black when the board element has class `flipped` (verified-in-repo; LIVE-CHECK). Fallback: if class is absent, infer from rank/coordinate labels or the bottom-side clock/player panel.
- `myColor` is re-read on each new game, never cached across games.
- Square to pixel mapping: white => file a at left, rank 8 at top; black => mirrored both axes.

### R4 Move state / turn
- Move list read from move-list nodes (`.main-line-row .node`, fallback `[data-ply] .node-highlight-content`; LIVE-CHECK) and normalised to SAN, ignoring move-number tokens and figurine-only glyphs.
- Turn = parity of ply count; FEN reconstruction by replaying SAN with the engine already in `src/engine.ts`.
- `submitMove` must verify turn first and fail with a typed error if not our turn or the UCI is illegal in the replayed position.
- After clicking, wait until the ply count grows by one (bounded timeout, honours AbortSignal) and return the new state; if unchanged, report move-not-applied rather than success.

### R5 Move input
- Click from-square then to-square (centre). Castling = king move e1g1/e1c1/e8g8/e8c8 (UCI). En passant needs no special input.
- Promotion: after the to-click, pick the piece from the promotion UI; selectors `.promotion-piece.<p>` / `.promotion-piece.w<p>` / `.promotion-piece.b<p>` (LIVE-CHECK). Default queen if UCI has no suffix and UI appears.
- If a piece-click selects a different own piece (stale selection), press Escape and retry once.

### R6 Game lifecycle
- States: `idle -> searching -> playing -> over -> (rematch | new game | idle)`.
- `startMatch`: from `/play/online`, choose the requested time control (bullet/blitz/rapid) and start a seek; wait for the board plus a populated clock/player panel. Time control picker selectors are LIVE-CHECK; if not found, throw `ChessComUnsupportedError` with a message naming the missing control (no guessing).
- Single page attach: a second adapter instance on the same profile must fail fast.
- Game over: detect via the game-over modal/header (`.game-over-modal-content`, `.game-over-header-component`; LIVE-CHECK) and map result text to `GameStatus` with winner. Unknown text => `draw` only if the text contains draw/stalemate/repetition/insufficient/agreement; otherwise `aborted`.
- Detect Chess.com-initiated aborts (opponent never moves) as `aborted`.

### R7 Rematch / new game
- `rematch`: click a button whose accessible name matches /rematch/i; if absent, return `null`. If the opponent declines, return `null` within a bounded timeout.
- New-game fallback: button matching /new (game|\d+ min)/i. Always bounded by timeout and AbortSignal.
- Never loop-click; one attempt per call.

### R8 Resilience
- All selectors centralised in one `SELECTORS` constant with a comment on last verified date.
- On selector miss, error message lists which selector group failed and the page URL.
- Every wait is bounded and abortable; `close()` is idempotent and releases the page lock.

## Acceptance criteria (Tester)
1. Unit tests with a fake `ChessComPage` cover: flipped board, black move mapping, castling, promotion, stale selection retry, not-our-turn rejection, move-not-applied, game-over mapping (checkmate/resign/timeout/draw/aborted/unknown), rematch present/absent/declined, gate abort, single-page lock, abort signal.
2. No random/jitter code in click path (grep test).
3. `bun test` and `bunx tsc --noEmit` pass; no new env vars; gitleaks clean.
4. Manual live-check checklist (human, headed, throwaway account) completed and recorded in PR: every LIVE-CHECK item confirmed or selector updated.
