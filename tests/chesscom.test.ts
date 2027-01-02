import { afterEach, describe, expect, test } from 'bun:test';
import type { BrowserContext } from 'playwright';
import {
  CHESSCOM_TOS_ERROR,
  ChessComAdapter,
  ChessComGameStartTimeoutError,
  ChessComTransientParseError,
  ChessComUnsupportedError,
  FALLBACK_BROWSER_CHANNELS,
  LIVE_GAME_URL_RE,
  SELECTORS,
  buildBoardPlacementFromPieces,
  buildLaunchOptions,
  buildStateFromSanMoves,
  detectChessComGameOver,
  inferMoveFromPlacement,
  isMissingBrowserError,
  isMissingChannelError,
  isTransientNavigationError,
  isTransientParseError,
  isTransientStateError,
  mapGameOver,
  resetProfileLocks,
  resolveStateWithBoardSync,
  launchPersistentChessComContext,
  squareToCoords,
  type ChessComLaunchOptions,
  type ChessComLauncher,
  type ChessComSnapshot,
  type PersistentChessComContextOptions,
} from '../src/adapters/chesscom.ts';
import { runChessComLogin } from '../src/login-chesscom.ts';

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

afterEach(resetProfileLocks);

describe('ChessComAdapter safety gates', () => {
  test('requires explicit CHESSCOM_ACK_TOS_RISK=true', () => {
    expect(() => new ChessComAdapter({ ackTosRisk: false })).toThrow(ChessComUnsupportedError);
    expect(() => new ChessComAdapter({ ackTosRisk: false })).toThrow(CHESSCOM_TOS_ERROR);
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

describe('buildStateFromSanMoves', () => {
  test('includes failing index, move, and sanMoves list on invalid move', () => {
    const sanMoves = ['Nf3', 'd4', 'd6'];
    let caught: unknown;
    try {
      buildStateFromSanMoves('123', 'white', sanMoves, 'ongoing');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    const msg = (caught as Error).message;
    expect(msg).toContain('"d4"');
    expect(msg).toContain('index 1');
    expect(msg).toContain(JSON.stringify(sanMoves));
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
          goto: async () => { },
          readSnapshot: async () => snaps[Math.min(idx++, snaps.length - 1)]!,
          boardBox: async () => ({ x: 0, y: 0, width: 800, height: 800 }),
          clickAt: async (x, y) => {
            clicks.push({ x, y });
          },
          clickPromotion: async () => { },
          clickRematch: async () => false,
        },
        close: async () => { },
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

  test('clicks promotion piece for promotion UCI move on white orientation', async () => {
    const clicks: Array<{ x: number; y: number }> = [];
    const promotions: string[] = [];
    const prePromo = ['b4', 'a5', 'b5', 'a4', 'b6', 'h5', 'bxc7', 'h4', 'cxd8=Q+'];
    const snaps = [
      makeSnap({ orientation: 'white', sanMoves: prePromo.slice(0, 8) }),
      makeSnap({ orientation: 'white', sanMoves: prePromo.slice(0, 8) }),
      makeSnap({ orientation: 'white', sanMoves: prePromo }),
    ];
    let idx = 0;

    const adapter = new ChessComAdapter({
      ackTosRisk: true,
      pollIntervalMs: 1,
      launcher: async () => ({
        page: {
          url: () => 'https://www.chess.com/game/live/789',
          goto: async () => { },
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
        close: async () => { },
      }),
    });

    await adapter.startMatch('blitz');
    const after = await adapter.submitMove('c7d8q');
    expect(promotions).toEqual(['q']);
    expect(clicks).toEqual([
      { x: 250, y: 150 }, // c7
      { x: 350, y: 50 }, // d8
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
          goto: async () => { },
          readSnapshot: async () => makeSnap(),
          boardBox: async () => null,
          clickAt: async () => { },
          clickPromotion: async () => { },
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

function makeOkContext(url = 'https://www.chess.com/game/live/123456') {
  return {
    page: {
      url: () => url,
      goto: async () => { },
      readSnapshot: async () => makeSnap({ url }),
      boardBox: async () => null,
      clickAt: async () => { },
      clickPromotion: async () => { },
      clickRematch: async () => false,
    },
    close: async () => { },
  };
}

describe('ChessComAdapter browser config & auto-install', () => {
  test('buildLaunchOptions preserves headless: false and applies executablePath or channel', () => {
    expect(buildLaunchOptions({})).toEqual({ headless: false });
    expect(
      buildLaunchOptions({
        browserExecutable: '  /opt/chrome/chrome  ',
      }),
    ).toEqual({ headless: false, executablePath: '/opt/chrome/chrome' });
    expect(
      buildLaunchOptions({
        browserChannel: ' chrome ',
      }),
    ).toEqual({ headless: false, channel: 'chrome' });
    expect(() =>
      buildLaunchOptions({
        browserExecutable: '/opt/chrome/chrome',
        browserChannel: 'chrome',
      }),
    ).toThrow('Cannot set both browserExecutable and browserChannel');
  });

  test('ChessComAdapter constructor rejects both browserExecutable and browserChannel', () => {
    expect(
      () =>
        new ChessComAdapter({
          ackTosRisk: true,
          browserExecutable: '/usr/bin/chromium',
          browserChannel: 'chrome',
        }),
    ).toThrow('Cannot set both browserExecutable and browserChannel');
  });

  test('isMissingBrowserError matches Playwright missing-browser messages and ignores others', () => {
    const winMsg =
      "browserType.launchPersistentContext: Executable doesn't exist at C:\\Users\\test\\ms-playwright\\chromium\\chrome.exe\n" +
      '╔═════════════════════════════════════════════════════════════════════════╗\n' +
      '║ Looks like Playwright was just installed or updated.                    ║\n' +
      '║ Please run the following command to download new browsers:              ║\n' +
      '║     bunx playwright install                                             ║';
    const linuxMsg =
      "browserType.launchPersistentContext: Executable doesn't exist at /root/.cache/ms-playwright/chromium-1234/chrome-linux/chrome";

    expect(isMissingBrowserError(new Error(winMsg))).toBe(true);
    expect(isMissingBrowserError(new Error(linuxMsg))).toBe(true);
    expect(
      isMissingBrowserError('LOOKS LIKE PLAYWRIGHT WAS JUST INSTALLED'),
    ).toBe(true);
    expect(
      isMissingBrowserError('Please run the following command to download new browsers:'),
    ).toBe(true);
    expect(isMissingBrowserError(new Error('Target page, context or browser has been closed'))).toBe(
      false,
    );
    expect(isMissingBrowserError(new Error('ECONNREFUSED'))).toBe(false);
  });

  test('throws actionable help message without calling installBrowser when autoInstallBrowser is false', async () => {
    let installCalls = 0;
    const missingErr = new Error(
      "browserType.launchPersistentContext: Executable doesn't exist at /missing/chrome\nLooks like Playwright was just installed or updated.\nPlease run the following command to download new browsers:",
    );
    const adapter = new ChessComAdapter({
      ackTosRisk: true,
      autoInstallBrowser: false,
      installBrowser: async () => {
        installCalls += 1;
      },
      launcher: async () => {
        throw missingErr;
      },
    });

    let caught: Error | undefined;
    try {
      await adapter.startMatch('blitz');
    } catch (err) {
      caught = err as Error;
    }

    expect(installCalls).toBe(0);
    expect(caught).toBeInstanceOf(Error);
    expect(caught?.message).toContain('CHESSCOM_BROWSER_EXECUTABLE');
    expect(caught?.message).toContain('CHESSCOM_BROWSER_CHANNEL=chrome|msedge');
    expect(caught?.message).toContain('CHESSCOM_AUTO_INSTALL_BROWSER=true');
    expect(caught?.message).toContain('bun run setup:browser');
  });

  test('calls installBrowser once and succeeds on retry when autoInstallBrowser is true', async () => {
    let installCalls = 0;
    let launchCalls = 0;
    const seenOpts: ChessComLaunchOptions[] = [];
    const adapter = new ChessComAdapter({
      ackTosRisk: true,
      autoInstallBrowser: true,
      installBrowser: async () => {
        installCalls += 1;
      },
      launcher: async (_dir, opts) => {
        launchCalls += 1;
        seenOpts.push(opts);
        if (launchCalls === 1) {
          throw new Error("Executable doesn't exist at /missing/chrome");
        }
        return makeOkContext();
      },
    });

    const state = await adapter.startMatch('blitz');
    expect(installCalls).toBe(1);
    expect(launchCalls).toBe(2);
    expect(seenOpts).toEqual([{ headless: false }, { headless: false }]);
    expect(state.gameId).toBe('123456');
    await adapter.close();
  });

  test('does not auto-install when retry still fails with missing browser', async () => {
    let installCalls = 0;
    let launchCalls = 0;
    const adapter = new ChessComAdapter({
      ackTosRisk: true,
      autoInstallBrowser: true,
      installBrowser: async () => {
        installCalls += 1;
      },
      launcher: async () => {
        launchCalls += 1;
        throw new Error("Executable doesn't exist at /still/missing/chrome");
      },
    });

    await expect(adapter.startMatch('blitz')).rejects.toThrow('bun run setup:browser');
    expect(installCalls).toBe(1);
    expect(launchCalls).toBe(2);
  });

  test('does not call installBrowser when explicit browserExecutable or browserChannel is set', async () => {
    let installCalls = 0;
    const seenExecOpts: ChessComLaunchOptions[] = [];
    const execAdapter = new ChessComAdapter({
      ackTosRisk: true,
      browserExecutable: '/custom/missing/chrome',
      autoInstallBrowser: true,
      installBrowser: async () => {
        installCalls += 1;
      },
      launcher: async (_dir, opts) => {
        seenExecOpts.push(opts);
        throw new Error("Executable doesn't exist at /custom/missing/chrome");
      },
    });

    await expect(execAdapter.startMatch('blitz')).rejects.toThrow('CHESSCOM_BROWSER_EXECUTABLE');
    expect(installCalls).toBe(0);
    expect(seenExecOpts).toEqual([{ headless: false, executablePath: '/custom/missing/chrome' }]);

    const seenChannelOpts: ChessComLaunchOptions[] = [];
    const channelAdapter = new ChessComAdapter({
      ackTosRisk: true,
      browserChannel: 'msedge',
      autoInstallBrowser: true,
      installBrowser: async () => {
        installCalls += 1;
      },
      launcher: async (_dir, opts) => {
        seenChannelOpts.push(opts);
        throw new Error("Executable doesn't exist for channel msedge");
      },
    });

    await expect(channelAdapter.startMatch('blitz')).rejects.toThrow(
      'CHESSCOM_BROWSER_CHANNEL=chrome|msedge',
    );
    expect(installCalls).toBe(0);
    expect(seenChannelOpts).toEqual([{ headless: false, channel: 'msedge' }]);
  });

  test('rethrows non-missing-browser error untouched without calling installBrowser', async () => {
    let installCalls = 0;
    const otherErr = new Error('EACCES: profile directory locked');
    const adapter = new ChessComAdapter({
      ackTosRisk: true,
      autoInstallBrowser: true,
      installBrowser: async () => {
        installCalls += 1;
      },
      launcher: async () => {
        throw otherErr;
      },
    });

    await expect(adapter.startMatch('blitz')).rejects.toBe(otherErr);
    expect(installCalls).toBe(0);
  });

  test('cancels cleanly with AbortError when aborted before or during installBrowser and skips retry launch', async () => {
    // Aborted before installBrowser is invoked (during initial failing launch)
    const acBefore = new AbortController();
    let installBeforeCalls = 0;
    let launchBeforeCalls = 0;
    const beforeAdapter = new ChessComAdapter({
      ackTosRisk: true,
      autoInstallBrowser: true,
      installBrowser: async () => {
        installBeforeCalls += 1;
      },
      launcher: async () => {
        launchBeforeCalls += 1;
        acBefore.abort();
        throw new Error("Executable doesn't exist at /missing/chrome");
      },
    });

    let beforeErr: unknown;
    try {
      await beforeAdapter.startMatch('blitz', acBefore.signal);
    } catch (err) {
      beforeErr = err;
    }
    expect(beforeErr).toBeInstanceOf(Error);
    expect((beforeErr as Error).name).toBe('AbortError');
    expect(installBeforeCalls).toBe(0);
    expect(launchBeforeCalls).toBe(1);

    // Aborted during installBrowser execution
    const acDuring = new AbortController();
    let installDuringCalls = 0;
    let launchDuringCalls = 0;
    const duringAdapter = new ChessComAdapter({
      ackTosRisk: true,
      autoInstallBrowser: true,
      installBrowser: async (sig) => {
        installDuringCalls += 1;
        expect(sig).toBe(acDuring.signal);
        acDuring.abort();
      },
      launcher: async () => {
        launchDuringCalls += 1;
        throw new Error("Executable doesn't exist at /missing/chrome");
      },
    });

    let duringErr: unknown;
    try {
      await duringAdapter.startMatch('blitz', acDuring.signal);
    } catch (err) {
      duringErr = err;
    }
    expect(duringErr).toBeInstanceOf(Error);
    expect((duringErr as Error).name).toBe('AbortError');
    expect(installDuringCalls).toBe(1);
    expect(launchDuringCalls).toBe(1);
  });
});

describe('ChessComAdapter system browser fallback', () => {
  test('isMissingChannelError recognizes missing channel distributions and ignores fatal errors', () => {
    expect(FALLBACK_BROWSER_CHANNELS).toEqual(['chrome', 'msedge']);
    expect(isMissingChannelError(new Error("Executable doesn't exist at /missing/chrome"))).toBe(
      true,
    );
    expect(
      isMissingChannelError(
        new Error(
          "browserType.launchPersistentContext: Chromium distribution 'chrome' is not found at C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        ),
      ),
    ).toBe(true);
    expect(isMissingChannelError(new Error("Channel 'msedge' is not installed"))).toBe(true);
    expect(isMissingChannelError(new Error('Cannot find Google Chrome executable'))).toBe(true);
    expect(isMissingChannelError(new Error('ENOENT: no such file or directory'))).toBe(true);
    expect(isMissingChannelError(new Error('EACCES: profile directory locked'))).toBe(false);
    expect(
      isMissingChannelError(new Error('Target page, context or browser has been closed')),
    ).toBe(false);
  });

  test('falls back to system chrome when bundled Chromium is missing', async () => {
    const seenOpts: ChessComLaunchOptions[] = [];
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    };

    try {
      const adapter = new ChessComAdapter({
        ackTosRisk: true,
        launcher: async (_dir, opts) => {
          seenOpts.push(opts);
          if (!opts.channel) {
            throw new Error("Executable doesn't exist at /missing/chromium");
          }
          return makeOkContext();
        },
      });

      const state = await adapter.startMatch('blitz');
      expect(state.gameId).toBe('123456');
      expect(seenOpts).toEqual([{ headless: false }, { headless: false, channel: 'chrome' }]);
      expect(logs).toContain(
        '[chess] bundled Playwright Chromium missing; using system chrome browser',
      );
      await adapter.close();
    } finally {
      console.log = origLog;
    }
  });

  test('tries chrome then falls back to msedge when bundled Chromium and chrome are missing', async () => {
    const seenOpts: ChessComLaunchOptions[] = [];
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    };

    try {
      const adapter = new ChessComAdapter({
        ackTosRisk: true,
        launcher: async (_dir, opts) => {
          seenOpts.push(opts);
          if (!opts.channel) {
            throw new Error("Executable doesn't exist at /missing/chromium");
          }
          if (opts.channel === 'chrome') {
            throw new Error(
              "browserType.launchPersistentContext: Chromium distribution 'chrome' is not found at /opt/google/chrome/chrome",
            );
          }
          return makeOkContext();
        },
      });

      const state = await adapter.startMatch('blitz');
      expect(state.gameId).toBe('123456');
      expect(seenOpts).toEqual([
        { headless: false },
        { headless: false, channel: 'chrome' },
        { headless: false, channel: 'msedge' },
      ]);
      expect(logs).toContain(
        '[chess] bundled Playwright Chromium missing; using system msedge browser',
      );
      await adapter.close();
    } finally {
      console.log = origLog;
    }
  });

  test('throws actionable missingBrowserHelpMessage when bundled, chrome, and msedge are all missing', async () => {
    const seenOpts: ChessComLaunchOptions[] = [];
    const adapter = new ChessComAdapter({
      ackTosRisk: true,
      launcher: async (_dir, opts) => {
        seenOpts.push(opts);
        if (!opts.channel) {
          throw new Error("Executable doesn't exist at /missing/chromium");
        }
        if (opts.channel === 'chrome') {
          throw new Error("Chromium distribution 'chrome' is not found at /missing/chrome");
        }
        throw new Error("Channel 'msedge' is not installed");
      },
    });

    let caught: Error | undefined;
    try {
      await adapter.startMatch('blitz');
    } catch (err) {
      caught = err as Error;
    }

    expect(seenOpts).toEqual([
      { headless: false },
      { headless: false, channel: 'chrome' },
      { headless: false, channel: 'msedge' },
    ]);
    expect(caught).toBeInstanceOf(Error);
    expect(caught?.message).toContain("Executable doesn't exist at /missing/chromium");
    expect(caught?.message).toContain('bun run setup:browser');
    expect(caught?.message).toContain('CHESSCOM_AUTO_INSTALL_BROWSER=true');
    expect(caught?.message).toContain('CHESSCOM_BROWSER_CHANNEL=chrome|msedge');
    expect(caught?.message).toContain('CHESSCOM_BROWSER_EXECUTABLE');
  });

  test('does not fall back when browserExecutable or browserChannel is explicitly set', async () => {
    const seenExecOpts: ChessComLaunchOptions[] = [];
    const execAdapter = new ChessComAdapter({
      ackTosRisk: true,
      browserExecutable: '/custom/missing/chrome',
      launcher: async (_dir, opts) => {
        seenExecOpts.push(opts);
        throw new Error("Executable doesn't exist at /custom/missing/chrome");
      },
    });

    await expect(execAdapter.startMatch('blitz')).rejects.toThrow('CHESSCOM_BROWSER_EXECUTABLE');
    expect(seenExecOpts).toEqual([{ headless: false, executablePath: '/custom/missing/chrome' }]);

    const seenChannelOpts: ChessComLaunchOptions[] = [];
    const channelAdapter = new ChessComAdapter({
      ackTosRisk: true,
      browserChannel: 'chrome-beta',
      launcher: async (_dir, opts) => {
        seenChannelOpts.push(opts);
        throw new Error("Executable doesn't exist for channel chrome-beta");
      },
    });

    await expect(channelAdapter.startMatch('blitz')).rejects.toThrow(
      'CHESSCOM_BROWSER_CHANNEL=chrome|msedge',
    );
    expect(seenChannelOpts).toEqual([{ headless: false, channel: 'chrome-beta' }]);
  });

  test('autoInstallBrowser: true takes precedence over system-browser fallback', async () => {
    let installCalls = 0;
    const seenOpts: ChessComLaunchOptions[] = [];
    const adapter = new ChessComAdapter({
      ackTosRisk: true,
      autoInstallBrowser: true,
      installBrowser: async () => {
        installCalls += 1;
      },
      launcher: async (_dir, opts) => {
        seenOpts.push(opts);
        throw new Error("Executable doesn't exist at /missing/chromium");
      },
    });

    await expect(adapter.startMatch('blitz')).rejects.toThrow('bun run setup:browser');
    expect(installCalls).toBe(1);
    expect(seenOpts).toEqual([{ headless: false }, { headless: false }]);
  });

  test('rethrows unrelated error during fallback immediately without trying next channel', async () => {
    const seenOpts: ChessComLaunchOptions[] = [];
    const fatalErr = new Error('EACCES: profile directory locked');
    const adapter = new ChessComAdapter({
      ackTosRisk: true,
      launcher: async (_dir, opts) => {
        seenOpts.push(opts);
        if (!opts.channel) {
          throw new Error("Executable doesn't exist at /missing/chromium");
        }
        throw fatalErr;
      },
    });

    await expect(adapter.startMatch('blitz')).rejects.toBe(fatalErr);
    expect(seenOpts).toEqual([{ headless: false }, { headless: false, channel: 'chrome' }]);
  });

  test('aborts fallback cleanly with AbortError when signal is aborted', async () => {
    const acBefore = new AbortController();
    const seenBeforeOpts: ChessComLaunchOptions[] = [];
    const beforeAdapter = new ChessComAdapter({
      ackTosRisk: true,
      launcher: async (_dir, opts) => {
        seenBeforeOpts.push(opts);
        acBefore.abort();
        throw new Error("Executable doesn't exist at /missing/chromium");
      },
    });

    let beforeErr: unknown;
    try {
      await beforeAdapter.startMatch('blitz', acBefore.signal);
    } catch (err) {
      beforeErr = err;
    }
    expect(beforeErr).toBeInstanceOf(Error);
    expect((beforeErr as Error).name).toBe('AbortError');
    expect(seenBeforeOpts).toEqual([{ headless: false }]);

    const acDuring = new AbortController();
    const seenDuringOpts: ChessComLaunchOptions[] = [];
    const duringAdapter = new ChessComAdapter({
      ackTosRisk: true,
      launcher: async (_dir, opts) => {
        seenDuringOpts.push(opts);
        if (!opts.channel) {
          throw new Error("Executable doesn't exist at /missing/chromium");
        }
        acDuring.abort();
        throw new Error("Chromium distribution 'chrome' is not found");
      },
    });

    let duringErr: unknown;
    try {
      await duringAdapter.startMatch('blitz', acDuring.signal);
    } catch (err) {
      duringErr = err;
    }
    expect(duringErr).toBeInstanceOf(Error);
    expect((duringErr as Error).name).toBe('AbortError');
    expect(seenDuringOpts).toEqual([
      { headless: false },
      { headless: false, channel: 'chrome' },
    ]);
  });
});

function makeMockBrowserContext(
  opts: {
    pagesCount?: number;
    onGoto?: (url: string) => void;
    onClose?: () => void;
  } = {},
) {
  const closeListeners: Array<() => void> = [];
  let closed = false;
  const page = {
    goto: async (url: string) => {
      opts.onGoto?.(url);
      return null;
    },
  };
  const ctx = {
    pages: () => (opts.pagesCount === 0 ? [] : [page]),
    newPage: async () => page,
    once: (event: string, cb: () => void) => {
      if (event === 'close') {
        closeListeners.push(cb);
      }
      return ctx;
    },
    close: async () => {
      closed = true;
      opts.onClose?.();
    },
  };
  return {
    context: ctx as unknown as BrowserContext,
    emitClose: () => {
      for (const cb of closeListeners.splice(0)) {
        cb();
      }
    },
    isClosed: () => closed,
  };
}

describe('launchPersistentChessComContext & login:chesscom helper', () => {
  test('launchPersistentChessComContext reuses headless: false and chrome -> msedge fallback', async () => {
    const seenOpts: ChessComLaunchOptions[] = [];
    const mock = makeMockBrowserContext();
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    };

    try {
      const ctx = await launchPersistentChessComContext({
        userDataDir: '.chesscom-profile',
        launch: async (_dir, opts) => {
          seenOpts.push(opts);
          if (!opts.channel) {
            throw new Error("Executable doesn't exist at /missing/chromium");
          }
          if (opts.channel === 'chrome') {
            throw new Error("Chromium distribution 'chrome' is not found");
          }
          return mock.context;
        },
      });
      expect(ctx).toBe(mock.context);
      expect(seenOpts).toEqual([
        { headless: false },
        { headless: false, channel: 'chrome' },
        { headless: false, channel: 'msedge' },
      ]);
      expect(logs).toContain(
        '[chess] bundled Playwright Chromium missing; using system msedge browser',
      );
    } finally {
      console.log = origLog;
    }
  });

  test('launchPersistentChessComContext supports autoInstallBrowser and AbortSignal', async () => {
    const ac = new AbortController();
    let installCalls = 0;
    let launchCalls = 0;

    let caught: unknown;
    try {
      await launchPersistentChessComContext({
        userDataDir: '.chesscom-profile',
        autoInstallBrowser: true,
        signal: ac.signal,
        installBrowser: async (sig) => {
          installCalls += 1;
          expect(sig).toBe(ac.signal);
          ac.abort();
        },
        launch: async () => {
          launchCalls += 1;
          throw new Error("Executable doesn't exist at /missing/chromium");
        },
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe('AbortError');
    expect(installCalls).toBe(1);
    expect(launchCalls).toBe(1);
  });

  test('runChessComLogin opens /play/online without CHESSCOM_ACK_TOS_RISK and waits for close', async () => {
    const visited: string[] = [];
    const logs: string[] = [];
    const seenLaunchOpts: PersistentChessComContextOptions[] = [];
    const mock = makeMockBrowserContext({
      pagesCount: 0,
      onGoto: (url) => visited.push(url),
    });

    const promise = runChessComLogin({
      env: {
        CHESSCOM_USER_DATA_DIR: '  .custom-profile  ',
        CHESSCOM_BASE_URL: 'https://chess.example.test/',
        CHESSCOM_BROWSER_CHANNEL: 'chrome',
        CHESSCOM_AUTO_INSTALL_BROWSER: 'true',
      },
      launchContext: async (opts) => {
        seenLaunchOpts.push(opts);
        return mock.context;
      },
      log: (msg) => logs.push(msg),
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(seenLaunchOpts.length).toBe(1);
    expect(seenLaunchOpts[0]?.userDataDir).toBe('.custom-profile');
    expect(seenLaunchOpts[0]?.browserExecutable).toBe('');
    expect(seenLaunchOpts[0]?.browserChannel).toBe('chrome');
    expect(seenLaunchOpts[0]?.autoInstallBrowser).toBe(true);
    expect(visited).toEqual(['https://chess.example.test/play/online']);
    expect(logs).toEqual([
      '[chess] Browser opened using profile: .custom-profile',
      '[chess] Complete Chess.com login / any manual verification inside the browser window.',
      '[chess] Close the browser window (or press Ctrl+C) when finished, then start the plugin.',
    ]);

    mock.emitClose();
    await promise;
    expect(mock.isClosed()).toBe(false);
  });

  test('runChessComLogin closes browser cleanly when aborted via signal', async () => {
    const ac = new AbortController();
    const mock = makeMockBrowserContext();

    const promise = runChessComLogin({
      env: {},
      signal: ac.signal,
      launchContext: async () => mock.context,
      log: () => { },
    });

    await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    await promise;
    expect(mock.isClosed()).toBe(true);
  });
});


describe('mapGameOver', () => {
  test('maps result text', () => {
    expect(mapGameOver('White won by checkmate')).toEqual({ status: 'checkmate', winner: 'white' });
    expect(mapGameOver('Black won by resignation')).toEqual({ status: 'resign', winner: 'black' });
    expect(mapGameOver('White won on time')).toEqual({ status: 'timeout', winner: 'white' });
    expect(mapGameOver('Draw by repetition').status).toBe('draw');
    expect(mapGameOver('Game aborted').status).toBe('aborted');
    expect(mapGameOver('???').status).toBe('aborted');
  });
});

test('no Math.random in adapter click path', async () => {
  const src = await Bun.file(new URL('../src/adapters/chesscom.ts', import.meta.url)).text();
  expect(src.includes('Math.' + 'random')).toBe(false);
});


describe('ChessComAdapter lifecycle guards', () => {
  const mk = (snaps: ChessComSnapshot[], extra: Record<string, unknown> = {}, clicks: number[] = []) => {
    let i = 0;
    return new ChessComAdapter({
      ackTosRisk: true,
      pollIntervalMs: 1,
      confirmAttempts: 2,
      launcher: async () => ({
        page: {
          url: () => 'https://www.chess.com/game/live/1',
          goto: async () => {},
          readSnapshot: async () => snaps[Math.min(i++, snaps.length - 1)]!,
          boardBox: async () => ({ x: 0, y: 0, width: 800, height: 800 }),
          clickAt: async () => {
            clicks.push(1);
          },
          clickPromotion: async () => {},
          clickRematch: async () => false,
          ...extra,
        } as never,
        close: async () => {},
      }),
    });
  };

  test('rejects move when not our turn', async () => {
    const a = mk([makeSnap({ orientation: 'black' })]);
    await a.startMatch('blitz');
    await expect(a.submitMove('e2e4')).rejects.toThrow('Not our turn');
    await a.close();
  });

  test('reports move-not-applied and retries once after Escape', async () => {
    let esc = 0;
    const clicks: number[] = [];
    const a = mk([makeSnap()], { pressEscape: async () => void esc++ }, clicks);
    await a.startMatch('blitz');
    await expect(a.submitMove('e2e4')).rejects.toThrow('move not applied');
    expect(esc).toBe(1);
    expect(clicks.length).toBe(4);
    await a.close();
  });

  test('rematch returns null when declined or absent; second adapter on same profile fails', async () => {
    const a = mk([makeSnap({ status: 'checkmate' })]);
    await a.startMatch('blitz');
    expect(await a.rematch()).toBeNull();
    await expect(mk([makeSnap()]).startMatch('blitz')).rejects.toThrow('already in use');
    await a.close();
  });

  test('missing time-control selector throws unsupported', async () => {
    const a = mk([makeSnap()], { selectTimeControl: async () => false });
    await expect(a.startMatch('rapid')).rejects.toThrow(ChessComUnsupportedError);
    await a.close();
  });

  test('selector failure dumps diagnostics and names dir in error', async () => {
    let dumped = '';
    const a = mk([makeSnap()], {
      selectTimeControl: async () => false,
      dumpDiagnostics: async (d: string) => { dumped = d; },
    });
    await expect(a.startMatch('blitz')).rejects.toThrow('.chesscom-debug');
    expect(dumped).toContain('.chesscom-debug');
    await a.close();
  });
});

test('submitMove waits boundedly for board then throws ChessComBoardError', async () => {
  let calls = 0;
  const a = new ChessComAdapter({
    ackTosRisk: true, pollIntervalMs: 1, confirmAttempts: 3,
    launcher: async () => ({
      page: {
        url: () => 'https://www.chess.com/game/live/1', goto: async () => {},
        readSnapshot: async () => makeSnap(),
        boardBox: async () => { calls++; return null; },
        clickAt: async () => {}, clickPromotion: async () => {}, clickRematch: async () => false,
      } as never,
      close: async () => {},
    }),
  });
  await a.startMatch('blitz');
  await expect(a.submitMove('e2e4')).rejects.toThrow('board not found');
  expect(calls).toBe(3);
  await a.close();
});

describe('ChessComAdapter matchmaking live-game wait', () => {
  test('startMatch waits until isGameLive() flips true before returning', async () => {
    let liveChecks = 0;
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    };
    try {
      const adapter = new ChessComAdapter({
        ackTosRisk: true,
        pollIntervalMs: 1,
        startTimeoutMs: 200,
        launcher: async () => ({
          page: {
            url: () => 'https://www.chess.com/game/live/42',
            goto: async () => {},
            readSnapshot: async () => makeSnap({ url: 'https://www.chess.com/game/live/42', orientation: 'white' }),
            boardBox: async () => ({ x: 0, y: 0, width: 800, height: 800 }),
            clickAt: async () => {},
            clickPromotion: async () => {},
            clickRematch: async () => false,
            selectTimeControl: async () => true,
            isGameLive: async () => ++liveChecks >= 3,
          },
          close: async () => {},
        }),
      });

      const state = await adapter.startMatch('blitz');
      expect(liveChecks).toBe(3);
      expect(state.status).toBe('ongoing');
      expect(state.turn).toBe('white');
      expect(logs).toContain('[chess] matchmaking...');
      await adapter.close();
    } finally {
      console.log = origLog;
    }
  });

  test('startMatch throws ChessComGameStartTimeoutError on timeout, dumps diagnostics, and releases profile lock', async () => {
    let closed = false;
    let dumped = '';
    const launcher: ChessComLauncher = async () => ({
      page: {
        url: () => 'https://www.chess.com/play/online',
        goto: async () => {},
        readSnapshot: async () => makeSnap({ url: 'https://www.chess.com/play/online' }),
        boardBox: async () => null,
        clickAt: async () => {},
        clickPromotion: async () => {},
        clickRematch: async () => false,
        isGameLive: async () => false,
        dumpDiagnostics: async (dir: string) => {
          dumped = dir;
        },
      },
      close: async () => {
        closed = true;
      },
    });

    const adapter = new ChessComAdapter({
      ackTosRisk: true,
      userDataDir: '.timeout-profile',
      pollIntervalMs: 5,
      startTimeoutMs: 15,
      launcher,
    });
    let caught: unknown;
    try {
      await adapter.startMatch('blitz');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ChessComGameStartTimeoutError);
    expect((caught as Error).message).toContain('https://www.chess.com/play/online');
    expect((caught as Error).message).toContain('.chesscom-debug');
    expect(dumped).toContain('.chesscom-debug');
    expect(closed).toBe(true);

    // Profile lock must be released so a second adapter can start on the same profile.
    const second = new ChessComAdapter({
      ackTosRisk: true,
      userDataDir: '.timeout-profile',
      launcher: async () => makeOkContext(),
    });
    const state = await second.startMatch('blitz');
    expect(state.gameId).toBe('123456');
    await second.close();
  });

  test('LIVE_GAME_URL_RE matches live game URLs and rejects lobby', () => {
    expect(LIVE_GAME_URL_RE.test('https://www.chess.com/game/live/123456789')).toBe(true);
    expect(LIVE_GAME_URL_RE.test('https://www.chess.com/game/123456789')).toBe(true);
    expect(LIVE_GAME_URL_RE.test('https://www.chess.com/play/online')).toBe(false);
    expect(new ChessComGameStartTimeoutError(5000).message).toBe(
      'Chess.com game did not start within 5000ms (matchmaking timeout)',
    );
  });

  test('isGameLive() === false prevents getState() from reporting turn === myColor', async () => {
    let live = true;
    const adapter = new ChessComAdapter({
      ackTosRisk: true,
      pollIntervalMs: 1,
      launcher: async () => ({
        page: {
          url: () => 'https://www.chess.com/game/live/77',
          goto: async () => {},
          readSnapshot: async () => makeSnap({ url: 'https://www.chess.com/game/live/77', orientation: 'white' }),
          boardBox: async () => null,
          clickAt: async () => {},
          clickPromotion: async () => {},
          clickRematch: async () => false,
          isGameLive: async () => live,
        },
        close: async () => {},
      }),
    });

    const initial = await adapter.startMatch('blitz');
    expect(initial.turn).toBe('white');

    live = false;
    const pregame = await adapter.getState();
    expect(pregame.status).toBe('ongoing');
    expect(pregame.myColor).toBe('white');
    expect(pregame.turn).toBe('black');
    await adapter.close();
  });

  test('rematch waits for isGameLive() when present', async () => {
    let liveChecks = 0;
    let rematched = false;
    const adapter = new ChessComAdapter({
      ackTosRisk: true,
      pollIntervalMs: 1,
      startTimeoutMs: 200,
      launcher: async () => ({
        page: {
          url: () => 'https://www.chess.com/game/live/88',
          goto: async () => {},
          readSnapshot: async () =>
            makeSnap({
              url: 'https://www.chess.com/game/live/88',
              orientation: 'white',
              status: rematched ? 'ongoing' : 'checkmate',
            }),
          boardBox: async () => null,
          clickAt: async () => {},
          clickPromotion: async () => {},
          clickRematch: async () => {
            rematched = true;
            return true;
          },
          isGameLive: async () => {
            if (!rematched) return true;
            return ++liveChecks >= 3;
          },
        },
        close: async () => {},
      }),
    });

    await adapter.startMatch('blitz');
    const next = await adapter.rematch();
    expect(next).not.toBeNull();
    expect(liveChecks).toBe(3);
    expect(next?.status).toBe('ongoing');
    expect(next?.moves).toEqual([]);
    await adapter.close();
  });
});

describe('ChessComAdapter manualStart', () => {
  test('skips selectTimeControl, awaits waitForManualReady, and returns state when live and ungated', async () => {
    let gotoUrl = '';
    let selectCalls = 0;
    let readyCalls = 0;
    let liveChecks = 0;
    const adapter = new ChessComAdapter({
      ackTosRisk: true,
      manualStart: true,
      waitForManualReady: async () => {
        readyCalls += 1;
      },
      launcher: async () => ({
        page: {
          url: () => 'https://www.chess.com/game/live/101',
          goto: async (url) => {
            gotoUrl = url;
          },
          readSnapshot: async () => makeSnap({ url: 'https://www.chess.com/game/live/101' }),
          boardBox: async () => null,
          clickAt: async () => {},
          clickPromotion: async () => {},
          clickRematch: async () => false,
          selectTimeControl: async () => {
            selectCalls += 1;
            return true;
          },
          isGameLive: async () => {
            liveChecks += 1;
            return true;
          },
        },
        close: async () => {},
      }),
    });

    const state = await adapter.startMatch('blitz');
    expect(gotoUrl).toBe('https://www.chess.com/play/online');
    expect(selectCalls).toBe(0);
    expect(readyCalls).toBe(1);
    expect(liveChecks).toBe(1);
    expect(state.gameId).toBe('101');
    expect(state.status).toBe('ongoing');
    await adapter.close();
  });


  test('throws ChessComGameStartTimeoutError and releases profile lock when not live after manual ready signal', async () => {
    let closed = false;
    const launcher: ChessComLauncher = async () => ({
      page: {
        url: () => 'https://www.chess.com/play/online',
        goto: async () => {},
        readSnapshot: async () => makeSnap({ url: 'https://www.chess.com/play/online' }),
        boardBox: async () => null,
        clickAt: async () => {},
        clickPromotion: async () => {},
        clickRematch: async () => false,
        isGameLive: async () => false,
      },
      close: async () => {
        closed = true;
      },
    });

    const adapter1 = new ChessComAdapter({
      ackTosRisk: true,
      userDataDir: 'manual-start-lock-test',
      manualStart: true,
      waitForManualReady: async () => {},
      launcher,
    });
    await expect(adapter1.startMatch('blitz')).rejects.toBeInstanceOf(ChessComGameStartTimeoutError);
    expect(closed).toBe(true);

    // Profile lock must be released so a second adapter can acquire the same userDataDir.
    const adapter2 = new ChessComAdapter({
      ackTosRisk: true,
      userDataDir: 'manual-start-lock-test',
      manualStart: true,
      waitForManualReady: async () => {},
      launcher: async () => ({
        page: {
          url: () => 'https://www.chess.com/game/live/202',
          goto: async () => {},
          readSnapshot: async () => makeSnap({ url: 'https://www.chess.com/game/live/202' }),
          boardBox: async () => null,
          clickAt: async () => {},
          clickPromotion: async () => {},
          clickRematch: async () => false,
          isGameLive: async () => true,
        },
        close: async () => {},
      }),
    });
    const state = await adapter2.startMatch('blitz');
    expect(state.gameId).toBe('202');
    await adapter2.close();
  });
});

describe('Chess.com locale-agnostic selectors', () => {
  test('SELECTORS.timeControlDropdown and startGameButton use stable locale-agnostic selectors without hashed suffixes', () => {
    expect(SELECTORS.timeControlDropdown).toBe(
      'button.cc-dropdown-button-component.cc-dropdown-button-full',
    );
    expect(SELECTORS.startGameButton).toBe(
      'button[data-variant="primary"][data-full-width="true"]',
    );
    expect(SELECTORS.guestButton).toBe('#guest-button, a.authentication-intro-guest');
    expect(SELECTORS.timeControlDropdown).not.toMatch(/_[0-9a-f]{6,}/i);
    expect(SELECTORS.startGameButton).not.toMatch(/_[0-9a-f]{6,}/i);
  });
});

describe('ChessComAdapter transient navigation retry & guest modal', () => {
  test('isTransientNavigationError matches navigation context errors and ignores unrelated errors', () => {
    expect(
      isTransientNavigationError(
        new Error('page.evaluate: Execution context was destroyed, most likely because of a navigation.'),
      ),
    ).toBe(true);
    expect(
      isTransientNavigationError('Protocol error: Cannot find context with specified id'),
    ).toBe(true);
    expect(isTransientNavigationError(new Error('Target page, context or browser has been closed'))).toBe(false);
    expect(isTransientNavigationError(new Error('ECONNREFUSED'))).toBe(false);
  });

  test('matchmaking retries transient navigation errors and succeeds on next poll tick', async () => {
    let snapCalls = 0;
    let liveCalls = 0;
    const adapter = new ChessComAdapter({
      ackTosRisk: true,
      pollIntervalMs: 1,
      startTimeoutMs: 200,
      launcher: async () => ({
        page: {
          url: () => 'https://www.chess.com/game/live/9001',
          goto: async () => {},
          readSnapshot: async () => {
            snapCalls += 1;
            if (snapCalls === 2) {
              throw new Error('Execution context was destroyed, most likely because of a navigation');
            }
            return makeSnap({ url: 'https://www.chess.com/game/live/9001' });
          },
          boardBox: async () => null,
          clickAt: async () => {},
          clickPromotion: async () => {},
          clickRematch: async () => false,
          isGameLive: async () => {
            liveCalls += 1;
            if (liveCalls === 1) {
              throw new Error('Cannot find context with specified id');
            }
            return true;
          },
        },
        close: async () => {},
      }),
    });

    const state = await adapter.startMatch('blitz');
    expect(state.gameId).toBe('9001');
    expect(snapCalls).toBe(4);
    expect(liveCalls).toBe(2);
    await adapter.close();
  });

  test('matchmaking rethrows non-navigation errors immediately without retrying', async () => {
    let snapCalls = 0;
    const fatalErr = new Error('Target page, context or browser has been closed');
    const adapter = new ChessComAdapter({
      ackTosRisk: true,
      pollIntervalMs: 1,
      startTimeoutMs: 200,
      launcher: async () => ({
        page: {
          url: () => 'https://www.chess.com/play/online',
          goto: async () => {},
          readSnapshot: async () => {
            snapCalls += 1;
            if (snapCalls === 2) {
              throw fatalErr;
            }
            return makeSnap({ url: 'https://www.chess.com/play/online' });
          },
          boardBox: async () => null,
          clickAt: async () => {},
          clickPromotion: async () => {},
          clickRematch: async () => false,
          isGameLive: async () => false,
        },
        close: async () => {},
      }),
    });

    await expect(adapter.startMatch('blitz')).rejects.toBe(fatalErr);
    expect(snapCalls).toBe(2);
  });

  test('clickPlayAsGuest is called once before/during matchmaking and stops after returning true', async () => {
    let guestCalls = 0;
    let liveCalls = 0;
    const adapter = new ChessComAdapter({
      ackTosRisk: true,
      pollIntervalMs: 1,
      startTimeoutMs: 200,
      launcher: async () => ({
        page: {
          url: () => 'https://www.chess.com/game/live/555',
          goto: async () => {},
          readSnapshot: async () => makeSnap({ url: 'https://www.chess.com/game/live/555' }),
          boardBox: async () => null,
          clickAt: async () => {},
          clickPromotion: async () => {},
          clickRematch: async () => false,
          clickPlayAsGuest: async () => {
            guestCalls += 1;
            return guestCalls >= 2;
          },
          isGameLive: async () => {
            liveCalls += 1;
            return liveCalls >= 3;
          },
        },
        close: async () => {},
      }),
    });

    const state = await adapter.startMatch('blitz');
    expect(state.gameId).toBe('555');
    expect(guestCalls).toBe(2);
    expect(liveCalls).toBe(3);
    await adapter.close();
  });
});

function startPosPieceClasses(): string[] {
  return [
    'piece br square-18', 'piece bn square-28', 'piece bb square-38', 'piece bq square-48',
    'piece bk square-58', 'piece bb square-68', 'piece bn square-78', 'piece br square-88',
    'piece bp square-17', 'piece bp square-27', 'piece bp square-37', 'piece bp square-47',
    'piece bp square-57', 'piece bp square-67', 'piece bp square-77', 'piece bp square-87',
    'piece wp square-12', 'piece wp square-22', 'piece wp square-32', 'piece wp square-42',
    'piece wp square-52', 'piece wp square-62', 'piece wp square-72', 'piece wp square-82',
    'piece wr square-11', 'piece wn square-21', 'piece wb square-31', 'piece wq square-41',
    'piece wk square-51', 'piece wb square-61', 'piece wn square-71', 'piece wr square-81',
  ];
}

describe('Chess.com DOM board placement sync & transient parse survival', () => {
  test('buildBoardPlacementFromPieces maps initial position, 1. e4 Nc6 2. Ne2, and is orientation-independent', () => {
    expect(buildBoardPlacementFromPieces(startPosPieceClasses())).toBe(
      'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR',
    );

    // 1. e4 (52->54), 1... Nc6 (28->36), 2. Ne2 (71->52) — class order shuffled as on flipped/live DOM
    const after1e4Nc62Ne2 = startPosPieceClasses().map((cls) => {
      if (cls === 'piece wp square-52') return 'piece square-54 wp';
      if (cls === 'piece bn square-28') return 'piece square-36 bn';
      if (cls === 'piece wn square-71') return 'piece wn square-52';
      return cls;
    });
    expect(buildBoardPlacementFromPieces(after1e4Nc62Ne2)).toBe(
      'r1bqkbnr/pppppppp/2n5/8/4P3/8/PPPPNPPP/RNBQKB1R',
    );

    // Empty or incomplete board without both kings returns undefined
    expect(buildBoardPlacementFromPieces([])).toBeUndefined();
    expect(buildBoardPlacementFromPieces(['piece wk square-51'])).toBeUndefined();
  });

  test('ChessComAdapter resolves real Nc6 and Ne2 from boardPlacement when sanMoves strips figurines without crashing or closing browser', async () => {
    const startPlacement = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
    const afterE4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR';
    const afterNc6 = 'r1bqkbnr/pppppppp/2n5/8/4P3/8/PPPP1PPP/RNBQKBNR';
    const afterNe2 = 'r1bqkbnr/pppppppp/2n5/8/4P3/8/PPPPNPPP/RNBQKB1R';

    const snaps: ChessComSnapshot[] = [
      // startMatch -> initial board
      makeSnap({ orientation: 'black', sanMoves: [], boardPlacement: startPlacement }),
      // waitForUpdate -> white plays 1. e4
      makeSnap({ orientation: 'black', sanMoves: ['e4'], boardPlacement: afterE4 }),
      // submitMove pre-click snapshot
      makeSnap({ orientation: 'black', sanMoves: ['e4'], boardPlacement: afterE4 }),
      // submitMove confirm -> Chess.com stripped N from Nc6 so sanMoves says ['e4', 'c6'], board has Nc6!
      makeSnap({ orientation: 'black', sanMoves: ['e4', 'c6'], boardPlacement: afterNc6 }),
      // waitForUpdate -> white plays 2. Ne2, Chess.com stripped N so sanMoves says ['e4', 'c6', 'e2']!
      makeSnap({ orientation: 'black', sanMoves: ['e4', 'c6', 'e2'], boardPlacement: afterNe2 }),
    ];
    let idx = 0;
    let closed = false;

    const adapter = new ChessComAdapter({
      ackTosRisk: true,
      pollIntervalMs: 1,
      confirmAttempts: 3,
      launcher: async () => ({
        page: {
          url: () => 'https://www.chess.com/game/live/27001',
          goto: async () => {},
          readSnapshot: async () => snaps[Math.min(idx++, snaps.length - 1)]!,
          boardBox: async () => ({ x: 0, y: 0, width: 800, height: 800 }),
          clickAt: async () => {},
          clickPromotion: async () => {},
          clickRematch: async () => false,
        },
        close: async () => {
          closed = true;
        },
      }),
    });

    const s0 = await adapter.startMatch('blitz');
    expect(s0.fen.split(' ')[0]).toBe(startPlacement);

    const s1 = await adapter.waitForUpdate();
    expect(s1.moves).toEqual(['e2e4']);
    expect(s1.turn).toBe('black');

    const s2 = await adapter.submitMove('b8c6');
    expect(s2.fen.split(' ')[0]).toBe(afterNc6);
    expect(s2.moves).toEqual(['e2e4', 'b8c6']);
    expect(s2.lastMoveUci).toBe('b8c6');
    expect(s2.turn).toBe('white');

    const s3 = await adapter.waitForUpdate();
    expect(s3.fen.split(' ')[0]).toBe(afterNe2);
    expect(s3.moves).toEqual(['e2e4', 'b8c6', 'g1e2']);
    expect(s3.lastMoveUci).toBe('g1e2');
    expect(s3.turn).toBe('black');
    expect(closed).toBe(false);

    await adapter.close();
    expect(closed).toBe(true);
  });

  test('resolveStateWithBoardSync handles fresh mid-game sync & 2-ply recovery using activeTurn or move parity', () => {
    const afterE4Nc6 = 'r1bqkbnr/pppppppp/2n5/8/4P3/8/PPPP1PPP/RNBQKBNR';
    const twoPlyFresh = resolveStateWithBoardSync({
      gameId: '99',
      myColor: 'white',
      sanMoves: ['e4', 'c6'],
      status: 'ongoing',
      boardPlacement: afterE4Nc6,
      prevState: null,
    });
    expect(twoPlyFresh.moves).toEqual(['e2e4', 'b8c6']);
    expect(twoPlyFresh.turn).toBe('white');

    const afterNe2 = 'r1bqkbnr/pppppppp/2n5/8/4P3/8/PPPPNPPP/RNBQKB1R';
    const midGameFallback = resolveStateWithBoardSync({
      gameId: '99',
      myColor: 'black',
      sanMoves: ['e4', 'c6', 'e2'],
      status: 'ongoing',
      boardPlacement: afterNe2,
      activeTurn: 'black',
      prevState: null,
    });
    expect(midGameFallback.fen.split(' ')[0]).toBe(afterNe2);
    expect(midGameFallback.turn).toBe('black');

    const inferred = inferMoveFromPlacement(
      'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
      afterE4Nc6,
    );
    expect(inferred?.uci).toBe('b8c6');
    expect(inferred?.turn).toBe('white');

    // Regression: stale/masked prevState.turn (e.g. from !isGameLive()) must be recomputed from FEN
    const unmasked = resolveStateWithBoardSync({
      gameId: '99',
      myColor: 'white',
      sanMoves: ['e4', 'c6'], // corrupted SAN disagrees with boardPlacement
      status: 'ongoing',
      boardPlacement: afterE4Nc6,
      prevState: {
        gameId: '99',
        fen: `${afterE4Nc6} w KQkq - 1 2`,
        turn: 'black', // stale/masked turn while fen says white to move
        myColor: 'white',
        status: 'ongoing',
        lastMoveUci: 'b8c6',
        moves: ['e2e4', 'b8c6'],
      },
    });
    expect(unmasked.turn).toBe('white');
    expect(unmasked.moves).toEqual(['e2e4', 'b8c6']);
  });

  test('waitForUpdate and getState survive transient Invalid SAN move without boardPlacement and never close browser', async () => {
    expect(isTransientParseError(new ChessComTransientParseError('Invalid SAN move "e2"'))).toBe(true);
    expect(isTransientStateError(new Error('Invalid SAN move "e2" at index 2'))).toBe(true);
    expect(isTransientStateError(new Error('Target page, context or browser has been closed'))).toBe(false);

    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warns.push(args.map(String).join(' '));
    };

    let closed = false;
    const snaps: ChessComSnapshot[] = [
      makeSnap({ orientation: 'black', sanMoves: [] }),
      // Transient corrupted SAN with no boardPlacement during waitForUpdate
      makeSnap({ orientation: 'black', sanMoves: ['e4', 'c6', 'e2'] }),
      // Next poll recovers with valid SAN
      makeSnap({ orientation: 'black', sanMoves: ['e4'] }),
      // Transient corrupted SAN during getState() keeps last synced state
      makeSnap({ orientation: 'black', sanMoves: ['e4', 'c6', 'e2'] }),
    ];
    let idx = 0;

    try {
      const adapter = new ChessComAdapter({
        ackTosRisk: true,
        pollIntervalMs: 1,
        launcher: async () => ({
          page: {
            url: () => 'https://www.chess.com/game/live/27002',
            goto: async () => {},
            readSnapshot: async () => snaps[Math.min(idx++, snaps.length - 1)]!,
            boardBox: async () => ({ x: 0, y: 0, width: 800, height: 800 }),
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
      const next = await adapter.waitForUpdate();
      expect(next.moves).toEqual(['e2e4']);
      expect(next.turn).toBe('black');
      expect(closed).toBe(false);

      const fallbackState = await adapter.getState();
      expect(fallbackState.moves).toEqual(['e2e4']);
      expect(closed).toBe(false);
      expect(warns.some((w) => w.includes('transient parse error'))).toBe(true);
      expect(warns.some((w) => w.includes('keeping last synced state'))).toBe(true);

      await adapter.close();
    } finally {
      console.warn = origWarn;
    }
  });
});

describe('Chess.com robust game-over detection & startNewGame', () => {
  test('detectChessComGameOver covers modal, result markers, timeout clocks, and in-game buttons while excluding pre-game lobby', () => {
    const liveUrl = 'https://www.chess.com/game/live/987654';
    const lobbyUrl = 'https://www.chess.com/play/online';

    // 1. Explicit modal/header text
    expect(
      detectChessComGameOver({ url: liveUrl, gameOverText: 'White won by checkmate' }),
    ).toEqual({ status: 'checkmate', winner: 'white' });

    // 2. Result strings (scores & banners)
    expect(detectChessComGameOver({ url: liveUrl, resultTexts: ['1-0'] })).toEqual({
      status: 'resign',
      winner: 'white',
    });
    expect(detectChessComGameOver({ url: liveUrl, resultTexts: ['0-1'] })).toEqual({
      status: 'resign',
      winner: 'black',
    });
    expect(detectChessComGameOver({ url: liveUrl, resultTexts: ['½-½'] })).toEqual({
      status: 'draw',
    });
    expect(detectChessComGameOver({ url: liveUrl, resultTexts: ['1/2-1/2'] })).toEqual({
      status: 'draw',
    });
    expect(
      detectChessComGameOver({ url: liveUrl, resultTexts: ['Black won by resignation'] }),
    ).toEqual({ status: 'resign', winner: 'black' });
    expect(
      detectChessComGameOver({ url: liveUrl, resultTexts: ['Draw by stalemate'] }),
    ).toEqual({ status: 'draw' });
    expect(
      detectChessComGameOver({ url: liveUrl, resultTexts: ['Game aborted'] }),
    ).toEqual({ status: 'aborted' });
    // Pre-game lobby resultTexts must never trigger game-over
    expect(
      detectChessComGameOver({ url: lobbyUrl, resultTexts: ['1-0', 'Game aborted'] }),
    ).toBeNull();

    // 3. Active-game timeout clocks with winner inference
    expect(
      detectChessComGameOver({
        url: liveUrl,
        orientation: 'white',
        sanMoves: ['e4', 'e5'],
        topClockText: '0:00',
        bottomClockText: '2:15',
      }),
    ).toEqual({ status: 'timeout', winner: 'white' });
    expect(
      detectChessComGameOver({
        url: liveUrl,
        orientation: 'white',
        sanMoves: ['e4', 'e5'],
        topClockText: '1:45',
        bottomClockText: '0:00.0',
      }),
    ).toEqual({ status: 'timeout', winner: 'black' });
    expect(
      detectChessComGameOver({
        url: liveUrl,
        orientation: 'black',
        sanMoves: ['e4'],
        topClockText: '00:00',
        bottomClockText: '4:00',
      }),
    ).toEqual({ status: 'timeout', winner: 'black' });
    // Unhydrated initial load clocks (both 0:00 with zero moves) must not false-trigger timeout
    expect(
      detectChessComGameOver({
        url: liveUrl,
        orientation: 'white',
        sanMoves: [],
        topClockText: '0:00',
        bottomClockText: '0:00',
      }),
    ).toBeNull();
    // Pre-game lobby clocks must never trigger timeout
    expect(
      detectChessComGameOver({
        url: lobbyUrl,
        orientation: 'white',
        topClockText: '0:00',
        bottomClockText: '5:00',
      }),
    ).toBeNull();

    // 4. In-game New Game / Rematch buttons: triggers on live game URL when no active in-game actions, NEVER on /play/online lobby
    expect(
      detectChessComGameOver({
        url: liveUrl,
        hasPostGameButtons: true,
        hasInGameActions: false,
      }),
    ).toEqual({ status: 'aborted' });
    expect(
      detectChessComGameOver({
        url: liveUrl,
        hasPostGameButtons: true,
        hasInGameActions: true,
      }),
    ).toBeNull();
    expect(
      detectChessComGameOver({
        url: lobbyUrl,
        hasPostGameButtons: true,
      }),
    ).toBeNull();
    expect(
      detectChessComGameOver({
        url: `${lobbyUrl}?mode=blitz`,
        hasPostGameButtons: true,
        sanMoves: ['e4'],
      }),
    ).toBeNull();
  });

  test('ChessComAdapter.getState detects game over from post-game buttons and clock timeout', async () => {
    const snaps: ChessComSnapshot[] = [
      makeSnap({ url: 'https://www.chess.com/game/live/3001', orientation: 'white', sanMoves: [] }),
      makeSnap({
        url: 'https://www.chess.com/game/live/3001',
        orientation: 'white',
        sanMoves: ['e4'],
        topClockText: '0:00.0',
        bottomClockText: '3:12',
      }),
      makeSnap({
        url: 'https://www.chess.com/game/live/3001',
        orientation: 'white',
        sanMoves: ['e4'],
        hasPostGameButtons: true,
      }),
    ];
    let idx = 0;
    const adapter = new ChessComAdapter({
      ackTosRisk: true,
      pollIntervalMs: 1,
      launcher: async () => ({
        page: {
          url: () => 'https://www.chess.com/game/live/3001',
          goto: async () => {},
          readSnapshot: async () => snaps[Math.min(idx++, snaps.length - 1)]!,
          boardBox: async () => ({ x: 0, y: 0, width: 800, height: 800 }),
          clickAt: async () => {},
          clickPromotion: async () => {},
          clickRematch: async () => false,
        },
        close: async () => {},
      }),
    });

    await adapter.startMatch('blitz');
    const timeoutState = await adapter.getState();
    expect(timeoutState.status).toBe('timeout');
    expect(timeoutState.winner).toBe('white');

    const buttonState = await adapter.getState();
    expect(buttonState.status).toBe('aborted');
    await adapter.close();
  });

  test('ChessComAdapter.startNewGame reuses headed browser, navigates /play/online, selects time control, and waits for fresh game', async () => {
    let launchCalls = 0;
    const gotos: string[] = [];
    const selectedTcs: string[] = [];
    let currentUrl = 'https://www.chess.com/play/online';
    let readCount = 0;

    const adapter = new ChessComAdapter({
      ackTosRisk: true,
      pollIntervalMs: 1,
      launcher: async () => {
        launchCalls += 1;
        return {
          page: {
            url: () => currentUrl,
            goto: async (u) => {
              gotos.push(u);
              currentUrl = u;
            },
            selectTimeControl: async (tc) => {
              selectedTcs.push(tc);
              if (selectedTcs.length === 1) {
                currentUrl = 'https://www.chess.com/game/live/4001';
              }
              return true;
            },
            isGameLive: async () => LIVE_GAME_URL_RE.test(currentUrl),
            readSnapshot: async () => {
              readCount += 1;
              // During startNewGame: first read briefly sees old 4001, next read sees fresh 4002 where White already played 1. e4 (playing Black)
              if (selectedTcs.length === 2) {
                currentUrl =
                  readCount === 3
                    ? 'https://www.chess.com/game/live/4001'
                    : 'https://www.chess.com/game/live/4002';
              }
              return makeSnap({
                url: currentUrl,
                orientation: currentUrl.endsWith('/4002') ? 'black' : 'white',
                sanMoves: currentUrl.endsWith('/4002') ? ['e4'] : [],
              });
            },
            boardBox: async () => ({ x: 0, y: 0, width: 800, height: 800 }),
            clickAt: async () => {},
            clickPromotion: async () => {},
            clickRematch: async () => false,
          },
          close: async () => {},
        };
      },
    });

    const first = await adapter.startMatch('blitz');
    expect(first.gameId).toBe('4001');
    expect(launchCalls).toBe(1);

    const phases: string[] = [];
    const second = await adapter.startNewGame('rapid', undefined, (p) => phases.push(p));
    expect(launchCalls).toBe(1); // Reused existing headed browser!
    expect(selectedTcs).toEqual(['blitz', 'rapid']);
    expect(gotos).toEqual([
      'https://www.chess.com/play/online',
      'https://www.chess.com/play/online',
    ]);
    expect(phases).toEqual(['matchmaking']);
    expect(second?.gameId).toBe('4002');
    expect(second?.status).toBe('ongoing');
    expect(second?.myColor).toBe('black');
    expect(second?.moves).toEqual(['e2e4']);
    await adapter.close();
  });
});
