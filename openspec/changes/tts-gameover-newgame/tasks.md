# Tasks: tts-gameover-newgame

## Implementation

- [x] 1. **Config & flags (`src/config.ts`):** Add `overlayTtsEnabled` (`OVERLAY_TTS_ENABLED`, default `true`, reject invalid non-boolean strings) and `newGameVote` (`NEW_GAME_VOTE`, default `false`).
- [x] 2. **Time-control voting (`src/vote.ts`):** Add `parseTimeControlCommand` (accepts bare `bullet`/`blitz`/`rapid` or `!game <mode>`, case-insensitive) and `TimeControlVoteTracker` (latest-wins per voter, earliest tie-break).
- [x] 3. **Adapter contract & Chess.com game-over detection (`src/adapters/types.ts`, `src/adapters/chesscom.ts`, `src/adapters/lichess.ts`):**
  - Add optional `startNewGame?(timeControl, signal?, onPhase?): Promise<GameState | null>` on `BoardAdapter`.
  - Add pure `detectChessComGameOver(...)` in `src/adapters/chesscom.ts` covering `.game-over-modal-content`/`.game-over-header-component`, in-game `New Game`/`Rematch` buttons (excluding pre-game lobby), result strings (`1-0`, `0-1`, `½-½`, `1/2-1/2`, `won by`, `draw by`, `game aborted`), and active-game `0:00`/`0:00.0` clocks (`timeout` + winner inference).
  - Wire expanded game-over signals into `readSnapshot()`, `readVerifiedState()`, and `isGameLive()` (returns `false` when any game-over signal is present).
  - Implement `startNewGame` on `ChessComAdapter` and `LichessBotAdapter`.
- [x] 4. **Engine lifecycle, opponent moves, stall exit, & new-game loop (`src/engine.ts`):**
  - Emit `opponent_move` (with SAN resolved via `chess.js`) when opponent advances the board.
  - On `empty_window`, call `getState()` and `isLive()`; exit to `game_over` immediately on ended state or after `2` consecutive `!isLive()` empty windows (`status: 'aborted'`).
  - Add `'new_game_voting'` phase, `new_game_*` events, `activeTimeControl` tracking, `voteWindowBounds()` hook for `#29`, and `newGameVote` loop calling `startNewGame` (with `rematch` fallback) while preserving existing `rematch: true, newGameVote: false` behavior.
- [x] 5. **Overlay TTS & new-game UI (`src/overlay.ts`, `src/index.ts`):**
  - Add `ttsEnabled`, `newGameTally`, and `lastOpponentMove` to `OverlaySnapshot`; pass `config.overlayTtsEnabled` from `src/index.ts` and log new events.
  - Add `opponent_move` and `new_game_*` event handling + SSE broadcasts in `OverlayHub`.
  - Render `new_game_voting` banner and `bullet`/`blitz`/`rapid` tally in `/overlay.js` using `textContent`-only DOM updates.
  - Implement `formatSanForSpeech` and non-overlapping Web Speech API (`window.speechSynthesis`) TTS inside `/overlay.js` with `?tts=0`/`?tts=1` override, cancel-stale / bounded queue, and `empty_window` nudge cooldown, keeping `OVERLAY_CSP` unchanged.
- [x] 6. **Docs & release sync (`package.json`, `CAVEATS.md`, `README.md`, `.env.example`):** Bump version to `0.1.0-beta.4` and document `OVERLAY_TTS_ENABLED`, `?tts=0`/`?tts=1`, `NEW_GAME_VOTE`, TTS behavior, and Chess.com game-over caveats.

## Verification

- [x] 7. **Config & vote tests (`tests/config.test.ts`, `tests/vote.test.ts`):** Verify `OVERLAY_TTS_ENABLED` (default `true`, `'false'`/`'0'`, invalid error), `NEW_GAME_VOTE`, and `TimeControlVoteTracker` (bare + `!game`, latest-wins, tie-break).
- [x] 8. **Chess.com adapter tests (`tests/chesscom.test.ts`):** Verify `detectChessComGameOver` & `readSnapshot`/`isGameLive` across modal, in-game `Rematch`/`New Game` (and non-trigger on pre-game lobby), `1-0`/`0-1`/`½-½`/`won by`/`draw by`/`game aborted`, and `0:00`/`0:00.0` clock timeout, plus `startNewGame`.
- [x] 9. **Engine tests (`tests/engine.test.ts`):** Verify `opponent_move` SAN emission, zero wasted move votes after game over or persistent `!isLive()` stall (`2` consecutive empty windows), `new_game_voting` flow (including fallback to active `timeControl` on empty window and `startNewGame` call with winning `timeControl`), and backwards compatibility for `rematch: true, newGameVote: false`.
- [x] 10. **Overlay & TTS tests (`tests/overlay.test.ts`):** Verify `ttsEnabled` snapshot & `?tts=0`/`?tts=1`, `formatSanForSpeech` / `speechSynthesis` presence in `/overlay.js`, `new_game_voting` SSE & UI rendering, unchanged strict `OVERLAY_CSP`, and zero unsafe DOM sinks (`innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`/`eval`).
- [x] 11. **Full suite & typecheck:** Run `bun test` and `bunx tsc --noEmit` cleanly inside the worktree.
