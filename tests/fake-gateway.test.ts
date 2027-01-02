import { expect, test } from 'bun:test';
import { createFakeGateway, parseLine } from '../scripts/fake-gateway';
import { GatewayClient } from '../src/gateway';

test('parseLine', () => {
  expect(parseLine('e2e4')).toEqual({ text: 'e2e4' });
  expect(parseLine('bob:e2e4')).toEqual({ user: 'bob', text: 'e2e4' });
  expect(parseLine('!move e2e4')).toEqual({ text: '!move e2e4' });
  expect(parseLine('  ')).toBeNull();
});

test('GatewayClient receives injected votes via SSE and live chat preview', async () => {
  const gw = createFakeGateway({ port: 0, log: () => {} });
  try {
    const client = new GatewayClient({ baseUrl: `http://127.0.0.1:${gw.server.port}` });
    const liveTexts: string[] = [];
    const p = client.recordWindow(0.5, {}, undefined, {
      onChatMessage: (m) => liveTexts.push(`${m.username}:${m.text}`),
    });
    await Bun.sleep(150);
    expect(gw.inject('e2e4', 'bob')).toBe(true);
    expect(gw.inject('!move d2d4', 'alice')).toBe(true);
    const msgs = await p;
    expect(msgs.map((m) => m.text)).toEqual(['!move e2e4', '!move d2d4']);
    expect(msgs[0]!.username).toBe('bob');
    expect(liveTexts).toEqual(['bob:!move e2e4', 'alice:!move d2d4']);
    expect(gw.inject('e2e4')).toBe(false);
  } finally {
    gw.stop();
  }
});
