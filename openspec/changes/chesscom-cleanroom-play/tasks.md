# Tasks

## Implementation
- [ ] 1. Gap-audit `src/adapters/chesscom.ts` vs R1-R8 (known gaps: square size from `.piece` child in other code paths, no explicit turn/legality check before click, no promotion default, no move-applied verification, no new-game fallback, selectors scattered, no timeout error for board).
- [ ] 2. Centralise selectors in `SELECTORS` with verified-date comment (R2, R8).
- [ ] 3. Board detection + bounding-box square size + typed timeout error (R2).
- [ ] 4. Orientation with fallback inference, re-read per game (R3).
- [ ] 5. Turn/legality guard and move-applied verification in `submitMove` (R4).
- [ ] 6. Stale-selection retry + default queen promotion (R5).
- [ ] 7. Lifecycle: startMatch time-control selection, game-over mapping, aborted detection (R6).
- [ ] 8. Rematch bounded wait, declined -> null, new-game fallback (R7).
- [ ] 9. Update `CAVEATS.md` (bump `0.1.0-alpha.8`), `package.json`, README note.

## Verification
- [ ] 10. Extend fake-page unit tests per acceptance criterion 1.
- [ ] 11. Grep test: no `Math.random` in click path.
- [ ] 12. `bun test`, `bunx tsc --noEmit`.
- [ ] 13. Human live-check against current chess.com; update selectors and record results.
