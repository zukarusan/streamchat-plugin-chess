# streamchat-plugin-chess

Community chess voting plugin consuming `streamchat-gateway` (`POST /v1/recordings`, SSE `event=recording`).

- **Primary adapter:** Lichess official Bot API (free, officially supports bot/community play).
- **Secondary stub:** Chess.com adapter interface stub (no Playwright/browser automation enabled by default due to ToS/Fair Play ban risk).
- **Stack:** TypeScript / Bun + `chess.js` (read-only MVP).
