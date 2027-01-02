import { describe, expect, test } from 'bun:test';
import { GatewayClient, parseRecordingEvent, type ChatMessage, type FetchFn } from '../src/gateway.ts';

function sseStream(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(enc.encode(chunk));
      }
      controller.close();
    },
  });
}

describe('parseRecordingEvent', () => {
  test('extracts recording_id and messages_json array', () => {
    const sample: ChatMessage[] = [
      { id: 'c1', platform: 'twitch', channel: 'ch', username: 'u1', text: '!move e4', event: 'chat', timestamp: '2026-12-30T00:00:01Z' },
    ];
    const parsed = parseRecordingEvent({
      id: 'rec-1',
      platform: '',
      channel: '',
      username: '',
      text: 'recording rec-1 completed',
      event: 'recording',
      timestamp: '2026-12-30T00:00:05Z',
      meta: {
        recording_id: 'rec-1',
        messages_json: JSON.stringify(sample),
      },
    });
    expect(parsed).toEqual({ id: 'rec-1', messages: sample });
  });

  test('returns null on missing or malformed messages_json', () => {
    expect(
      parseRecordingEvent({
        id: 'rec-2',
        platform: '',
        channel: '',
        username: '',
        text: '',
        event: 'recording',
        timestamp: '2026-12-30T00:00:05Z',
        meta: { recording_id: 'rec-2', messages_json: '{bad json' },
      }),
    ).toBeNull();
  });
});

describe('GatewayClient', () => {
  test('sends POST /v1/recordings and consumes SSE event=recording', async () => {
    const msgs: ChatMessage[] = [
      { id: '1', platform: 'twitch', channel: 'demo', username: 'alice', text: '!move e4', event: 'chat', timestamp: '2026-12-30T00:00:01Z' },
    ];
    const ssePayload = JSON.stringify({
      id: 'rec-42',
      event: 'recording',
      timestamp: '2026-12-30T00:00:04Z',
      meta: { recording_id: 'rec-42', messages_json: JSON.stringify(msgs) },
    });

    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const mockFetch: FetchFn = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined });

      if (url.includes('/v1/chats/stream')) {
        return new Response(
          sseStream([
            ': ping\n\n',
            `event: recording\ndata: ${ssePayload.slice(0, 40)}`,
            `${ssePayload.slice(40)}\n\n`,
          ]),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        );
      }
      if (url.endsWith('/v1/recordings') && method === 'POST') {
        return Response.json(
          { id: 'rec-42', start_at: '2026-12-30T00:00:00Z', end_at: '2026-12-30T00:00:03Z', filter: { events: ['chat'] }, done: false, messages: [] },
          { status: 202 },
        );
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    };

    const client = new GatewayClient({ baseUrl: 'http://gw.local:8080/', fetchFn: mockFetch, fallbackGraceMs: 500 });
    const result = await client.recordWindow(3, { events: ['chat'], platforms: ['twitch'] });

    expect(result).toEqual(msgs);
    expect(calls[0]?.url).toContain('/v1/chats/stream?event=recording');
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.url).toBe('http://gw.local:8080/v1/recordings');
    const parsedBody = JSON.parse(post?.body ?? '{}');
    expect(parsedBody.duration).toBe('3s');
    expect(parsedBody.start_at).toBeUndefined();
    expect(parsedBody.filter).toEqual({ events: ['chat'], platforms: ['twitch'] });
  });

  test('falls back to GET /v1/recordings/{id} when SSE drops without event', async () => {
    const msgs: ChatMessage[] = [
      { id: '9', platform: 'youtube', channel: 'live', username: 'bob', text: '!move d4', event: 'chat', timestamp: '2026-12-30T00:00:02Z' },
    ];
    let getCalls = 0;

    const mockFetch: FetchFn = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/v1/chats/stream')) {
        return new Response(sseStream([]), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      if (url.endsWith('/v1/recordings') && init?.method === 'POST') {
        return Response.json({ id: 'rec-9', start_at: '', end_at: '', filter: {}, done: false, messages: [] }, { status: 202 });
      }
      if (url.endsWith('/v1/recordings/rec-9')) {
        getCalls += 1;
        return Response.json(
          { id: 'rec-9', start_at: '', end_at: '', filter: {}, done: getCalls >= 2, messages: getCalls >= 2 ? msgs : [] },
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const client = new GatewayClient({
      baseUrl: 'http://gw.local:8080',
      fetchFn: mockFetch,
      pollIntervalMs: 5,
      pollMaxAttempts: 5,
    });
    const result = await client.recordWindow(3, { events: ['chat'] });
    expect(result).toEqual(msgs);
    expect(getCalls).toBe(2);
  });

  test('falls back to GET /v1/recordings/{id} when SSE omits messages_json', async () => {
    const msgs: ChatMessage[] = [
      { id: '3', platform: 'kick', channel: 'demo', username: 'eve', text: '!move c4', event: 'chat', timestamp: '2026-12-30T00:00:01Z' },
    ];

    const mockFetch: FetchFn = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/v1/chats/stream')) {
        const bad = JSON.stringify({ id: 'rec-3', event: 'recording', timestamp: '2026-12-30T00:00:03Z', meta: { recording_id: 'rec-3' } });
        return new Response(sseStream([`event: recording\ndata: ${bad}\n\n`]), { status: 200 });
      }
      if (url.endsWith('/v1/recordings') && init?.method === 'POST') {
        return Response.json({ id: 'rec-3', start_at: '', end_at: '', filter: {}, done: false, messages: [] }, { status: 202 });
      }
      if (url.endsWith('/v1/recordings/rec-3')) {
        return Response.json({ id: 'rec-3', start_at: '', end_at: '', filter: {}, done: true, messages: msgs }, { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const client = new GatewayClient({ baseUrl: 'http://gw.local:8080', fetchFn: mockFetch, pollIntervalMs: 5 });
    expect(await client.recordWindow(3, { events: ['chat'] })).toEqual(msgs);
  });

  test('buffers malformed recording sentinel arriving before POST returns and falls back to GET', async () => {
    const msgs: ChatMessage[] = [
      { id: '7', platform: 'twitch', channel: 'demo', username: 'sam', text: '!move e4', event: 'chat', timestamp: '2026-12-30T00:00:01Z' },
    ];
    let getCalls = 0;

    const mockFetch: FetchFn = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/v1/chats/stream')) {
        const bad = JSON.stringify({ id: 'rec-7', event: 'recording', timestamp: '2026-12-30T00:00:03Z', meta: { recording_id: 'rec-7' } });
        return new Response(sseStream([`event: recording\ndata: ${bad}\n\n`]), { status: 200 });
      }
      if (url.endsWith('/v1/recordings') && init?.method === 'POST') {
        // Yield so SSE reader processes malformed event before POST resolves with targetId.
        await new Promise((r) => setTimeout(r, 10));
        return Response.json({ id: 'rec-7', start_at: '', end_at: '', filter: {}, done: false, messages: [] }, { status: 202 });
      }
      if (url.endsWith('/v1/recordings/rec-7')) {
        getCalls += 1;
        return Response.json({ id: 'rec-7', start_at: '', end_at: '', filter: {}, done: true, messages: msgs }, { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const client = new GatewayClient({ baseUrl: 'http://gw.local:8080', fetchFn: mockFetch, fallbackGraceMs: 2000, pollIntervalMs: 5 });
    expect(await client.recordWindow(3, { events: ['chat'] })).toEqual(msgs);
    expect(getCalls).toBe(1);
  });

  test('waits window duration before polling GET when initial SSE connect returns 500', async () => {
    const msgs: ChatMessage[] = [
      { id: '5', platform: 'twitch', channel: 'demo', username: 'pat', text: '!move e4', event: 'chat', timestamp: '2026-12-30T00:00:01Z' },
    ];
    const events: string[] = [];
    let bodyCancelled = false;

    const mockFetch: FetchFn = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/v1/chats/stream')) {
        events.push('sse:500');
        const body = new ReadableStream<Uint8Array>({
          cancel() {
            bodyCancelled = true;
          },
        });
        return new Response(body, { status: 500 });
      }
      if (url.endsWith('/v1/recordings') && init?.method === 'POST') {
        events.push('post');
        return Response.json({ id: 'rec-5', start_at: '', end_at: '', filter: {}, done: false, messages: [] }, { status: 202 });
      }
      if (url.endsWith('/v1/recordings/rec-5')) {
        events.push('get');
        return Response.json({ id: 'rec-5', start_at: '', end_at: '', filter: {}, done: true, messages: msgs }, { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const sleepDurations: number[] = [];
    const client = new GatewayClient({
      baseUrl: 'http://gw.local:8080',
      fetchFn: mockFetch,
      sleepFn: async (ms) => {
        events.push(`sleep:${ms}`);
        sleepDurations.push(ms);
      },
    });

    expect(await client.recordWindow(4, { events: ['chat'] })).toEqual(msgs);
    expect(bodyCancelled).toBe(true);
    expect(sleepDurations).toEqual([4000]);
    expect(events).toEqual(['sse:500', 'post', 'sleep:4000', 'get']);
  });

  test('sends Authorization: Bearer header on recording requests when adminToken is set and omits when empty', async () => {
    const captured: Array<{ method: string; url: string; headers?: HeadersInit }> = [];
    const mockFetch: FetchFn = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      captured.push({ method, url, headers: init?.headers });
      return Response.json(
        { id: 'rec-auth', start_at: '', end_at: '', filter: {}, done: true, messages: [] },
        { status: method === 'POST' ? 202 : 200 },
      );
    };

    const authed = new GatewayClient({
      baseUrl: 'http://gw.local:8080',
      adminToken: '  secret-token  ',
      fetchFn: mockFetch,
    });
    await authed.startRecording(3, { events: ['chat'] });
    await authed.getRecording('rec-auth');

    expect(new Headers(captured[0]?.headers).get('Authorization')).toBe('Bearer secret-token');
    expect(new Headers(captured[1]?.headers).get('Authorization')).toBe('Bearer secret-token');

    captured.length = 0;
    const unauthed = new GatewayClient({
      baseUrl: 'http://gw.local:8080',
      adminToken: '   ',
      fetchFn: mockFetch,
    });
    await unauthed.startRecording(3, { events: ['chat'] });
    await unauthed.getRecording('rec-auth');

    expect(new Headers(captured[0]?.headers).has('Authorization')).toBe(false);
    expect(new Headers(captured[1]?.headers).has('Authorization')).toBe(false);
  });

  test('streams live chat preview callbacks during open window and aborts cleanly on close', async () => {
    const liveMsg: ChatMessage = {
      id: 'c1',
      platform: 'youtube',
      channel: 'live-1',
      username: 'viewer1',
      text: '!move Nf3',
      event: 'chat',
      timestamp: '2026-12-30T00:00:01Z',
    };
    const finalMsgs: ChatMessage[] = [liveMsg];
    let chatStreamUrl = '';
    const chatStreamAuths: Array<string | null> = [];
    let chatAborted = false;

    const mockFetch: FetchFn = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/v1/chats/stream?event=recording')) {
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            setTimeout(() => {
              const payload = JSON.stringify({
                id: 'rec-live',
                event: 'recording',
                timestamp: '2026-12-30T00:00:04Z',
                meta: { recording_id: 'rec-live', messages_json: JSON.stringify(finalMsgs) },
              });
              controller.enqueue(enc.encode(`event: recording\ndata: ${payload}\n\n`));
              controller.close();
            }, 40);
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      if (url.includes('/v1/chats/stream?event=chat')) {
        chatStreamUrl = url;
        chatStreamAuths.push(new Headers(init?.headers).get('Authorization'));
        init?.signal?.addEventListener('abort', () => {
          chatAborted = true;
        });
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(enc.encode(`event: chat\ndata: ${JSON.stringify(liveMsg)}\n\n`));
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      if (url.endsWith('/v1/recordings') && init?.method === 'POST') {
        return Response.json(
          { id: 'rec-live', start_at: '', end_at: '', filter: {}, done: false, messages: [] },
          { status: 202 },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const seen: ChatMessage[] = [];
    const client = new GatewayClient({
      baseUrl: 'http://gw.local:8080',
      adminToken: 'tok-live',
      fetchFn: mockFetch,
    });
    const result = await client.recordWindow(
      3,
      { events: ['chat'], platforms: ['youtube', 'twitch'], channels: ['live-1'] },
      undefined,
      { onChatMessage: (m) => seen.push(m) },
    );

    expect(result).toEqual(finalMsgs);
    expect(seen).toEqual([liveMsg]);
    expect(chatStreamUrl).toContain('event=chat');
    expect(chatStreamUrl).toContain('platform=youtube%2Ctwitch');
    expect(chatStreamUrl).toContain('channel=live-1');
    expect(chatStreamAuths).toEqual(['Bearer tok-live']);
    expect(chatAborted).toBe(true);
  });

  test('ignores live chat preview SSE failures so authoritative recording still succeeds', async () => {
    const msgs: ChatMessage[] = [
      { id: '1', platform: 'twitch', channel: 'demo', username: 'alice', text: '!move e4', event: 'chat', timestamp: '2026-12-30T00:00:01Z' },
    ];
    const ssePayload = JSON.stringify({
      id: 'rec-safe',
      event: 'recording',
      timestamp: '2026-12-30T00:00:04Z',
      meta: { recording_id: 'rec-safe', messages_json: JSON.stringify(msgs) },
    });

    const mockFetch: FetchFn = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/v1/chats/stream?event=recording')) {
        return new Response(sseStream([`event: recording\ndata: ${ssePayload}\n\n`]), { status: 200 });
      }
      if (url.includes('/v1/chats/stream?event=chat')) {
        throw new Error('chat preview stream unreachable');
      }
      if (url.endsWith('/v1/recordings') && init?.method === 'POST') {
        return Response.json({ id: 'rec-safe', start_at: '', end_at: '', filter: {}, done: false, messages: [] }, { status: 202 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const client = new GatewayClient({ baseUrl: 'http://gw.local:8080', fetchFn: mockFetch });
    const result = await client.recordWindow(3, { events: ['chat'] }, undefined, {
      onChatMessage: () => {
        throw new Error('callback error should not fail recording');
      },
    });
    expect(result).toEqual(msgs);
  });
});
