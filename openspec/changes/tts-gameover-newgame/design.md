# Design: tts-gameover-newgame

## 1. Opponent Move SAN Resolution & Web Speech TTS (`/overlay.js`)

### Opponent Move Detection (`src/engine.ts`)
`/overlay.js` is self-contained with zero `chess.js` bundle. `MatchEngine` already owns `chess.js` access and sees consecutive `GameState` snapshots:

- Track `lastObservedMovesLen` and `lastObservedFen` inside `MatchEngine.run()`.
- Whenever `state.moves.length > lastObservedMovesLen` after `waiting_turn` (`waitForUpdate`) or at initial `startMatch` when `state.turn === state.myColor && state.moves.length === 1`:
  - Resolve the SAN string by applying `state.lastMoveUci` (or `state.moves[state.moves.length - 1]`) onto `lastObservedFen` via `new Chess(lastObservedFen).move(...)` (falling back to replaying `state.moves` from `START_FEN` if `lastObservedFen` is unavailable, or raw UCI string if parsing fails).
  - Emit `{ type: 'opponent_move', move: { uci, san }, state }` **before** transitioning to `voting` or `game_over`.
- `OverlayHub` handles `'opponent_move'` by updating `snapshot.lastOpponentMove` + game state fields and broadcasting SSE `event: opponent_move`.

### Spoken Notation & Non-Overlapping Speech Queue (`/overlay.js`)
- `ttsEnabled`: initialized from `OverlaySnapshot.ttsEnabled` (driven by `OVERLAY_TTS_ENABLED`, default `true`), overridden client-side by `?tts=0` (off) or `?tts=1` (on).
- Feature-guarded: `if (!isTtsEnabled() || typeof window === 'undefined' || !('speechSynthesis' in window) || typeof SpeechSynthesisUtterance !== 'function') return;` wrapped in `try/catch`.
- `formatSanForSpeech(san, uci)`:
  - Castling: `O-O` / `0-0` -> `"Castle kingside"`; `O-O-O` / `0-0-0` -> `"Castle queenside"`.
  - Piece prefix (`K`/`Q`/`R`/`B`/`N`): `"King"`, `"Queen"`, `"Rook"`, `"Bishop"`, `"Knight"`.
  - Disambiguation & target square preserved cleanly (e.g. `Nbd7` -> `"Knight b d7"`, `R1e2` -> `"Rook 1 e2"`).
  - Capture `x` -> `" takes "` (e.g. `Qxd4+` -> `"Queen takes d4, check"`, `exd5` -> `"e takes d5"`).
  - Promotion `=([QRBN])` -> `" promotes to <Piece>"` (e.g. `e8=Q#` -> `"e8 promotes to Queen, checkmate"`).
  - Suffix `+` -> `", check"`, `#` -> `", checkmate"`.
  - UCI fallback (when SAN unavailable): `"<from> to <to>"`.
- **Queue & cancellation rules:**
  - High-priority announcements (`move_submitted`, `opponent_move`, `vote_window_start`, `game_over`, `new_game_vote_window_start`) cancel stale queued/playing speech (`speechSynthesis.cancel()`) unless an immediate `opponent_move` + `vote_window_start` or `game_over` + `new_game_vote_window_start` pair needs sequential phrasing:
    - Combine `game_over` + `new_game_voting` cleanly (or allow a bounded 2-utterance FIFO queue where `cancel()` clears only when `queue.length >= 2` or on urgent transition, and deduplicates identical consecutive phrases within `1500ms`).
    - `empty_window` nudge (`"No votes yet, waiting for your move"`) uses `emptyNudgeCooldownMs = 20_000` (and is cancelled immediately if a move or game-over arrives) so repeated empty windows never spam audio.

## 2. Robust Chess.com Game-Over & Stall Detection

### Pure Snapshot Detector (`src/adapters/chesscom.ts`)
Extract a pure helper `detectChessComGameOver(signals)` used by `readVerifiedState` / `readSnapshot` and unit-tested directly without Playwright:
1. **Explicit game-over banner/modal:** `.game-over-modal-content, .game-over-header-component` text mapped via `mapGameOver()`.
2. **In-game `New Game` / `Rematch` buttons:** Only counted when an active/ended game context exists (`LIVE_GAME_URL_RE.test(url)` or `sanMoves.length > 0` or move-list nodes present), explicitly **excluding** `/play/online` pre-game lobby controls. Maps to `{ status: 'aborted' }` (or refined by result/clock signals if present).
3. **Move-list / banner result strings:** Match `1-0` (`white` wins), `0-1` (`black` wins), `½-½` / `1/2-1/2` (`draw`), `won by <reason>`, `draw by <reason>`, or `game aborted` inside result/banner elements or end-of-movelist markers.
4. **Timeout clock (`0:00` / `0:00.0` / `00:00`):** When an active game has started (`sanMoves.length > 0` or both clocks were rendered and `LIVE_GAME_URL_RE.test(url)`) and top or bottom clock reads zero (`/^0{1,2}:00(?:\.0)?$/`), report `{ status: 'timeout', winner }` where `winner` is the side whose clock is non-zero (if distinguishable via bottom/top + `orientation`).

### `isGameLive()` & `MatchEngine` Stall Exit
- `ChessComPage.isGameLive()` checks that NO game-over signals (modal, in-game Rematch/New Game button, result string, or `0:00` clock) are present **before** trusting `LIVE_GAME_URL_RE`.
- In `MatchEngine`, on `empty_window`:
  1. Refresh `state = await this.adapter.getState()`. If `state.status !== 'ongoing'`, `continue` immediately -> enters `game_over`.
  2. If `this.adapter.isLive` is defined, check `const live = await this.adapter.isLive()`.
     - If `live` is `true`, reset `consecutiveNonLiveEmpty = 0`.
     - If `live` is `false`, increment `consecutiveNonLiveEmpty`. Once `consecutiveNonLiveEmpty >= 2`, treat the board as persistently non-live/stalled, set `state = { ...state, status: 'aborted' }`, and `continue` -> exits cleanly into `game_over`.
     - Reset `consecutiveNonLiveEmpty = 0` on move submission and match start.

## 3. New-Game / Time-Control Voting & `#29` Extension Hook

### Lifecycle Flow
```
game_over
  ├─ (!rematch && !newGameVote) -> return 'game_over'
  ├─ (newGameVote) -> new_game_voting -> new_game_selected -> adapter.startNewGame(nextTc) -> matchmaking -> ongoing
  └─ (rematch && !newGameVote) -> rematch -> adapter.rematch() -> matchmaking -> ongoing
```

- **Config:** `NEW_GAME_VOTE` (`newGameVote: boolean`, default `false`) in `src/config.ts` and `EngineConfig.newGameVote?: boolean`.
- **Voting (`src/vote.ts`):** `TimeControlVoteTracker` accepts bare `bullet` / `blitz` / `rapid` or `!game bullet|blitz|rapid` (case-insensitive), applying identical `(platform, userKey)` latest-wins deduplication and earliest tie-breaking as `VoteTracker`. Empty window falls back to `this.activeTimeControl`.
- **Adapter Contract (`src/adapters/types.ts`):**
  - Optional `startNewGame?(timeControl: TimeControl, signal?: AbortSignal, onPhase?: (phase: AdapterPhase) => void): Promise<GameState | null>`.
  - `ChessComAdapter.startNewGame(tc, signal, onPhase)`: navigates `this.ctx.page` to `${this.baseUrl}/play/online` (or clicks `New Game` if `manualStart` / already on play UI), selects `tc` via `selectTimeControl(tc)` when `!manualStart`, and runs `waitForGameLive(page, signal, true, true, onPhase)`.
  - `LichessBotAdapter.startNewGame(tc, signal, onPhase)`: aborts prior `gameAbort`/`eventAbort`, resets per-game state, challenges `this.configuredOpponent || this.lastOpponent` (when rematch/opponent configured) or waits for incoming challenge at `tc`, and starts the new game stream.
  - `MatchEngine` calls `adapter.startNewGame(nextTc, ...)` if present, falling back to `adapter.rematch(...)` if not implemented.
- **Extension Hook for `#29`:**
  - `MatchEngine` stores `private activeTimeControl: TimeControl` (updated on `new_game_selected`) and calls `private voteWindowBounds(): { min: number; max: number }`. Currently returns `{ min: this.config.voteMinSeconds, max: this.config.voteMaxSeconds }`; `#29` will plug time-control-aware defaults (`rapid` -> `10..60s`) into `voteWindowBounds()` when env bounds are unpinned.
