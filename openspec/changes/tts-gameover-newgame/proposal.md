# Proposal: tts-gameover-newgame

## Goal

Add browser-native Web Speech API voice TTS announcements for match lifecycle events and every board move (chat + opponent), fix the live Chess.com bug where finished or stalled games keep looping move votes, and introduce an opt-in `new_game_voting` phase allowing chat to vote on the next match's time control (`bullet`, `blitz`, or `rapid`).

## Scope

1. **Voice TTS announcements (`src/overlay.ts`, `src/config.ts`, `src/engine.ts`, `src/index.ts`):**
   - Add `OVERLAY_TTS_ENABLED` boolean config (default `true`) propagated into `OverlayHub` (`OverlaySnapshot.ttsEnabled`), overridable via `?tts=0` / `?tts=1` on `/overlay`.
   - Emit `opponent_move` (`{ uci, san, state }`) from `MatchEngine` using `chess.js` when opponent moves advance the board (on `waiting_turn` -> `voting` or `game_over`, and optionally White's opening ply when playing Black) so `/overlay.js` stays dependency-free.
   - Implement Web Speech API (`window.speechSynthesis` / `SpeechSynthesisUtterance`) TTS inside `/overlay.js` with zero external network/API dependencies and unchanged strict CSP (`OVERLAY_CSP`).
   - Speak concise, non-overlapping announcements (cancel-stale / bounded queue + nudge cooldown) for: move voting open (`vote_window_start`), empty-window nudge (`empty_window`), chat's submitted move (`move_submitted`), opponent's move (`opponent_move`) using a spoken chess notation formatter (`formatSanForSpeech`), `game_over`, and `new_game_voting`.
2. **Robust Chess.com game-over & stall detection (`src/adapters/chesscom.ts`, `src/engine.ts`):**
   - Broaden `ChessComAdapter` game-over detection beyond `.game-over-modal-content, .game-over-header-component`: detect visible in-game `New Game` / `Rematch` buttons (explicitly excluding the pre-game lobby), move-list/banner result strings (`1-0`, `0-1`, `½-½`, `1/2-1/2`, `won by`, `draw by`, `game aborted`), and active-game `0:00` / `0:00.0` timeout clocks.
   - Update `isGameLive()` so any detected game-over condition returns `false` even when the URL still matches `LIVE_GAME_URL_RE`.
   - In `MatchEngine`, re-verify both `getState()` and `isLive()` on `empty_window`; transition immediately to `game_over` if `status !== 'ongoing'`, and exit cleanly to `game_over` (`status: 'aborted'`) if `!isLive()` persists across consecutive empty windows (`>= 2`) while `getState()` remains stale.
3. **New-game / time-control voting (`src/vote.ts`, `src/adapters/types.ts`, `src/adapters/chesscom.ts`, `src/adapters/lichess.ts`, `src/engine.ts`, `src/overlay.ts`, `src/config.ts`):**
   - Add opt-in `NEW_GAME_VOTE` (`newGameVote: boolean`, default `false`) so existing `rematch` behavior and tests remain unchanged when disabled.
   - Add `parseTimeControlCommand` and `TimeControlVoteTracker` (`bullet`, `blitz`, `rapid`; bare word or `!game <mode>`; latest-wins per voter; earliest tie-break; fallback to active `timeControl` on empty window).
   - Add optional `startNewGame?(timeControl, signal?, onPhase?)` to `BoardAdapter` (implemented on `ChessComAdapter` and `LichessBotAdapter` to reuse the existing session / switch time control cleanly).
   - Add `'new_game_voting'` phase and `new_game_*` engine/SSE events, plus overlay banner + tally rendering during `new_game_voting`.
   - Extract `MatchEngine.voteWindowBounds()` and track `activeTimeControl` as the clean extension hook for queued `#29` (`rapid` default `10s-60s` voting window).
4. **Docs & release sync (`package.json`, `CAVEATS.md`, `README.md`, `.env.example`):**
   - Bump `package.json` to `0.1.0-beta.4` and document TTS, new-game voting, and Chess.com game-over detection caveats.

## Non-Goals

- Changing `VOTE_MIN_SECONDS` / `VOTE_MAX_SECONDS` defaults for `rapid` (queued separately in `#29`).
- Adding external TTS APIs, audio files, or relaxing `OVERLAY_CSP` (`script-src 'self'`).
- Outbound chat messages via `POST /v1/admin/send`.
- Modifying `streamchat-gateway` or `streamchat-gui`.

## Relevant `CAVEATS.md` & Constraints

- Zero `innerHTML` / `outerHTML` / `insertAdjacentHTML` / `document.write` / `eval` / `new Function` in `src/overlay.ts`.
- Strict loopback-only overlay server, zero secrets exposed to `/overlay*` or `/config`.
- New Chess.com DOM selectors (`New Game`, `Rematch`, clocks, result markers) remain `LIVE-CHECK` and must exclude the pre-game lobby and never touch CAPTCHA/anti-bot frames.
- `chat` / `vote` logic remains pure/local (`chess.js` only); zero new external npm dependencies.
