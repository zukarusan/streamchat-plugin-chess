import { createHash, timingSafeEqual } from 'node:crypto';
import type { BoardAdapter } from './adapters/types.ts';
import {
  parseBoardAdapter,
  validateControlHost,
  type BoardAdapterKind,
  type Config,
} from './config.ts';
import { MatchEngine, type EngineEvent, type MatchPhase } from './engine.ts';
import type { GatewayClient } from './gateway.ts';

export interface RuntimeStatus {
  boardAdapter: BoardAdapterKind;
  chesscomAckTosRisk: boolean;
  phase: MatchPhase;
  previewUrl?: string;
  switching: boolean;
}

export type AdapterFactory = (config: Config) => BoardAdapter;

export interface RuntimeConfigPatch {
  boardAdapter: BoardAdapterKind;
  chesscomAckTosRisk?: boolean;
}

export class ControlError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ControlError';
    this.status = status;
  }
}

export interface RuntimeControllerOptions {
  config: Config;
  createAdapter: AdapterFactory;
  gateway: Pick<GatewayClient, 'recordWindow'>;
  onEvent?: (event: EngineEvent) => void;
  onError?: (err: unknown) => void;
}

export class RuntimeController {
  private readonly config: Config;
  private readonly createAdapter: AdapterFactory;
  private readonly gateway: Pick<GatewayClient, 'recordWindow'>;
  private readonly onEvent?: (event: EngineEvent) => void;
  private readonly onError: (err: unknown) => void;

  private runAbort: AbortController | null = null;
  private runPromise: Promise<void> | null = null;
  private adapter: BoardAdapter | null = null;
  private phase: MatchPhase = 'idle';
  private switching = false;
  private stopped = false;

  private lifePromise: Promise<void> | null = null;
  private resolveLife: (() => void) | null = null;
  private stopPromise: Promise<void> | null = null;

  constructor(opts: RuntimeControllerOptions) {
    this.config = {
      ...opts.config,
      chatPlatforms: [...opts.config.chatPlatforms],
      chatChannels: [...opts.config.chatChannels],
    };
    this.createAdapter = opts.createAdapter;
    this.gateway = opts.gateway;
    this.onEvent = opts.onEvent;
    this.onError =
      opts.onError ??
      ((err) => {
        console.error(`[chess] engine error: ${err instanceof Error ? err.message : String(err)}`);
      });
  }

  status(): RuntimeStatus {
    const previewUrl = this.adapter?.previewUrl();
    const res: RuntimeStatus = {
      boardAdapter: this.config.boardAdapter,
      chesscomAckTosRisk: this.config.chesscomAckTosRisk,
      phase: this.phase,
      switching: this.switching,
    };
    if (previewUrl) {
      res.previewUrl = previewUrl;
    }
    return res;
  }

  async start(signal?: AbortSignal): Promise<void> {
    if (this.stopped) return;
    if (this.lifePromise) return this.lifePromise;

    this.lifePromise = new Promise<void>((resolve) => {
      this.resolveLife = resolve;
    });

    const onAbort = () => {
      void this.stop();
    };

    if (signal) {
      if (signal.aborted) {
        await this.stop();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      this.launchRun();
      await this.lifePromise;
    } catch (err) {
      this.stopped = true;
      this.resolveLife?.();
      this.resolveLife = null;
      throw err;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = (async () => {
      this.stopped = true;
      const ac = this.runAbort;
      const run = this.runPromise;
      if (ac) {
        ac.abort();
      }
      if (run) {
        await run;
      }
      this.resolveLife?.();
      this.resolveLife = null;
    })();
    return this.stopPromise;
  }

  async switchAdapter(patch: RuntimeConfigPatch): Promise<RuntimeStatus> {
    let nextAdapter: BoardAdapterKind;
    try {
      nextAdapter = parseBoardAdapter(patch.boardAdapter);
    } catch (err) {
      throw new ControlError(400, err instanceof Error ? err.message : 'Invalid boardAdapter');
    }

    if (
      patch.chesscomAckTosRisk !== undefined &&
      typeof patch.chesscomAckTosRisk !== 'boolean'
    ) {
      throw new ControlError(400, 'chesscomAckTosRisk must be a boolean');
    }

    const nextAck = patch.chesscomAckTosRisk ?? this.config.chesscomAckTosRisk;
    if (nextAdapter === 'chesscom' && !nextAck) {
      throw new ControlError(
        400,
        'Switching to chesscom requires explicit chesscomAckTosRisk: true',
      );
    }

    if (this.stopped) {
      throw new ControlError(409, 'Controller is stopped');
    }
    if (this.switching) {
      throw new ControlError(409, 'Adapter switch already in progress');
    }

    if (
      nextAdapter === this.config.boardAdapter &&
      nextAck === this.config.chesscomAckTosRisk
    ) {
      return this.status();
    }

    const nextConfig: Config = {
      ...this.config,
      boardAdapter: nextAdapter,
      chesscomAckTosRisk: nextAck,
      chatPlatforms: [...this.config.chatPlatforms],
      chatChannels: [...this.config.chatChannels],
    };

    let nextAdapterInstance: BoardAdapter;
    try {
      nextAdapterInstance = this.createAdapter(nextConfig);
    } catch (err) {
      if (err instanceof ControlError) throw err;
      throw new ControlError(
        400,
        err instanceof Error ? err.message : 'Invalid adapter configuration',
      );
    }

    this.switching = true;
    try {
      const prevAbort = this.runAbort;
      const prevRun = this.runPromise;
      if (prevAbort) {
        prevAbort.abort();
      }
      if (prevRun) {
        await prevRun;
      }
      if (this.stopped) {
        await nextAdapterInstance.close().catch(() => {});
      } else {
        this.launchRun(nextConfig, nextAdapterInstance);
        this.config.boardAdapter = nextAdapter;
        this.config.chesscomAckTosRisk = nextAck;
      }
    } finally {
      this.switching = false;
    }

    return this.status();
  }

  private launchRun(cfg: Config = this.config, prebuiltAdapter?: BoardAdapter): void {
    const ac = new AbortController();
    const adapter =
      prebuiltAdapter ??
      this.createAdapter({
        ...cfg,
        chatPlatforms: [...cfg.chatPlatforms],
        chatChannels: [...cfg.chatChannels],
      });
    this.adapter = adapter;
    this.runAbort = ac;
    this.phase = 'idle';

    const engine = new MatchEngine({
      adapter,
      gateway: this.gateway,
      config: cfg,
      onEvent: (ev) => {
        if (this.runAbort === ac && ev.type === 'phase') {
          this.phase = ev.phase;
        }
        this.onEvent?.(ev);
      },
    });

    this.runPromise = engine.run(ac.signal).then(
      (finalPhase) => {
        if (this.runAbort === ac) {
          this.phase = finalPhase;
          this.runAbort = null;
          this.runPromise = null;
          this.adapter = null;
        }
      },
      (err) => {
        if (this.runAbort === ac) {
          this.phase = 'idle';
          this.runAbort = null;
          this.runPromise = null;
          this.adapter = null;
        }
        if (!ac.signal.aborted && !this.stopped) {
          this.onError(err);
        }
      },
    );
  }
}

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      ...extraHeaders,
    },
  });
}

function constantTimeEquals(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

function parseBearerToken(header: string | null): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

export function createControlHandler(opts: {
  token?: string;
  controller: RuntimeController;
}): (req: Request) => Promise<Response> {
  const requiredToken = (opts.token ?? '').trim();

  return async (req: Request): Promise<Response> => {
    if (requiredToken) {
      const provided = parseBearerToken(req.headers.get('authorization'));
      if (!provided || !constantTimeEquals(provided, requiredToken)) {
        return jsonResponse(401, { error: 'unauthorized' });
      }
    }

    const pathname = new URL(req.url).pathname;
    if (pathname !== '/config') {
      return jsonResponse(404, { error: 'not found' });
    }

    if (req.method === 'GET') {
      return jsonResponse(200, opts.controller.status());
    }

    if (req.method === 'POST') {
      let rawBody: unknown;
      try {
        rawBody = await req.json();
      } catch {
        return jsonResponse(400, { error: 'Invalid JSON body' });
      }

      if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
        return jsonResponse(400, { error: 'Request body must be a JSON object' });
      }

      const body = rawBody as Record<string, unknown>;
      if ('lichessToken' in body || 'controlToken' in body) {
        return jsonResponse(400, { error: 'Secrets must not be sent over HTTP /config' });
      }

      let boardAdapter: BoardAdapterKind;
      try {
        boardAdapter = parseBoardAdapter(body.boardAdapter);
      } catch (err) {
        return jsonResponse(400, {
          error: err instanceof Error ? err.message : 'Invalid boardAdapter',
        });
      }

      if (
        body.chesscomAckTosRisk !== undefined &&
        typeof body.chesscomAckTosRisk !== 'boolean'
      ) {
        return jsonResponse(400, { error: 'chesscomAckTosRisk must be a boolean' });
      }

      try {
        const status = await opts.controller.switchAdapter({
          boardAdapter,
          chesscomAckTosRisk: body.chesscomAckTosRisk,
        });
        return jsonResponse(200, status);
      } catch (err) {
        if (err instanceof ControlError) {
          return jsonResponse(err.status, { error: err.message });
        }
        return jsonResponse(500, {
          error: err instanceof Error ? err.message : 'Internal server error',
        });
      }
    }

    return jsonResponse(405, { error: 'method not allowed' }, { allow: 'GET, POST' });
  };
}

export interface ControlServerHandle {
  url: string;
  port: number;
  stop: () => Promise<void>;
}

export function startControlServer(opts: {
  host: string;
  port: number;
  token?: string;
  controller: RuntimeController;
}): ControlServerHandle {
  const host = validateControlHost(opts.host);
  const handler = createControlHandler({
    token: opts.token,
    controller: opts.controller,
  });
  const server = Bun.serve({
    hostname: host,
    port: opts.port,
    fetch: handler,
  });
  return {
    url: server.url.toString().replace(/\/+$/, ''),
    port: server.port ?? opts.port,
    stop: async () => {
      await server.stop(true);
    },
  };
}
