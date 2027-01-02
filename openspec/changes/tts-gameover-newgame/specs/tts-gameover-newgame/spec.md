# Spec: tts-gameover-newgame

## ADDED Requirements

### R1: Voice TTS Configuration & Query Override (`src/config.ts`, `src/overlay.ts`)
- `loadConfig(env)` SHALL parse `OVERLAY_TTS_ENABLED` defaulting to `true`.
  - `'true'` or `'1'` (case-insensitive, trimmed) resolves to `true`; `'false'` or `'0'` resolves to `false`; unset/empty resolves to `true`; any other value MUST throw a descriptive `Error`.
- `OverlayHub` SHALL include `ttsEnabled: boolean` (default `true`) on `OverlaySnapshot`, initialized from `config.overlayTtsEnabled` in `src/index.ts`.
- `/overlay.js` SHALL determine effective TTS enablement as:
  - `?tts=0` -> `false` (overrides server config)
  - `?tts=1` -> `true` (overrides server config)
  - otherwise `Boolean(state.ttsEnabled)`

### R2: Spoken Chess Notation & Lifecycle TTS (`src/overlay.ts`, `src/engine.ts`)
- `MatchEngine` SHALL emit `{ type: 'opponent_move', move: { uci: string; san: string }, state: GameState }` when an opponent move advances `state.moves.length` (after `waiting_turn`, or when starting Black after White's opening ply `moves.length === 1`), before transitioning to `voting` or `game_over`.
- `OverlayHub` SHALL handle `'opponent_move'` by updating game state fields + `lastOpponentMove` and broadcasting SSE `event: opponent_move`.
- `/overlay.js` SHALL implement `formatSanForSpeech(san, uci)` and speak concise, non-overlapping announcements using browser `window.speechSynthesis` (`SpeechSynthesisUtterance`), guarded against missing APIs and without relaxing `OVERLAY_CSP`:
  - **Waiting for move votes (`vote_window_start`):** Announce turn prompt (e.g. `"Your turn! Vote for your move."`).
  - **Empty move window (`empty_window`):** Announce a throttled nudge (e.g. `"No votes yet, waiting for your move"`) with cooldown (`>= 20s`) so repeated empty windows do not spam audio.
  - **Every move made (`move_submitted` and `opponent_move`):** Announce both chat's submitted move (`"Chat played <spoken>"`) and opponent's move (`"Opponent played <spoken>"`) using `formatSanForSpeech`:
    - `O-O` / `0-0` -> `"Castle kingside"` (+ check/checkmate suffix)
    - `O-O-O` / `0-0-0` -> `"Castle queenside"` (+ check/checkmate suffix)
    - `Nf3` -> `"Knight f3"`
    - `Qxd4+` -> `"Queen takes d4, check"`
    - `e8=Q#` -> `"e8 promotes to Queen, checkmate"`
  - **Game over & new-game voting (`game_over`, `new_game_vote_window_start`):** Announce match result on `game_over` and time-control prompt on `new_game_voting` (e.g. `"Game over! Vote bullet, blitz, or rapid for the next match"`).
- Stale queued speech MUST be cancelled (`speechSynthesis.cancel()`) or bounded (`<= 2` queued items, deduplicated within `1500ms`) so announcements never pile up.

### R3: Robust Chess.com Game-Over & Stall Detection (`src/adapters/chesscom.ts`, `src/engine.ts`)
- `ChessComAdapter` (`readSnapshot()` + pure `detectChessComGameOver(...)`) SHALL detect game-over across all of:
  1. `.game-over-modal-content, .game-over-header-component` text (`mapGameOver`)
  2. Visible in-game `New Game` / `Rematch` buttons ONLY when in an active/finished game context (`LIVE_GAME_URL_RE` or `sanMoves.length > 0` or move list present — MUST NOT trigger on `/play/online` pre-game lobby)
  3. Move-list / banner result markers (`1-0`, `0-1`, `½-½`, `1/2-1/2`, `won by`, `draw by`, `game aborted`)
  4. Either player's clock reading `0:00` / `0:00.0` / `00:00` during an active game (`status: 'timeout'`, inferring `winner` when the opposing clock is non-zero)
- `ChessComPage.isGameLive()` SHALL return `false` whenever any game-over signal is present, even if the URL still matches `LIVE_GAME_URL_RE`.
- On `empty_window`, `MatchEngine` SHALL call `adapter.getState()` AND (if present) `adapter.isLive()`:
  - If `state.status !== 'ongoing'`, transition immediately to `game_over`.
  - If `adapter.isLive()` returns `false` across `2` consecutive `empty_window` cycles while `getState()` reports `'ongoing'`, transition cleanly out of voting to `game_over` (`status: 'aborted'`).

### R4: New-Game / Time-Control Voting (`src/vote.ts`, `src/config.ts`, `src/engine.ts`, `src/overlay.ts`, `src/adapters/*`)
- `loadConfig(env)` SHALL parse `NEW_GAME_VOTE` (boolean, default `false`; `'true'`/`'1'` -> `true`, `'false'`/`'0'`/unset -> `false`).
- `parseTimeControlCommand(text)` and `TimeControlVoteTracker` (`src/vote.ts`) SHALL accept `bullet`, `blitz`, or `rapid` (bare word or `!game <mode>`, case-insensitive), deduplicate latest-wins per `(platform, userKey)`, and break ties by earliest surviving vote.
- `BoardAdapter` SHALL add optional `startNewGame?(timeControl, signal?, onPhase?): Promise<GameState | null>`, implemented by `ChessComAdapter` (reusing existing `ctx` via `/play/online` + `selectTimeControl(tc)` + `waitForGameLive`) and `LichessBotAdapter` (starting a new match at `tc` after resetting prior game streams).
- When `newGameVote` is `true` after `game_over`:
  - `MatchEngine` SHALL enter `phase: 'new_game_voting'`, emit `new_game_vote_window_start`, stream `new_game_vote_popup` and `new_game_tally` via `recordWindow`, fall back to current `activeTimeControl` if no valid votes arrive, emit `new_game_selected`, update `activeTimeControl`, and call `adapter.startNewGame` (falling back to `adapter.rematch` if `startNewGame` is absent).
  - When `newGameVote` is `false` and `rematch` is `true`, existing `rematch` behavior MUST remain unchanged (zero extra `recordWindow` calls).
- Overlay UI SHALL display the `new_game_voting` banner prompt and live `bullet` / `blitz` / `rapid` tally using `textContent`-only DOM updates.

## MODIFIED Requirements

### M1: `MatchPhase` & `EngineEvent` (`src/engine.ts`)
- Extend `MatchPhase` with `'new_game_voting'`.
- Extend `EngineEvent` with `'opponent_move'`, `'new_game_vote_window_start'`, `'new_game_vote_popup'`, `'new_game_tally'`, and `'new_game_selected'`.
- Track `activeTimeControl` and extract `voteWindowBounds()` in `MatchEngine` as the extension point for `#29`.

### M2: Release Sync (`package.json`, `CAVEATS.md`, `README.md`, `.env.example`)
- Bump `package.json` version to `0.1.0-beta.4` and document `OVERLAY_TTS_ENABLED`, `?tts=0`/`?tts=1`, `NEW_GAME_VOTE`, and `0.1.0-beta.4` caveats.
