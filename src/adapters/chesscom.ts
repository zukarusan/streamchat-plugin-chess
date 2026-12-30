import { Chess } from 'chess.js';
import type { BrowserContext } from 'playwright';
import type { BoardAdapter, Color, GameState, GameStatus, TimeControl } from './types.ts';

export const CHESSCOM_TOS_ERROR =
  'Chess.com Playwright adapter requires explicit acknowledgment: automating moves on Chess.com violates Chess.com Terms of Service and Fair Play policy and risks permanent account bans. Set CHESSCOM_ACK_TOS_RISK=true only if you accept this risk, or use BOARD_ADAPTER=lichess.';

export class ChessComUnsupportedError extends Error {
  constructor(message = CHESSCOM_TOS_ERROR) {
    super(message);
    this.name = 'ChessComUnsupportedError';
  }
}

export class ChessComGateError extends Error {
  constructor(reason: string) {
    super(
      `Chess.com session requires manual action (${reason}). Run \`bun run login:chesscom\` to complete login or verification manually in a persistent browser window, close it when done, then restart.`,
    );
    this.name = 'ChessComGateError';
  }
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ChessComSnapshot {
  url: string;
  bodyText: string;
  hasCaptchaFrame: boolean;
  orientation: Color;
  sanMoves: string[];
  status: GameStatus;
  winner?: Color;
}

export interface ChessComPage {
  url(): string;
  goto(url: string): Promise<void>;
  readSnapshot(): Promise<ChessComSnapshot>;
  boardBox(): Promise<Rect | null>;
  clickAt(x: number, y: number): Promise<void>;
  clickPromotion(piece: 'q' | 'r' | 'b' | 'n'): Promise<void>;
  clickRematch(): Promise<boolean>;
}

export interface ChessComContext {
  page: ChessComPage;
  close(): Promise<void>;
}

export interface ChessComLaunchOptions {
  headless: false;
  executablePath?: string;
  channel?: string;
}

export type ChessComLauncher = (userDataDir: string, options: ChessComLaunchOptions) => Promise<ChessComContext>;

export interface PersistentChessComContextOptions {
  userDataDir: string;
  browserExecutable?: string;
  browserChannel?: string;
  autoInstallBrowser?: boolean;
  signal?: AbortSignal;
  installBrowser?: (signal?: AbortSignal) => Promise<void>;
  launch?: (userDataDir: string, options: ChessComLaunchOptions) => Promise<BrowserContext>;
}

export interface ChessComAdapterOptions {
  ackTosRisk: boolean;
  userDataDir?: string;
  baseUrl?: string;
  browserExecutable?: string;
  browserChannel?: string;
  autoInstallBrowser?: boolean;
  installBrowser?: (signal?: AbortSignal) => Promise<void>;
  launcher?: ChessComLauncher;
  pollIntervalMs?: number;
  confirmAttempts?: number;
}

const MISSING_BROWSER_PATTERNS = [
  "executable doesn't exist",
  'looks like playwright was just installed',
  'please run the following command to download new browsers',
] as const;

const MISSING_CHANNEL_PATTERNS = [
  'is not installed',
  'cannot find',
  'no such file',
] as const;

export const FALLBACK_BROWSER_CHANNELS = ['chrome', 'msedge'] as const;

export function isMissingBrowserError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return MISSING_BROWSER_PATTERNS.some((pattern) => msg.includes(pattern));
}

export function isMissingChannelError(err: unknown): boolean {
  if (isMissingBrowserError(err)) return true;
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (
    msg.includes('distribution') &&
    (msg.includes('not found') || msg.includes('not installed') || msg.includes('missing'))
  ) {
    return true;
  }
  return MISSING_CHANNEL_PATTERNS.some((pattern) => msg.includes(pattern));
}

export function buildLaunchOptions(opts: {
  browserExecutable?: string;
  browserChannel?: string;
} = {}): ChessComLaunchOptions {
  const executablePath = opts.browserExecutable?.trim() || '';
  const channel = opts.browserChannel?.trim() || '';
  if (executablePath && channel) {
    throw new Error('Cannot set both browserExecutable and browserChannel');
  }
  const launchOpts: ChessComLaunchOptions = { headless: false };
  if (executablePath) {
    launchOpts.executablePath = executablePath;
  }
  if (channel) {
    launchOpts.channel = channel;
  }
  return launchOpts;
}

export function missingBrowserHelpMessage(originalErr: unknown): string {
  const raw = originalErr instanceof Error ? originalErr.message : String(originalErr);
  const cause = raw.split(/\r?\n/)[0]?.trim() || 'Chromium executable not found';
  return (
    `Chess.com Playwright browser missing (${cause}). ` +
    `Fix via one of: ` +
    `run \`bun run setup:browser\`, ` +
    `set CHESSCOM_AUTO_INSTALL_BROWSER=true, ` +
    `set CHESSCOM_BROWSER_CHANNEL=chrome|msedge, or ` +
    `set CHESSCOM_BROWSER_EXECUTABLE=<path-to-browser>.`
  );
}

function abortError(signal?: AbortSignal): unknown {
  return signal?.reason ?? new DOMException('Aborted', 'AbortError');
}

async function defaultInstallBrowser(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw abortError(signal);
  }
  const proc = Bun.spawn([process.execPath, 'x', 'playwright', 'install', 'chromium'], {
    stdin: 'ignore',
    stdout: 'inherit',
    stderr: 'inherit',
  });
  const onAbort = () => {
    proc.kill();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  let exitCode: number;
  try {
    exitCode = await proc.exited;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  if (signal?.aborted) {
    throw abortError(signal);
  }
  if (exitCode !== 0) {
    throw new Error(`Playwright browser install exited with code ${exitCode}`);
  }
}

const GATE_URL_RE = /\/(login|signin|register|challenge|captcha)(?:$|[/?#_-])/i;
const GATE_TEXT_RE = /(verify you are human|checking your browser|just a moment\.\.\.|complete the captcha|security check)/i;
const CAPTCHA_FRAME_RE = /(recaptcha|hcaptcha|turnstile|cf-challenge|captcha)/i;
const SQUARE_RE = /^[a-h][1-8]$/;

export function detectGate(snapshot: Pick<ChessComSnapshot, 'url' | 'bodyText' | 'hasCaptchaFrame'>): string | null {
  if (GATE_URL_RE.test(snapshot.url)) {
    return `redirected to ${snapshot.url}`;
  }
  if (snapshot.hasCaptchaFrame) {
    return 'verification/CAPTCHA frame detected';
  }
  if (GATE_TEXT_RE.test(snapshot.bodyText)) {
    return 'verification/anti-bot prompt detected';
  }
  return null;
}

export function squareToCoords(square: string, box: Rect, orientation: Color): { x: number; y: number } {
  if (!SQUARE_RE.test(square)) {
    throw new Error(`Invalid square: "${square}"`);
  }
  const file = square.charCodeAt(0) - 'a'.charCodeAt(0);
  const rank = Number(square[1]) - 1;
  const col = orientation === 'white' ? file : 7 - file;
  const row = orientation === 'white' ? 7 - rank : rank;
  return {
    x: box.x + (col + 0.5) * (box.width / 8),
    y: box.y + (row + 0.5) * (box.height / 8),
  };
}

export function buildStateFromSanMoves(
  gameId: string,
  myColor: Color,
  sanMoves: string[],
  status: GameStatus,
  winner?: Color,
): GameState {
  const chess = new Chess();
  const uciMoves: string[] = [];

  for (const san of sanMoves) {
    const moved = chess.move(san);
    if (!moved) {
      throw new Error(`Invalid SAN move "${san}" read from Chess.com board`);
    }
    uciMoves.push(`${moved.from}${moved.to}${moved.promotion ?? ''}`);
  }

  let resolvedStatus = status;
  let resolvedWinner = winner;
  if (resolvedStatus === 'ongoing') {
    if (chess.isCheckmate()) {
      resolvedStatus = 'checkmate';
      resolvedWinner = chess.turn() === 'w' ? 'black' : 'white';
    } else if (chess.isDraw()) {
      resolvedStatus = 'draw';
    }
  }

  return {
    gameId,
    fen: chess.fen(),
    turn: chess.turn() === 'w' ? 'white' : 'black',
    myColor,
    status: resolvedStatus,
    winner: resolvedWinner,
    lastMoveUci: uciMoves[uciMoves.length - 1],
    moves: uciMoves,
  };
}

function extractGameId(url: string): string {
  const m = /\/game\/(?:live|daily)\/(\d+)/.exec(url);
  return m?.[1] ?? 'chesscom-session';
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function defaultLaunchBrowserContext(
  userDataDir: string,
  options: ChessComLaunchOptions,
): Promise<BrowserContext> {
  const { chromium } = await import('playwright');
  return chromium.launchPersistentContext(userDataDir, options);
}

async function launchWithBrowserFallback<T>(opts: {
  userDataDir: string;
  browserExecutable?: string;
  browserChannel?: string;
  autoInstallBrowser?: boolean;
  signal?: AbortSignal;
  installBrowser?: (signal?: AbortSignal) => Promise<void>;
  installState?: { attempted: boolean };
  launch: (userDataDir: string, options: ChessComLaunchOptions) => Promise<T>;
}): Promise<T> {
  const { signal } = opts;
  if (signal?.aborted) {
    throw abortError(signal);
  }
  const userDataDir = (opts.userDataDir || '.chesscom-profile').trim() || '.chesscom-profile';
  const browserExecutable = (opts.browserExecutable || '').trim();
  const browserChannel = (opts.browserChannel || '').trim();
  const installBrowser = opts.installBrowser ?? defaultInstallBrowser;
  const launchOptions = buildLaunchOptions({
    browserExecutable,
    browserChannel,
  });

  try {
    return await opts.launch(userDataDir, launchOptions);
  } catch (err) {
    if (!isMissingBrowserError(err)) {
      throw err;
    }
    if (browserExecutable || browserChannel) {
      throw new Error(missingBrowserHelpMessage(err));
    }
    if (opts.autoInstallBrowser) {
      if (opts.installState?.attempted) {
        throw new Error(missingBrowserHelpMessage(err));
      }
      if (signal?.aborted) {
        throw abortError(signal);
      }
      if (opts.installState) {
        opts.installState.attempted = true;
      }
      console.log(
        "[chess] Playwright Chromium missing; installing via 'bun x playwright install chromium'...",
      );
      await installBrowser(signal);
      if (signal?.aborted) {
        throw abortError(signal);
      }
      try {
        return await opts.launch(userDataDir, launchOptions);
      } catch (retryErr) {
        if (isMissingBrowserError(retryErr)) {
          throw new Error(missingBrowserHelpMessage(retryErr));
        }
        throw retryErr;
      }
    }

    for (const channel of FALLBACK_BROWSER_CHANNELS) {
      if (signal?.aborted) {
        throw abortError(signal);
      }
      try {
        const ctx = await opts.launch(
          userDataDir,
          buildLaunchOptions({ browserChannel: channel }),
        );
        console.log(`[chess] bundled Playwright Chromium missing; using system ${channel} browser`);
        return ctx;
      } catch (fallbackErr) {
        if (!isMissingChannelError(fallbackErr)) {
          throw fallbackErr;
        }
      }
    }
    if (signal?.aborted) {
      throw abortError(signal);
    }
    throw new Error(missingBrowserHelpMessage(err));
  }
}

export async function launchPersistentChessComContext(
  opts: PersistentChessComContextOptions,
): Promise<BrowserContext> {
  return launchWithBrowserFallback({
    userDataDir: opts.userDataDir,
    browserExecutable: opts.browserExecutable,
    browserChannel: opts.browserChannel,
    autoInstallBrowser: opts.autoInstallBrowser,
    signal: opts.signal,
    installBrowser: opts.installBrowser,
    launch: opts.launch ?? defaultLaunchBrowserContext,
  });
}

// shortcut: Chess.com web DOM selectors are undocumented and brittle; verify against live board UI.
async function defaultPlaywrightLauncher(
  userDataDir: string,
  options: ChessComLaunchOptions,
): Promise<ChessComContext> {
  const ctx = await defaultLaunchBrowserContext(userDataDir, options);
  const pwPage = ctx.pages()[0] ?? (await ctx.newPage());

  const page: ChessComPage = {
    url: () => pwPage.url(),
    goto: async (url: string) => {
      await pwPage.goto(url, { waitUntil: 'domcontentloaded' });
    },
    readSnapshot: async (): Promise<ChessComSnapshot> => {
      const url = pwPage.url();
      const hasCaptchaFrame = pwPage.frames().some((f) => CAPTCHA_FRAME_RE.test(f.url()));
      const dom = await pwPage.evaluate(() => {
        const bodyText = document.body?.innerText ?? '';
        const board = document.querySelector('wc-chess-board, chess-board, .board');
        const orientation = board?.classList.contains('flipped') ? 'black' : 'white';
        const primaryNodes = Array.from(document.querySelectorAll('.main-line-row .node'));
        const nodes =
          primaryNodes.length > 0
            ? primaryNodes
            : Array.from(document.querySelectorAll('[data-ply] .node-highlight-content'));
        const sanMoves = nodes
          .map((el) => (el.textContent ?? '').trim())
          .filter((t) => t.length > 0 && !/^\d+\.+$/.test(t));
        const gameOver = document.querySelector('.game-over-modal-content, .game-over-header-component');
        const gameOverText = (gameOver?.textContent ?? '').toLowerCase();
        let status: 'ongoing' | 'checkmate' | 'draw' | 'resign' | 'timeout' | 'aborted' = 'ongoing';
        let winner: 'white' | 'black' | undefined;
        if (gameOver) {
          if (gameOverText.includes('checkmate')) status = 'checkmate';
          else if (gameOverText.includes('resign')) status = 'resign';
          else if (gameOverText.includes('time')) status = 'timeout';
          else if (gameOverText.includes('abort')) status = 'aborted';
          else status = 'draw';
          if (gameOverText.includes('white won')) winner = 'white';
          else if (gameOverText.includes('black won')) winner = 'black';
        }
        return { bodyText, orientation, sanMoves, status, winner } as const;
      });
      return {
        url,
        bodyText: dom.bodyText,
        hasCaptchaFrame,
        orientation: dom.orientation,
        sanMoves: dom.sanMoves,
        status: dom.status,
        winner: dom.winner,
      };
    },
    boardBox: async () => {
      const board = pwPage.locator('wc-chess-board, chess-board, .board').first();
      const box = await board.boundingBox();
      return box ? { x: box.x, y: box.y, width: box.width, height: box.height } : null;
    },
    clickAt: async (x: number, y: number) => {
      await pwPage.mouse.click(x, y);
    },
    clickPromotion: async (piece: 'q' | 'r' | 'b' | 'n') => {
      const selector = `.promotion-piece.${piece}, .promotion-piece.w${piece}, .promotion-piece.b${piece}`;
      await pwPage.locator(selector).first().click();
    },
    clickRematch: async () => {
      const btn = pwPage.getByRole('button', { name: /rematch/i }).first();
      if ((await btn.count()) === 0) return false;
      await btn.click();
      return true;
    },
  };

  return {
    page,
    close: async () => {
      await ctx.close();
    },
  };
}

/**
 * Headed-only Playwright adapter for Chess.com.
 * Strict safety boundary: always runs `headless: false` with a persistent user profile
 * and aborts immediately on login, verification, or CAPTCHA gates.
 */
export class ChessComAdapter implements BoardAdapter {
  readonly name = 'chesscom';
  private readonly userDataDir: string;
  private readonly baseUrl: string;
  private readonly browserExecutable: string;
  private readonly browserChannel: string;
  private readonly autoInstallBrowser: boolean;
  private readonly installBrowser: (signal?: AbortSignal) => Promise<void>;
  private readonly launcher: ChessComLauncher;
  private readonly pollIntervalMs: number;
  private readonly confirmAttempts: number;

  private ctx: ChessComContext | null = null;
  private state: GameState | null = null;
  private lastUrl = '';
  private readonly installState = { attempted: false };

  constructor(opts: ChessComAdapterOptions) {
    if (!opts.ackTosRisk) {
      throw new ChessComUnsupportedError();
    }
    this.userDataDir = (opts.userDataDir || '.chesscom-profile').trim();
    this.baseUrl = (opts.baseUrl || 'https://www.chess.com').replace(/\/+$/, '');
    this.browserExecutable = (opts.browserExecutable || '').trim();
    this.browserChannel = (opts.browserChannel || '').trim();
    if (this.browserExecutable && this.browserChannel) {
      throw new Error('Cannot set both browserExecutable and browserChannel');
    }
    this.autoInstallBrowser = Boolean(opts.autoInstallBrowser);
    this.installBrowser = opts.installBrowser ?? defaultInstallBrowser;
    this.launcher = opts.launcher ?? defaultPlaywrightLauncher;
    this.pollIntervalMs = opts.pollIntervalMs ?? 500;
    this.confirmAttempts = opts.confirmAttempts ?? 10;
  }

  private async launchContext(signal?: AbortSignal): Promise<ChessComContext> {
    return launchWithBrowserFallback({
      userDataDir: this.userDataDir,
      browserExecutable: this.browserExecutable,
      browserChannel: this.browserChannel,
      autoInstallBrowser: this.autoInstallBrowser,
      signal,
      installBrowser: this.installBrowser,
      installState: this.installState,
      launch: this.launcher,
    });
  }

  private async readVerifiedState(page: ChessComPage): Promise<GameState> {
    const snap = await page.readSnapshot();
    this.lastUrl = snap.url;
    const gate = detectGate(snap);
    if (gate) {
      throw new ChessComGateError(gate);
    }
    const next = buildStateFromSanMoves(
      extractGameId(snap.url),
      snap.orientation,
      snap.sanMoves,
      snap.status,
      snap.winner,
    );
    this.state = next;
    return next;
  }

  async startMatch(_timeControl: TimeControl, signal?: AbortSignal): Promise<GameState> {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    // Always headed (headless: false); never stealth or bypass anti-bot controls.
    this.ctx = await this.launchContext(signal);
    if (signal?.aborted) {
      await this.close();
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    const { page } = this.ctx;
    await page.goto(`${this.baseUrl}/play/online`);
    return this.readVerifiedState(page);
  }

  async getState(): Promise<GameState> {
    if (!this.ctx) {
      throw new Error('Chess.com browser session is not started');
    }
    return this.readVerifiedState(this.ctx.page);
  }

  async waitForUpdate(signal?: AbortSignal): Promise<GameState> {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    if (!this.ctx || !this.state) {
      throw new Error('Chess.com browser session is not started');
    }
    const prevCount = this.state.moves.length;
    const prevStatus = this.state.status;

    while (!signal?.aborted) {
      const next = await this.readVerifiedState(this.ctx.page);
      if (next.moves.length !== prevCount || next.status !== prevStatus) {
        return next;
      }
      await sleep(this.pollIntervalMs, signal);
    }
    throw signal?.reason ?? new DOMException('Aborted', 'AbortError');
  }

  async submitMove(uci: string, signal?: AbortSignal): Promise<GameState> {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    if (!this.ctx || !this.state) {
      throw new Error('Chess.com browser session is not started');
    }

    const chess = new Chess(this.state.fen);
    const from = uci.slice(0, 2);
    const to = uci.slice(2, 4);
    const promotion = uci.length > 4 ? (uci[4] as 'q' | 'r' | 'b' | 'n') : undefined;
    const moved = chess.move({ from, to, promotion });
    if (!moved) {
      throw new Error(`Illegal Chess.com move "${uci}" for FEN ${this.state.fen}`);
    }

    const { page } = this.ctx;
    const snap = await page.readSnapshot();
    const gate = detectGate(snap);
    if (gate) {
      throw new ChessComGateError(gate);
    }

    const box = await page.boardBox();
    if (!box) {
      throw new Error('Chess.com board element not found');
    }

    const fromPt = squareToCoords(from, box, this.state.myColor);
    const toPt = squareToCoords(to, box, this.state.myColor);
    await page.clickAt(fromPt.x, fromPt.y);
    await page.clickAt(toPt.x, toPt.y);
    if (promotion) {
      await page.clickPromotion(promotion);
    }

    const prevCount = this.state.moves.length;
    for (let attempt = 0; attempt < this.confirmAttempts; attempt++) {
      const next = await this.readVerifiedState(page);
      if (next.moves.length > prevCount || next.status !== 'ongoing') {
        return next;
      }
      if (attempt + 1 < this.confirmAttempts) {
        await sleep(this.pollIntervalMs, signal);
      }
    }
    throw new Error(`Chess.com move "${uci}" was not confirmed on the board`);
  }

  async rematch(signal?: AbortSignal): Promise<GameState | null> {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    if (!this.ctx) return null;
    const clicked = await this.ctx.page.clickRematch();
    if (!clicked) return null;
    const next = await this.readVerifiedState(this.ctx.page);
    return next.status === 'ongoing' ? next : null;
  }

  previewUrl(): string {
    return this.ctx?.page.url() || this.lastUrl;
  }

  async close(): Promise<void> {
    const ctx = this.ctx;
    this.ctx = null;
    this.state = null;
    if (ctx) {
      await ctx.close();
    }
  }
}
