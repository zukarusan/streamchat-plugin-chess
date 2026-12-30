# streamchat-plugin-chess

Community chess voting plugin consuming `streamchat-gateway` (`POST /v1/recordings`, `GET /v1/chats/stream?event=recording`, and `GET /v1/recordings/{id}`).

- **Runtime:** TypeScript on Bun (`bun run`, `bun test`) + `chess.js` (`BSD-2-Clause`).
- **Primary adapter:** Lichess official Bot API (free, officially supports bot/community play, zero browser automation).
- **Secondary stub:** Chess.com adapter stub (`BOARD_ADAPTER=chesscom`) that fails immediately with an explicit ToS / Fair Play ban-risk warning.
- **Scope:** Read-only MVP (no `POST /v1/admin/send` chat announcements yet).

## Quickstart

```sh
bun install
cp .env.example .env
# Set LICHESS_TOKEN (and optionally LICHESS_OPPONENT, CHAT_PLATFORMS, CHAT_CHANNELS)
bun start
```

## Vote Rules

- Command prefix: `!move ` (configurable via `VOTE_PREFIX`, case-insensitive, single trimmed move token).
- Legal moves only: validated locally via `chess.js` against the live FEN (SAN and UCI accepted).
- Deduplication: `(platform, user_id || username.toLowerCase())` per vote window, **latest valid vote wins**.
- Tie-break: **earliest** surviving vote (timestamp, then arrival order).
- Window duration: uniform random integer in `[VOTE_MIN_SECONDS, VOTE_MAX_SECONDS]` (default `3`–`10` seconds).
- Empty window (0 valid legal votes): retries with a new random window.
- Match time control default: `blitz` (`bullet`, `blitz`, `rapid`).

## Configuration

See [`.env.example`](.env.example). Never commit secrets (`LICHESS_TOKEN`).

| Env Var | Default | Notes |
|---|---|---|
| `GATEWAY_HTTP_URL` | `http://127.0.0.1:8080` | `streamchat-gateway` HTTP base URL |
| `CHAT_PLATFORMS` | _(all)_ | Comma-separated filter (e.g. `twitch,youtube,kick`) |
| `CHAT_CHANNELS` | _(all)_ | Comma-separated channel filter |
| `VOTE_MIN_SECONDS` | `3` | Inclusive minimum window seconds |
| `VOTE_MAX_SECONDS` | `10` | Inclusive maximum window seconds |
| `VOTE_PREFIX` | `!move ` | Case-insensitive command prefix |
| `MATCH_TIME_CONTROL` | `blitz` | `bullet`, `blitz`, or `rapid` |
| `BOARD_ADAPTER` | `lichess` | `lichess` or `chesscom` (stub, throws ToS error) |
| `LICHESS_TOKEN` | _(required for lichess)_ | Bot account API token |
| `LICHESS_API_URL` | `https://lichess.org` | Override for self-hosted/test server |
| `LICHESS_OPPONENT` | _(empty)_ | Username to challenge; empty accepts incoming standard challenges |
| `LICHESS_REMATCH` | `false` | Set `true` to re-challenge the opponent after game over |

## Required Gateway Config

If `hub.publish_filter` is configured on `streamchat-gateway`, it **must** allow `event: recording` or the plugin will fall back to polling `GET /v1/recordings/{id}` after each window.

## Verification

```sh
bun test
bunx tsc --noEmit
```
