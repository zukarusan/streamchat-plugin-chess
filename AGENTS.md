# Agent Rules — streamchat-plugin-chess

## Code Exploration (CodeGraph First)

Once source code is added, initialize CodeGraph (`codegraph init --yes --local-only`) and query `codegraph explore` before reading or grepping files. Run `codegraph sync` after structural edits.

## Architecture & Scope

- **Gateway reuse:** Consume `streamchat-gateway` HTTP+SSE endpoints (`POST /v1/recordings`, `GET /v1/chats/stream?event=recording`, `GET /v1/recordings/{id}`). Do not duplicate platform chat ingestion.
- **Runtime:** TypeScript on Bun (`bun test`, `bun run`).
- **Adapter safety:** Implement a `BoardAdapter` interface with **Lichess Bot API** as the primary adapter and a non-automating **Chess.com stub** (never bypass CAPTCHAs, anti-bot checks, or platform ToS).
- **Secrets:** Keep `LICHESS_TOKEN` and any optional `ADMIN_TOKEN` strictly in environment variables (never commit `.env` or secrets).
- **Licensing:** Permissive OSS licenses only (MIT, Apache-2.0, BSD, ISC).

## Versioning & Releases (SemVer 2.0.0)

- Follow SemVer 2.0.0 (`v`-prefixed annotated tags) and Conventional Commits.
- Review and update `CAVEATS.md` on every tag bump.

## Subagent Workflow

- Orchestrate changes through `../.agents/README.md` inside an isolated git worktree (`.worktrees/<slug>`).
