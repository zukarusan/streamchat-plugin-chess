import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Chess } from 'chess.js';
import type { BrowserContext } from 'playwright';
import type {
  AdapterPhase,
  BoardAdapter,
  Color,
  GameState,
  GameStatus,
  TimeControl,
} from './types.ts';

export const CHESSCOM_TOS_ERROR =
  'Chess.com Playwright adapter requires explicit acknowledgment: automating moves on Chess.com violates Chess.com Terms of Service and Fair Play policy and risks permanent account bans. Set CHESSCOM_ACK_TOS_RISK=true only if you accept this risk, or use BOARD_ADAPTER=lichess.';

export class ChessComUnsupportedError extends Error {
  constructor(message = CHESSCOM_TOS_ERROR) {
    super(message);
    this.name = 'ChessComUnsupportedError';
  }
}


export class ChessComBoardError extends Error {
  constructor(url: string) {
    super(`Chess.com board not found (selector group: SELECTORS.board) at ${url}`);
    this.name = 'ChessComBoardError';
  }
}

export class ChessComNotYourTurnError extends Error {
  constructor(uci: string) {
    super(`Not our turn; refusing to play "${uci}"`);
    this.name = 'ChessComNotYourTurnError';
  }
}

export class ChessComMoveNotAppliedError extends Error {
  constructor(uci: string) {
    super(`Chess.com move "${uci}" was not confirmed on the board (move not applied)`);
    this.name = 'ChessComMoveNotAppliedError';
  }
}

export class ChessComGameStartTimeoutError extends Error {
  constructor(timeoutMs: number, url?: string, detail = '') {
    const at = url ? ` at ${url}` : '';
    super(`Chess.com game did not start within ${timeoutMs}ms (matchmaking timeout)${at}${detail}`);
    this.name = 'ChessComGameStartTimeoutError';
  }
}

export class ChessComTransientParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChessComTransientParseError';
  }
}

export const LIVE_GAME_URL_RE = /\/game(\/live)?\/\d+/i;

// Last verified: timeControlDropdown & startGameButton via .chesscom-debug/elements.json; remaining entries are LIVE-CHECK.
export const SELECTORS = {
  board: 'wc-chess-board, chess-board, .board',
  flipped: 'flipped',
  moveNodes: '.main-line-row .node',
  moveNodesFallback: '[data-ply] .node-highlight-content',
  clock: '.clock-component, [data-cy*="clock"], .clock-player-turn',
  gameOver: '.game-over-modal-content, .game-over-header-component',
  resultMarkers:
    '.game-over-modal-content, .game-over-header-component, .game-over-modal-subtitle, .game-result, .result-row, [data-cy*="game-over"]',
  promotion: (p: string) => `.promotion-piece.${p}, .promotion-piece.w${p}, .promotion-piece.b${p}`,
  rematch: /rematch/i,
  newGame: /new (game|\d+ min)/i,
  timeControl: (tc: string) => new RegExp(`^\\s*\\d+\\s*\\+?\\s*\\d*\\s*(min)?\\s*${tc}|${tc}`, 'i'),
  timeControlDropdown: 'button.cc-dropdown-button-component.cc-dropdown-button-full',
  startGameButton: 'button[data-variant="primary"][data-full-width="true"]',
  guestButton: '#guest-button, a.authentication-intro-guest',
} as const;

export function mapGameOver(text: string): { status: GameStatus; winner?: Color } {
  const t = text.toLowerCase();
  const winner = t.includes('white won') ? 'white' : t.includes('black won') ? 'black' : undefined;
  let status: GameStatus;
  if (t.includes('checkmate')) status = 'checkmate';
  else if (t.includes('resign')) status = 'resign';
  else if (/draw|stalemate|repetition|insufficient|agreement/.test(t)) status = 'draw';
  else if (t.includes('time')) status = 'timeout';
  else status = 'aborted';
  return { status, winner };
}

export interface ChessComGameOverSignals {
  url: string;
  orientation?: Color;
  sanMoves?: readonly string[];
  hasMoveList?: boolean;
  gameOverText?: string;
  resultTexts?: readonly string[];
  hasPostGameButtons?: boolean;
  hasInGameActions?: boolean;
  topClockText?: string;
  bottomClockText?: string;
}

const PRE_GAME_LOBBY_URL_RE = /\/play\/online(?:$|[/?#])/i;
const ZERO_CLOCK_RE = /^0{1,2}:00(?:\.0)?$/;
const WHITE_SCORE_RE = /(?:^|[\s(])1\s*-\s*0(?:$|[\s)])/;
const BLACK_SCORE_RE = /(?:^|[\s(])0\s*-\s*1(?:$|[\s)])/;
const DRAW_SCORE_RE = /(?:^|[\s(])(?:½\s*-\s*½|1\/2\s*-\s*1\/2)(?:$|[\s)])/;

function mapResultMarker(text: string): { status: GameStatus; winner?: Color } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const low = trimmed.toLowerCase();
  const winner: Color | undefined =
    low.includes('white won') || WHITE_SCORE_RE.test(trimmed)
      ? 'white'
      : low.includes('black won') || BLACK_SCORE_RE.test(trimmed)
        ? 'black'
        : undefined;

  if (/\bcheckmate\b/.test(low)) return { status: 'checkmate', winner };
  if (/\bresign(?:ed|ation)?\b/.test(low)) return { status: 'resign', winner };
  if (/\b(?:timeout|out of time|on time)\b/.test(low)) return { status: 'timeout', winner };
  if (
    /\bdraw\s+by\b|\bstalemate\b|\binsufficient\s+material\b|\bthreefold\b|\brepetition\b|\b50-move\b|\bagreement\b/.test(
      low,
    ) ||
    DRAW_SCORE_RE.test(trimmed)
  ) {
    return { status: 'draw' };
  }
  if (/\bgame\s+aborted\b|\baborted\b/.test(low)) return { status: 'aborted' };
  if (/\bwon\s+by\b/.test(low)) {
    const mapped = mapGameOver(trimmed);
    return { status: mapped.status, winner: mapped.winner ?? winner };
  }
  if (winner) {
    return { status: 'resign', winner };
  }
  return null;
}

export function detectChessComGameOver(
  signals: ChessComGameOverSignals,
): { status: GameStatus; winner?: Color } | null {
  if (signals.gameOverText?.trim()) {
    return mapGameOver(signals.gameOverText);
  }

  const isLobbyUrl = PRE_GAME_LOBBY_URL_RE.test(signals.url);
  const isLiveGameUrl = LIVE_GAME_URL_RE.test(signals.url);
  const inGameContext =
    !isLobbyUrl &&
    (isLiveGameUrl || (signals.sanMoves?.length ?? 0) > 0 || Boolean(signals.hasMoveList));

  if (inGameContext) {
    if (signals.resultTexts && signals.resultTexts.length > 0) {
      for (const raw of signals.resultTexts) {
        const matched = mapResultMarker(raw);
        if (matched) return matched;
      }
    }

    const topZero = ZERO_CLOCK_RE.test((signals.topClockText ?? '').trim());
    const bottomZero = ZERO_CLOCK_RE.test((signals.bottomClockText ?? '').trim());
    const hasMoves = (signals.sanMoves?.length ?? 0) > 0 || Boolean(signals.hasMoveList);
    if ((topZero || bottomZero) && !(topZero && bottomZero && !hasMoves)) {
      let winner: Color | undefined;
      if (signals.orientation) {
        if (topZero && !bottomZero) {
          winner = signals.orientation;
        } else if (bottomZero && !topZero) {
          winner = signals.orientation === 'white' ? 'black' : 'white';
        }
      }
      return { status: 'timeout', winner };
    }

    if (signals.hasPostGameButtons && !signals.hasInGameActions) {
      return { status: 'aborted' };
    }
  }

  return null;
}

const activeProfiles = new Set<string>();
/** Test hook: clear leaked profile locks. */
export function resetProfileLocks(): void {
  activeProfiles.clear();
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
  captchaFrameUrl?: string;
  orientation: Color;
  sanMoves: string[];
  /** FEN piece-placement field read directly from live DOM `<wc-chess-board> .piece` nodes. */
  boardPlacement?: string;
  /** Active clock turn if detectable from `.clock-player-turn`. */
  activeTurn?: Color;
  status: GameStatus;
  winner?: Color;
  /** Raw game-over modal text; mapped in Node by mapGameOver. */
  gameOverText?: string;
  /** Whether move-list nodes are present in DOM. */
  hasMoveList?: boolean;
  /** Additional result banner or end-of-movelist strings (e.g. "1-0", "White won by resignation"). */
  resultTexts?: string[];
  /** True when visible in-game post-match Rematch / New Game buttons are rendered. */
  hasPostGameButtons?: boolean;
  /** True when visible active-game action buttons (Resign / Abort / Draw) are rendered. */
  hasInGameActions?: boolean;
  /** Top player's rendered clock text (e.g. "0:00" or "2:45"). */
  topClockText?: string;
  /** Bottom player's rendered clock text (e.g. "0:00.0" or "4:12"). */
  bottomClockText?: string;
}

export interface ChessComPage {
  url(): string;
  goto(url: string): Promise<void>;
  readSnapshot(): Promise<ChessComSnapshot>;
  boardBox(): Promise<Rect | null>;
  clickAt(x: number, y: number): Promise<void>;
  clickPromotion(piece: 'q' | 'r' | 'b' | 'n'): Promise<void>;
  clickRematch(): Promise<boolean>;
  clickNewGame?(): Promise<boolean>;
  clickPlayAsGuest?(): Promise<boolean>;
  selectTimeControl?(tc: TimeControl): Promise<boolean>;
  /** Returns true when a real game has started (not still matchmaking / pre-game). */
  isGameLive?(): Promise<boolean>;
  pressEscape?(): Promise<void>;
  /** Writes screenshot + visible-control JSON into dir (no cookies/storage/body HTML). */
  dumpDiagnostics?(dir: string): Promise<void>;
}

export const CHESSCOM_DEBUG_DIR = '.chesscom-debug';

const TIME_CONTROL_UI: Record<TimeControl, { label: string; options: string[] }> = {
  bullet: { label: 'Bullet', options: ['1'] },
  blitz: { label: 'Blitz', options: ['5', '3'] },
  rapid: { label: 'Rapid', options: ['10'] },
};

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
  manualStart?: boolean;
  waitForManualReady?: (signal?: AbortSignal) => Promise<void>;
  installBrowser?: (signal?: AbortSignal) => Promise<void>;
  launcher?: ChessComLauncher;
  pollIntervalMs?: number;
  confirmAttempts?: number;
  startTimeoutMs?: number;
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

const TRANSIENT_NAVIGATION_PATTERNS = [
  'execution context was destroyed',
  'cannot find context with specified id',
] as const;

export function isTransientNavigationError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return TRANSIENT_NAVIGATION_PATTERNS.some((pattern) => msg.includes(pattern));
}

export function isTransientParseError(err: unknown): boolean {
  if (err instanceof ChessComTransientParseError) return true;
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return msg.includes('invalid san move');
}

export function isTransientStateError(err: unknown): boolean {
  return isTransientNavigationError(err) || isTransientParseError(err);
}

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

async function defaultWaitForManualReady(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw abortError(signal);
  }
  console.log(
    '[chess] start a game manually in the browser (complete any login/verification yourself), then press Enter...',
  );
  await new Promise<void>((resolve, reject) => {
    const stdin = process.stdin;
    const cleanup = () => {
      stdin.removeListener('data', onData);
      signal?.removeEventListener('abort', onAbort);
      stdin.pause();
    };
    const onData = () => {
      cleanup();
      resolve();
    };
    const onAbort = () => {
      cleanup();
      reject(abortError(signal));
    };
    stdin.once('data', onData);
    signal?.addEventListener('abort', onAbort, { once: true });
    stdin.resume();
  });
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
const CF_URL_RE = /(__cf_chl|cdn-cgi\/challenge)/i;
const GATE_TEXT_RE = /(verify you are human|checking your browser|just a moment\.\.\.|complete the captcha|security check)/i;
const CAPTCHA_FRAME_RE = /(recaptcha|hcaptcha|turnstile|cf-challenge|captcha)/i;
const SQUARE_RE = /^[a-h][1-8]$/;

export function detectGate(
  snapshot: Pick<ChessComSnapshot, 'url' | 'bodyText' | 'hasCaptchaFrame' | 'captchaFrameUrl'>,
): string | null {
  if (CF_URL_RE.test(snapshot.url)) {
    return 'Cloudflare verification challenge';
  }
  if (GATE_URL_RE.test(snapshot.url)) {
    return `redirected to ${snapshot.url}`;
  }
  if (snapshot.hasCaptchaFrame) {
    return snapshot.captchaFrameUrl
      ? `verification/CAPTCHA frame detected (${snapshot.captchaFrameUrl})`
      : 'verification/CAPTCHA frame detected';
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

const PIECE_CLASS_RE = /(?:^|\s)([wb])([pnbrqk])(?:\s|$)/;
const SQUARE_CLASS_RE = /(?:^|\s)square-([1-8])([1-8])(?:\s|$)/;
const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

function placementOf(fen: string): string {
  return fen.split(' ')[0] ?? '';
}

function resolveTerminalStatus(
  chess: Chess,
  status: GameStatus,
  winner?: Color,
): { status: GameStatus; winner?: Color } {
  if (status !== 'ongoing') return { status, winner };
  if (chess.isCheckmate()) {
    return { status: 'checkmate', winner: chess.turn() === 'w' ? 'black' : 'white' };
  }
  if (chess.isDraw()) {
    return { status: 'draw', winner };
  }
  return { status, winner };
}

/**
 * Converts Chess.com `<wc-chess-board> .piece` class strings (e.g. `"piece wn square-71"`)
 * into a standard FEN piece-placement string (first FEN field).
 * Orientation-independent because `square-<file 1..8><rank 1..8>` uses logical coordinates.
 */
export function buildBoardPlacementFromPieces(pieceClasses: readonly string[]): string | undefined {
  const grid: Array<Array<string | null>> = Array.from({ length: 8 }, () =>
    Array<string | null>(8).fill(null),
  );
  let hasWhiteKing = false;
  let hasBlackKing = false;

  for (const raw of pieceClasses) {
    const pieceMatch = PIECE_CLASS_RE.exec(raw);
    const squareMatch = SQUARE_CLASS_RE.exec(raw);
    if (!pieceMatch || !squareMatch) continue;
    const color = pieceMatch[1]!;
    const role = pieceMatch[2]!;
    const file = Number(squareMatch[1]) - 1;
    const rank = Number(squareMatch[2]);
    const row = 8 - rank;
    const fenPiece = color === 'w' ? role.toUpperCase() : role.toLowerCase();
    grid[row]![file] = fenPiece;
    if (fenPiece === 'K') hasWhiteKing = true;
    else if (fenPiece === 'k') hasBlackKing = true;
  }

  if (!hasWhiteKing || !hasBlackKing) return undefined;

  return grid
    .map((rankRow) => {
      let out = '';
      let empty = 0;
      for (const cell of rankRow) {
        if (!cell) {
          empty += 1;
        } else {
          if (empty > 0) {
            out += String(empty);
            empty = 0;
          }
          out += cell;
        }
      }
      if (empty > 0) out += String(empty);
      return out;
    })
    .join('/');
}

/**
 * Finds a single legal move from `fromFen` whose resulting FEN piece placement
 * equals `targetPlacement`, preserving castling, en-passant, and move counters.
 */
export function inferMoveFromPlacement(
  fromFen: string,
  targetPlacement: string,
): { fen: string; uci: string; turn: Color } | null {
  let chess: Chess;
  try {
    chess = new Chess(fromFen);
  } catch {
    return null;
  }
  for (const m of chess.moves({ verbose: true })) {
    chess.move(m);
    if (placementOf(chess.fen()) === targetPlacement) {
      return {
        fen: chess.fen(),
        uci: `${m.from}${m.to}${m.promotion ?? ''}`,
        turn: chess.turn() === 'w' ? 'white' : 'black',
      };
    }
    chess.undo();
  }
  return null;
}

function inferTwoPlyFromPlacement(
  fromFen: string,
  targetPlacement: string,
): { fen: string; ucis: [string, string]; turn: Color } | null {
  let chess: Chess;
  try {
    chess = new Chess(fromFen);
  } catch {
    return null;
  }
  for (const m1 of chess.moves({ verbose: true })) {
    chess.move(m1);
    for (const m2 of chess.moves({ verbose: true })) {
      chess.move(m2);
      if (placementOf(chess.fen()) === targetPlacement) {
        return {
          fen: chess.fen(),
          ucis: [
            `${m1.from}${m1.to}${m1.promotion ?? ''}`,
            `${m2.from}${m2.to}${m2.promotion ?? ''}`,
          ],
          turn: chess.turn() === 'w' ? 'white' : 'black',
        };
      }
      chess.undo();
    }
    chess.undo();
  }
  return null;
}

function inferCastlingFromPlacement(placement: string): string {
  const ranks = placement.split('/');
  if (ranks.length !== 8) return '-';
  const expand = (line: string): string[] => {
    const out: string[] = [];
    for (const ch of line) {
      if (ch >= '1' && ch <= '8') {
        for (let i = 0; i < Number(ch); i++) out.push('');
      } else {
        out.push(ch);
      }
    }
    return out;
  };
  const rank8 = expand(ranks[0]!);
  const rank1 = expand(ranks[7]!);
  let castling = '';
  if (rank1[4] === 'K') {
    if (rank1[7] === 'R') castling += 'K';
    if (rank1[0] === 'R') castling += 'Q';
  }
  if (rank8[4] === 'k') {
    if (rank8[7] === 'r') castling += 'k';
    if (rank8[0] === 'r') castling += 'q';
  }
  return castling || '-';
}

function buildFallbackChessFromPlacement(
  placement: string,
  preferredTurn: Color,
  plyCount: number,
): Chess | null {
  const castling = inferCastlingFromPlacement(placement);
  const fullmove = Math.max(1, Math.floor(plyCount / 2) + 1);
  const turns: Array<'w' | 'b'> = preferredTurn === 'white' ? ['w', 'b'] : ['b', 'w'];
  for (const turn of turns) {
    try {
      return new Chess(`${placement} ${turn} ${castling} - 0 ${fullmove}`);
    } catch {
      // Retry with flipped side-to-move if preferred side leaves opponent in check.
    }
  }
  return null;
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

  for (let i = 0; i < sanMoves.length; i++) {
    const san = sanMoves[i]!;
    let moved;
    try {
      moved = chess.move(san);
    } catch {
      moved = null;
    }
    if (!moved) {
      throw new ChessComTransientParseError(
        `Invalid SAN move "${san}" at index ${i} (fen: ${chess.fen()}, sanMoves: ${JSON.stringify(sanMoves)})`,
      );
    }
    uciMoves.push(`${moved.from}${moved.to}${moved.promotion ?? ''}`);
  }

  const term = resolveTerminalStatus(chess, status, winner);

  return {
    gameId,
    fen: chess.fen(),
    turn: chess.turn() === 'w' ? 'white' : 'black',
    myColor,
    status: term.status,
    winner: term.winner,
    lastMoveUci: uciMoves[uciMoves.length - 1],
    moves: uciMoves,
  };
}

export function resolveStateWithBoardSync(opts: {
  gameId: string;
  myColor: Color;
  sanMoves: string[];
  status: GameStatus;
  winner?: Color;
  boardPlacement?: string;
  activeTurn?: Color;
  prevState?: GameState | null;
}): GameState {
  const { gameId, myColor, sanMoves, status, winner, boardPlacement, activeTurn, prevState } = opts;
  let sanState: GameState | null = null;
  let sanErr: unknown = null;

  try {
    sanState = buildStateFromSanMoves(gameId, myColor, sanMoves, status, winner);
  } catch (err) {
    sanErr = err;
  }

  if (sanState && (!boardPlacement || placementOf(sanState.fen) === boardPlacement)) {
    return sanState;
  }

  if (!boardPlacement) {
    throw sanErr ?? new ChessComTransientParseError('Unable to build board state from SAN moves');
  }

  const sameGamePrev = prevState && prevState.gameId === gameId ? prevState : null;

  if (sameGamePrev && placementOf(sameGamePrev.fen) === boardPlacement) {
    const chess = new Chess(sameGamePrev.fen);
    const term = resolveTerminalStatus(chess, status, winner);
    return {
      ...sameGamePrev,
      turn: chess.turn() === 'w' ? 'white' : 'black',
      myColor,
      status: term.status,
      winner: term.winner,
    };
  }

  if (sameGamePrev) {
    const onePly = inferMoveFromPlacement(sameGamePrev.fen, boardPlacement);
    if (onePly) {
      const chess = new Chess(onePly.fen);
      const term = resolveTerminalStatus(chess, status, winner);
      return {
        gameId,
        fen: onePly.fen,
        turn: onePly.turn,
        myColor,
        status: term.status,
        winner: term.winner,
        lastMoveUci: onePly.uci,
        moves: [...sameGamePrev.moves, onePly.uci],
      };
    }

    const twoPly = inferTwoPlyFromPlacement(sameGamePrev.fen, boardPlacement);
    if (twoPly) {
      const chess = new Chess(twoPly.fen);
      const term = resolveTerminalStatus(chess, status, winner);
      return {
        gameId,
        fen: twoPly.fen,
        turn: twoPly.turn,
        myColor,
        status: term.status,
        winner: term.winner,
        lastMoveUci: twoPly.ucis[1],
        moves: [...sameGamePrev.moves, ...twoPly.ucis],
      };
    }
  }

  if (boardPlacement === placementOf(START_FEN)) {
    return {
      gameId,
      fen: START_FEN,
      turn: 'white',
      myColor,
      status,
      winner,
      lastMoveUci: undefined,
      moves: [],
    };
  }

  const fromStart1 = inferMoveFromPlacement(START_FEN, boardPlacement);
  if (fromStart1) {
    const chess = new Chess(fromStart1.fen);
    const term = resolveTerminalStatus(chess, status, winner);
    return {
      gameId,
      fen: fromStart1.fen,
      turn: fromStart1.turn,
      myColor,
      status: term.status,
      winner: term.winner,
      lastMoveUci: fromStart1.uci,
      moves: [fromStart1.uci],
    };
  }

  const fromStart2 = inferTwoPlyFromPlacement(START_FEN, boardPlacement);
  if (fromStart2) {
    const chess = new Chess(fromStart2.fen);
    const term = resolveTerminalStatus(chess, status, winner);
    return {
      gameId,
      fen: fromStart2.fen,
      turn: fromStart2.turn,
      myColor,
      status: term.status,
      winner: term.winner,
      lastMoveUci: fromStart2.ucis[1],
      moves: [...fromStart2.ucis],
    };
  }

  const preferredTurn: Color = activeTurn ?? (sanMoves.length % 2 === 0 ? 'white' : 'black');
  const fallbackChess = buildFallbackChessFromPlacement(
    boardPlacement,
    preferredTurn,
    sanMoves.length,
  );
  if (fallbackChess) {
    const term = resolveTerminalStatus(fallbackChess, status, winner);
    return {
      gameId,
      fen: fallbackChess.fen(),
      turn: fallbackChess.turn() === 'w' ? 'white' : 'black',
      myColor,
      status: term.status,
      winner: term.winner,
      lastMoveUci: undefined,
      moves: [],
    };
  }

  throw sanErr ?? new ChessComTransientParseError(`Invalid DOM board placement "${boardPlacement}"`);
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
      const captchaFrame = pwPage.frames().find((f) => CAPTCHA_FRAME_RE.test(f.url()));
      let captchaFrameUrl: string | undefined;
      if (captchaFrame) {
        const raw = captchaFrame.url();
        try {
          const u = new URL(raw);
          captchaFrameUrl = `${u.origin}${u.pathname}`;
        } catch {
          captchaFrameUrl = raw.slice(0, 120);
        }
      }
      const hasCaptchaFrame = Boolean(captchaFrame);
      const dom = await pwPage.evaluate((sel) => {
        const bodyText = document.body?.innerText ?? '';
        const board = document.querySelector(sel.board);
        const orientation: 'white' | 'black' = board?.classList.contains(sel.flipped) ? 'black' : 'white';
        const primaryNodes = Array.from(document.querySelectorAll(sel.moveNodes));
        const nodes =
          primaryNodes.length > 0
            ? primaryNodes
            : Array.from(document.querySelectorAll(sel.moveNodesFallback));
        const classFigurines: Array<[RegExp, string]> = [
          [/\bknight(?:-(?:white|black))?\b/i, 'N'],
          [/\bbishop(?:-(?:white|black))?\b/i, 'B'],
          [/\brook(?:-(?:white|black))?\b/i, 'R'],
          [/\bqueen(?:-(?:white|black))?\b/i, 'Q'],
          [/\bking(?:-(?:white|black))?\b/i, 'K'],
        ];
        const extractSan = (root: Element): string => {
          const parts: string[] = [];
          const walk = (node: Node) => {
            if (node.nodeType === 3) {
              if (node.nodeValue) parts.push(node.nodeValue);
              return;
            }
            if (node.nodeType !== 1) return;
            const elem = node as Element;
            const fig = elem.getAttribute('data-figurine')?.trim().toUpperCase();
            if (fig && /^[NBRQK]$/.test(fig)) {
              const inner = (elem.textContent ?? '').trim();
              parts.push(fig);
              if (!inner || inner.toUpperCase() === fig || !/[a-h1-8x=+#o0]/i.test(inner)) {
                return;
              }
            } else if (elem.childElementCount === 0 && !(elem.textContent ?? '').trim()) {
              const cls = elem.getAttribute('class') ?? '';
              for (const [re, letter] of classFigurines) {
                if (re.test(cls)) {
                  parts.push(letter);
                  return;
                }
              }
            }
            for (const child of Array.from(elem.childNodes)) {
              walk(child);
            }
          };
          walk(root);
          return parts.join('').trim().replace(/^\d+\.+\s*/, '').replace(/\s+/g, '');
        };
        const sanMoves = nodes
          .map((el) => extractSan(el))
          .filter((t) => t.length > 0 && !/^\d+\.+$/.test(t));
        const pieceClasses = board
          ? Array.from(board.querySelectorAll('.piece'), (el) => el.getAttribute('class') ?? '')
          : [];
        let activeTurn: 'white' | 'black' | undefined;
        const activeClock = document.querySelector('.clock-player-turn');
        if (activeClock) {
          const cls = activeClock.getAttribute('class') ?? '';
          if (/\bclock-white\b/i.test(cls)) activeTurn = 'white';
          else if (/\bclock-black\b/i.test(cls)) activeTurn = 'black';
          else if (activeClock.closest('.clock-bottom, .board-layout-bottom, [class*="bottom"]')) {
            activeTurn = orientation;
          } else if (activeClock.closest('.clock-top, .board-layout-top, [class*="top"]')) {
            activeTurn = orientation === 'white' ? 'black' : 'white';
          }
        }
        const gameOverEl = document.querySelector(sel.gameOver) as HTMLElement | null;
        const gameOverRect = gameOverEl?.getBoundingClientRect();
        const gameOverText =
          gameOverEl && gameOverRect && gameOverRect.width > 0 && gameOverRect.height > 0
            ? (gameOverEl.textContent ?? '')
            : undefined;
        const resultTexts: string[] = [];
        for (const el of Array.from(document.querySelectorAll(sel.resultMarkers))) {
          const rect = (el as HTMLElement).getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          const text = (el.textContent ?? '').trim();
          if (text) resultTexts.push(text.slice(0, 160));
        }
        const moveListContainer = document.querySelector(
          '.move-list-wrapper-component, wc-simple-move-list, .vertical-move-list',
        );
        if (moveListContainer) {
          const tailText = (moveListContainer.textContent ?? '').trim().slice(-60);
          if (/(?:1\s*-\s*0|0\s*-\s*1|½\s*-\s*½|1\/2\s*-\s*1\/2|won by|draw by|aborted)/i.test(tailText)) {
            resultTexts.push(tailText);
          }
        }
        const hasInGameActions = Array.from(document.querySelectorAll('button,[role=button]')).some(
          (el) => {
            const label = (el.textContent?.trim() || el.getAttribute('aria-label')?.trim() || '');
            if (!/^(resign|abort|draw|offer draw)$/i.test(label)) return false;
            const r = (el as HTMLElement).getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          },
        );
        const hasPostGameButtons = Array.from(document.querySelectorAll('button,[role=button]')).some(
          (el) => {
            if (
              el.getAttribute('role') === 'tab' ||
              Boolean(
                el.closest(
                  '[role="tab"], [role="tablist"], nav, header, .tabs-component, .nav-menu-area',
                ),
              )
            ) {
              return false;
            }
            const label = (el.textContent?.trim() || el.getAttribute('aria-label')?.trim() || '');
            if (!/^(?:rematch|new\s+game|new\s+\d+\s*(?:min|\|\s*\d+))$/i.test(label)) return false;
            const r = (el as HTMLElement).getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          },
        );
        const clockEls = Array.from(document.querySelectorAll(sel.clock))
          .map((el) => ({
            el: el as HTMLElement,
            rect: (el as HTMLElement).getBoundingClientRect(),
            text: (el.textContent ?? '').trim(),
          }))
          .filter((c) => c.rect.width > 0 && c.rect.height > 0 && /\d+:\d{2}/.test(c.text));
        let topClockText: string | undefined;
        let bottomClockText: string | undefined;
        if (clockEls.length >= 2) {
          clockEls.sort((a, b) => a.rect.top - b.rect.top);
          topClockText = clockEls[0]!.text;
          bottomClockText = clockEls[clockEls.length - 1]!.text;
        } else if (clockEls.length === 1) {
          const only = clockEls[0]!;
          if (only.el.closest('.clock-top, .board-layout-top, [class*="top"]')) {
            topClockText = only.text;
          } else {
            bottomClockText = only.text;
          }
        }
        return {
          bodyText,
          orientation,
          sanMoves,
          hasMoveList: nodes.length > 0,
          pieceClasses,
          activeTurn,
          gameOverText,
          resultTexts,
          hasPostGameButtons,
          hasInGameActions,
          topClockText,
          bottomClockText,
        } as const;
      }, {
        board: SELECTORS.board,
        flipped: SELECTORS.flipped,
        moveNodes: SELECTORS.moveNodes,
        moveNodesFallback: SELECTORS.moveNodesFallback,
        clock: SELECTORS.clock,
        gameOver: SELECTORS.gameOver,
        resultMarkers: SELECTORS.resultMarkers,
      });
      const boardPlacement = buildBoardPlacementFromPieces(dom.pieceClasses);
      return {
        url,
        bodyText: dom.bodyText,
        hasCaptchaFrame,
        captchaFrameUrl,
        orientation: dom.orientation,
        sanMoves: dom.sanMoves,
        hasMoveList: dom.hasMoveList,
        boardPlacement,
        activeTurn: dom.activeTurn,
        status: 'ongoing',
        gameOverText: dom.gameOverText,
        resultTexts: dom.resultTexts,
        hasPostGameButtons: dom.hasPostGameButtons,
        hasInGameActions: dom.hasInGameActions,
        topClockText: dom.topClockText,
        bottomClockText: dom.bottomClockText,
      };
    },
    boardBox: async () => {
      const board = pwPage.locator(SELECTORS.board).first();
      const box = await board.boundingBox();
      return box ? { x: box.x, y: box.y, width: box.width, height: box.height } : null;
    },
    clickAt: async (x: number, y: number) => {
      await pwPage.mouse.click(x, y);
    },
    clickPromotion: async (piece: 'q' | 'r' | 'b' | 'n') => {
      await pwPage.locator(SELECTORS.promotion(piece)).first().click({ timeout: 3000 });
    },
    clickRematch: async () => {
      const btn = pwPage.getByRole('button', { name: SELECTORS.rematch }).first();
      if ((await btn.count()) === 0) return false;
      await btn.click();
      return true;
    },
    clickNewGame: async () => {
      let btn = pwPage.getByRole('button', { name: SELECTORS.newGame }).first();
      if ((await btn.count()) === 0) {
        btn = pwPage.locator(SELECTORS.startGameButton).first();
      }
      if ((await btn.count()) === 0) return false;
      await btn.click();
      return true;
    },
    clickPlayAsGuest: async () => {
      // Harmless initial guest choice button/link only; never touches CAPTCHA or anti-bot frames.
      const guestNameRe = /play as (?:a )?guest|main sebagai tamu|tamu/i;
      const candidates = [
        pwPage.locator(SELECTORS.guestButton).first(),
        pwPage.getByRole('button', { name: guestNameRe }).first(),
        pwPage.getByRole('link', { name: guestNameRe }).first(),
      ];
      for (const loc of candidates) {
        if ((await loc.count()) > 0 && (await loc.isVisible())) {
          await loc.click({ timeout: 3000 });
          return true;
        }
      }
      return false;
    },
    // LIVE-CHECK: text/role locators for chess.com /play/online, with locale-agnostic DOM fallbacks from .chesscom-debug/elements.json.
    selectTimeControl: async (tc: TimeControl) => {
      const click = async (loc: ReturnType<typeof pwPage.locator>): Promise<boolean> => {
        if ((await loc.count()) === 0) return false;
        await loc.click({ timeout: 3000 });
        return true;
      };
      const guest = /^(play|continue) as guest$/i;
      // Plain guest-continue only; CAPTCHA/Cloudflare gates are detected elsewhere and never bypassed.
      await click(pwPage.getByRole('button', { name: guest }).first()).catch(() => false);
      await click(pwPage.getByRole('link', { name: guest }).first()).catch(() => false);
      let picker = pwPage.getByRole('button', { name: /^\s*\d+(\s*\|\s*\d+)?\s*min\b/i }).first();
      if ((await picker.count()) === 0) {
        picker = pwPage.locator(SELECTORS.timeControlDropdown).first();
      }
      if ((await picker.count()) === 0) return false;
      await picker.click({ timeout: 3000 });
      const ui = TIME_CONTROL_UI[tc];
      await click(pwPage.getByRole('button', { name: new RegExp(`^${ui.label}$`, 'i') }).first()).catch(() => false);
      let chosen = false;
      for (const opt of ui.options) {
        const loc = pwPage.getByRole('button', { name: new RegExp(`^\\s*${opt}\\s*min\\s*$`, 'i') }).first();
        if (await click(loc).catch(() => false)) {
          chosen = true;
          break;
        }
      }
      if (!chosen) {
        for (const opt of ui.options) {
          const numRe = new RegExp(`\\b${opt}\\s*(?:\\|\\s*\\d+|\\+\\s*\\d*|min|mnt)?\\b`, 'i');
          const loc = pwPage
            .getByRole('button', { name: numRe })
            .and(pwPage.locator(':not(.cc-dropdown-button-full)'))
            .first();
          if (await click(loc).catch(() => false)) {
            chosen = true;
            break;
          }
        }
      }
      if (!chosen) return false;
      const started = await click(pwPage.getByRole('button', { name: /^play$/i }).first()).catch(() => false);
      if (!started) {
        await click(pwPage.locator(SELECTORS.startGameButton).first()).catch(() => false);
      }
      return true;
    },
    // LIVE-CHECK: chess.com live-game evidence (visible board plus live URL, move list, or in-game action button, with zero game-over signals).
    isGameLive: async () => {
      const currentUrl = pwPage.url();
      const hasLiveUrl = LIVE_GAME_URL_RE.test(currentUrl);
      const probe = await pwPage.evaluate(
        (sel) => {
          const board = document.querySelector(sel.board) as HTMLElement | null;
          if (!board) return { live: false as const };
          const boardRect = board.getBoundingClientRect();
          if (boardRect.width <= 0 || boardRect.height <= 0) return { live: false as const };
          const orientation: 'white' | 'black' = board.classList.contains(sel.flipped) ? 'black' : 'white';
          const moveCount =
            document.querySelectorAll(sel.moveNodes).length ||
            document.querySelectorAll(sel.moveNodesFallback).length;
          const hasInGameBtn = Array.from(document.querySelectorAll('button,[role=button]')).some((el) => {
            const label = (el.textContent?.trim() || el.getAttribute('aria-label')?.trim() || '');
            if (!/^(resign|abort|draw|offer draw)$/i.test(label)) return false;
            const r = (el as HTMLElement).getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });
          if (!sel.hasLiveUrl && moveCount === 0 && !hasInGameBtn) {
            return { live: false as const };
          }
          const gameOverEl = document.querySelector(sel.gameOver) as HTMLElement | null;
          const gameOverRect = gameOverEl?.getBoundingClientRect();
          const gameOverText =
            gameOverEl && gameOverRect && gameOverRect.width > 0 && gameOverRect.height > 0
              ? (gameOverEl.textContent ?? '')
              : undefined;
          const resultTexts: string[] = [];
          for (const el of Array.from(document.querySelectorAll(sel.resultMarkers))) {
            const rect = (el as HTMLElement).getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            const text = (el.textContent ?? '').trim();
            if (text) resultTexts.push(text.slice(0, 160));
          }
          const moveListContainer = document.querySelector(
            '.move-list-wrapper-component, wc-simple-move-list, .vertical-move-list',
          );
          if (moveListContainer) {
            const tailText = (moveListContainer.textContent ?? '').trim().slice(-60);
            if (/(?:1\s*-\s*0|0\s*-\s*1|½\s*-\s*½|1\/2\s*-\s*1\/2|won by|draw by|aborted)/i.test(tailText)) {
              resultTexts.push(tailText);
            }
          }
          const hasPostGameButtons = Array.from(document.querySelectorAll('button,[role=button]')).some(
            (el) => {
              if (
                el.getAttribute('role') === 'tab' ||
                Boolean(
                  el.closest(
                    '[role="tab"], [role="tablist"], nav, header, .tabs-component, .nav-menu-area',
                  ),
                )
              ) {
                return false;
              }
              const label = (el.textContent?.trim() || el.getAttribute('aria-label')?.trim() || '');
              if (!/^(?:rematch|new\s+game|new\s+\d+\s*(?:min|\|\s*\d+))$/i.test(label)) return false;
              const r = (el as HTMLElement).getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            },
          );
          const clockEls = Array.from(document.querySelectorAll(sel.clock))
            .map((el) => ({
              el: el as HTMLElement,
              rect: (el as HTMLElement).getBoundingClientRect(),
              text: (el.textContent ?? '').trim(),
            }))
            .filter((c) => c.rect.width > 0 && c.rect.height > 0 && /\d+:\d{2}/.test(c.text));
          let topClockText: string | undefined;
          let bottomClockText: string | undefined;
          if (clockEls.length >= 2) {
            clockEls.sort((a, b) => a.rect.top - b.rect.top);
            topClockText = clockEls[0]!.text;
            bottomClockText = clockEls[clockEls.length - 1]!.text;
          } else if (clockEls.length === 1) {
            const only = clockEls[0]!;
            if (only.el.closest('.clock-top, .board-layout-top, [class*="top"]')) {
              topClockText = only.text;
            } else {
              bottomClockText = only.text;
            }
          }
          return {
            live: true as const,
            orientation,
            hasMoveList: moveCount > 0,
            gameOverText,
            resultTexts,
            hasPostGameButtons,
            hasInGameActions: hasInGameBtn,
            topClockText,
            bottomClockText,
          };
        },
        {
          board: SELECTORS.board,
          flipped: SELECTORS.flipped,
          moveNodes: SELECTORS.moveNodes,
          moveNodesFallback: SELECTORS.moveNodesFallback,
          clock: SELECTORS.clock,
          gameOver: SELECTORS.gameOver,
          resultMarkers: SELECTORS.resultMarkers,
          hasLiveUrl,
        },
      );
      if (!probe.live) return false;
      const detectedOver = detectChessComGameOver({
        url: currentUrl,
        orientation: probe.orientation,
        hasMoveList: probe.hasMoveList,
        gameOverText: probe.gameOverText,
        resultTexts: probe.resultTexts,
        hasPostGameButtons: probe.hasPostGameButtons,
        hasInGameActions: probe.hasInGameActions,
        topClockText: probe.topClockText,
        bottomClockText: probe.bottomClockText,
      });
      return detectedOver === null;
    },
    dumpDiagnostics: async (dir: string) => {
      await pwPage.screenshot({ path: resolve(dir, 'screenshot.png') });
      const items = await pwPage.evaluate(() =>
        Array.from(document.querySelectorAll('button,[role=button],a,[data-cy]'))
          .filter((el) => (el as HTMLElement).offsetParent !== null)
          .slice(0, 200)
          .map((el) => ({
            tag: el.tagName.toLowerCase(),
            text: (el.textContent ?? '').trim().slice(0, 120),
            classes: el.getAttribute('class') ?? '',
            ariaLabel: el.getAttribute('aria-label') ?? '',
            data: Object.fromEntries(
              Array.from(el.attributes)
                .filter((a) => a.name.startsWith('data-'))
                .map((a) => [a.name, a.value]),
            ),
          })),
      );
      await writeFile(resolve(dir, 'elements.json'), JSON.stringify({ url: pwPage.url(), items }, null, 2));
    },
    pressEscape: async () => {
      await pwPage.keyboard.press('Escape');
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
  private readonly manualStart: boolean;
  private readonly waitForManualReady: (signal?: AbortSignal) => Promise<void>;
  private readonly installBrowser: (signal?: AbortSignal) => Promise<void>;
  private readonly launcher: ChessComLauncher;
  private readonly pollIntervalMs: number;
  private readonly confirmAttempts: number;
  private readonly startTimeoutMs: number;

  private ctx: ChessComContext | null = null;
  private state: GameState | null = null;
  private lastUrl = '';
  private lastSanKey = '';
  private locked = false;

  private unlock(): void {
    if (this.locked) activeProfiles.delete(this.userDataDir);
    this.locked = false;
  }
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
    this.manualStart = Boolean(opts.manualStart);
    this.waitForManualReady = opts.waitForManualReady ?? defaultWaitForManualReady;
    this.installBrowser = opts.installBrowser ?? defaultInstallBrowser;
    this.launcher = opts.launcher ?? defaultPlaywrightLauncher;
    this.pollIntervalMs = opts.pollIntervalMs ?? 500;
    this.confirmAttempts = opts.confirmAttempts ?? 10;
    this.startTimeoutMs = opts.startTimeoutMs ?? 120_000;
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

  private async readVerifiedState(page: ChessComPage, checkLive = true): Promise<GameState> {
    const snap = await page.readSnapshot();
    this.lastUrl = snap.url;
    const detectedOver =
      snap.status === 'ongoing'
        ? detectChessComGameOver({
            url: snap.url,
            orientation: snap.orientation,
            sanMoves: snap.sanMoves,
            hasMoveList: snap.hasMoveList,
            gameOverText: snap.gameOverText,
            resultTexts: snap.resultTexts,
            hasPostGameButtons: snap.hasPostGameButtons,
            hasInGameActions: snap.hasInGameActions,
            topClockText: snap.topClockText,
            bottomClockText: snap.bottomClockText,
          })
        : null;
    const over = detectedOver ?? snap;
    const sanKey = snap.sanMoves.join(' ');
    if (snap.sanMoves.length > 0 && sanKey !== this.lastSanKey) {
      this.lastSanKey = sanKey;
      console.log(`[chess] moves (${snap.sanMoves.length}): ${sanKey}`);
    }
    const next = resolveStateWithBoardSync({
      gameId: extractGameId(snap.url),
      myColor: snap.orientation,
      sanMoves: snap.sanMoves,
      status: over.status,
      winner: over.winner,
      boardPlacement: snap.boardPlacement,
      activeTurn: snap.activeTurn,
      prevState: this.state,
    });
    if (checkLive && page.isGameLive && next.status === 'ongoing' && !(await page.isGameLive())) {
      next.turn = next.myColor === 'white' ? 'black' : 'white';
    }
    this.state = next;
    return next;
  }

  private async tryDumpDiagnostics(page: ChessComPage): Promise<string> {
    if (!page.dumpDiagnostics) return '';
    const dir = resolve(CHESSCOM_DEBUG_DIR);
    try {
      await mkdir(dir, { recursive: true });
      await page.dumpDiagnostics(dir);
      return `; diagnostics in ${dir}`;
    } catch {
      return '; diagnostics dump failed';
    }
  }

  private async waitForGameLive(
    page: ChessComPage,
    signal?: AbortSignal,
    requireFreshOngoing = false,
    initialGuestClicked = false,
    onPhase?: (phase: AdapterPhase) => void,
    excludeGameId?: string,
  ): Promise<GameState> {
    const deadline = Date.now() + this.startTimeoutMs;
    onPhase?.('matchmaking');
    console.log('[chess] matchmaking...');
    let guestClicked = initialGuestClicked || requireFreshOngoing;
    const shouldExcludeId = Boolean(excludeGameId && excludeGameId !== 'chesscom-session');
    while (true) {
      if (signal?.aborted) {
        throw abortError(signal);
      }
      try {
        if (!guestClicked && page.clickPlayAsGuest) {
          guestClicked = await page.clickPlayAsGuest();
        }
        const next = await this.readVerifiedState(page, false);
        const isFreshId = shouldExcludeId && next.gameId !== excludeGameId;
        const isOpeningState =
          next.moves.length === 0 || (next.moves.length === 1 && next.myColor === 'black');
        const ready =
          !requireFreshOngoing ||
          (next.status === 'ongoing' && (isFreshId || (!shouldExcludeId && isOpeningState)));
        if (ready && (await page.isGameLive!())) {
          return next;
        }
      } catch (err) {
        if (isTransientParseError(err)) {
          console.warn(
            `[chess] transient parse error while waiting for game: ${err instanceof Error ? err.message : String(err)}`,
          );
        } else if (!isTransientNavigationError(err)) {
          throw err;
        }
      }
      if (signal?.aborted) {
        throw abortError(signal);
      }
      if (Date.now() >= deadline) {
        const diag = await this.tryDumpDiagnostics(page);
        throw new ChessComGameStartTimeoutError(this.startTimeoutMs, page.url(), diag);
      }
      await sleep(this.pollIntervalMs, signal);
    }
  }

  async startMatch(
    _timeControl: TimeControl,
    signal?: AbortSignal,
    onPhase?: (phase: AdapterPhase) => void,
  ): Promise<GameState> {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    // Always headed (headless: false); never stealth or bypass anti-bot controls.
    if (activeProfiles.has(this.userDataDir)) {
      throw new Error(`Chess.com profile "${this.userDataDir}" is already in use by another adapter`);
    }
    activeProfiles.add(this.userDataDir);
    this.locked = true;
    try {
      this.ctx = await this.launchContext(signal);
    } catch (err) {
      this.unlock();
      throw err;
    }
    if (signal?.aborted) {
      await this.close();
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    const { page } = this.ctx;
    try {
      await page.goto(`${this.baseUrl}/play/online`);
      if (this.manualStart) {
        onPhase?.('matchmaking');
        await this.waitForManualReady(signal);
        const state = await this.readVerifiedState(page, false);
        if (page.isGameLive && !(await page.isGameLive())) {
          throw new ChessComGameStartTimeoutError(
            0,
            page.url(),
            '; game not live yet after manual start signal',
          );
        }
        return state;
      }
      let guestClicked = false;
      if (page.clickPlayAsGuest) {
        try {
          guestClicked = await page.clickPlayAsGuest();
        } catch (err) {
          if (!isTransientNavigationError(err)) {
            throw err;
          }
        }
      }
      let first: GameState | null = null;
      try {
        first = await this.readVerifiedState(page, false);
      } catch (err) {
        if (page.isGameLive && isTransientStateError(err)) {
          console.warn(
            `[chess] transient state error before matchmaking: ${err instanceof Error ? err.message : String(err)}`,
          );
        } else {
          throw err;
        }
      }
      if (page.selectTimeControl && !(await page.selectTimeControl(_timeControl))) {
        const diag = await this.tryDumpDiagnostics(page);
        throw new ChessComUnsupportedError(
          `Chess.com time control "${_timeControl}" selector not found (SELECTORS.timeControl) at ${page.url()}${diag}`,
        );
      }
      if (page.isGameLive) {
        return await this.waitForGameLive(page, signal, false, guestClicked, onPhase);
      }
      return first!;
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  async isLive(): Promise<boolean> {
    if (!this.ctx) return false;
    if (!this.ctx.page.isGameLive) {
      return this.state?.status === 'ongoing';
    }
    try {
      return await this.ctx.page.isGameLive();
    } catch (err) {
      if (isTransientNavigationError(err)) return false;
      throw err;
    }
  }

  async getState(): Promise<GameState> {
    if (!this.ctx) {
      throw new Error('Chess.com browser session is not started');
    }
    try {
      return await this.readVerifiedState(this.ctx.page);
    } catch (err) {
      if (isTransientStateError(err) && this.state) {
        console.warn(
          `[chess] transient state error in getState (keeping last synced state): ${err instanceof Error ? err.message : String(err)}`,
        );
        return this.state;
      }
      throw err;
    }
  }

  async waitForUpdate(signal?: AbortSignal): Promise<GameState> {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    if (!this.ctx || !this.state) {
      throw new Error('Chess.com browser session is not started');
    }
    const prevCount = this.state.moves.length;
    const prevPlacement = placementOf(this.state.fen);
    const prevStatus = this.state.status;
    const prevTurn = this.state.turn;

    while (!signal?.aborted) {
      try {
        const next = await this.readVerifiedState(this.ctx.page);
        if (
          next.moves.length !== prevCount ||
          placementOf(next.fen) !== prevPlacement ||
          next.status !== prevStatus ||
          next.turn !== prevTurn
        ) {
          return next;
        }
      } catch (err) {
        if (isTransientParseError(err)) {
          console.warn(
            `[chess] transient parse error while polling board: ${err instanceof Error ? err.message : String(err)}`,
          );
        } else if (!isTransientNavigationError(err)) {
          throw err;
        }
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

    if (this.state.turn !== this.state.myColor) {
      throw new ChessComNotYourTurnError(uci);
    }
    const chess = new Chess(this.state.fen);
    const from = uci.slice(0, 2);
    const to = uci.slice(2, 4);
    let promotion = uci.length > 4 ? (uci[4] as 'q' | 'r' | 'b' | 'n') : undefined;
    const moved = chess.move({ from, to, promotion });
    if (!moved) {
      throw new Error(`Illegal Chess.com move "${uci}" for FEN ${this.state.fen}`);
    }
    if (moved.promotion && !promotion) promotion = 'q';

    const { page } = this.ctx;
    const snap = await page.readSnapshot();

    let box = await page.boardBox();
    for (let i = 1; !box && i < this.confirmAttempts; i++) {
      await sleep(this.pollIntervalMs, signal);
      box = await page.boardBox();
    }
    if (!box) {
      throw new ChessComBoardError(page.url());
    }

    const fromPt = squareToCoords(from, box, this.state.myColor);
    const toPt = squareToCoords(to, box, this.state.myColor);
    await page.clickAt(fromPt.x, fromPt.y);
    await page.clickAt(toPt.x, toPt.y);
    if (promotion) {
      await page.clickPromotion(promotion);
    }

    const prevCount = this.state.moves.length;
    const prevPlacement = placementOf(this.state.fen);
    const confirm = async (): Promise<GameState | null> => {
      for (let attempt = 0; attempt < this.confirmAttempts; attempt++) {
        try {
          const next = await this.readVerifiedState(page, false);
          if (
            next.moves.length > prevCount ||
            placementOf(next.fen) !== prevPlacement ||
            next.status !== 'ongoing'
          ) {
            return next;
          }
        } catch (err) {
          if (isTransientParseError(err)) {
            console.warn(
              `[chess] transient parse error while confirming move "${uci}": ${err instanceof Error ? err.message : String(err)}`,
            );
          } else if (!isTransientNavigationError(err)) {
            throw err;
          }
        }
        if (attempt + 1 < this.confirmAttempts) {
          await sleep(this.pollIntervalMs, signal);
        }
      }
      return null;
    };
    const first = await confirm();
    if (first) return first;
    // Stale selection: clear it and retry once.
    if (page.pressEscape) {
      await page.pressEscape();
      await page.clickAt(fromPt.x, fromPt.y);
      await page.clickAt(toPt.x, toPt.y);
      if (promotion) await page.clickPromotion(promotion);
      const second = await confirm();
      if (second) return second;
    }
    throw new ChessComMoveNotAppliedError(uci);
  }

  async rematch(
    signal?: AbortSignal,
    onPhase?: (phase: AdapterPhase) => void,
  ): Promise<GameState | null> {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    if (!this.ctx) return null;
    const { page } = this.ctx;
    const prevGameId = this.state?.gameId;
    // One attempt each; never loop-click.
    const clicked = (await page.clickRematch()) || ((await page.clickNewGame?.()) ?? false);
    if (!clicked) return null;
    if (page.isGameLive) {
      return await this.waitForGameLive(page, signal, true, true, onPhase);
    }
    onPhase?.('matchmaking');
    const hasPrevId = Boolean(prevGameId && prevGameId !== 'chesscom-session');
    for (let attempt = 0; attempt < this.confirmAttempts; attempt++) {
      try {
        const next = await this.readVerifiedState(page);
        const isFreshId = hasPrevId && next.gameId !== prevGameId;
        const isOpeningState =
          next.moves.length === 0 || (next.moves.length === 1 && next.myColor === 'black');
        if (next.status === 'ongoing' && (isFreshId || isOpeningState)) {
          return next;
        }
      } catch (err) {
        if (isTransientParseError(err)) {
          console.warn(
            `[chess] transient parse error during rematch: ${err instanceof Error ? err.message : String(err)}`,
          );
        } else if (!isTransientNavigationError(err)) {
          throw err;
        }
      }
      await sleep(this.pollIntervalMs, signal);
    }
    return null;
  }

  async startNewGame(
    timeControl: TimeControl,
    signal?: AbortSignal,
    onPhase?: (phase: AdapterPhase) => void,
  ): Promise<GameState | null> {
    if (signal?.aborted) {
      throw abortError(signal);
    }
    if (!this.ctx) return null;
    const { page } = this.ctx;
    const prevGameId = this.state?.gameId;
    this.state = null;
    this.lastSanKey = '';

    if (this.manualStart) {
      onPhase?.('matchmaking');
      await this.waitForManualReady(signal);
      const state = await this.readVerifiedState(page, false);
      if (page.isGameLive && !(await page.isGameLive())) {
        throw new ChessComGameStartTimeoutError(
          0,
          page.url(),
          '; game not live yet after manual start signal',
        );
      }
      return state;
    }

    await page.goto(`${this.baseUrl}/play/online`);
    if (page.clickPlayAsGuest) {
      try {
        await page.clickPlayAsGuest();
      } catch (err) {
        if (!isTransientNavigationError(err)) {
          throw err;
        }
      }
    }
    if (page.selectTimeControl) {
      const selected = await page.selectTimeControl(timeControl);
      if (!selected) {
        const clicked = (await page.clickNewGame?.()) ?? false;
        if (!clicked) {
          const diag = await this.tryDumpDiagnostics(page);
          throw new ChessComUnsupportedError(
            `Chess.com time control "${timeControl}" selector not found (SELECTORS.timeControl) at ${page.url()}${diag}`,
          );
        }
      }
    } else {
      const clicked = (await page.clickNewGame?.()) ?? false;
      if (!clicked) return null;
    }

    if (page.isGameLive) {
      return await this.waitForGameLive(page, signal, true, true, onPhase, prevGameId);
    }
    onPhase?.('matchmaking');
    const shouldExcludeId = Boolean(prevGameId && prevGameId !== 'chesscom-session');
    for (let attempt = 0; attempt < this.confirmAttempts; attempt++) {
      try {
        const next = await this.readVerifiedState(page, false);
        const isFreshId = shouldExcludeId && next.gameId !== prevGameId;
        const isOpeningState =
          next.moves.length === 0 || (next.moves.length === 1 && next.myColor === 'black');
        if (next.status === 'ongoing' && (isFreshId || (!shouldExcludeId && isOpeningState))) {
          return next;
        }
      } catch (err) {
        if (isTransientParseError(err)) {
          console.warn(
            `[chess] transient parse error during startNewGame: ${err instanceof Error ? err.message : String(err)}`,
          );
        } else if (!isTransientNavigationError(err)) {
          throw err;
        }
      }
      await sleep(this.pollIntervalMs, signal);
    }
    return null;
  }

  previewUrl(): string {
    return this.ctx?.page.url() || this.lastUrl;
  }

  async close(): Promise<void> {
    const ctx = this.ctx;
    this.ctx = null;
    this.state = null;
    try {
      if (ctx) {
        await ctx.close();
      }
    } finally {
      this.unlock();
    }
  }
}
