import { Chess } from 'chess.js';
import type { FetchFn } from '../gateway.ts';
import type {
  AdapterPhase,
  BoardAdapter,
  Color,
  GameState,
  GameStatus,
  TimeControl,
} from './types.ts';

export class LichessNotYourTurnError extends Error {
  constructor(uci: string, gameId: string) {
    super(`Not our turn in Lichess game ${gameId}; refusing to play "${uci}"`);
    this.name = 'LichessNotYourTurnError';
  }
}

export class LichessMoveNotAppliedError extends Error {
  constructor(uci: string, gameId: string, timeoutMs: number) {
    super(`Lichess move "${uci}" in game ${gameId} was not confirmed within ${timeoutMs}ms`);
    this.name = 'LichessMoveNotAppliedError';
  }
}

export class LichessGameStartTimeoutError extends Error {
  constructor(timeoutMs: number, detail = '') {
    super(`Lichess game did not start within ${timeoutMs}ms${detail ? ` (${detail})` : ''}`);
    this.name = 'LichessGameStartTimeoutError';
  }
}

export interface LichessAdapterOptions {
  token: string;
  apiUrl?: string;
  opponent?: string;
  rematch?: boolean;
  confirmTimeoutMs?: number;
  rematchTimeoutMs?: number;
  fetchFn?: FetchFn;
}

const DEFAULT_CONFIRM_TIMEOUT_MS = 10_000;
const DEFAULT_REMATCH_TIMEOUT_MS = 30_000;

const CLOCK_BY_CONTROL: Record<TimeControl, { limit: number; increment: number }> = {
  bullet: { limit: 60, increment: 0 },
  blitz: { limit: 180, increment: 2 },
  rapid: { limit: 600, increment: 0 },
};

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

export function mapLichessStatus(status: string): GameStatus {
  switch (status) {
    case 'created':
    case 'started':
      return 'ongoing';
    case 'mate':
      return 'checkmate';
    case 'resign':
      return 'resign';
    case 'timeout':
    case 'outoftime':
      return 'timeout';
    case 'draw':
    case 'stalemate':
    case 'insufficient':
    case 'repetition':
    case 'fiftyMove':
    case 'agreement':
    case 'unknownFinish':
      return 'draw';
    case 'aborted':
    case 'noStart':
    default:
      return 'aborted';
  }
}

export function buildGameState(
  gameId: string,
  myColor: Color,
  initialFen: string | undefined,
  movesStr: string,
  lichessStatus: string,
  winner?: Color,
): GameState {
  const baseFen = !initialFen || initialFen === 'startpos' ? START_FEN : initialFen;
  const chess = new Chess(baseFen);
  const moves = movesStr.trim() ? movesStr.trim().split(/\s+/) : [];

  for (const uci of moves) {
    const from = uci.slice(0, 2);
    const to = uci.slice(2, 4);
    const promotion = uci.length > 4 ? uci[4] : undefined;
    const moved = chess.move({ from, to, promotion });
    if (!moved) {
      throw new Error(`Invalid move "${uci}" in Lichess game ${gameId}`);
    }
  }

  return {
    gameId,
    fen: chess.fen(),
    turn: chess.turn() === 'w' ? 'white' : 'black',
    myColor,
    status: mapLichessStatus(lichessStatus),
    winner,
    lastMoveUci: moves[moves.length - 1],
    moves,
  };
}

export async function readNdjsonStream(
  body: ReadableStream<Uint8Array>,
  onObject: (obj: Record<string, unknown>) => boolean | void | Promise<boolean | void>,
  signal?: AbortSignal,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    while (!signal?.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) {
          const obj = JSON.parse(line) as Record<string, unknown>;
          if ((await onObject(obj)) === true) return;
        }
        nl = buffer.indexOf('\n');
      }
    }

    buffer += decoder.decode();
    const tail = buffer.trim();
    if (tail && !signal?.aborted) {
      await onObject(JSON.parse(tail) as Record<string, unknown>);
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await reader.cancel().catch(() => {});
  }
}

function linkAbort(parent?: AbortSignal): { controller: AbortController; cleanup: () => void } {
  const controller = new AbortController();
  const onAbort = () => controller.abort(parent?.reason);
  if (parent) {
    if (parent.aborted) {
      controller.abort(parent.reason);
    } else {
      parent.addEventListener('abort', onAbort, { once: true });
    }
  }
  return {
    controller,
    cleanup: () => parent?.removeEventListener('abort', onAbort),
  };
}

export class LichessBotAdapter implements BoardAdapter {
  readonly name = 'lichess';
  private readonly token: string;
  private readonly apiUrl: string;
  private readonly configuredOpponent: string;
  private readonly rematchEnabled: boolean;
  private readonly confirmTimeoutMs: number;
  private readonly rematchTimeoutMs: number;
  private readonly fetchFn: FetchFn;

  private botId = '';
  private gameId = '';
  private myColor: Color = 'white';
  private initialFen = START_FEN;
  private lastOpponent = '';
  private lastTimeControl: TimeControl = 'blitz';
  private state: GameState | null = null;
  private version = 0;

  private eventAbort: AbortController | null = null;
  private gameAbort: AbortController | null = null;
  private gameStreamTask: Promise<void> | null = null;
  private waiters: Array<{ afterVersion: number; resolve: (s: GameState) => void; reject: (e: unknown) => void }> = [];
  private streamError: unknown = null;

  constructor(opts: LichessAdapterOptions) {
    if (!opts.token.trim()) {
      throw new Error('LICHESS_TOKEN is required when BOARD_ADAPTER=lichess');
    }
    this.token = opts.token.trim();
    this.apiUrl = (opts.apiUrl || 'https://lichess.org').replace(/\/+$/, '');
    this.configuredOpponent = (opts.opponent || '').trim();
    this.rematchEnabled = opts.rematch ?? false;
    this.confirmTimeoutMs = opts.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS;
    this.rematchTimeoutMs = opts.rematchTimeoutMs ?? DEFAULT_REMATCH_TIMEOUT_MS;
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      ...extra,
    };
  }

  private async ensureBotId(signal?: AbortSignal): Promise<string> {
    if (this.botId) return this.botId;
    const res = await this.fetchFn(`${this.apiUrl}/api/account`, {
      headers: this.headers(),
      signal,
    });
    if (!res.ok) {
      throw new Error(`Lichess GET /api/account failed (${res.status})`);
    }
    const account = (await res.json()) as { id?: string };
    if (!account.id) {
      throw new Error('Lichess /api/account response missing id');
    }
    this.botId = account.id.toLowerCase();
    return this.botId;
  }

  private async challenge(opponent: string, timeControl: TimeControl, signal?: AbortSignal): Promise<string | undefined> {
    const clock = CLOCK_BY_CONTROL[timeControl];
    const body = new URLSearchParams({
      rated: 'false',
      'clock.limit': String(clock.limit),
      'clock.increment': String(clock.increment),
      variant: 'standard',
    });
    const res = await this.fetchFn(`${this.apiUrl}/api/bot/challenge/${encodeURIComponent(opponent)}`, {
      method: 'POST',
      headers: this.headers({ 'Content-Type': 'application/x-www-form-urlencoded' }),
      body: body.toString(),
      signal,
    });
    if (!res.ok) {
      throw new Error(`Lichess challenge to "${opponent}" failed (${res.status})`);
    }
    try {
      const payload = (await res.json()) as { id?: string; challenge?: { id?: string } };
      return payload.challenge?.id || payload.id;
    } catch {
      return undefined;
    }
  }

  private async acceptChallenge(challengeId: string, signal?: AbortSignal): Promise<void> {
    const res = await this.fetchFn(`${this.apiUrl}/api/bot/challenge/${encodeURIComponent(challengeId)}/accept`, {
      method: 'POST',
      headers: this.headers(),
      signal,
    });
    if (!res.ok) {
      throw new Error(`Lichess accept challenge "${challengeId}" failed (${res.status})`);
    }
  }

  private async waitForGameStart(
    signal?: AbortSignal,
    declineTarget?: { opponent: string; getChallengeId: () => string | undefined },
    excludeGameId?: string,
  ): Promise<string | null> {
    const res = await this.fetchFn(`${this.apiUrl}/api/stream/event`, {
      headers: this.headers({ Accept: 'application/x-ndjson' }),
      signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`Lichess GET /api/stream/event failed (${res.status})`);
    }

    let foundGameId = '';
    let declined = false;
    await readNdjsonStream(
      res.body,
      async (obj) => {
        if (obj.type === 'gameStart') {
          const game = obj.game as { gameId?: string; id?: string } | undefined;
          const id = game?.gameId || game?.id;
          if (id && id !== excludeGameId) {
            foundGameId = id;
            return true;
          }
        } else if (obj.type === 'challenge' && !this.configuredOpponent) {
          const ch = obj.challenge as { id?: string; variant?: { key?: string } } | undefined;
          if (ch?.id && (!ch.variant?.key || ch.variant.key === 'standard')) {
            await this.acceptChallenge(ch.id, signal);
          }
        } else if (obj.type === 'challengeDeclined' && declineTarget) {
          const ch = obj.challenge as { id?: string; destUser?: { id?: string; name?: string } } | undefined;
          const destId = (ch?.destUser?.id || ch?.destUser?.name || '').toLowerCase();
          const challengeId = declineTarget.getChallengeId();
          const idMatches = Boolean(challengeId && ch?.id === challengeId);
          const oppMatches = Boolean(declineTarget.opponent && destId === declineTarget.opponent.toLowerCase());
          const noDetails = !ch?.id && !destId;
          if (idMatches || oppMatches || noDetails) {
            declined = true;
            return true;
          }
        }
        return false;
      },
      signal,
    );

    if (declined) {
      return null;
    }
    if (!foundGameId) {
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      }
      throw new Error('Lichess event stream ended before gameStart');
    }
    return foundGameId;
  }

  private updateState(next: GameState, controller: AbortController): void {
    if (this.gameAbort !== controller) return;
    this.state = next;
    this.version += 1;
    const pending = this.waiters;
    this.waiters = [];
    for (const w of pending) {
      if (this.version > w.afterVersion) {
        w.resolve(next);
      } else {
        this.waiters.push(w);
      }
    }
  }

  private failWaiters(err: unknown): void {
    this.streamError = err;
    const pending = this.waiters;
    this.waiters = [];
    for (const w of pending) {
      w.reject(err);
    }
  }

  // shortcut: single-game NDJSON stream with no reconnect backoff; upgrade for long unattended sessions.
  private startGameStream(gameId: string, parentSignal?: AbortSignal): Promise<GameState> {
    this.gameAbort?.abort();
    const { controller, cleanup } = linkAbort(parentSignal);
    this.gameAbort = controller;
    this.streamError = null;
    this.version = 0;
    this.state = null;
    this.gameId = gameId;

    const firstState = new Promise<GameState>((resolve, reject) => {
      let settled = false;
      this.gameStreamTask = (async () => {
        try {
          const res = await this.fetchFn(`${this.apiUrl}/api/bot/game/stream/${encodeURIComponent(gameId)}`, {
            headers: this.headers({ Accept: 'application/x-ndjson' }),
            signal: controller.signal,
          });
          if (!res.ok || !res.body) {
            throw new Error(`Lichess GET /api/bot/game/stream/${gameId} failed (${res.status})`);
          }

          await readNdjsonStream(
            res.body,
            (obj) => {
              if (this.gameAbort !== controller) return true;
              if (obj.type === 'gameFull') {
                const white = obj.white as { id?: string } | undefined;
                const black = obj.black as { id?: string } | undefined;
                const whiteId = (white?.id || '').toLowerCase();
                const blackId = (black?.id || '').toLowerCase();
                if (whiteId === this.botId) {
                  this.myColor = 'white';
                } else if (blackId === this.botId) {
                  this.myColor = 'black';
                } else {
                  throw new Error(
                    `Lichess game ${gameId} does not include bot "${this.botId}" (white="${whiteId}", black="${blackId}")`,
                  );
                }
                this.lastOpponent = this.myColor === 'white' ? blackId : whiteId;
                this.initialFen = typeof obj.initialFen === 'string' ? obj.initialFen : START_FEN;

                const st = (obj.state ?? {}) as { moves?: string; status?: string; winner?: Color };
                const next = buildGameState(
                  gameId,
                  this.myColor,
                  this.initialFen,
                  st.moves ?? '',
                  st.status ?? 'started',
                  st.winner,
                );
                this.updateState(next, controller);
                if (!settled) {
                  settled = true;
                  resolve(next);
                }
              } else if (obj.type === 'gameState') {
                const next = buildGameState(
                  gameId,
                  this.myColor,
                  this.initialFen,
                  typeof obj.moves === 'string' ? obj.moves : '',
                  typeof obj.status === 'string' ? obj.status : 'started',
                  obj.winner as Color | undefined,
                );
                this.updateState(next, controller);
                if (!settled) {
                  settled = true;
                  resolve(next);
                }
              }
            },
            controller.signal,
          );
          if (this.gameAbort !== controller) {
            if (!settled) {
              settled = true;
              reject(parentSignal?.reason ?? new DOMException('Aborted', 'AbortError'));
            }
            return;
          }
          if (controller.signal.aborted) {
            const err = parentSignal?.reason ?? new DOMException('Aborted', 'AbortError');
            if (!settled) {
              settled = true;
              reject(err);
            }
            this.failWaiters(err);
            return;
          }
          if (!this.state || this.state.status === 'ongoing') {
            const err = new Error(
              !this.state
                ? `Lichess game stream ${gameId} ended before gameFull`
                : `Lichess game stream ${gameId} ended unexpectedly while game was ongoing`,
            );
            if (!settled) {
              settled = true;
              reject(err);
            }
            this.failWaiters(err);
          }
        } catch (err) {
          if (this.gameAbort !== controller) {
            if (!settled) {
              settled = true;
              reject(parentSignal?.reason ?? err);
            }
            return;
          }
          if (!settled) {
            settled = true;
            reject(err);
          }
          this.failWaiters(err);
        } finally {
          cleanup();
        }
      })();
    });

    return firstState;
  }

  private async awaitGameStartAround(
    action: () => Promise<void>,
    signal?: AbortSignal,
    declineTarget?: { opponent: string; getChallengeId: () => string | undefined },
    excludeGameId?: string,
  ): Promise<string | null> {
    const { controller, cleanup } = linkAbort(signal);
    this.eventAbort = controller;
    const startPromise = this.waitForGameStart(controller.signal, declineTarget, excludeGameId);
    startPromise.catch(() => {});
    try {
      await action();
      return await startPromise;
    } finally {
      if (this.eventAbort === controller) {
        this.eventAbort = null;
      }
      controller.abort();
      cleanup();
    }
  }

  async startMatch(
    timeControl: TimeControl,
    signal?: AbortSignal,
    onPhase?: (phase: AdapterPhase) => void,
  ): Promise<GameState> {
    this.lastTimeControl = timeControl;
    await this.ensureBotId(signal);

    onPhase?.('matchmaking');
    // Subscribe to event stream before issuing challenge so gameStart is never missed.
    const gameId = await this.awaitGameStartAround(async () => {
      if (this.configuredOpponent) {
        await this.challenge(this.configuredOpponent, timeControl, signal);
      }
    }, signal);
    if (!gameId) {
      throw new Error('Lichess event stream ended before gameStart');
    }
    return this.startGameStream(gameId, signal);
  }

  async isLive(): Promise<boolean> {
    return this.state?.status === 'ongoing';
  }

  async getState(): Promise<GameState> {
    if (!this.state) {
      throw new Error('No active Lichess game');
    }
    return this.state;
  }

  async waitForUpdate(signal?: AbortSignal): Promise<GameState> {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    const currentVersion = this.version;
    if (this.streamError) throw this.streamError;

    return new Promise<GameState>((resolve, reject) => {
      const entry = {
        afterVersion: currentVersion,
        resolve: (s: GameState) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(s);
        },
        reject: (e: unknown) => {
          signal?.removeEventListener('abort', onAbort);
          reject(e);
        },
      };
      const onAbort = () => {
        this.waiters = this.waiters.filter((w) => w !== entry);
        reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(entry);
    });
  }

  async submitMove(uci: string, signal?: AbortSignal): Promise<GameState> {
    if (!this.gameId || !this.state) {
      throw new Error('No active Lichess game');
    }
    if (this.state.status !== 'ongoing') {
      throw new Error(`Lichess game ${this.gameId} is not ongoing (status="${this.state.status}")`);
    }
    if (this.state.turn !== this.state.myColor) {
      throw new LichessNotYourTurnError(uci, this.gameId);
    }

    const from = uci.slice(0, 2);
    const to = uci.slice(2, 4);
    const promotion = uci.length > 4 ? uci[4] : undefined;
    const chess = new Chess(this.state.fen);
    let moved = null;
    try {
      moved = uci.length >= 4 && uci.length <= 5 ? chess.move({ from, to, promotion }) : null;
    } catch {
      moved = null;
    }
    if (!moved) {
      throw new Error(`Illegal move "${uci}" in Lichess game ${this.gameId}`);
    }

    const gameId = this.gameId;
    const prevCount = this.state.moves.length;
    const res = await this.fetchFn(
      `${this.apiUrl}/api/bot/game/${encodeURIComponent(gameId)}/move/${encodeURIComponent(uci)}`,
      {
        method: 'POST',
        headers: this.headers(),
        signal,
      },
    );
    if (!res.ok) {
      throw new Error(`Lichess submit move "${uci}" failed (${res.status})`);
    }

    if (this.state.moves.length > prevCount || this.state.status !== 'ongoing') {
      return this.state;
    }

    const deadline = Date.now() + this.confirmTimeoutMs;
    while (this.state.moves.length <= prevCount && this.state.status === 'ongoing') {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new LichessMoveNotAppliedError(uci, gameId, this.confirmTimeoutMs);
      }
      const { controller, cleanup } = linkAbort(signal);
      const timer = setTimeout(
        () => controller.abort(new LichessMoveNotAppliedError(uci, gameId, this.confirmTimeoutMs)),
        remaining,
      );
      try {
        const next = await this.waitForUpdate(controller.signal);
        if (next.moves.length > prevCount || next.status !== 'ongoing') {
          return next;
        }
      } finally {
        clearTimeout(timer);
        cleanup();
      }
    }
    return this.state;
  }

  async rematch(
    signal?: AbortSignal,
    onPhase?: (phase: AdapterPhase) => void,
  ): Promise<GameState | null> {
    if (!this.rematchEnabled || !this.lastOpponent) {
      return null;
    }
    await this.ensureBotId(signal);
    onPhase?.('matchmaking');

    const prevGameId = this.gameId || undefined;
    let challengeId: string | undefined;
    const { controller, cleanup } = linkAbort(signal);
    const timer = setTimeout(
      () => controller.abort(new LichessGameStartTimeoutError(this.rematchTimeoutMs, 'rematch')),
      this.rematchTimeoutMs,
    );
    try {
      const gameId = await this.awaitGameStartAround(
        async () => {
          challengeId = await this.challenge(this.lastOpponent, this.lastTimeControl, controller.signal);
        },
        controller.signal,
        { opponent: this.lastOpponent, getChallengeId: () => challengeId },
        prevGameId,
      );
      if (!gameId) {
        return null;
      }
      return this.startGameStream(gameId, signal);
    } catch (err) {
      if (err instanceof LichessGameStartTimeoutError) {
        return null;
      }
      throw err;
    } finally {
      clearTimeout(timer);
      cleanup();
    }
  }

  async startNewGame(
    timeControl: TimeControl,
    signal?: AbortSignal,
    onPhase?: (phase: AdapterPhase) => void,
  ): Promise<GameState | null> {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    const prevGameId = this.gameId || undefined;
    this.eventAbort?.abort();
    this.eventAbort = null;
    this.gameAbort?.abort();
    await this.gameStreamTask?.catch(() => {});
    this.gameStreamTask = null;
    this.gameAbort = null;
    this.state = null;
    this.gameId = '';
    this.streamError = null;
    this.version = 0;
    this.lastTimeControl = timeControl;

    await this.ensureBotId(signal);
    onPhase?.('matchmaking');

    const targetOpponent = this.configuredOpponent || this.lastOpponent;
    if (targetOpponent) {
      let challengeId: string | undefined;
      const { controller, cleanup } = linkAbort(signal);
      const timer = setTimeout(
        () => controller.abort(new LichessGameStartTimeoutError(this.rematchTimeoutMs, 'new_game')),
        this.rematchTimeoutMs,
      );
      try {
        const gameId = await this.awaitGameStartAround(
          async () => {
            challengeId = await this.challenge(targetOpponent, timeControl, controller.signal);
          },
          controller.signal,
          { opponent: targetOpponent, getChallengeId: () => challengeId },
          prevGameId,
        );
        if (!gameId) {
          return null;
        }
        return this.startGameStream(gameId, signal);
      } catch (err) {
        if (err instanceof LichessGameStartTimeoutError) {
          return null;
        }
        throw err;
      } finally {
        clearTimeout(timer);
        cleanup();
      }
    }

    const gameId = await this.awaitGameStartAround(async () => {}, signal, undefined, prevGameId);
    if (!gameId) {
      return null;
    }
    return this.startGameStream(gameId, signal);
  }

  previewUrl(): string {
    return this.gameId ? `${this.apiUrl}/${this.gameId}` : '';
  }

  async close(): Promise<void> {
    this.eventAbort?.abort();
    this.eventAbort = null;
    this.gameAbort?.abort();
    await this.gameStreamTask?.catch(() => {});
    this.gameStreamTask = null;
    this.failWaiters(new DOMException('Adapter closed', 'AbortError'));
  }
}
