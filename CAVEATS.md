# Caveats & Known Limitations

- **Scaffold only:** MVP implementation in progress on `feat/plugin-chess-mvp`.
- **Chess.com adapter:** Intentionally stubbed; automated browser play (Playwright/Puppeteer) on standard Chess.com accounts violates ToS/Fair Play and risks permanent bans. Use the Lichess Bot API adapter for live play.
- **Lichess Bot token:** Live play requires a dedicated Lichess bot account token (`LICHESS_TOKEN`) via environment variable; standard human accounts cannot use the Bot API until upgraded.
- **Gateway in-memory limits:** `streamchat-gateway` caps in-memory recordings at `100` entries and may drop SSE events if consumers fall behind (`Hub.Dropped()`). Consume recording completions promptly and use `GET /v1/recordings/{id}` fallback if needed.
- **Read-only MVP:** Optional `POST /v1/admin/send` chat announcements are deferred out of MVP.
