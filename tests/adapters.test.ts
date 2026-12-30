import { describe, expect, test } from 'bun:test';
import { LichessBotAdapter, readNdjsonStream } from '../src/adapters/lichess.ts';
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
});
