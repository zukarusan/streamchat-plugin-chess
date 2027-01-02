export interface GatewayFilter {
  platforms?: string[];
  channels?: string[];
  events?: string[];
  users?: string[];
  contains?: string;
}

export interface ChatMessage {
  id: string;
  platform: string;
  channel: string;
  user_id?: string;
  username: string;
  text: string;
  event: string;
  timestamp: string;
  badges?: string[];
  meta?: Record<string, string>;
}

export interface Recording {
  id: string;
  start_at: string;
  end_at: string;
  filter: GatewayFilter;
  done: boolean;
  messages: ChatMessage[];
}

export interface SseEvent {
  event: string;
  data: string;
}

export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface GatewayClientOptions {
  baseUrl: string;
  adminToken?: string;
  fetchFn?: FetchFn;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  fallbackGraceMs?: number;
  pollIntervalMs?: number;
  pollMaxAttempts?: number;
}

export interface RecordWindowOptions {
  onChatMessage?: (msg: ChatMessage) => void;
}

function parseSseBlock(block: string): SseEvent | null {
  let event = 'message';
  const dataLines: string[] = [];

  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(':')) continue;
    const colon = rawLine.indexOf(':');
    const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
    let value = colon === -1 ? '' : rawLine.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);

    if (field === 'event') {
      event = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0) return null;
  return { event, data: dataLines.join('\n') };
}

export async function readSseStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (ev: SseEvent) => boolean | void,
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

      while (true) {
        const match = /\r?\n\r?\n/.exec(buffer);
        if (!match || match.index === undefined) break;
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);

        const ev = parseSseBlock(block);
        if (ev && onEvent(ev) === true) {
          return;
        }
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await reader.cancel().catch(() => {});
  }
}

export function parseRecordingEvent(msg: ChatMessage): { id: string; messages: ChatMessage[] } | null {
  if (msg.event !== 'recording') return null;
  const id = msg.meta?.recording_id || msg.id;
  const raw = msg.meta?.messages_json;
  if (!id || raw === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return { id, messages: parsed as ChatMessage[] };
  } catch {
    return null;
  }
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

export class GatewayClient {
  private readonly baseUrl: string;
  private readonly adminToken: string;
  private readonly fetchFn: FetchFn;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly fallbackGraceMs: number;
  private readonly pollIntervalMs: number;
  private readonly pollMaxAttempts: number;

  constructor(opts: GatewayClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.adminToken = (opts.adminToken ?? '').trim();
    this.fetchFn = opts.fetchFn ?? fetch;
    this.sleepFn = opts.sleepFn ?? sleep;
    this.fallbackGraceMs = opts.fallbackGraceMs ?? 1500;
    this.pollIntervalMs = opts.pollIntervalMs ?? 250;
    this.pollMaxAttempts = opts.pollMaxAttempts ?? 12;
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> | undefined {
    if (!this.adminToken) return extra;
    return { ...extra, Authorization: `Bearer ${this.adminToken}` };
  }

  async startRecording(
    durationSeconds: number,
    filter: GatewayFilter,
    startAt?: Date,
    signal?: AbortSignal,
  ): Promise<Recording> {
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
      throw new Error(`Invalid recording duration: ${durationSeconds}`);
    }
    const body: Record<string, unknown> = {
      duration: `${durationSeconds}s`,
      filter,
    };
    if (startAt) {
      body.start_at = startAt.toISOString();
    }

    const res = await this.fetchFn(`${this.baseUrl}/v1/recordings`, {
      method: 'POST',
      headers: this.authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      throw new Error(`POST /v1/recordings failed (${res.status}): ${await res.text()}`);
    }
    return (await res.json()) as Recording;
  }

  async getRecording(id: string, signal?: AbortSignal): Promise<Recording> {
    const headers = this.authHeaders();
    const res = await this.fetchFn(`${this.baseUrl}/v1/recordings/${encodeURIComponent(id)}`, {
      method: 'GET',
      ...(headers ? { headers } : {}),
      signal,
    });
    if (!res.ok) {
      throw new Error(`GET /v1/recordings/${id} failed (${res.status}): ${await res.text()}`);
    }
    return (await res.json()) as Recording;
  }

  private buildChatStreamUrl(filter: GatewayFilter): string {
    const params = new URLSearchParams();
    params.set('event', 'chat');
    if (filter.platforms && filter.platforms.length > 0) {
      params.set('platform', filter.platforms.join(','));
    }
    if (filter.channels && filter.channels.length > 0) {
      params.set('channel', filter.channels.join(','));
    }
    return `${this.baseUrl}/v1/chats/stream?${params.toString()}`;
  }

  private startChatPreview(
    filter: GatewayFilter,
    onChatMessage: (msg: ChatMessage) => void,
    signal: AbortSignal,
  ): void {
    const url = this.buildChatStreamUrl(filter);
    void (async () => {
      try {
        const res = await this.fetchFn(url, {
          method: 'GET',
          headers: this.authHeaders({ Accept: 'text/event-stream' }),
          signal,
        });
        if (!res.ok || !res.body) {
          await res.body?.cancel().catch(() => {});
          return;
        }
        await readSseStream(
          res.body,
          (ev) => {
            if (signal.aborted) return true;
            if (ev.event !== 'chat' && ev.event !== 'message') return false;
            let msg: ChatMessage;
            try {
              msg = JSON.parse(ev.data) as ChatMessage;
            } catch {
              return false;
            }
            if (
              !msg ||
              typeof msg !== 'object' ||
              msg.event === 'recording' ||
              typeof msg.text !== 'string' ||
              typeof msg.username !== 'string' ||
              typeof msg.platform !== 'string'
            ) {
              return false;
            }
            if (signal.aborted) return true;
            try {
              onChatMessage(msg);
            } catch {
              // Ignore preview consumer errors so authoritative recording never fails.
            }
            return false;
          },
          signal,
        );
      } catch {
        // Best-effort live preview; ignore connection/stream errors.
      }
    })();
  }

  /**
   * Opens the recording SSE stream before starting the window so fast completions
   * are never missed, then falls back to GET /v1/recordings/{id} if SSE drops,
   * omits messages_json, or times out.
   */
  // shortcut: opens one SSE stream per vote window instead of a persistent multiplexed stream;
  // upgrade to a shared reconnecting stream if polling multiple concurrent matches.
  async recordWindow(
    durationSeconds: number,
    filter: GatewayFilter,
    signal?: AbortSignal,
    opts?: RecordWindowOptions,
  ): Promise<ChatMessage[]> {
    const sseAbort = new AbortController();
    const previewAbort = new AbortController();
    const abortAll = () => {
      sseAbort.abort(signal?.reason);
      previewAbort.abort(signal?.reason);
    };
    signal?.addEventListener('abort', abortAll, { once: true });

    const buffered = new Map<string, ChatMessage[] | null>();
    let targetId: string | null = null;
    let sseDone: Promise<ChatMessage[] | null> = Promise.resolve(null);

    try {
      let sseRes: Response | null = null;
      try {
        const res = await this.fetchFn(`${this.baseUrl}/v1/chats/stream?event=recording`, {
          method: 'GET',
          headers: this.authHeaders({ Accept: 'text/event-stream' }),
          signal: sseAbort.signal,
        });
        if (res.ok && res.body) {
          sseRes = res;
        } else {
          await res.body?.cancel().catch(() => {});
        }
      } catch {
        sseRes = null;
      }

      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      }

      if (sseRes?.body) {
        const body = sseRes.body;
        sseDone = new Promise<ChatMessage[] | null>((resolve) => {
          void (async () => {
            try {
              await readSseStream(
                body,
                (ev) => {
                  if (ev.event !== 'recording') return false;
                  let msg: ChatMessage;
                  try {
                    msg = JSON.parse(ev.data) as ChatMessage;
                  } catch {
                    return false;
                  }
                  const parsed = parseRecordingEvent(msg);
                  if (!parsed) {
                    const rawId = msg.meta?.recording_id || msg.id;
                    if (!rawId) return false;
                    if (targetId && rawId === targetId) {
                      // Payload missing or unparseable; trigger GET fallback immediately.
                      resolve(null);
                      return true;
                    }
                    // Buffer sentinel so a malformed event before targetId skips straight to GET fallback.
                    buffered.set(rawId, null);
                    return false;
                  }
                  if (targetId && parsed.id === targetId) {
                    resolve(parsed.messages);
                    return true;
                  }
                  buffered.set(parsed.id, parsed.messages);
                  return false;
                },
                sseAbort.signal,
              );
              resolve(null);
            } catch {
              resolve(null);
            }
          })();
        });
      }

      // Omit start_at so the gateway uses its own clock (avoids client/server clock skew).
      const rec = await this.startRecording(durationSeconds, filter, undefined, signal);
      if (rec.done) {
        return rec.messages ?? [];
      }
      targetId = rec.id;

      if (opts?.onChatMessage && !buffered.has(rec.id)) {
        this.startChatPreview(filter, opts.onChatMessage, previewAbort.signal);
      }

      if (!sseRes?.body) {
        await this.sleepFn(durationSeconds * 1000, signal);
      } else if (buffered.has(rec.id)) {
        const hit = buffered.get(rec.id);
        if (hit !== null && hit !== undefined) {
          return hit;
        }
        // Malformed sentinel buffered before POST returned -> fall through to GET fallback.
      } else {
        const timeoutMs = durationSeconds * 1000 + this.fallbackGraceMs;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const fromSse = await Promise.race<ChatMessage[] | null>([
          sseDone,
          new Promise<null>((resolve) => {
            timer = setTimeout(() => {
              sseAbort.abort();
              resolve(null);
            }, timeoutMs);
          }),
        ]);
        if (timer) clearTimeout(timer);
        if (fromSse !== null) {
          return fromSse;
        }
      }

      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      }

      // Fallback to GET /v1/recordings/{id} until done or attempts exhausted.
      for (let attempt = 0; attempt < this.pollMaxAttempts; attempt++) {
        const snap = await this.getRecording(rec.id, signal);
        if (snap.done) {
          return snap.messages ?? [];
        }
        if (attempt + 1 < this.pollMaxAttempts) {
          await this.sleepFn(this.pollIntervalMs, signal);
        }
      }
      throw new Error(`Recording ${rec.id} did not complete in time`);
    } finally {
      signal?.removeEventListener('abort', abortAll);
      sseAbort.abort();
      previewAbort.abort();
    }
  }
}
