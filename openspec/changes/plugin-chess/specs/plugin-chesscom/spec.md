# Spec: `plugin-chesscom`

> Draft specification for `zukarusan/streamchat-plugin-chesscom`. Move to the new repository's `openspec/specs/` after repo creation and approval.

## Capability: Match Voting & Execution

### ADDED Requirements

#### Requirement: Gateway-Driven Vote Window Capture
The plugin MUST use `streamchat-gateway` timed recordings (`POST /v1/recordings` or gRPC `StartRecording`) paired with realtime event streaming (`GET /v1/chats/stream?event=recording` or gRPC `StreamChats`) to capture each turn's vote window.

- Window duration MUST be chosen uniformly at random in the configured inclusive range (default: `3s` to `10s`).
- Each recording filter SHOULD restrict to `events: ["chat"]` plus configured platforms/channels.
- On receiving the `recording` completion event, the plugin MUST parse `meta.messages_json` (falling back to `GET /v1/recordings/{id}` if inline payload is missing or truncated).
- The plugin MUST NOT implement direct Twitch, YouTube, or Kick connections.
- The plugin MUST NOT rely on the gateway retaining more than 100 recordings; each window MUST be processed immediately upon completion.

**Acceptance Criteria:**
- Given a configured gateway URL and `3s–10s` window range, starting a turn issues `POST /v1/recordings` with `duration` in `[3s, 10s]` and `filter.events: ["chat"]`.
- When the gateway emits `event: recording` with matching `recording_id`, votes are extracted from `meta.messages_json` without polling.
- If the SSE stream reconnects or misses an event, a fallback `GET /v1/recordings/{id}` retrieves the window result once `done == true`.

#### Requirement: Vote Parsing, Deduplication, and Legality Validation
The plugin MUST validate candidate moves against the current legal move list before tallying.

- Only messages matching the configured command prefix (default proposed: `!move `, configurable to empty for raw SAN mode) are treated as vote candidates.
- Candidate strings are normalized and parsed as SAN (e.g., `Nf3`, `e4`, `O-O`) or UCI (e.g., `g1f3`, `e2e4`, `e7e8q`); ambiguous or illegal moves are ignored.
- Duplicate voting MUST be prevented per window: key voters by `(platform, user_id)` when `user_id` is non-empty, else `(platform, lowercase(username))`. Only a voter's latest valid vote in the window counts (configurable to first-vote-only if requested).
- Winning move selection: highest vote count wins. Ties are resolved deterministically by configured strategy (default proposed: `earliest` move to reach the tied count, or `random`).
- If zero legal votes are cast before the window closes, the plugin applies the configured fallback (default proposed: `retry` once, or `random_legal`; never submit an illegal move).

**Acceptance Criteria:**
- Invalid text, illegal chess moves, and moves for the wrong side to move receive zero tally weight.
- A single user sending `!move e4` five times in one window counts as 1 vote for `e4`.
- A single user sending `!move e4` then `!move d4` in the same window counts as 1 vote for `d4` (latest-wins).
- Tie-break behavior is covered by deterministic unit tests.

#### Requirement: Swappable Board Adapter (`ChessBoardAdapter`)
Board interactions MUST sit behind a minimal adapter interface with no chess-platform leakage into the voting loop:

- `startMatch(config)` — start or attach to a match with selected time control (default: `blitz`).
- `getState()` — return current FEN/legal moves, side to move, turn number, and terminal status (`ongoing`, `checkmate`, `draw`, `resign`, `timeout`, `aborted`).
- `submitMove(uci)` — execute one validated legal move and confirm it was accepted by the board.
- `rematch()` — optional rematch trigger when match ends.
- `previewUrl()` — return live spectator/preview URL for display or OBS embedding.
- `close(ctx)` — clean up sessions, streams, and browser processes on shutdown.

**Acceptance Criteria:**
- Core match lifecycle and voting unit tests run purely against an in-memory mock adapter with no network or browser required.
- Chess.com Playwright adapter (if approved) MUST require an explicit opt-in flag/env var acknowledging ToS/Fair Play ban risk and MUST NOT include CAPTCHA bypass or anti-bot evasion logic.

#### Requirement: Single-Match Lifecycle & Graceful Shutdown
The plugin MUST manage a single active match through:
`idle` -> `starting` -> `waiting_turn` -> `voting` -> `submitting` -> `game_over` -> (`rematch` | `idle`).

- Match type defaults to `blitz` (optional pre-match lobby vote for time control when enabled).
- The plugin MUST NOT open a vote window when it is not the community side's turn.
- On `SIGINT`/`SIGTERM` or `ctx.Done()`, the plugin MUST stop opening windows, cancel active timers/streams, and close the board adapter cleanly without orphan browser processes.

**Acceptance Criteria:**
- Opponent moves advance state to `waiting_turn` -> `voting` automatically.
- Terminal game states stop voting immediately and transition to `game_over`.
- Shutdown terminates cleanly within a bounded timeout and leaves no leaked timers or processes.

#### Requirement: Optional Gateway Chat Announcements
When `GATEWAY_ADMIN_TOKEN` is configured and announcements are enabled, the plugin MAY call `POST /v1/admin/send` (Bearer token) to post window open/duration and winning move notices.

- Secrets (`GATEWAY_ADMIN_TOKEN`, Lichess token, browser session path/credentials) MUST be loaded from environment variables only, never committed YAML.
- Announcement failures MUST be logged and MUST NOT stall or abort the match.

#### Requirement: Live Preview & Configuration
- Default configuration binds safe read-only preview output (board URL and/or minimal local SSE status endpoint for OBS overlay if needed).
- All configuration keys use explicit env var overrides (no secrets in config files).
- Dependencies MUST use permissive OSS licenses only (MIT, Apache-2.0, BSD, ISC).
