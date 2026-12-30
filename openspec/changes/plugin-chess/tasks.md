# Tasks: `streamchat-plugin-chesscom`

> Blocked on user decisions in `proposal.md` (adapter choice, repo creation/name, runtime stack, vote rules). Do **not** start implementation until approved.

## Phase 0 — User Decisions & Repo Setup (Coordinator / User Gate)

- [ ] User confirms primary adapter (`lichess` recommended vs `chesscom-playwright` opt-in).
- [ ] User confirms creating GitHub repo `zukarusan/streamchat-plugin-chesscom` (or renamed variant).
- [ ] User confirms runtime stack (TypeScript/Bun vs Go).
- [ ] User confirms vote rules (prefix, dedup policy, tie-break, empty-vote fallback), announcement mode, and whether pre-match time control vote is in MVP.
- [ ] Create repo, initialize README/LICENSE (permissive OSS), and move `openspec/changes/plugin-chesscom/` into the new repo.
- [ ] If Playwright is approved, install browser binary (`playwright install chromium`).

## Phase 1 — MVP Implementation

- [ ] Add typed config loader reading env vars only for secrets; fail fast on invalid window bounds (`min <= 0` or `min > max`).
- [ ] Implement `GatewayClient` over `streamchat-gateway`:
  - `startRecording(duration, filter)` -> `POST /v1/recordings`
  - SSE stream listener on `GET /v1/chats/stream?event=recording` with reconnect backoff
  - `getRecording(id)` fallback -> `GET /v1/recordings/{id}`
  - Optional `sendAnnouncement(platform, channel, text)` -> `POST /v1/admin/send` (Bearer `GATEWAY_ADMIN_TOKEN`)
- [ ] Implement `VoteTallier`:
  - Command prefix matching
  - SAN/UCI normalization & legality check against current board state
  - Per-window voter dedup (`(platform, user_id)` or lowercase username), latest-wins
  - Deterministic tie-break (`earliest` or seeded `random`) and empty-window fallback
- [ ] Define `ChessBoardAdapter` interface and implement `MockAdapter` for tests.
- [ ] Implement `MatchLoop` single-match state machine (`idle` -> `starting` -> `waiting_turn` -> `voting` -> `submitting` -> `game_over` -> optional `rematch`) with randomized `[min, max]` window selection and clean shutdown.
- [ ] Implement approved real adapter (`LichessBotAdapter` recommended; `ChessComPlaywrightAdapter` only if explicitly opted in with `CHESSCOM_ACK_TOS_RISK=true` and zero anti-bot bypass).
- [ ] Expose live preview URL output (and minimal read-only status/OBS endpoint only if requested).

## Phase 2 — Verification

- [ ] Unit tests for `VoteTallier`: prefix filtering, SAN/UCI parsing, illegal move rejection, duplicate voter throttling, latest-wins overwrite, tie-breaks, empty-window fallback.
- [ ] Unit tests for `GatewayClient` against an in-process stub HTTP+SSE server (including `recording` event parsing from `meta.messages_json` and fallback `GET /v1/recordings/{id}`).
- [ ] Lifecycle tests for `MatchLoop` using `MockAdapter`: turn gating, random window bounds, opponent move transitions, terminal states, optional rematch, graceful shutdown.
- [ ] Run repo lint, typecheck/build, and full test suite.
- [ ] Document setup, required gateway `publish_filter` caveat (must allow `event=recording`), ToS/Fair Play warning, and `CAVEATS.md` entries in the new repo.
