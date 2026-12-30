# Tasks

## Implementation
- [ ] 1. Add typed errors (`LichessNotYourTurnError`, `LichessMoveNotAppliedError`, `LichessGameStartTimeoutError`) and optional timeout options (`confirmTimeoutMs`, `rematchTimeoutMs`) to `src/adapters/lichess.ts` (R2).
- [ ] 2. Validate `botId` matches `white.id` or `black.id` on `gameFull` instead of silently defaulting to `'white'` (R3).
- [ ] 3. Add turn guard, `ongoing` status check, and `chess.js` legality check before POST in `submitMove` (R4).
- [ ] 4. Replace unbounded `waitForUpdate` in `submitMove` with bounded, abortable confirmation waiting for `moves.length > prevCount || status !== 'ongoing'` (R4).
- [ ] 5. Tighten `mapLichessStatus` so only known draw statuses map to `'draw'` and unknown statuses map to `'aborted'` (R5).
- [ ] 6. Bound `rematch()` with `rematchTimeoutMs` and handle `challengeDeclined` on `/api/stream/event` -> return `null` (R6).
- [ ] 7. Update `CAVEATS.md` with the hardened Bot API lifecycle note (and `package.json` version only if shipping/tagging a bump).

## Verification
- [ ] 8. Add unit tests in `tests/adapters.test.ts` covering all items in Acceptance Criterion 1 (R2–R6).
- [ ] 9. Verify no `Math.random` exists in `src/adapters/lichess.ts` and no `LICHESS_TOKEN` appears in thrown errors.
- [ ] 10. Run `bun test` and `bunx tsc --noEmit`.
