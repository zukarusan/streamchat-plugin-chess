# Caveats & Known Limitations

- **Chess.com adapter disabled by design:** Automating moves on standard Chess.com accounts (e.g. via Playwright/Puppeteer) violates Chess.com Terms of Service and Fair Play policy and risks permanent account bans. The `chesscom` adapter is a stub that throws an explicit error. Use the official Lichess Bot API adapter (`BOARD_ADAPTER=lichess`).
- **Lichess Bot token:** Live play requires a dedicated Lichess bot account token (`LICHESS_TOKEN`) via environment variable. Standard human accounts cannot use the Bot API until upgraded. Never commit `.env` or tokens.
- **No Lichess stream reconnect backoff:** `LichessBotAdapter` uses a single NDJSON game stream without automatic reconnect backoff (`shortcut:` in `src/adapters/lichess.ts`). Upgrade before unattended multi-match sessions.
- **Per-window SSE stream:** `GatewayClient.recordWindow` opens one `GET /v1/chats/stream?event=recording` connection per vote window (`shortcut:` in `src/gateway.ts`). Upgrade to a shared reconnecting stream if running multiple concurrent matches.
- **Gateway in-memory limits & `publish_filter`:** `streamchat-gateway` caps in-memory recordings at `100` entries and may drop SSE events if consumers fall behind (`Hub.Dropped()`). If `hub.publish_filter` excludes `event: recording`, the plugin falls back to polling `GET /v1/recordings/{id}`.
- **Read-only MVP:** Optional `POST /v1/admin/send` chat announcements and OBS overlay HTTP server are deferred out of MVP. Use the logged Lichess game URL (`previewUrl()`) directly for display.
