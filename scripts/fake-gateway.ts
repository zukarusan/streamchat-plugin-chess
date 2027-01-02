export interface FakeGatewayOptions {
  port?: number;
  host?: string;
  prefix?: string;
  log?: (line: string) => void;
}

interface Rec {
  id: string;
  start_at: string;
  end_at: string;
  filter: unknown;
  done: boolean;
  messages: unknown[];
}

interface SseSub {
  ctl: ReadableStreamDefaultController<Uint8Array>;
  eventFilter: string | null;
}

/** Minimal stand-in for streamchat-gateway: only the endpoints src/gateway.ts uses. */
export function createFakeGateway(opts: FakeGatewayOptions = {}) {
  const prefix = opts.prefix ?? '!move ';
  const log = opts.log ?? ((l: string) => console.log(l));
  const recs = new Map<string, Rec>();
  const subs = new Set<SseSub>();
  const enc = new TextEncoder();
  let seq = 0;
  let viewer = 0;

  const broadcast = (eventName: string, payload: unknown) => {
    const chunk = enc.encode(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
    for (const s of subs) {
      if (s.eventFilter && s.eventFilter !== eventName) continue;
      try {
        s.ctl.enqueue(chunk);
      } catch {
        subs.delete(s);
      }
    }
  };

  const publish = (r: Rec) => {
    const msg = {
      id: r.id,
      platform: 'fake',
      channel: 'fake',
      username: 'gateway',
      text: '',
      event: 'recording',
      timestamp: new Date().toISOString(),
      meta: { recording_id: r.id, messages_json: JSON.stringify(r.messages) },
    };
    broadcast('recording', msg);
  };

  /** Inject a chat line into every open recording window. Returns false if none open. */
  const inject = (input: string, user?: string): boolean => {
    let text = input.trim();
    if (!text) return false;
    if (prefix && !text.toLowerCase().startsWith(prefix.toLowerCase())) text = prefix + text;
    const open = [...recs.values()].filter((r) => !r.done);
    if (open.length === 0) {
      log('[fake-gateway] no open recording window; vote dropped');
      return false;
    }
    const username = user || `viewer${++viewer}`;
    const chatMsg = {
      id: `m${++seq}`,
      platform: 'fake',
      channel: 'fake',
      user_id: username,
      username,
      text,
      event: 'chat',
      timestamp: new Date().toISOString(),
    };
    for (const r of open) {
      r.messages.push(chatMsg);
    }
    broadcast('chat', chatMsg);
    log(`[fake-gateway] vote ${username}: ${text} -> ${open.map((r) => r.id).join(',')}`);
    return true;
  };

  const server = Bun.serve({
    port: opts.port ?? 18080,
    hostname: opts.host ?? '127.0.0.1',
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      if (req.method === 'GET' && path === '/healthz') return new Response('ok');
      if (req.method === 'POST' && path === '/v1/recordings') {
        let body: { duration?: string; filter?: unknown };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return new Response('bad json', { status: 400 });
        }
        const secs = parseFloat(String(body.duration ?? ''));
        if (!(secs > 0)) return new Response('invalid duration', { status: 400 });
        const now = Date.now();
        const r: Rec = {
          id: `rec${++seq}`,
          start_at: new Date(now).toISOString(),
          end_at: new Date(now + secs * 1000).toISOString(),
          filter: body.filter ?? {},
          done: false,
          messages: [],
        };
        recs.set(r.id, r);
        log(`[fake-gateway] recording ${r.id} open for ${secs}s`);
        setTimeout(() => {
          r.done = true;
          log(`[fake-gateway] recording ${r.id} closed, ${r.messages.length} vote(s)`);
          publish(r);
        }, secs * 1000);
        return Response.json(r);
      }
      const m = /^\/v1\/recordings\/([^/]+)$/.exec(path);
      if (req.method === 'GET' && m) {
        const r = recs.get(decodeURIComponent(m[1]!));
        return r ? Response.json(r) : new Response('not found', { status: 404 });
      }
      if (req.method === 'GET' && path === '/v1/chats/stream') {
        const eventFilter = url.searchParams.get('event')?.trim() || null;
        let sub!: SseSub;
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            sub = { ctl: c, eventFilter };
            subs.add(sub);
            c.enqueue(enc.encode(': connected\n\n'));
          },
          cancel() {
            subs.delete(sub);
          },
        });
        return new Response(stream, {
          headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
        });
      }
      if (req.method === 'POST' && path === '/inject') {
        let b: { text?: string; user?: string };
        try {
          b = (await req.json()) as typeof b;
        } catch {
          return new Response('bad json', { status: 400 });
        }
        if (typeof b.text !== 'string' || !b.text.trim()) return new Response('text required', { status: 400 });
        return Response.json({ injected: inject(b.text, b.user) });
      }
      return new Response('not found', { status: 404 });
    },
  });

  return { server, inject, stop: () => server.stop(true) };
}

/** Parse a stdin line: `e2e4`, `!move e2e4`, or `user:move`. */
export function parseLine(line: string): { text: string; user?: string } | null {
  const t = line.trim();
  if (!t) return null;
  const m = /^([A-Za-z0-9_-]+):(.+)$/.exec(t);
  return m ? { user: m[1], text: m[2]!.trim() } : { text: t };
}

if (import.meta.main) {
  const port = Number(new URL(process.env.GATEWAY_HTTP_URL ?? 'http://127.0.0.1:18080').port) || 18080;
  const gw = createFakeGateway({ port, prefix: process.env.VOTE_PREFIX });
  console.log(`[fake-gateway] listening on http://127.0.0.1:${gw.server.port}; type moves (e2e4 | !move e2e4 | user:e2e4)`);
  const { createInterface } = await import('node:readline');
  createInterface({ input: process.stdin }).on('line', (line) => {
    const p = parseLine(line);
    if (p) gw.inject(p.text, p.user);
  });
}
