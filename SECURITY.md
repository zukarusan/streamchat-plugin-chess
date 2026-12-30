# Security Policy

## Supported Versions

| Version | Supported |
| ------- | --------- |
| `0.1.x-alpha` | Yes |

## Reporting a Vulnerability

Please report security vulnerabilities privately via [GitHub Private Security Advisories](https://github.com/zukarusan/streamchat-plugin-chess/security/advisories/new). Do not open public issues for undisclosed vulnerabilities.

## Security Notes

- **Lichess Bot Token (`LICHESS_TOKEN`):** Keep `LICHESS_TOKEN` strictly in environment variables (never commit `.env` or tokens to git, and never send `lichessToken` to `/config`, which rejects it with `400`).
- **Control Server (`PLUGIN_CONTROL_HOST` / `PLUGIN_CONTROL_TOKEN`):** The optional control HTTP server binds strictly to loopback hosts (`127.0.0.1`, `localhost`, `::1`) via `PLUGIN_CONTROL_HOST` and supports optional Bearer authentication via `PLUGIN_CONTROL_TOKEN` (never accepted or returned by `/config`).
- **Chess.com Adapter:** Strictly opt-in (`BOARD_ADAPTER=chesscom` + `CHESSCOM_ACK_TOS_RISK=true`) using headed Playwright (`headless: false`). Automating moves carries Chess.com Terms of Service / Fair Play ban risk, and the adapter includes zero stealth plugins, anti-bot evasion, or CAPTCHA bypasses.
