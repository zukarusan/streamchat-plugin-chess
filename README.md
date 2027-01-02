# streamchat-plugin-chess

Community chess voting plugin consuming `streamchat-gateway` (`POST /v1/recordings`, `GET /v1/chats/stream?event=recording`, and `GET /v1/recordings/{id}`).

- **Runtime:** TypeScript on Bun (`bun run`, `bun test`) + `chess.js` (`BSD-2-Clause`) + optional `playwright` (`Apache-2.0`).
- **Primary adapter:** Lichess official Bot API (recommended, free, officially supports bot/community play).
- **Opt-in adapter:** Chess.com headed Playwright adapter (`BOARD_ADAPTER=chesscom` + `CHESSCOM_ACK_TOS_RISK=true`). High ToS / Fair Play ban risk â€” see [CAVEATS.md](CAVEATS.md).
- **Scope:** Read-only MVP (no `POST /v1/admin/send` chat announcements yet).

## Quickstart

```sh
bun install
cp .env.example .env
# Recommended: Lichess Bot API
# Set LICHESS_TOKEN (and optionally LICHESS_OPPONENT, CHAT_PLATFORMS, CHAT_CHANNELS)
bun start
```

### Opt-in Chess.com (Headed Playwright)

> **Warning:** Automating moves on Chess.com violates Chess.com Terms of Service and Fair Play policy and risks permanent account bans. Always runs in a visible headed browser (`headless: false`) with zero stealth plugins or CAPTCHA/anti-bot bypass.

```sh
bun run setup:browser
bun run login:chesscom
BOARD_ADAPTER=chesscom CHESSCOM_ACK_TOS_RISK=true bun start
```

Or use a system browser channel (`CHESSCOM_BROWSER_CHANNEL=chrome` or `msedge`), a custom binary (`CHESSCOM_BROWSER_EXECUTABLE`), or opt-in automatic Chromium download (`CHESSCOM_AUTO_INSTALL_BROWSER=true`). When bundled Playwright Chromium is missing and neither an explicit override nor `CHESSCOM_AUTO_INSTALL_BROWSER=true` is configured, the adapter automatically falls back to system `chrome` then `msedge` channels (always headed).

Run `bun run login:chesscom` first to log in or complete manual verification inside the persistent Chromium profile (`CHESSCOM_USER_DATA_DIR`, gitignored as `.chesscom-profile/`), then close the browser window before starting the plugin. If a login, verification, or CAPTCHA gate appears during play, the plugin aborts cleanly and asks you to run `bun run login:chesscom`. To start a game manually in the browser instead of auto-selecting a time control, set `CHESSCOM_MANUAL_START=true` and press Enter once the game is live.

## Mock votes

No real chat needed: run `bun run fake:gateway` in one terminal (listens on `GATEWAY_HTTP_URL` port, default 127.0.0.1:18080) and `bun start` in another. Type moves in the fake-gateway terminal while a vote window is open: `e2e4`, `!move e2e4`, or `alice:e2e4` (random `viewerN` otherwise). Or `curl -X POST localhost:18080/inject -d '{"text":"e2e4","user":"bob"}'`.

## Vote Rules

- Command prefix: empty by default (`VOTE_PREFIX=""`), accepting bare moves (e.g. `e4`, `Nc6`, `g1f3`) as well as optional `!move <move>` (case-insensitive, single trimmed move token). Set a non-empty `VOTE_PREFIX` (e.g. `!move `) to require that prefix.
- Legal moves only: validated locally via `chess.js` against the live FEN (SAN and UCI accepted).
- Deduplication: `(platform, user_id || username.toLowerCase())` per vote window, **latest valid vote wins**.
- Tie-break: **earliest** surviving vote (timestamp, then arrival order).
- Window duration: uniform random integer in `[VOTE_MIN_SECONDS, VOTE_MAX_SECONDS]` (defaults to `10`–`60` seconds for `rapid`, `3`–`10` seconds for `bullet`/`blitz`).
- Empty window (0 valid legal votes): retries with a new random window.
- Match time control default: `blitz` (`bullet`, `blitz`, `rapid`).

## Configuration

See [`.env.example`](.env.example). Never commit secrets (`LICHESS_TOKEN`) or browser profile directories.

| Env Var | Default | Notes |
|---|---|---|
| `GATEWAY_HTTP_URL` | `http://127.0.0.1:18080` | `streamchat-gateway` HTTP base URL |
| `CHAT_PLATFORMS` | _(all)_ | Comma-separated filter (e.g. `twitch,youtube,kick`) |
| `CHAT_CHANNELS` | _(all)_ | Comma-separated channel filter |
| `VOTE_MIN_SECONDS` | `3` (`bullet`/`blitz`), `10` (`rapid`) | Inclusive minimum window seconds (tracks active `MATCH_TIME_CONTROL` when omitted) |
| `VOTE_MAX_SECONDS` | `10` (`bullet`/`blitz`), `60` (`rapid`) | Inclusive maximum window seconds (tracks active `MATCH_TIME_CONTROL` when omitted) |
| `VOTE_PREFIX` | _(empty)_ | Default empty accepts bare moves + optional `!move `; set non-empty (e.g. `!move `) to require a prefix |
| `MATCH_TIME_CONTROL` | `blitz` | `bullet`, `blitz`, or `rapid` |
| `BOARD_ADAPTER` | `lichess` | `lichess` or `chesscom` |
| `LICHESS_TOKEN` | _(required for lichess)_ | Bot account API token |
| `LICHESS_API_URL` | `https://lichess.org` | Override for self-hosted/test server |
| `LICHESS_OPPONENT` | _(empty)_ | Username to challenge; empty accepts incoming standard challenges |
| `LICHESS_REMATCH` | `false` | Set `true` to re-challenge the opponent after game over |
| `NEW_GAME_VOTE` | `false` | Opt-in: after `game_over`, open a chat vote (`bullet`, `blitz`, `rapid`, or `!game <mode>`) for the next match |
| `CHESSCOM_ACK_TOS_RISK` | `false` | Must be `true` to enable Chess.com Playwright adapter |
| `CHESSCOM_USER_DATA_DIR` | `.chesscom-profile` | Persistent Chromium profile directory (gitignored) |
| `CHESSCOM_BASE_URL` | `https://www.chess.com` | Chess.com base URL |
| `CHESSCOM_BROWSER_EXECUTABLE` | _(empty)_ | Custom browser executable path (mutually exclusive with `CHESSCOM_BROWSER_CHANNEL`) |
| `CHESSCOM_BROWSER_CHANNEL` | _(empty)_ | System browser channel, e.g. `chrome` or `msedge` (auto-falls back to `chrome` then `msedge` when unset and bundled Chromium is missing; mutually exclusive with `CHESSCOM_BROWSER_EXECUTABLE`) |
| `CHESSCOM_AUTO_INSTALL_BROWSER` | `false` | Opt-in: run `bun x playwright install chromium` once on missing Playwright Chromium |
| `CHESSCOM_MANUAL_START` | `false` | Opt-in: skip auto time-control selection and wait for Enter after manually starting a game |
| `PLUGIN_CONTROL_HOST` | `127.0.0.1` | Loopback bind host (`127.0.0.1`, `localhost`, or `::1` only) |
| `PLUGIN_CONTROL_PORT` | _(disabled)_ | Opt-in HTTP control port (`CONTROL_PORT` fallback) |
| `PLUGIN_CONTROL_TOKEN` | _(empty)_ | Optional Bearer token for `/config` endpoints |
| `PLUGIN_OVERLAY_HOST` | `127.0.0.1` | Loopback bind host for read-only OBS overlay (`127.0.0.1`, `localhost`, or `::1` only) |
| `PLUGIN_OVERLAY_PORT` | _(disabled)_ | Opt-in read-only OBS overlay HTTP port (e.g. `18082`; must differ from `PLUGIN_CONTROL_PORT`) |
| `OVERLAY_MATCH_TITLE` | `Community Chess` | Display title in the overlay top banner (trimmed, max 80 chars) |
| `OVERLAY_TTS_ENABLED` | `true` | Browser-native Web Speech API voice announcements (`false`/`0` disables; overridable via `?tts=0` / `?tts=1`) |

## OBS Single-Source Overlay

Set `PLUGIN_OVERLAY_PORT=18082` (and optionally `OVERLAY_MATCH_TITLE`) to serve a read-only, loopback-bound OBS Browser Source overlay:

- Add **one** OBS Browser Source pointing to `http://127.0.0.1:18082/overlay` (e.g. `1080×700`, transparent background).
- Displays the full match lifecycle banner (`idle`, `starting`, `matchmaking`, `waiting_turn`, `voting`, `submitting`, `game_over`, `new_game_voting`, `rematch`), time control, voting countdown bar, live rendered 8×8 FEN chessboard (green-cream theme with contrasting coordinates, inline Staunton SVG pieces, orientation to the plugin's color, and last-move highlighting), live viewer vote pop-ups, running move/new-game tally, empty-window retry notice, and game-over/rematch announcements.
- Speaks concise, non-overlapping voice announcements via browser `window.speechSynthesis` (turn open, throttled empty-window nudges, every chat & opponent move in spoken chess notation, game over, and new-game time-control voting). Controlled by `OVERLAY_TTS_ENABLED` (default `true`) and overridable per browser source via `?tts=0` or `?tts=1`.
- Query params: append `?board=0` (`http://127.0.0.1:18082/overlay?board=0`) to hide the board and keep only the banner + side vote pop-ups/tally, `?theme=dark` to switch the chessboard from the default green-cream palette to a dark slate theme, or `?tts=0` / `?tts=1` to override voice announcements.
- Runs as a separate read-only loopback server (`GET`/`HEAD` only, strict `Host`/`Origin`/`Sec-Fetch-Site` guards, strict CSP without `'unsafe-inline'`, safe `textContent`-only DOM updates, zero secrets exposed, and zero Playwright DOM injection into Chess.com).

## Runtime Control Server

Set `PLUGIN_CONTROL_PORT` (or `CONTROL_PORT`) to enable the loopback HTTP control server and keep the plugin process alive across matches for runtime adapter switching:

- `GET /config` â€” returns `{ boardAdapter, chesscomAckTosRisk, phase, previewUrl?, switching }` (never returns secrets).
- `POST /config` â€” accepts `{ "boardAdapter": "lichess" | "chesscom", "chesscomAckTosRisk"?: boolean }`, closes the active adapter before starting the next one, rejects secret fields (`lichessToken` / `controlToken` -> `400`), and requires `chesscomAckTosRisk: true` before switching to `chesscom`.
- When `PLUGIN_CONTROL_TOKEN` is set, requests must send `Authorization: Bearer <token>`.

## Required Gateway Config

If `hub.publish_filter` is configured on `streamchat-gateway`, it **must** allow `event: recording` or the plugin will fall back to polling `GET /v1/recordings/{id}` after each window.

## Verification

```sh
bun test
bunx tsc --noEmit
```

Chess.com lifecycle (turn guard, promotion default, rematch/new-game fallback) is specified in `openspec/changes/chesscom-cleanroom-play`; selectors are LIVE-CHECK until confirmed by a human on live chess.com.

