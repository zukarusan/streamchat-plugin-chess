# Proposal: `streamchat-plugin-chesscom`

> **Draft Staging Note:** Authored under `streamchat-gateway/openspec/changes/plugin-chesscom/` because GitHub repository `zukarusan/streamchat-plugin-chesscom` does not exist yet. Move this directory into the new repository once approved and created.

- **Status:** Draft — awaiting user decisions before repo creation and implementation.
- **Tracking Issue:** [zukarusan/streamchat-gateway#2](https://github.com/zukarusan/streamchat-gateway/issues/2)
- **Project #2 Item ID:** `PVTI_lAHOAp-_Dc4BxlOhzhWZXBA`
- **Target Repo:** `zukarusan/streamchat-plugin-chesscom` (new repo; requires user confirmation to create)
- **Gateway Impact:** None expected for MVP (reuses existing `streamchat-gateway` APIs as-is; zero breaking proto/HTTP changes, no SemVer bump required in `streamchat-gateway`).

## Problem

Streamers want their multi-platform chat (Twitch, YouTube, Kick) to play chess collectively by voting on moves during randomized time windows (3–10 seconds), with live game preview and full match lifecycle.

## Goals (MVP)

1. Connect to an existing `streamchat-gateway` instance (HTTP+SSE or gRPC) to collect chat votes per turn — no reimplementation of Twitch/YouTube/Kick ingestion or window buffering.
2. Run a single-match lifecycle state machine: `idle` -> `lobby/start` -> `vote_window` (random 3–10s) -> `tally & validate` -> `submit_move` -> `game_over` -> optional `rematch`.
3. Enforce chess move legality locally (SAN/UCI parsing against live board state) and deterministic voting rules (one vote per `(platform, user_id|username)` per window, defined tie-break, configurable command prefix e.g. `!move <move>`).
4. Isolate board execution behind a narrow `ChessBoardAdapter` interface so browser automation (Playwright) is swappable with an official API adapter (recommended: Lichess Bot API).
5. Support selectable match time control (default: `blitz`; optional vote for time control before match start).
6. Expose a read-only live preview URL/view suitable for OBS Browser Source (and reuse target platform's native live board view where possible).

## Non-Goals (Out of Scope for MVP)

- Plugin manager / dynamic plugin loading coupling with `streamchat-adminpanel` (tracked separately in `#1`).
- Multi-match concurrency, leaderboards, ELO tracking, viewer accounts, or persistent database storage.
- Reimplementing platform chat adapters, ring buffers, or moderation filters (owned by `streamchat-gateway`).
- Bypassing anti-bot protections, CAPTCHAs, or platform Fair Play enforcement.
- Creating a custom chess engine or rich chess UI from scratch.

## Critical Risks & Pushback

1. **Chess.com ToS / Fair Play Ban Risk (High):** Automating moves on standard Chess.com accounts via Playwright or Puppeteer violates Chess.com Terms of Service / Fair Play rules against external move automation and risks permanent account bans unless explicitly authorized by Chess.com.
   - **Recommendation:** Implement a **Lichess Bot API adapter** first (free, official REST/NDJSON streaming API explicitly supporting bot and community-vote accounts). Keep the Chess.com Playwright adapter behind explicit opt-in acknowledgment / private authorization only.
2. **Gateway Reuse:** `streamchat-gateway` already provides `POST /v1/recordings` (`StartRecording`), `GET /v1/recordings/{id}` (`GetRecording`), `GET /v1/chats/stream?event=recording` (SSE), gRPC `StreamChats`, and `GET /v1/chats?from=&to=` (`QueryRange`). The plugin MUST consume these APIs directly.
3. **Playwright Toolchain & Overhead:** Node `v24.20.0`, Bun `1.5.0`, `npx` `11.19.0`, and Go `1.27.5` are installed locally, but **Playwright and its Chromium cache are not installed** (`no ms-playwright cache`). Browser automation adds ~200–400 MB binary footprint, DOM-selector fragility, and session/cookie management burden.
4. **Vote Integrity & Abuse:** Without a command prefix, one vote per user per window, legal-move validation, and tie-break rules, chat spam or ambiguous text (`"ok"`, `"e4?"`) breaks voting.
5. **Stack Decision:** Choose **TypeScript/Bun** (native Playwright compatibility, fast startup, matches `chess.js` ecosystem) vs **Go** (matches `streamchat-gateway`, direct SDK/gRPC reuse, requires `playwright-go` or HTTP-only Lichess API).

## Relevant `streamchat-gateway` `CAVEATS.md` Entries

- **In-memory history (`hub.history_size`, default `2000`):** Fallback `QueryRange` / `Between` queries lose messages older than the ring buffer window; prefer `StartRecording` for voting windows.
- **In-memory recordings (`maxRecordings = 100`):** Old inactive recordings are evicted after 100 windows. Safe for long games only because the plugin consumes each window immediately on completion via `event=recording` and discards it.
- **In-process pub/sub & `publish_filter`:** Slow SSE/gRPC consumers drop events (visible via `Hub.Dropped()` / `GET /healthz`). If gateway `publish_filter` excludes `event=recording`, completion events will not arrive; document required gateway config.
- **Admin auth (`ADMIN_TOKEN`):** Optional announcements via `POST /v1/admin/send` / gRPC `SendChat` require `Authorization: Bearer <ADMIN_TOKEN>` (keep token in env, never YAML/ConfigMap).
- **Secrets & licensing:** Permissive OSS dependencies only (MIT/Apache-2.0/BSD/ISC). Keep all tokens/cookies in environment variables.

## Decisions Required Before Repo Creation / Dev

1. **Primary board adapter:** Lichess official Bot API (recommended, ToS-safe) vs Chess.com Playwright adapter (high ban risk) vs interface + Lichess first with Chess.com stub?
2. **Create repo:** Confirm creating `zukarusan/streamchat-plugin-chesscom` (and confirm whether to keep name or generalize to `streamchat-plugin-chess` if Lichess-first).
3. **Runtime stack:** TypeScript/Bun + `chess.js` (recommended for Playwright option) vs Go + `notnil/chess` (best if Lichess-only / direct `streamchat-gateway` SDK).
4. **Vote rules:** Default command prefix (`!move ` vs raw SAN), tie-break rule (earliest vs random among tied top moves), and no-valid-votes fallback (extend window vs random legal move vs forfeit).
5. **Gateway announcements:** Enable optional `POST /v1/admin/send` announcements (requires `ADMIN_TOKEN`) for window countdown / winning move, or read-only for MVP?
6. **Optional pre-match time control vote:** Fixed `blitz` default for MVP, or include a lobby vote for bullet/blitz/rapid?
