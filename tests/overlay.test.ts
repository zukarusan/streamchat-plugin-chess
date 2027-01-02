import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';
import type { GameState } from '../src/adapters/types.ts';
import { readSseStream, type SseEvent } from '../src/gateway.ts';
import {
  MAX_OVERLAY_CLIENTS,
  MAX_POPUPS,
  MAX_TALLY_ROWS,
  OVERLAY_CSP,
  OVERLAY_SSE_HIGH_WATER_MARK,
  OverlayHub,
  createOverlayHandler,
  formatSanForSpeech,
  startOverlayServer,
} from '../src/overlay.ts';

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const AFTER_E4_FEN = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';

function makeState(overrides: Partial<GameState> = {}): GameState {
  return {
    gameId: 'g-101',
    fen: START_FEN,
    turn: 'white',
    myColor: 'white',
    status: 'ongoing',
    moves: [],
    ...overrides,
  };
}

describe('overlay static safety & asset checks', () => {
  test('src/overlay.ts contains zero unsafe DOM sinks or dynamic code evaluation', async () => {
    const src = await readFile(resolve(import.meta.dir, '../src/overlay.ts'), 'utf8');
    expect(src).not.toMatch(/\binnerHTML\b/);
    expect(src).not.toMatch(/\bouterHTML\b/);
    expect(src).not.toMatch(/\binsertAdjacentHTML\b/);
    expect(src).not.toMatch(/\bdocument\.write\b/);
    expect(src).not.toMatch(/\beval\s*\(/);
    expect(src).not.toMatch(/\bnew\s+Function\b/);
  });

  test('serves /overlay, /overlay.css, /overlay.js, /healthz with strict CSP, live FEN board, and ?board=0 toggle', async () => {
    const hub = new OverlayHub({
      matchTitle: 'Community Chess',
      timeControl: 'blitz',
      boardAdapter: 'lichess',
    });
    const server = startOverlayServer({ host: '127.0.0.1', port: 0, hub });
    try {
      const htmlRes = await fetch(`${server.url}/overlay`);
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get('content-type')).toContain('text/html');
      const csp = htmlRes.headers.get('content-security-policy');
      expect(csp).toBe(OVERLAY_CSP);
      expect(csp).not.toContain('unsafe-inline');
      expect(csp).not.toContain('unsafe-eval');
      expect(htmlRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(htmlRes.headers.get('referrer-policy')).toBe('no-referrer');
      expect(htmlRes.headers.get('cache-control')).toBe('no-store');
      const html = await htmlRes.text();
      expect(html).toContain('id="chess-board"');
      expect(html).toContain('Type a move (e.g. e4, Nf3)');
      expect(html).toContain('/overlay.css');
      expect(html).toContain('/overlay.js');
      expect(html).not.toMatch(/<script[^>]*>[\s\S]*\S[\s\S]*<\/script>/i);
      expect(html).not.toMatch(/<style[^>]*>/i);

      const cssRes = await fetch(`${server.url}/overlay.css`);
      expect(cssRes.status).toBe(200);
      expect(cssRes.headers.get('content-type')).toContain('text/css');
      const css = await cssRes.text();
      expect(css).toContain('background: transparent');
      expect(css).toContain('.board-hidden');
      expect(css).toContain('#ebecd0');
      expect(css).toContain('#739552');
      expect(css).toContain('#f5f682');
      expect(css).toContain('#b9ca43');
      expect(css).toContain('.theme-dark');
      expect(css).toContain('border-radius: 6px');
      expect(css).toContain('drop-shadow');

      const jsRes = await fetch(`${server.url}/overlay.js`);
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get('content-type')).toContain('application/javascript');
      const js = await jsRes.text();
      expect(js).toContain("params.get('board') === '0'");
      expect(js).toContain("params.get('theme')");
      expect(js).toContain("'theme-dark'");
      expect(js).toContain("params.get('tts')");
      expect(js).toContain("http://www.w3.org/2000/svg");
      expect(js).toContain('createElementNS');
      expect(js).toContain('0 0 45 45');
      expect(js).toContain('coord-rank');
      expect(js).toContain('coord-file');
      for (const pieceKey of ['p:', 'r:', 'n:', 'b:', 'q:', 'k:']) {
        expect(js).toContain(pieceKey);
      }
      expect(js).toContain('formatSanForSpeech');
      expect(js).toContain('speechSynthesis');
      expect(js).toContain('SpeechSynthesisUtterance');
      expect(js).toContain('speechEpoch');
      expect(js).toContain('isEmptyRetry');
      expect(js).toContain('new_game_voting');
      expect(js).toContain('opponent_move');
      expect(js).toContain('parseFenGrid');
      expect(js).toContain('renderBoard');
      expect(js).toContain('Type a move (e.g. e4, Nf3)');
      expect(js).toContain("new EventSource('/overlay/events')");
      expect(js).not.toMatch(/\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b|\bdocument\.write\b/);

      const healthRes = await fetch(`${server.url}/healthz`);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({ ok: true });

      const headRes = await fetch(`${server.url}/overlay`, { method: 'HEAD' });
      expect(headRes.status).toBe(200);
      expect(await headRes.text()).toBe('');

      const notFound = await fetch(`${server.url}/does-not-exist`);
      expect(notFound.status).toBe(404);
    } finally {
      await server.stop();
    }
  });
});

describe('overlay security boundaries', () => {
  test('rejects non-loopback bind host', () => {
    const hub = new OverlayHub({
      matchTitle: 'Community Chess',
      timeControl: 'blitz',
      boardAdapter: 'lichess',
    });
    expect(() => startOverlayServer({ host: '0.0.0.0', port: 0, hub })).toThrow(/loopback/i);
  });

  test('enforces Host allowlist, Sec-Fetch-Site, Origin, method 405, and malformed URL 400', async () => {
    const hub = new OverlayHub({
      matchTitle: 'Community Chess',
      timeControl: 'blitz',
      boardAdapter: 'lichess',
    });
    const allowedHosts = new Set(['127.0.0.1:18082', 'localhost:18082', '[::1]:18082']);
    const handler = createOverlayHandler({ hub, allowedHosts });

    const badHost = await handler(
      new Request('http://127.0.0.1:18082/overlay', { headers: { host: 'evil.example:18082' } }),
    );
    expect(badHost.status).toBe(403);

    const crossSite = await handler(
      new Request('http://127.0.0.1:18082/overlay', {
        headers: { host: '127.0.0.1:18082', 'sec-fetch-site': 'cross-site' },
      }),
    );
    expect(crossSite.status).toBe(403);

    const foreignOrigin = await handler(
      new Request('http://127.0.0.1:18082/overlay', {
        headers: { host: '127.0.0.1:18082', origin: 'https://attacker.example' },
      }),
    );
    expect(foreignOrigin.status).toBe(403);

    const nullOrigin = await handler(
      new Request('http://127.0.0.1:18082/overlay', {
        headers: { host: '127.0.0.1:18082', origin: 'null' },
      }),
    );
    expect(nullOrigin.status).toBe(403);

    const sameOrigin = await handler(
      new Request('http://127.0.0.1:18082/overlay', {
        headers: { host: '127.0.0.1:18082', origin: 'http://127.0.0.1:18082' },
      }),
    );
    expect(sameOrigin.status).toBe(200);

    const postRes = await handler(
      new Request('http://127.0.0.1:18082/overlay', {
        method: 'POST',
        headers: { host: '127.0.0.1:18082' },
      }),
    );
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get('allow')).toBe('GET, HEAD');

    const fakeBadUrlReq = {
      url: 'http://[::1',
      method: 'GET',
      headers: new Headers({ host: '127.0.0.1:18082' }),
    } as unknown as Request;
    const badUrlRes = await handler(fakeBadUrlReq);
    expect(badUrlRes.status).toBe(400);
  });
});

describe('overlay SSE lifecycle stream, bounds, and secret isolation', () => {
  test('emits initial snapshot and full match lifecycle events with zero secrets', async () => {
    let clock = 1_700_000_000_000;
    const hub = new OverlayHub({
      matchTitle: 'Friday Blitz Showdown',
      timeControl: 'blitz',
      boardAdapter: 'chesscom',
      keepaliveMs: 60_000,
      now: () => clock,
    });
    const server = startOverlayServer({ host: '127.0.0.1', port: 0, hub });
    const ac = new AbortController();
    const received: SseEvent[] = [];

    try {
      const res = await fetch(`${server.url}/overlay/events`, { signal: ac.signal });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/event-stream');
      expect(res.body).not.toBeNull();

      const readerTask = readSseStream(
        res.body!,
        (ev) => {
          received.push(ev);
          if (received.length >= 10) {
            return true;
          }
          return false;
        },
        ac.signal,
      );

      // Give SSE subscription a tick to send initial snapshot
      await Bun.sleep(20);

      const s0 = makeState();
      hub.applyEvent({ type: 'phase', phase: 'matchmaking' });
      hub.applyEvent({ type: 'phase', phase: 'voting', state: s0 });
      hub.applyEvent({ type: 'vote_window_start', durationSeconds: 8, fen: START_FEN });
      hub.applyEvent({ type: 'vote_popup', username: 'alice', platform: 'youtube', san: 'e4', uci: 'e2e4' });
      hub.applyEvent({
        type: 'tally',
        validVotes: 1,
        entries: [{ uci: 'e2e4', san: 'e4', count: 1 }],
      });
      hub.applyEvent({ type: 'empty_window', durationSeconds: 8 });
      const s1 = makeState({ fen: AFTER_E4_FEN, turn: 'black', lastMoveUci: 'e2e4', moves: ['e2e4'] });
      hub.applyEvent({
        type: 'move_submitted',
        move: { uci: 'e2e4', san: 'e4', count: 1 },
        state: s1,
      });
      const sEnd = makeState({ fen: AFTER_E4_FEN, status: 'checkmate', winner: 'white', moves: ['e2e4'] });
      hub.applyEvent({ type: 'game_over', state: sEnd });
      hub.applyEvent({ type: 'phase', phase: 'rematch', state: sEnd });

      await readerTask;

      const eventNames = received.map((e) => e.event);
      expect(eventNames).toEqual([
        'snapshot',
        'match_state',
        'match_state',
        'countdown',
        'vote_popup',
        'tally',
        'empty_window',
        'move_submitted',
        'game_over',
        'match_state',
      ]);

      const initialSnap = JSON.parse(received[0]!.data) as Record<string, unknown>;
      expect(initialSnap.matchTitle).toBe('Friday Blitz Showdown');
      expect(initialSnap.votePrefix).toBe('');
      expect(initialSnap.timeControl).toBe('blitz');
      expect(initialSnap.boardAdapter).toBe('chesscom');
      expect(initialSnap.phase).toBe('idle');

      const countdown = JSON.parse(received[3]!.data) as Record<string, unknown>;
      expect(countdown.durationSeconds).toBe(8);
      expect(countdown.voteEndsAtMs).toBe(clock + 8000);

      const popup = JSON.parse(received[4]!.data) as Record<string, unknown>;
      expect(popup.username).toBe('alice');
      expect(popup.platform).toBe('youtube');
      expect(popup.san).toBe('e4');

      const gameOver = JSON.parse(received[8]!.data) as Record<string, unknown>;
      expect(gameOver.status).toBe('checkmate');
      expect(gameOver.winner).toBe('white');

      const rematchSnap = JSON.parse(received[9]!.data) as Record<string, unknown>;
      expect(rematchSnap.phase).toBe('rematch');
      expect(rematchSnap.rematchStatus).toBe('Seeking rematch...');

      // Verify zero secrets appear in any emitted payload
      const joined = received.map((r) => r.data).join('\n');
      expect(joined).not.toContain('lichessToken');
      expect(joined).not.toContain('controlToken');
      expect(joined).not.toContain('gatewayAdminToken');
      expect(joined).not.toContain('LICHESS_TOKEN');
      expect(joined).not.toContain('ADMIN_TOKEN');
    } finally {
      ac.abort();
      await server.stop();
    }
  });

  test('enforces bounded popup, tally, and SSE client caps and resets cleanly on adapter switch', () => {
    const hub = new OverlayHub({
      matchTitle: 'Community Chess',
      timeControl: 'rapid',
      boardAdapter: 'lichess',
      keepaliveMs: 60_000,
    });

    for (let i = 0; i < MAX_POPUPS + 5; i++) {
      hub.applyEvent({
        type: 'vote_popup',
        username: `u${i}`,
        platform: 'twitch',
        san: 'e4',
        uci: 'e2e4',
      });
    }
    expect(hub.getSnapshot().popups.length).toBe(MAX_POPUPS);

    const manyEntries = Array.from({ length: MAX_TALLY_ROWS + 4 }, (_, i) => ({
      uci: `a2a${(i % 6) + 3}`,
      san: `m${i}`,
      count: 10 - i,
    }));
    hub.applyEvent({ type: 'tally', entries: manyEntries, validVotes: 50 });
    expect(hub.getSnapshot().tally.length).toBe(MAX_TALLY_ROWS);

    hub.resetForAdapterSwitch('chesscom', 'bullet');
    const afterReset = hub.getSnapshot();
    expect(afterReset.boardAdapter).toBe('chesscom');
    expect(afterReset.timeControl).toBe('bullet');
    expect(afterReset.phase).toBe('idle');
    expect(afterReset.popups).toEqual([]);
    expect(afterReset.tally).toEqual([]);
    expect(afterReset.validVotes).toBe(0);

    const streams: ReadableStream<Uint8Array>[] = [];
    for (let i = 0; i < MAX_OVERLAY_CLIENTS; i++) {
      const s = hub.subscribe();
      expect(s).not.toBeNull();
      streams.push(s!);
    }
    expect(hub.clientCount).toBe(MAX_OVERLAY_CLIENTS);
    expect(hub.subscribe()).toBeNull();

    hub.closeAll();
    expect(hub.clientCount).toBe(0);
  });

  test('clears rematchStatus on declined rematch (game_over) and accepted rematch (voting/countdown), and exposes votePrefix', () => {
    const hub = new OverlayHub({
      matchTitle: 'Community Chess',
      timeControl: 'blitz',
      boardAdapter: 'lichess',
      votePrefix: '!play ',
      keepaliveMs: 60_000,
    });
    expect(hub.getSnapshot().votePrefix).toBe('!play ');

    const ended = makeState({ status: 'resign', winner: 'black' });
    hub.applyEvent({ type: 'phase', phase: 'rematch', state: ended });
    expect(hub.getSnapshot().rematchStatus).toBe('Seeking rematch...');
    hub.applyEvent({ type: 'phase', phase: 'matchmaking', state: ended });
    // Declined rematch restores game_over and clears rematchStatus
    hub.applyEvent({ type: 'phase', phase: 'game_over', state: ended });
    expect(hub.getSnapshot().phase).toBe('game_over');
    expect(hub.getSnapshot().rematchStatus).toBeNull();

    // Accepted rematch entering voting clears rematchStatus
    hub.applyEvent({ type: 'phase', phase: 'rematch', state: ended });
    expect(hub.getSnapshot().rematchStatus).toBe('Seeking rematch...');
    hub.applyEvent({ type: 'phase', phase: 'voting', state: makeState() });
    expect(hub.getSnapshot().rematchStatus).toBeNull();
  });

  test('evicts stalled SSE clients on backpressure and cleans up immediately on AbortSignal', () => {
    const hub = new OverlayHub({
      matchTitle: 'Community Chess',
      timeControl: 'blitz',
      boardAdapter: 'lichess',
      keepaliveMs: 60_000,
    });

    // AbortSignal disconnect cleanup
    const ac = new AbortController();
    const s1 = hub.subscribe(ac.signal);
    expect(s1).not.toBeNull();
    expect(hub.clientCount).toBe(1);
    ac.abort();
    expect(hub.clientCount).toBe(0);

    // Already-aborted signal does not register a client
    const preAborted = new AbortController();
    preAborted.abort();
    const sPre = hub.subscribe(preAborted.signal);
    expect(sPre).not.toBeNull();
    expect(hub.clientCount).toBe(0);

    // Stalled client (never read) gets evicted once CountQueuingStrategy highWaterMark is hit
    const stalled = hub.subscribe();
    expect(stalled).not.toBeNull();
    expect(hub.clientCount).toBe(1);
    for (let i = 0; i < OVERLAY_SSE_HIGH_WATER_MARK + 5; i++) {
      hub.applyEvent({
        type: 'vote_popup',
        username: `u${i}`,
        platform: 'twitch',
        san: 'e4',
        uci: 'e2e4',
      });
    }
    expect(hub.clientCount).toBe(0);
  });

  test('formatSanForSpeech speaks chess notation cleanly including castling, captures, promotions, disambiguation, checks, and UCI fallback', () => {
    expect(formatSanForSpeech('e4')).toBe('e4');
    expect(formatSanForSpeech('Nf3')).toBe('Knight f3');
    expect(formatSanForSpeech('Qxd4+')).toBe('Queen takes d4, check');
    expect(formatSanForSpeech('exd5')).toBe('e takes d5');
    expect(formatSanForSpeech('Nbd7')).toBe('Knight b d7');
    expect(formatSanForSpeech('R1e2')).toBe('Rook 1 e2');
    expect(formatSanForSpeech('O-O')).toBe('Castle kingside');
    expect(formatSanForSpeech('O-O+')).toBe('Castle kingside, check');
    expect(formatSanForSpeech('O-O-O#')).toBe('Castle queenside, checkmate');
    expect(formatSanForSpeech('e8=Q#')).toBe('e8 promotes to Queen, checkmate');
    expect(formatSanForSpeech('exd8=N+')).toBe('e takes d8 promotes to Knight, check');
    expect(formatSanForSpeech('', 'g1f3')).toBe('g1 to f3');
    expect(formatSanForSpeech('', 'e7e8q')).toBe('e7 to e8 promotes to Queen');
  });

  test('OverlayHub propagates ttsEnabled, opponent_move, and new_game_voting events over SSE', async () => {
    let clock = 1_700_000_000_000;
    const hub = new OverlayHub({
      matchTitle: 'TTS & New Game',
      timeControl: 'blitz',
      boardAdapter: 'chesscom',
      ttsEnabled: false,
      keepaliveMs: 60_000,
      now: () => clock,
    });
    expect(hub.getSnapshot().ttsEnabled).toBe(false);
    hub.resetForAdapterSwitch('lichess', 'blitz');
    expect(hub.getSnapshot().ttsEnabled).toBe(false);

    const server = startOverlayServer({ host: '127.0.0.1', port: 0, hub });
    const ac = new AbortController();
    const received: SseEvent[] = [];

    try {
      const res = await fetch(`${server.url}/overlay/events`, { signal: ac.signal });
      const readerTask = readSseStream(
        res.body!,
        (ev) => {
          received.push(ev);
          return received.length >= 6;
        },
        ac.signal,
      );
      await Bun.sleep(20);

      const afterOpp = makeState({
        fen: AFTER_E4_FEN,
        turn: 'black',
        myColor: 'black',
        lastMoveUci: 'e2e4',
        moves: ['e2e4'],
      });
      hub.applyEvent({ type: 'opponent_move', move: { uci: 'e2e4', san: 'e4' }, state: afterOpp });
      hub.applyEvent({
        type: 'new_game_vote_window_start',
        durationSeconds: 10,
        currentTimeControl: 'blitz',
      });
      hub.applyEvent({
        type: 'new_game_vote_popup',
        username: 'alice',
        platform: 'youtube',
        timeControl: 'rapid',
      });
      hub.applyEvent({
        type: 'new_game_tally',
        entries: [{ timeControl: 'rapid', count: 1 }],
        validVotes: 1,
      });
      hub.applyEvent({
        type: 'new_game_selected',
        timeControl: 'rapid',
        votes: 1,
        fallback: false,
      });

      await readerTask;

      expect(received.map((e) => e.event)).toEqual([
        'snapshot',
        'opponent_move',
        'new_game_vote_window_start',
        'new_game_vote_popup',
        'new_game_tally',
        'new_game_selected',
      ]);

      const snap = hub.getSnapshot();
      expect(snap.lastOpponentMove).toEqual({ uci: 'e2e4', san: 'e4' });
      expect(snap.timeControl).toBe('rapid');
      expect(snap.newGameTally).toEqual([{ timeControl: 'rapid', count: 1 }]);
      expect(snap.rematchStatus).toBe('Starting rapid game...');
    } finally {
      ac.abort();
      await server.stop();
    }
  });
});
