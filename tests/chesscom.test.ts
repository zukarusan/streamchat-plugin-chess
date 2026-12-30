import { describe, expect, test } from 'bun:test';
import {
  CHESSCOM_TOS_ERROR,
  ChessComAdapter,
  ChessComGateError,
  ChessComUnsupportedError,
  detectGate,
  squareToCoords,
  type ChessComLauncher,
  type ChessComSnapshot,
} from '../src/adapters/chesscom.ts';

function makeSnap(overrides: Partial<ChessComSnapshot> = {}): ChessComSnapshot {
  return {
    url: 'https://www.chess.com/game/live/123456',
    bodyText: 'Play chess online',
    hasCaptchaFrame: false,
    orientation: 'white',
    sanMoves: [],
    status: 'ongoing',
    ...overrides,
  };
}

describe('ChessComAdapter safety gates', () => {
  test('requires explicit CHESSCOM_ACK_TOS_RISK=true', () => {
    expect(() => new ChessComAdapter({ ackTosRisk: false })).toThrow(ChessComUnsupportedError);
    expect(() => new ChessComAdapter({ ackTosRisk: false })).toThrow(CHESSCOM_TOS_ERROR);
  });

  test('detects login URL, captcha iframe, and verification text', () => {
    expect(detectGate(makeSnap({ url: 'https://www.chess.com/login_and_go' }))).toBeTruthy();
    expect(detectGate(makeSnap({ hasCaptchaFrame: true }))).toContain('CAPTCHA');
    expect(detectGate(makeSnap({ bodyText: 'Please verify you are human' }))).toContain('anti-bot');
    expect(detectGate(makeSnap())).toBeNull();
  });

  test('throws ChessComGateError on startMatch when gated and never bypasses', async () => {
    let closed = false;
    const seenOptions: Array<{ headless: false }> = [];
    const launcher: ChessComLauncher = async (_dir, opts) => {
      seenOptions.push(opts);
      return {
        page: {
          url: () => 'https://www.chess.com/login',
          goto: async () => {},
          readSnapshot: async () => makeSnap({ url: 'https://www.chess.com/login' }),
          boardBox: async () => null,
          clickAt: async () => {},
          clickPromotion: async () => {},
          clickRematch: async () => false,
        },
        close: async () => {
          closed = true;
        },
      };
    };

    const adapter = new ChessComAdapter({ ackTosRisk: true, launcher });
    await expect(adapter.startMatch('blitz')).rejects.toThrow(ChessComGateError);
    expect(seenOptions).toEqual([{ headless: false }]);
    await adapter.close();
    expect(closed).toBe(true);
  });
});

describe('squareToCoords', () => {
  const box = { x: 100, y: 200, width: 800, height: 800 };

  test('computes square centers for white orientation', () => {
    expect(squareToCoords('a1', box, 'white')).toEqual({ x: 150, y: 950 });
    expect(squareToCoords('e2', box, 'white')).toEqual({ x: 550, y: 850 });
    expect(squareToCoords('e4', box, 'white')).toEqual({ x: 550, y: 650 });
    expect(squareToCoords('h8', box, 'white')).toEqual({ x: 850, y: 250 });
  });

  test('computes square centers for black orientation', () => {
    expect(squareToCoords('a1', box, 'black')).toEqual({ x: 850, y: 250 });
    expect(squareToCoords('e7', box, 'black')).toEqual({ x: 450, y: 850 });
    expect(squareToCoords('e5', box, 'black')).toEqual({ x: 450, y: 650 });
    expect(squareToCoords('h8', box, 'black')).toEqual({ x: 150, y: 950 });
  });
});

describe('ChessComAdapter gameplay', () => {
  test('clicks source/target squares for white move and confirms update', async () => {
    const clicks: Array<{ x: number; y: number }> = [];
    const snaps = [makeSnap({ orientation: 'white', sanMoves: [] }), makeSnap({ orientation: 'white', sanMoves: [] }), makeSnap({ orientation: 'white', sanMoves: ['e4'] })];
    let idx = 0;

    const adapter = new ChessComAdapter({
      ackTosRisk: true,
      pollIntervalMs: 1,
      launcher: async () => ({
        page: {
          url: () => 'https://www.chess.com/game/live/123456',
          goto: async () => {},
          readSnapshot: async () => snaps[Math.min(idx++, snaps.length - 1)]!,
          boardBox: async () => ({ x: 0, y: 0, width: 800, height: 800 }),
          clickAt: async (x, y) => {
            clicks.push({ x, y });
          },
          clickPromotion: async () => {},
          clickRematch: async () => false,
        },
        close: async () => {},
      }),
    });

    const initial = await adapter.startMatch('blitz');
    expect(initial.gameId).toBe('123456');
    expect(initial.myColor).toBe('white');
    expect(adapter.previewUrl()).toBe('https://www.chess.com/game/live/123456');

    const updated = await adapter.submitMove('e2e4');
    expect(clicks).toEqual([
      { x: 450, y: 650 }, // e2
      { x: 450, y: 450 }, // e4
    ]);
    expect(updated.moves).toEqual(['e2e4']);
    expect(updated.turn).toBe('black');
    await adapter.close();
  });

  test('clicks promotion piece for promotion UCI move on black orientation', async () => {
    const clicks: Array<{ x: number; y: number }> = [];
    const promotions: string[] = [];
    const prePromo = ['b4', 'a5', 'b5', 'a4', 'b6', 'h5', 'bxc7', 'h4', 'cxd8=Q+'];
    const snaps = [
      makeSnap({ orientation: 'black', sanMoves: prePromo.slice(0, 8) }),
      makeSnap({ orientation: 'black', sanMoves: prePromo.slice(0, 8) }),
      makeSnap({ orientation: 'black', sanMoves: prePromo }),
    ];
    let idx = 0;

    const adapter = new ChessComAdapter({
      ackTosRisk: true,
      pollIntervalMs: 1,
      launcher: async () => ({
        page: {
          url: () => 'https://www.chess.com/game/live/789',
          goto: async () => {},
          readSnapshot: async () => snaps[Math.min(idx++, snaps.length - 1)]!,
          boardBox: async () => ({ x: 0, y: 0, width: 800, height: 800 }),
          clickAt: async (x, y) => {
            clicks.push({ x, y });
          },
          clickPromotion: async (piece) => {
            promotions.push(piece);
          },
          clickRematch: async () => false,
        },
        close: async () => {},
      }),
    });

    await adapter.startMatch('blitz');
    const after = await adapter.submitMove('c7d8q');
    expect(promotions).toEqual(['q']);
    expect(clicks).toEqual([
      { x: 550, y: 650 }, // c7 on flipped board
      { x: 450, y: 750 }, // d8 on flipped board
    ]);
    expect(after.lastMoveUci).toBe('c7d8q');
    await adapter.close();
  });

  test('waitForUpdate rejects immediately when signal is aborted and close cleans up', async () => {
    let closed = false;
    const adapter = new ChessComAdapter({
      ackTosRisk: true,
      launcher: async () => ({
        page: {
          url: () => 'https://www.chess.com/game/live/1',
          goto: async () => {},
          readSnapshot: async () => makeSnap(),
          boardBox: async () => null,
          clickAt: async () => {},
          clickPromotion: async () => {},
          clickRematch: async () => false,
        },
        close: async () => {
          closed = true;
        },
      }),
    });

    await adapter.startMatch('blitz');
    const ac = new AbortController();
    ac.abort(new Error('stop'));
    await expect(adapter.waitForUpdate(ac.signal)).rejects.toThrow('stop');
    await adapter.close();
    expect(closed).toBe(true);
  });
});
