# Design: `streamchat-plugin-chesscom`

> Draft architecture. Keep as small as possible (Ponytail Ultra): one match loop, one gateway client, one adapter interface.

## High-Level Data Flow

```text
Twitch / YouTube / Kick
        |
        v
streamchat-gateway  (existing, unchanged)
  - POST /v1/recordings          <-- plugin starts 3-10s vote window
  - GET  /v1/chats/stream        --> SSE event: recording (meta.messages_json)
  - GET  /v1/recordings/{id}     <-- fallback if SSE reconnects/drops
  - POST /v1/admin/send (opt)    <-- Bearer ADMIN_TOKEN announcements
        |
        v
streamchat-plugin-chesscom (new repo)
  - GatewayClient (HTTP+SSE, or gRPC if Go)
  - VoteTallier   (prefix filter -> SAN/UCI parse -> legal check -> dedup -> tie-break)
  - MatchLoop     (single state machine: start -> wait turn -> vote -> move -> end -> rematch?)
  - ChessBoardAdapter interface
      |-- MockAdapter          (unit tests)
      |-- LichessBotAdapter    (recommended default: official Bot API, ToS-safe)
      |-- ChessComPlaywright   (opt-in only: high ToS/Fair Play ban risk)
```

## Exact `streamchat-gateway` Integration Contract

Verified against current `streamchat-gateway` source (`chat/record.go`, `transport/httpapi/server.go`, `transport/grpcapi/server.go`, `proto/chat/v1/chat.proto`):

| Action | HTTP+SSE (`:8080`) | gRPC (`:9090`) | Notes |
|---|---|---|---|
| Start window | `POST /v1/recordings` `{"duration":"7s","filter":{"events":["chat"],...}}` | `StartRecording` (`duration_seconds: 7`, `filter`) | HTTP accepts Go duration string; gRPC accepts `int64 duration_seconds` (fits 3–10s). HTTP returns `202` while running, `200` if already done. |
| Receive completed window | `GET /v1/chats/stream?event=recording` | `StreamChats` with `filter.events: ["recording"]` | Emits `event: recording` with `meta.recording_id`, `meta.start_at`, `meta.end_at`, `meta.count`, `meta.messages_json`. |
| Fallback fetch | `GET /v1/recordings/{id}` | `GetRecording` | Returns `Recording{id, start_at, end_at, done, messages}`. Retained in memory up to `maxRecordings = 100`. |
| Optional window query | `GET /v1/chats?from=<rfc3339>&to=<rfc3339>` | `GetChats` (`from`, `to`, `filter`) | Subject to `hub.history_size` (default `2000`); do not use as primary source. |
| Optional chat announcement | `POST /v1/admin/send` | `SendChat` | Auth: `Authorization: Bearer <ADMIN_TOKEN>`. |

**Gateway config caveat:** If `hub.publish_filter` is set on the gateway, it MUST allow `event: recording` or subscribers will never receive window completion events.

## Recommended Stack Comparison

| Option | Pros | Cons |
|---|---|---|
| **TypeScript / Bun** (recommended if Playwright stays in scope) | Native `playwright` & `chess.js` (MIT) ecosystem, fast startup, Bun `1.5.0` + Node `v24.20.0` already installed | Separate language from `streamchat-gateway` (talks HTTP+SSE cleanly) |
| **Go** (recommended if Lichess-only) | Matches `streamchat-gateway`, can import `chat` SDK or gRPC directly, single static binary | Browser automation (`playwright-go`) is heavier and less idiomatic |

## Adapter Strategy & ToS Boundary

- **Lichess Bot API (recommended first real adapter):**
  - Uses official HTTPS NDJSON game stream + move endpoint (`Authorization: Bearer <LICHESS_TOKEN>`).
  - Free, no browser required, officially supports bots and community-play accounts, live preview URL is built in (`https://lichess.org/<gameId>`).
- **Chess.com Playwright Adapter (opt-in / high risk):**
  - Requires explicit acknowledgement flag (e.g., `CHESSCOM_ACK_TOS_RISK=true`) before launching.
  - Requires installing Playwright Chromium (`bunx playwright install chromium`; currently absent locally).
  - Fragile to DOM changes, session expiry, and CAPTCHAs; never implement anti-bot or CAPTCHA bypass.

## Configuration (Env Vars Only for Secrets)

Proposed minimal config keys (no secrets in committed files):

- `GATEWAY_HTTP_URL` (default `http://127.0.0.1:8080`)
- `GATEWAY_ADMIN_TOKEN` (optional secret, only if announcements enabled)
- `CHAT_PLATFORMS` / `CHAT_CHANNELS` (comma-separated filter passed to `StartRecording`)
- `VOTE_MIN_SECONDS` (default `3`), `VOTE_MAX_SECONDS` (default `10`)
- `VOTE_PREFIX` (default `!move `)
- `VOTE_TIE_BREAK` (`earliest` | `random`, default `earliest`)
- `VOTE_EMPTY_FALLBACK` (`retry` | `random_legal`, default `retry`)
- `MATCH_TIME_CONTROL` (default `blitz`)
- `BOARD_ADAPTER` (`mock` | `lichess` | `chesscom-playwright`)
- `LICHESS_TOKEN` (secret, if `lichess`)
- `CHESSCOM_ACK_TOS_RISK` (explicit opt-in boolean, if `chesscom-playwright`)
- `ANNOUNCE_ENABLED` (default `false`)

## Concurrency & Failure Bounds

- Single goroutine / async loop owns match state — no shared mutable board state races.
- One active SSE reader with bounded reconnect backoff (e.g. 1s -> 15s cap); on reconnect, poll `GET /v1/recordings/{id}` for any in-flight recording ID.
- All HTTP requests, SSE reads, and adapter calls carry timeouts / cancellation signals tied to shutdown context.
- Memory stays O(votes in single window); previous window data is discarded once the move is submitted.
