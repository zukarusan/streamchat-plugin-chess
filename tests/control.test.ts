import { describe, expect, test } from 'bun:test';
import type { BoardAdapter, GameState, TimeControl } from '../src/adapters/types.ts';
import { loadConfig, parseBoardAdapter, validateControlHost, type Config } from '../src/config.ts';
import {
  ControlError,
  RuntimeController,
  createControlHandler,
  startControlServer,
  type AdapterFactory,
} from '../src/control.ts';

function abortError(): Error {
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

class MockLifecycleAdapter implements BoardAdapter {
  readonly name: string;
  closed = false;
  startCalls = 0;

  constructor(
    private readonly kind: string,
    private readonly log: string[],
    private readonly closeDelayMs = 15,
  ) {
    this.name = kind;
  }

  async startMatch(_tc: TimeControl, signal?: AbortSignal): Promise<GameState> {
    this.startCalls += 1;
    this.log.push(`${this.kind}:startMatch`);
    return new Promise<GameState>((_resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      signal?.addEventListener('abort', () => reject(abortError()), { once: true });
    });
  }

  async getState(): Promise<GameState> {
    throw new Error('not used');
  }

  async waitForUpdate(): Promise<GameState> {
    throw new Error('not used');
  }

  async submitMove(): Promise<GameState> {
    throw new Error('not used');
  }

  async rematch(): Promise<GameState | null> {
    return null;
  }

  previewUrl(): string {
    return `https://example.test/${this.kind}`;
  }

  async close(): Promise<void> {
    this.log.push(`${this.kind}:close:begin`);
    if (this.closeDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.closeDelayMs));
    }
    this.closed = true;
    this.log.push(`${this.kind}:close:end`);
  }
}

function makeTestConfig(overrides: Partial<Config> = {}): Config {
  return {
    ...loadConfig({
      LICHESS_TOKEN: 'secret-lichess-token',
      PLUGIN_CONTROL_TOKEN: 'secret-control-token',
    }),
    ...overrides,
  };
}

describe('control config validation', () => {
  test('validateControlHost accepts loopback hosts and rejects non-loopback', () => {
    expect(validateControlHost('127.0.0.1')).toBe('127.0.0.1');
    expect(validateControlHost(' localhost ')).toBe('localhost');
    expect(validateControlHost('::1')).toBe('::1');
    expect(() => validateControlHost('0.0.0.0')).toThrow();
    expect(() => validateControlHost('192.168.1.50')).toThrow();
    expect(() => validateControlHost('')).toThrow();
  });

  test('parseBoardAdapter trims and lowercases strictly', () => {
    expect(parseBoardAdapter(' Lichess ')).toBe('lichess');
    expect(parseBoardAdapter('CHESSCOM')).toBe('chesscom');
    expect(() => parseBoardAdapter('playwright')).toThrow();
    expect(() => parseBoardAdapter(42)).toThrow();
  });

  test('loadConfig parses control env vars and rejects invalid host/port', () => {
    const defaults = loadConfig({});
    expect(defaults.controlHost).toBe('127.0.0.1');
    expect(defaults.controlPort).toBeNull();
    expect(defaults.controlToken).toBe('');

    const primary = loadConfig({
      PLUGIN_CONTROL_HOST: 'localhost',
      PLUGIN_CONTROL_PORT: '19090',
      CONTROL_PORT: '18081',
      PLUGIN_CONTROL_TOKEN: '  tok-123  ',
    });
    expect(primary.controlHost).toBe('localhost');
    expect(primary.controlPort).toBe(19090);
    expect(primary.controlToken).toBe('tok-123');

    const fallback = loadConfig({ CONTROL_PORT: '18081' });
    expect(fallback.controlPort).toBe(18081);

    expect(() => loadConfig({ PLUGIN_CONTROL_HOST: '0.0.0.0' })).toThrow();
    expect(() => loadConfig({ PLUGIN_CONTROL_PORT: '0' })).toThrow();
    expect(() => loadConfig({ PLUGIN_CONTROL_PORT: '65536' })).toThrow();
    expect(() => loadConfig({ PLUGIN_CONTROL_PORT: 'abc' })).toThrow();
  });
});

describe('RuntimeController', () => {
  test('rejects switch to chesscom without explicit chesscomAckTosRisk: true and keeps old adapter running', async () => {
    const log: string[] = [];
    const adapters: MockLifecycleAdapter[] = [];
    const createAdapter: AdapterFactory = (cfg) => {
      const a = new MockLifecycleAdapter(cfg.boardAdapter, log);
      adapters.push(a);
      return a;
    };

    const controller = new RuntimeController({
      config: makeTestConfig({ boardAdapter: 'lichess', chesscomAckTosRisk: false }),
      createAdapter,
      gateway: { recordWindow: async () => [] },
    });

    const ac = new AbortController();
    const running = controller.start(ac.signal);
    await new Promise((r) => setTimeout(r, 10));

    let caught: unknown;
    try {
      await controller.switchAdapter({ boardAdapter: 'chesscom' });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ControlError);
    expect((caught as ControlError).status).toBe(400);
    expect(controller.status().boardAdapter).toBe('lichess');
    expect(adapters.length).toBe(1);
    expect(adapters[0]?.closed).toBe(false);

    await controller.stop();
    await running;
  });

  test('switches lichess -> chesscom -> lichess awaiting close before starting next adapter', async () => {
    const log: string[] = [];
    const adapters: MockLifecycleAdapter[] = [];
    const createAdapter: AdapterFactory = (cfg) => {
      const a = new MockLifecycleAdapter(cfg.boardAdapter, log, 15);
      adapters.push(a);
      return a;
    };

    const controller = new RuntimeController({
      config: makeTestConfig({ boardAdapter: 'lichess', chesscomAckTosRisk: false }),
      createAdapter,
      gateway: { recordWindow: async () => [] },
    });

    const ac = new AbortController();
    const running = controller.start(ac.signal);
    await new Promise((r) => setTimeout(r, 10));

    // Idempotent no-op does not restart adapter
    const noopStatus = await controller.switchAdapter({
      boardAdapter: 'lichess',
      chesscomAckTosRisk: false,
    });
    expect(noopStatus.boardAdapter).toBe('lichess');
    expect(adapters.length).toBe(1);

    // Switch lichess -> chesscom
    const chesscomStatus = await controller.switchAdapter({
      boardAdapter: 'chesscom',
      chesscomAckTosRisk: true,
    });
    expect(chesscomStatus.boardAdapter).toBe('chesscom');
    expect(chesscomStatus.chesscomAckTosRisk).toBe(true);
    expect(chesscomStatus.switching).toBe(false);
    expect(chesscomStatus.previewUrl).toBe('https://example.test/chesscom');
    await new Promise((r) => setTimeout(r, 10));

    expect(log).toEqual([
      'lichess:startMatch',
      'lichess:close:begin',
      'lichess:close:end',
      'chesscom:startMatch',
    ]);

    // Switch chesscom -> lichess cleanly
    const lichessStatus = await controller.switchAdapter({
      boardAdapter: 'lichess',
    });
    expect(lichessStatus.boardAdapter).toBe('lichess');
    expect(lichessStatus.previewUrl).toBe('https://example.test/lichess');
    await new Promise((r) => setTimeout(r, 10));

    expect(log).toEqual([
      'lichess:startMatch',
      'lichess:close:begin',
      'lichess:close:end',
      'chesscom:startMatch',
      'chesscom:close:begin',
      'chesscom:close:end',
      'lichess:startMatch',
    ]);

    await controller.stop();
    await running;
  });

  test('switchAdapter throws ControlError(400) when createAdapter fails and leaves previous adapter running', async () => {
    const log: string[] = [];
    const adapters: MockLifecycleAdapter[] = [];
    const createAdapter: AdapterFactory = (cfg) => {
      if (cfg.boardAdapter === 'lichess' && !cfg.lichessToken) {
        throw new Error('LICHESS_TOKEN is required when BOARD_ADAPTER=lichess');
      }
      const a = new MockLifecycleAdapter(cfg.boardAdapter, log, 0);
      adapters.push(a);
      return a;
    };

    const controller = new RuntimeController({
      config: makeTestConfig({
        boardAdapter: 'chesscom',
        chesscomAckTosRisk: true,
        lichessToken: '',
      }),
      createAdapter,
      gateway: { recordWindow: async () => [] },
    });

    const ac = new AbortController();
    const running = controller.start(ac.signal);
    await new Promise((r) => setTimeout(r, 10));

    let caught: unknown;
    try {
      await controller.switchAdapter({ boardAdapter: 'lichess' });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ControlError);
    expect((caught as ControlError).status).toBe(400);
    expect(controller.status().boardAdapter).toBe('chesscom');
    expect(controller.status().switching).toBe(false);
    expect(adapters.length).toBe(1);
    expect(adapters[0]?.closed).toBe(false);

    await controller.stop();
    await running;
  });

  test('stop() called mid-switch during oldAdapter.close() does not launch new adapter and closes it', async () => {
    let signalCloseStarted!: () => void;
    const closeStarted = new Promise<void>((r) => {
      signalCloseStarted = r;
    });
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((r) => {
      releaseClose = r;
    });

    const firstAdapter: BoardAdapter & { closed: boolean; startCalls: number } = {
      name: 'lichess',
      closed: false,
      startCalls: 0,
      async startMatch(_tc, signal) {
        this.startCalls += 1;
        return new Promise<GameState>((_resolve, reject) => {
          if (signal?.aborted) {
            reject(abortError());
            return;
          }
          signal?.addEventListener('abort', () => reject(abortError()), { once: true });
        });
      },
      async getState() {
        throw new Error('not used');
      },
      async waitForUpdate() {
        throw new Error('not used');
      },
      async submitMove() {
        throw new Error('not used');
      },
      async rematch() {
        return null;
      },
      previewUrl() {
        return 'https://example.test/lichess';
      },
      async close() {
        signalCloseStarted();
        await closeGate;
        this.closed = true;
      },
    };

    const log: string[] = [];
    let secondAdapter: MockLifecycleAdapter | undefined;
    let count = 0;
    const controller = new RuntimeController({
      config: makeTestConfig({ boardAdapter: 'lichess', chesscomAckTosRisk: false }),
      createAdapter: (cfg) => {
        count += 1;
        if (count === 1) return firstAdapter;
        secondAdapter = new MockLifecycleAdapter(cfg.boardAdapter, log, 0);
        return secondAdapter;
      },
      gateway: { recordWindow: async () => [] },
    });

    const ac = new AbortController();
    const running = controller.start(ac.signal);
    await new Promise((r) => setTimeout(r, 10));

    const switchPromise = controller.switchAdapter({
      boardAdapter: 'chesscom',
      chesscomAckTosRisk: true,
    });
    await closeStarted;

    const stopPromise = controller.stop();
    releaseClose();

    const status = await switchPromise;
    await stopPromise;
    await running;

    expect(status.switching).toBe(false);
    expect(firstAdapter.closed).toBe(true);
    expect(secondAdapter).toBeDefined();
    expect(secondAdapter?.startCalls).toBe(0);
    expect(secondAdapter?.closed).toBe(true);
  });

  test('switchAdapter() after engine ended naturally (game_over) starts new adapter cleanly', async () => {
    const log: string[] = [];
    const endedAdapter: BoardAdapter & { closed: boolean } = {
      name: 'lichess',
      closed: false,
      async startMatch() {
        return {
          gameId: 'g-ended',
          fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
          turn: 'white',
          myColor: 'white',
          status: 'checkmate',
          winner: 'white',
          moves: [],
        };
      },
      async getState() {
        throw new Error('not used');
      },
      async waitForUpdate() {
        throw new Error('not used');
      },
      async submitMove() {
        throw new Error('not used');
      },
      async rematch() {
        return null;
      },
      previewUrl() {
        return 'https://example.test/g-ended';
      },
      async close() {
        this.closed = true;
      },
    };

    const nextAdapters: MockLifecycleAdapter[] = [];
    let calls = 0;
    const controller = new RuntimeController({
      config: makeTestConfig({ boardAdapter: 'lichess', rematch: false }),
      createAdapter: (cfg) => {
        calls += 1;
        if (calls === 1) return endedAdapter;
        const a = new MockLifecycleAdapter(cfg.boardAdapter, log, 0);
        nextAdapters.push(a);
        return a;
      },
      gateway: { recordWindow: async () => [] },
    });

    const ac = new AbortController();
    const running = controller.start(ac.signal);
    await new Promise((r) => setTimeout(r, 15));

    expect(endedAdapter.closed).toBe(true);
    expect(controller.status().phase).toBe('game_over');

    const status = await controller.switchAdapter({
      boardAdapter: 'chesscom',
      chesscomAckTosRisk: true,
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(status.boardAdapter).toBe('chesscom');
    expect(status.switching).toBe(false);
    expect(nextAdapters.length).toBe(1);
    expect(nextAdapters[0]?.startCalls).toBe(1);

    await controller.stop();
    await running;
  });
});

describe('createControlHandler', () => {
  test('enforces Bearer token auth and never leaks secrets', async () => {
    const log: string[] = [];
    const controller = new RuntimeController({
      config: makeTestConfig(),
      createAdapter: (cfg) => new MockLifecycleAdapter(cfg.boardAdapter, log, 0),
      gateway: { recordWindow: async () => [] },
    });

    const ac = new AbortController();
    const running = controller.start(ac.signal);
    const handler = createControlHandler({
      token: 'secret-control-token',
      controller,
    });

    const unauth = await handler(new Request('http://127.0.0.1:19090/config'));
    expect(unauth.status).toBe(401);

    const wrong = await handler(
      new Request('http://127.0.0.1:19090/config', {
        headers: { authorization: 'Bearer wrong-token' },
      }),
    );
    expect(wrong.status).toBe(401);

    const ok = await handler(
      new Request('http://127.0.0.1:19090/config', {
        headers: { authorization: 'Bearer secret-control-token' },
      }),
    );
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as Record<string, unknown>;
    expect(body.boardAdapter).toBe('lichess');
    expect('lichessToken' in body).toBe(false);
    expect('controlToken' in body).toBe(false);
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('secret-lichess-token');
    expect(serialized).not.toContain('secret-control-token');

    await controller.stop();
    await running;
  });

  test('validates POST /config inputs, rejects secrets, and switches adapter', async () => {
    const log: string[] = [];
    const controller = new RuntimeController({
      config: makeTestConfig(),
      createAdapter: (cfg) => new MockLifecycleAdapter(cfg.boardAdapter, log, 0),
      gateway: { recordWindow: async () => [] },
    });

    const ac = new AbortController();
    const running = controller.start(ac.signal);
    const handler = createControlHandler({ controller });

    const notFound = await handler(new Request('http://127.0.0.1:19090/other'));
    expect(notFound.status).toBe(404);

    const badMethod = await handler(
      new Request('http://127.0.0.1:19090/config', { method: 'PUT' }),
    );
    expect(badMethod.status).toBe(405);

    const badJson = await handler(
      new Request('http://127.0.0.1:19090/config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{invalid',
      }),
    );
    expect(badJson.status).toBe(400);

    const withSecret = await handler(
      new Request('http://127.0.0.1:19090/config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ boardAdapter: 'lichess', lichessToken: 'nope' }),
      }),
    );
    expect(withSecret.status).toBe(400);

    const badAdapter = await handler(
      new Request('http://127.0.0.1:19090/config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ boardAdapter: 'stockfish' }),
      }),
    );
    expect(badAdapter.status).toBe(400);

    const badAck = await handler(
      new Request('http://127.0.0.1:19090/config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ boardAdapter: 'chesscom', chesscomAckTosRisk: 'yes' }),
      }),
    );
    expect(badAck.status).toBe(400);

    const missingAck = await handler(
      new Request('http://127.0.0.1:19090/config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ boardAdapter: 'chesscom' }),
      }),
    );
    expect(missingAck.status).toBe(400);

    const switched = await handler(
      new Request('http://127.0.0.1:19090/config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ boardAdapter: 'chesscom', chesscomAckTosRisk: true }),
      }),
    );
    expect(switched.status).toBe(200);
    const switchedBody = (await switched.json()) as Record<string, unknown>;
    expect(switchedBody.boardAdapter).toBe('chesscom');
    expect(switchedBody.chesscomAckTosRisk).toBe(true);
    expect(switchedBody.switching).toBe(false);

    await controller.stop();
    await running;
  });

  test('enforces Host allowlist, Origin/Sec-Fetch-Site guards, Content-Type, 4 KiB body cap, and URL guard', async () => {
    const log: string[] = [];
    const controller = new RuntimeController({
      config: makeTestConfig(),
      createAdapter: (cfg) => new MockLifecycleAdapter(cfg.boardAdapter, log, 0),
      gateway: { recordWindow: async () => [] },
    });

    const ac = new AbortController();
    const running = controller.start(ac.signal);
    const handler = createControlHandler({
      allowedHosts: new Set(['127.0.0.1:19090', 'localhost:19090', '[::1]:19090']),
      controller,
    });

    const missingHost = await handler(new Request('http://127.0.0.1:19090/config'));
    expect(missingHost.status).toBe(403);

    const badHost = await handler(
      new Request('http://127.0.0.1:19090/config', {
        headers: { host: 'evil.example:19090' },
      }),
    );
    expect(badHost.status).toBe(403);

    const okHost = await handler(
      new Request('http://127.0.0.1:19090/config', {
        headers: { host: 'LOCALHOST:19090' },
      }),
    );
    expect(okHost.status).toBe(200);

    const withOrigin = await handler(
      new Request('http://127.0.0.1:19090/config', {
        headers: { host: '127.0.0.1:19090', origin: 'https://evil.example' },
      }),
    );
    expect(withOrigin.status).toBe(403);

    const crossSite = await handler(
      new Request('http://127.0.0.1:19090/config', {
        headers: { host: '127.0.0.1:19090', 'sec-fetch-site': 'cross-site' },
      }),
    );
    expect(crossSite.status).toBe(403);

    const wrongContentType = await handler(
      new Request('http://127.0.0.1:19090/config', {
        method: 'POST',
        headers: { host: '127.0.0.1:19090', 'content-type': 'text/plain' },
        body: JSON.stringify({ boardAdapter: 'lichess' }),
      }),
    );
    expect(wrongContentType.status).toBe(415);

    const charsetContentType = await handler(
      new Request('http://127.0.0.1:19090/config', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:19090',
          'content-type': 'Application/JSON; charset=utf-8',
        },
        body: JSON.stringify({ boardAdapter: 'lichess' }),
      }),
    );
    expect(charsetContentType.status).toBe(200);

    const headerTooLarge = await handler(
      new Request('http://127.0.0.1:19090/config', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:19090',
          'content-type': 'application/json',
          'content-length': '4097',
        },
        body: JSON.stringify({ boardAdapter: 'lichess' }),
      }),
    );
    expect(headerTooLarge.status).toBe(413);

    const streamTooLarge = await handler(
      new Request('http://127.0.0.1:19090/config', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:19090',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ boardAdapter: 'lichess', pad: 'a'.repeat(4096) }),
      }),
    );
    expect(streamTooLarge.status).toBe(413);

    const badUrl = await handler({
      url: 'not-a-valid-url',
      method: 'GET',
      headers: new Headers({ host: '127.0.0.1:19090' }),
    } as unknown as Request);
    expect(badUrl.status).toBe(400);

    await controller.stop();
    await running;
  });

  test('startControlServer fails closed with ephemeral token when PLUGIN_CONTROL_TOKEN is empty', async () => {
    const log: string[] = [];
    const controller = new RuntimeController({
      config: makeTestConfig({ controlToken: '' }),
      createAdapter: (cfg) => new MockLifecycleAdapter(cfg.boardAdapter, log, 0),
      gateway: { recordWindow: async () => [] },
    });

    const ac = new AbortController();
    const running = controller.start(ac.signal);
    const server = startControlServer({
      host: '127.0.0.1',
      port: 0,
      token: '',
      controller,
    });

    try {
      const res = await fetch(`${server.url}/config`);
      expect(res.status).toBe(401);
    } finally {
      await server.stop();
      await controller.stop();
      await running;
    }
  });
});
