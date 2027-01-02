import { describe, expect, test } from 'bun:test';
import {
  LichessBotAdapter,
  LichessMoveNotAppliedError,
  LichessNotYourTurnError,
  mapLichessStatus,
  readNdjsonStream,
} from '../src/adapters/lichess.ts';
import type { FetchFn } from '../src/gateway.ts';

function ndjsonStream(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
}

describe('readNdjsonStream', () => {
  test('parses split chunks and trailing line without newline', async () => {
    const seen: Record<string, unknown>[] = [];
    await readNdjsonStream(
      ndjsonStream(['{"a":1}\n{"b":', '2}\n\n{"c":3}']),
      (obj) => {
        seen.push(obj);
      },
    );
    expect(seen).toEqual([{ a: 1 }, { b: 2 }, { c: 3 }]);
  });
});

describe('LichessBotAdapter', () => {
  test('requires LICHESS_TOKEN', () => {
    expect(() => new LichessBotAdapter({ token: '  ' })).toThrow(/LICHESS_TOKEN/);
  });

  test('challenges opponent, streams gameFull/gameState, submits move, and rematches', async () => {
    const calls: Array<{ url: string; method: string; auth?: string | null; body?: string }> = [];
    let gameStreamCount = 0;

    let pushGameState!: () => void;
    const game1Body = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(
          enc.encode(
            `${JSON.stringify({
              type: 'gameFull',
              id: 'game123',
              initialFen: 'startpos',
              white: { id: 'mybot' },
              black: { id: 'rival' },
              state: { type: 'gameState', moves: '', status: 'started' },
            })}\n`,
          ),
        );
        pushGameState = () => {
          controller.enqueue(
            enc.encode(
              `${JSON.stringify({
                type: 'gameState',
                moves: 'e2e4',
                status: 'started',
              })}\n`,
            ),
          );
          controller.enqueue(
            enc.encode(
              `${JSON.stringify({
                type: 'gameState',
                moves: 'e2e4 e7e5',
                status: 'mate',
                winner: 'white',
              })}\n`,
            ),
          );
          controller.close();
        };
      },
    });

    const mockFetch: FetchFn = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        method,
        auth: headers.get('Authorization'),
        body: typeof init?.body === 'string' ? init.body : undefined,
      });

      if (url.endsWith('/api/account')) {
        return Response.json({ id: 'MyBot' });
      }
      if (url.endsWith('/api/stream/event')) {
        const nextId = gameStreamCount === 0 ? 'game123' : 'game456';
        return new Response(
          ndjsonStream([`${JSON.stringify({ type: 'gameStart', game: { gameId: nextId } })}\n`]),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/bot/challenge/rival')) {
        return Response.json({ ok: true });
      }
      if (url.endsWith('/api/bot/game/stream/game123')) {
        gameStreamCount += 1;
        return new Response(game1Body, { status: 200 });
      }
      if (url.endsWith('/api/bot/game/game123/move/e2e4')) {
        pushGameState();
        return Response.json({ ok: true });
      }
      if (url.endsWith('/api/bot/game/stream/game456')) {
        gameStreamCount += 1;
        return new Response(
          ndjsonStream([
            `${JSON.stringify({
              type: 'gameFull',
              id: 'game456',
              initialFen: 'startpos',
              white: { id: 'rival' },
              black: { id: 'mybot' },
              state: { type: 'gameState', moves: '', status: 'started' },
            })}\n`,
          ]),
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    };

    const adapter = new LichessBotAdapter({
      token: 'secret-tok',
      apiUrl: 'https://lichess.test',
      opponent: 'rival',
      rematch: true,
      fetchFn: mockFetch,
    });

    const initial = await adapter.startMatch('blitz');
    expect(initial.gameId).toBe('game123');
    expect(initial.myColor).toBe('white');
    expect(initial.turn).toBe('white');
    expect(initial.status).toBe('ongoing');
    expect(adapter.previewUrl()).toBe('https://lichess.test/game123');

    const afterMove = await adapter.submitMove('e2e4');
    expect(afterMove.moves).toEqual(['e2e4']);
    expect(afterMove.turn).toBe('black');

    const ended = await adapter.waitForUpdate();
    expect(ended.status).toBe('checkmate');
    expect(ended.winner).toBe('white');

    const rematchState = await adapter.rematch();
    expect(rematchState?.gameId).toBe('game456');
    expect(rematchState?.myColor).toBe('black');
    expect(adapter.previewUrl()).toBe('https://lichess.test/game456');

    expect(calls.every((c) => c.auth === 'Bearer secret-tok')).toBe(true);
    const challengeCall = calls.find((c) => c.url.endsWith('/api/bot/challenge/rival'));
    expect(challengeCall?.body).toContain('clock.limit=180');
    expect(challengeCall?.body).toContain('clock.increment=2');

    await adapter.close();
  });

  test('fails pending waitForUpdate on clean EOF while game is ongoing', async () => {
    let closeStream!: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(
          enc.encode(
            `${JSON.stringify({
              type: 'gameFull',
              id: 'eof1',
              initialFen: 'startpos',
              white: { id: 'mybot' },
              black: { id: 'opp' },
              state: { moves: '', status: 'started' },
            })}\n`,
          ),
        );
        closeStream = () => controller.close();
      },
    });

    const mockFetch: FetchFn = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/account')) return Response.json({ id: 'mybot' });
      if (url.endsWith('/api/stream/event')) {
        return new Response(ndjsonStream([`${JSON.stringify({ type: 'gameStart', game: { gameId: 'eof1' } })}\n`]));
      }
      if (url.endsWith('/api/bot/game/stream/eof1')) {
        return new Response(body);
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const adapter = new LichessBotAdapter({ token: 'tok', apiUrl: 'https://lichess.test', fetchFn: mockFetch });
    await adapter.startMatch('blitz');
    const waiting = adapter.waitForUpdate();
    closeStream();
    await expect(waiting).rejects.toThrow(/ended unexpectedly while game was ongoing/i);
    await adapter.close();
  });

  test('rematch isolates aborted previous stream from new game state and waiters', async () => {
    let streamIdx = 0;
    let game1Controller!: ReadableStreamDefaultController<Uint8Array>;
    let game2Controller!: ReadableStreamDefaultController<Uint8Array>;
    const enc = new TextEncoder();

    const mockFetch: FetchFn = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/account')) return Response.json({ id: 'mybot' });
      if (url.endsWith('/api/stream/event')) {
        const id = streamIdx === 0 ? 'old1' : 'new2';
        return new Response(ndjsonStream([`${JSON.stringify({ type: 'gameStart', game: { gameId: id } })}\n`]));
      }
      if (url.endsWith('/api/bot/challenge/rival')) return Response.json({ ok: true });
      if (url.endsWith('/api/bot/game/stream/old1')) {
        streamIdx += 1;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              game1Controller = c;
              c.enqueue(
                enc.encode(
                  `${JSON.stringify({
                    type: 'gameFull',
                    id: 'old1',
                    initialFen: 'startpos',
                    white: { id: 'mybot' },
                    black: { id: 'rival' },
                    state: { moves: '', status: 'started' },
                  })}\n`,
                ),
              );
            },
          }),
        );
      }
      if (url.endsWith('/api/bot/game/stream/new2')) {
        streamIdx += 1;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              game2Controller = c;
              c.enqueue(
                enc.encode(
                  `${JSON.stringify({
                    type: 'gameFull',
                    id: 'new2',
                    initialFen: 'startpos',
                    white: { id: 'rival' },
                    black: { id: 'mybot' },
                    state: { moves: '', status: 'started' },
                  })}\n`,
                ),
              );
            },
          }),
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const adapter = new LichessBotAdapter({
      token: 'tok',
      apiUrl: 'https://lichess.test',
      opponent: 'rival',
      rematch: true,
      fetchFn: mockFetch,
    });

    await adapter.startMatch('blitz');
    const g2 = await adapter.rematch();
    expect(g2?.gameId).toBe('new2');

    // Now start waiting on game2 and let stale game1 stream close/emit safely.
    const nextMove = adapter.waitForUpdate();
    try {
      game1Controller.enqueue(enc.encode(`${JSON.stringify({ type: 'gameState', moves: 'a2a3', status: 'aborted' })}\n`));
      game1Controller.close();
    } catch {
      // Stream may already be cancelled by abort signal.
    }

    game2Controller.enqueue(enc.encode(`${JSON.stringify({ type: 'gameState', moves: 'e2e4', status: 'started' })}\n`));
    const updated = await nextMove;
    expect(updated.gameId).toBe('new2');
    expect(updated.moves).toEqual(['e2e4']);
    expect(updated.status).toBe('ongoing');
    await adapter.close();
  });

  test('waitForUpdate rejects immediately when signal is already aborted', async () => {
    const adapter = new LichessBotAdapter({ token: 'tok', apiUrl: 'https://lichess.test' });
    const ac = new AbortController();
    const reason = new Error('already stopped');
    ac.abort(reason);
    await expect(adapter.waitForUpdate(ac.signal)).rejects.toBe(reason);
  });

  test('mapLichessStatus maps known draw statuses to draw and unknown statuses to aborted', () => {
    for (const s of ['draw', 'stalemate', 'insufficient', 'repetition', 'fiftyMove', 'agreement', 'unknownFinish']) {
      expect(mapLichessStatus(s)).toBe('draw');
    }
    expect(mapLichessStatus('created')).toBe('ongoing');
    expect(mapLichessStatus('started')).toBe('ongoing');
    expect(mapLichessStatus('mate')).toBe('checkmate');
    expect(mapLichessStatus('resign')).toBe('resign');
    expect(mapLichessStatus('timeout')).toBe('timeout');
    expect(mapLichessStatus('outoftime')).toBe('timeout');
    expect(mapLichessStatus('aborted')).toBe('aborted');
    expect(mapLichessStatus('noStart')).toBe('aborted');
    expect(mapLichessStatus('someFutureStatus')).toBe('aborted');
    expect(mapLichessStatus('')).toBe('aborted');
  });

  test('rejects gameFull when neither white nor black matches botId', async () => {
    const mockFetch: FetchFn = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/account')) return Response.json({ id: 'mybot' });
      if (url.endsWith('/api/stream/event')) {
        return new Response(ndjsonStream([`${JSON.stringify({ type: 'gameStart', game: { gameId: 'g-mismatch' } })}\n`]));
      }
      if (url.endsWith('/api/bot/game/stream/g-mismatch')) {
        return new Response(
          ndjsonStream([
            `${JSON.stringify({
              type: 'gameFull',
              id: 'g-mismatch',
              initialFen: 'startpos',
              white: { id: 'alice' },
              black: { id: 'bob' },
              state: { moves: '', status: 'started' },
            })}\n`,
          ]),
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const adapter = new LichessBotAdapter({ token: 'super-secret-tok', apiUrl: 'https://lichess.test', fetchFn: mockFetch });
    let err: unknown;
    try {
      await adapter.startMatch('blitz');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).toMatch(/does not include bot "mybot"/i);
    expect(String(err)).not.toContain('super-secret-tok');
    await adapter.close();
  });

  test('submitMove rejects with LichessNotYourTurnError without calling fetch', async () => {
    let moveFetchCalled = false;
    const mockFetch: FetchFn = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/move/')) {
        moveFetchCalled = true;
        return Response.json({ ok: true });
      }
      if (url.endsWith('/api/account')) return Response.json({ id: 'mybot' });
      if (url.endsWith('/api/stream/event')) {
        return new Response(ndjsonStream([`${JSON.stringify({ type: 'gameStart', game: { gameId: 'g-turn' } })}\n`]));
      }
      if (url.endsWith('/api/bot/game/stream/g-turn')) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(
                new TextEncoder().encode(
                  `${JSON.stringify({
                    type: 'gameFull',
                    id: 'g-turn',
                    initialFen: 'startpos',
                    white: { id: 'rival' },
                    black: { id: 'mybot' },
                    state: { moves: '', status: 'started' },
                  })}\n`,
                ),
              );
            },
          }),
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const adapter = new LichessBotAdapter({ token: 'tok', apiUrl: 'https://lichess.test', fetchFn: mockFetch });
    await adapter.startMatch('blitz');
    await expect(adapter.submitMove('e7e5')).rejects.toBeInstanceOf(LichessNotYourTurnError);
    expect(moveFetchCalled).toBe(false);
    await adapter.close();
  });

  test('submitMove rejects illegal UCI without calling fetch', async () => {
    let moveFetchCalled = false;
    const mockFetch: FetchFn = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/move/')) {
        moveFetchCalled = true;
        return Response.json({ ok: true });
      }
      if (url.endsWith('/api/account')) return Response.json({ id: 'mybot' });
      if (url.endsWith('/api/stream/event')) {
        return new Response(ndjsonStream([`${JSON.stringify({ type: 'gameStart', game: { gameId: 'g-illegal' } })}\n`]));
      }
      if (url.endsWith('/api/bot/game/stream/g-illegal')) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(
                new TextEncoder().encode(
                  `${JSON.stringify({
                    type: 'gameFull',
                    id: 'g-illegal',
                    initialFen: 'startpos',
                    white: { id: 'mybot' },
                    black: { id: 'rival' },
                    state: { moves: '', status: 'started' },
                  })}\n`,
                ),
              );
            },
          }),
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const adapter = new LichessBotAdapter({ token: 'tok', apiUrl: 'https://lichess.test', fetchFn: mockFetch });
    await adapter.startMatch('blitz');
    await expect(adapter.submitMove('e2e5')).rejects.toThrow(/Illegal move "e2e5"/);
    expect(moveFetchCalled).toBe(false);
    await adapter.close();
  });

  test('submitMove waits past unrelated gameState until moves.length increases', async () => {
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const enc = new TextEncoder();

    const mockFetch: FetchFn = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/account')) return Response.json({ id: 'mybot' });
      if (url.endsWith('/api/stream/event')) {
        return new Response(ndjsonStream([`${JSON.stringify({ type: 'gameStart', game: { gameId: 'g-confirm' } })}\n`]));
      }
      if (url.endsWith('/api/bot/game/stream/g-confirm')) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              ctrl = c;
              c.enqueue(
                enc.encode(
                  `${JSON.stringify({
                    type: 'gameFull',
                    id: 'g-confirm',
                    initialFen: 'startpos',
                    white: { id: 'mybot' },
                    black: { id: 'rival' },
                    state: { moves: '', status: 'started' },
                  })}\n`,
                ),
              );
            },
          }),
        );
      }
      if (url.endsWith('/api/bot/game/g-confirm/move/e2e4')) {
        setTimeout(() => {
          // Stale/unrelated update: ply count unchanged.
          ctrl.enqueue(enc.encode(`${JSON.stringify({ type: 'gameState', moves: '', status: 'started' })}\n`));
        }, 5);
        setTimeout(() => {
          // Actual confirmation: ply count grew.
          ctrl.enqueue(enc.encode(`${JSON.stringify({ type: 'gameState', moves: 'e2e4', status: 'started' })}\n`));
        }, 20);
        return Response.json({ ok: true });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const adapter = new LichessBotAdapter({
      token: 'tok',
      apiUrl: 'https://lichess.test',
      confirmTimeoutMs: 500,
      fetchFn: mockFetch,
    });
    await adapter.startMatch('blitz');
    const after = await adapter.submitMove('e2e4');
    expect(after.moves).toEqual(['e2e4']);
    expect(after.turn).toBe('black');
    await adapter.close();
  });

  test('submitMove throws LichessMoveNotAppliedError when confirmation times out', async () => {
    const mockFetch: FetchFn = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/account')) return Response.json({ id: 'mybot' });
      if (url.endsWith('/api/stream/event')) {
        return new Response(ndjsonStream([`${JSON.stringify({ type: 'gameStart', game: { gameId: 'g-timeout' } })}\n`]));
      }
      if (url.endsWith('/api/bot/game/stream/g-timeout')) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(
                new TextEncoder().encode(
                  `${JSON.stringify({
                    type: 'gameFull',
                    id: 'g-timeout',
                    initialFen: 'startpos',
                    white: { id: 'mybot' },
                    black: { id: 'rival' },
                    state: { moves: '', status: 'started' },
                  })}\n`,
                ),
              );
            },
          }),
        );
      }
      if (url.endsWith('/api/bot/game/g-timeout/move/e2e4')) {
        return Response.json({ ok: true });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const adapter = new LichessBotAdapter({
      token: 'tok',
      apiUrl: 'https://lichess.test',
      confirmTimeoutMs: 40,
      fetchFn: mockFetch,
    });
    await adapter.startMatch('blitz');
    await expect(adapter.submitMove('e2e4')).rejects.toBeInstanceOf(LichessMoveNotAppliedError);
    await adapter.close();
  });

  test('submitMove honours AbortSignal during confirmation wait', async () => {
    const mockFetch: FetchFn = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/account')) return Response.json({ id: 'mybot' });
      if (url.endsWith('/api/stream/event')) {
        return new Response(ndjsonStream([`${JSON.stringify({ type: 'gameStart', game: { gameId: 'g-abort' } })}\n`]));
      }
      if (url.endsWith('/api/bot/game/stream/g-abort')) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(
                new TextEncoder().encode(
                  `${JSON.stringify({
                    type: 'gameFull',
                    id: 'g-abort',
                    initialFen: 'startpos',
                    white: { id: 'mybot' },
                    black: { id: 'rival' },
                    state: { moves: '', status: 'started' },
                  })}\n`,
                ),
              );
            },
          }),
        );
      }
      if (url.endsWith('/api/bot/game/g-abort/move/e2e4')) {
        return Response.json({ ok: true });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const adapter = new LichessBotAdapter({
      token: 'tok',
      apiUrl: 'https://lichess.test',
      confirmTimeoutMs: 5_000,
      fetchFn: mockFetch,
    });
    await adapter.startMatch('blitz');
    const ac = new AbortController();
    const reason = new Error('caller cancelled');
    setTimeout(() => ac.abort(reason), 15);
    await expect(adapter.submitMove('e2e4', ac.signal)).rejects.toBe(reason);
    await adapter.close();
  });

  test('rematch returns null on challengeDeclined', async () => {
    let eventCalls = 0;
    const mockFetch: FetchFn = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/account')) return Response.json({ id: 'mybot' });
      if (url.endsWith('/api/stream/event')) {
        eventCalls += 1;
        if (eventCalls === 1) {
          return new Response(ndjsonStream([`${JSON.stringify({ type: 'gameStart', game: { gameId: 'g1' } })}\n`]));
        }
        return new Response(
          ndjsonStream([
            `${JSON.stringify({
              type: 'challengeDeclined',
              challenge: { id: 'ch-99', destUser: { id: 'rival' } },
            })}\n`,
          ]),
        );
      }
      if (url.endsWith('/api/bot/challenge/rival')) {
        return Response.json({ challenge: { id: 'ch-99' } });
      }
      if (url.endsWith('/api/bot/game/stream/g1')) {
        return new Response(
          ndjsonStream([
            `${JSON.stringify({
              type: 'gameFull',
              id: 'g1',
              initialFen: 'startpos',
              white: { id: 'mybot' },
              black: { id: 'rival' },
              state: { moves: '', status: 'resign', winner: 'white' },
            })}\n`,
          ]),
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const adapter = new LichessBotAdapter({
      token: 'tok',
      apiUrl: 'https://lichess.test',
      opponent: 'rival',
      rematch: true,
      rematchTimeoutMs: 500,
      fetchFn: mockFetch,
    });
    await adapter.startMatch('blitz');
    expect(await adapter.rematch()).toBeNull();
    await adapter.close();
  });

  test('rematch returns null on rematchTimeoutMs timeout without hanging', async () => {
    let eventCalls = 0;
    const mockFetch: FetchFn = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/account')) return Response.json({ id: 'mybot' });
      if (url.endsWith('/api/stream/event')) {
        eventCalls += 1;
        if (eventCalls === 1) {
          return new Response(ndjsonStream([`${JSON.stringify({ type: 'gameStart', game: { gameId: 'g1' } })}\n`]));
        }
        // Hold stream open until aborted by timeout.
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              init?.signal?.addEventListener('abort', () => {
                try {
                  c.close();
                } catch {
                  // already closed
                }
              });
            },
          }),
        );
      }
      if (url.endsWith('/api/bot/challenge/rival')) {
        return Response.json({ challenge: { id: 'ch-slow' } });
      }
      if (url.endsWith('/api/bot/game/stream/g1')) {
        return new Response(
          ndjsonStream([
            `${JSON.stringify({
              type: 'gameFull',
              id: 'g1',
              initialFen: 'startpos',
              white: { id: 'mybot' },
              black: { id: 'rival' },
              state: { moves: '', status: 'resign', winner: 'white' },
            })}\n`,
          ]),
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const adapter = new LichessBotAdapter({
      token: 'tok',
      apiUrl: 'https://lichess.test',
      opponent: 'rival',
      rematch: true,
      rematchTimeoutMs: 40,
      fetchFn: mockFetch,
    });
    await adapter.startMatch('blitz');
    expect(await adapter.rematch()).toBeNull();
    await adapter.close();
  });

  test('startNewGame ignores stale previous gameStart, challenges with voted timeControl, and opens fresh game stream', async () => {
    const challengeBodies: string[] = [];
    let eventCalls = 0;

    const mockFetch: FetchFn = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/account')) return Response.json({ id: 'mybot' });
      if (url.endsWith('/api/stream/event')) {
        eventCalls += 1;
        if (eventCalls === 1) {
          return new Response(
            ndjsonStream([`${JSON.stringify({ type: 'gameStart', game: { gameId: 'g1' } })}\n`]),
          );
        }
        // Second event stream emits stale g1 first, then fresh g2
        return new Response(
          ndjsonStream([
            `${JSON.stringify({ type: 'gameStart', game: { gameId: 'g1' } })}\n`,
            `${JSON.stringify({ type: 'gameStart', game: { gameId: 'g2' } })}\n`,
          ]),
        );
      }
      if (url.endsWith('/api/bot/challenge/rival')) {
        challengeBodies.push(String(init?.body ?? ''));
        return Response.json({ challenge: { id: `ch-${challengeBodies.length}` } });
      }
      if (url.endsWith('/api/bot/game/stream/g1')) {
        return new Response(
          ndjsonStream([
            `${JSON.stringify({
              type: 'gameFull',
              id: 'g1',
              initialFen: 'startpos',
              white: { id: 'mybot' },
              black: { id: 'rival' },
              state: { moves: 'e2e4', status: 'resign', winner: 'white' },
            })}\n`,
          ]),
        );
      }
      if (url.endsWith('/api/bot/game/stream/g2')) {
        return new Response(
          ndjsonStream([
            `${JSON.stringify({
              type: 'gameFull',
              id: 'g2',
              initialFen: 'startpos',
              white: { id: 'rival' },
              black: { id: 'mybot' },
              state: { moves: '', status: 'started' },
            })}\n`,
          ]),
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const adapter = new LichessBotAdapter({
      token: 'tok',
      apiUrl: 'https://lichess.test',
      opponent: 'rival',
      fetchFn: mockFetch,
    });
    const first = await adapter.startMatch('blitz');
    expect(first.gameId).toBe('g1');

    const phases: string[] = [];
    const next = await adapter.startNewGame('rapid', undefined, (p) => phases.push(p));
    expect(phases).toEqual(['matchmaking']);
    expect(next?.gameId).toBe('g2');
    expect(next?.status).toBe('ongoing');
    expect(challengeBodies.length).toBe(2);
    expect(challengeBodies[0]).toContain('clock.limit=180');
    expect(challengeBodies[1]).toContain('clock.limit=600');
    expect(adapter.previewUrl()).toBe('https://lichess.test/g2');
    await adapter.close();
  });

  test('close cancels pending waits cleanly and is idempotent', async () => {
    const adapter = new LichessBotAdapter({ token: 'tok', apiUrl: 'https://lichess.test' });
    const pending = adapter.waitForUpdate();
    await adapter.close();
    await expect(pending).rejects.toThrow(/Adapter closed/i);
    await adapter.close();
  });
});
