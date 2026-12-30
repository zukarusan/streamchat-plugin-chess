# Proposal: chesscom-cleanroom-play

Issue: https://github.com/zukarusan/streamchat-plugin-chess/issues/12

## Problem
The Chess.com adapter (`src/adapters/chesscom.ts`) works in principle but relies on a few brittle selectors and text heuristics. Lifecycle edge cases (no game yet, new-game vs rematch, game-over detection) are under-specified. Goal: chat votes drive a real Chess.com game reliably.

## Clean-room statement
Requirements below describe observable behaviour in our own words. The archived ChAAnt project (zukarusan/ChAAnt) was read only for lifecycle ideas: attach to one page only, an explicit agent state machine (idle / my turn / moved-waiting / out of reach), orientation-aware square mapping, SAN and castling and promotion input, game-over callback, new game or rematch. No ChAAnt code is copied. ChAAnt is outdated (Puppeteer, old class names), so DOM facts come from the current adapter and are marked **verified-in-repo** or **LIVE-CHECK** (must be confirmed on live chess.com by a human; no web access was used in this spec pass).

## Explicit exclusions (deliberately NOT adopted from ChAAnt)
- Randomised click offsets / humanised input: this is evasion; clicks go to square centre.
- Any CAPTCHA, login or verification bypass, stealth plugins, fingerprint spoofing.
- Playing vs Chess.com computer bots (out of scope; live human/pool play only).

## Goals / Non-goals
Goals: resilient detection, reliable move input, correct turn/color, lifecycle (start -> moves -> game over -> rematch/new game), clear errors. Non-goals: new adapters, gateway changes, proto changes.

## Impact
Repo: streamchat-plugin-chess only. Files: `src/adapters/chesscom.ts`, tests in `test/`. No config keys, no new env vars, no gateway/proto change. SemVer: patch/pre-release bump (`0.1.0-alpha.8`); sync `package.json` and `CAVEATS.md` on ship.
CAVEATS that apply: brittle DOM selectors; ToS/Fair Play risk; opt-in `CHESSCOM_ACK_TOS_RISK`; gate abort via `ChessComGateError`; no anti-bot.
