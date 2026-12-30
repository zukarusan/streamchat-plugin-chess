import { Chess } from 'chess.js';
import type { FetchFn } from '../gateway.ts';
import type { BoardAdapter, Color, GameState, GameStatus, TimeControl } from './types.ts';

export interface LichessAdapterOptions {
  token: string;
  apiUrl?: string;
  opponent?: string;
  rematch?: boolean;
  fetchFn?: FetchFn;
}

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
    case 'aborted':
    case 'noStart':
      return 'aborted';
    default:
      return 'draw';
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
  private readonly fetchFn: FetchFn;

  private botId = '';
  private gameId = '';
  private myColor: Color = 'white';
  private initialFen = START_FEN;
  private lastOpponent = '';
  private lastTimeControl: TimeControl = 'blitz';
  private state: GameState | null = null;
  private version = 0;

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

  private async challenge(opponent: string, timeControl: TimeControl, signal?: AbortSignal): Promise<void> {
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

  private async waitForGameStart(signal?: AbortSignal): Promise<string> {
    const res = await this.fetchFn(`${this.apiUrl}/api/stream/event`, {
      headers: this.headers({ Accept: 'application/x-ndjson' }),
      signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`Lichess GET /api/stream/event failed (${res.status})`);
    }

    let foundGameId = '';
    await readNdjsonStream(
      res.body,
      async (obj) => {
        if (obj.type === 'gameStart') {
          const game = obj.game as { gameId?: string; id?: string } | undefined;
          const id = game?.gameId || game?.id;
          if (id) {
            foundGameId = id;
            return true;
          }
        } else if (obj.type === 'challenge' && !this.configuredOpponent) {
          const ch = obj.challenge as { id?: string; variant?: { key?: string } } | undefined;
          if (ch?.id && (!ch.variant?.key || ch.variant.key === 'standard')) {
            await this.acceptChallenge(ch.id, signal);
          }
        }
        return false;
      },
      signal,
    );

    if (!foundGameId) {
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
                this.myColor = blackId === this.botId ? 'black' : 'white';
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
  ): Promise<string> {
    const { controller, cleanup } = linkAbort(signal);
    const startPromise = this.waitForGameStart(controller.signal);
    startPromise.catch(() => {});
    try {
      await action();
      return await startPromise;
    } finally {
      controller.abort();
      cleanup();
    }
  }

  async startMatch(timeControl: TimeControl, signal?: AbortSignal): Promise<GameState> {
    this.lastTimeControl = timeControl;
    await this.ensureBotId(signal);

    // Subscribe to event stream before issuing challenge so gameStart is never missed.
    const gameId = await this.awaitGameStartAround(async () => {
      if (this.configuredOpponent) {
        await this.challenge(this.configuredOpponent, timeControl, signal);
      }
    }, signal);
    return this.startGameStream(gameId, signal);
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
    const prevVersion = this.version;
    const res = await this.fetchFn(
      `${this.apiUrl}/api/bot/game/${encodeURIComponent(this.gameId)}/move/${encodeURIComponent(uci)}`,
      {
        method: 'POST',
        headers: this.headers(),
        signal,
      },
    );
    if (!res.ok) {
      throw new Error(`Lichess submit move "${uci}" failed (${res.status})`);
    }
    if (this.version > prevVersion && this.state) {
      return this.state;
    }
    return this.waitForUpdate(signal);
  }

  async rematch(signal?: AbortSignal): Promise<GameState | null> {
    if (!this.rematchEnabled || !this.lastOpponent) {
      return null;
    }
    await this.ensureBotId(signal);
    const gameId = await this.awaitGameStartAround(
      () => this.challenge(this.lastOpponent, this.lastTimeControl, signal),
      signal,
    );
    return this.startGameStream(gameId, signal);
  }

  previewUrl(): string {
    return this.gameId ? `${this.apiUrl}/${this.gameId}` : '';
  }

  async close(): Promise<void> {
    this.gameAbort?.abort();
    await this.gameStreamTask?.catch(() => {});
    this.gameStreamTask = null;
    this.failWaiters(new DOMException('Adapter closed', 'AbortError'));
  }
}
