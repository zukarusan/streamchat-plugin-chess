import { describe, expect, test } from 'bun:test';
import { Chess } from 'chess.js';
import type { BoardAdapter, GameState, TimeControl } from '../src/adapters/types.ts';
import { MatchEngine, randomWindowSeconds, type EngineEvent } from '../src/engine.ts';
import type { ChatMessage, RecordWindowOptions } from '../src/gateway.ts';

function stateFrom(gameId: string, moves: string[], myColor: 'white' | 'black', status: GameState['status'] = 'ongoing'): GameState {
  const chess = new Chess();
  for (const uci of moves) {
    chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
  }
  return {
    gameId,
    fen: chess.fen(),
    turn: chess.turn() === 'w' ? 'white' : 'black',
    myColor,
    status,
    lastMoveUci: moves[moves.length - 1],
    moves,
  };
}

class MockAdapter implements BoardAdapter {
  readonly name = 'mock';
  closed = false;
  submitted: string[] = [];
  rematches = 0;
  private states: GameState[];
  private current!: GameState;
  private onRematch?: GameState;

  constructor(states: GameState[], onRematch?: GameState) {
    this.states = [...states];
    this.onRematch = onRematch;
  }

  async startMatch(_tc: TimeControl): Promise<GameState> {
    this.current = this.states.shift()!;
    return this.current;
  }

  async getState(): Promise<GameState> {
    return this.current;
  }

  async waitForUpdate(): Promise<GameState> {
    this.current = this.states.shift()!;
    return this.current;
  }

  async submitMove(uci: string): Promise<GameState> {
    this.submitted.push(uci);
    this.current = this.states.shift()!;
    return this.current;
  }

  async rematch(): Promise<GameState | null> {
    this.rematches += 1;
    if (!this.onRematch) return null;
    const next = this.onRematch;
    this.onRematch = undefined;
    this.current = next;
    return next;
  }

  previewUrl(): string {
    return `https://example.test/${this.current?.gameId ?? ''}`;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

describe('randomWindowSeconds', () => {
  test('maps [0, 1) uniformly across inclusive [min, max]', () => {
    expect(randomWindowSeconds(3, 10, () => 0)).toBe(3);
    expect(randomWindowSeconds(3, 10, () => 0.9999)).toBe(10);
    expect(randomWindowSeconds(3, 10, () => 0.5)).toBe(7);
  });
});

describe('MatchEngine', () => {
  test('runs lifecycle with empty-window retry, opponent wait, move submit, game_over, and rematch', async () => {
    const adapter = new MockAdapter(
      [
        stateFrom('g1', ['e2e4'], 'black'), // wait for our move (black)
        stateFrom('g1', ['e2e4', 'e7e5'], 'black'), // opponent's turn after our move
        stateFrom('g1', ['e2e4', 'e7e5', 'g1f3'], 'black', 'checkmate'), // game 1 ends
      ],
      stateFrom('g2', [], 'white', 'draw'), // rematch immediately ends
    );

    const windows: ChatMessage[][] = [
      [], // empty window -> retry
      [{ id: '1', platform: 'twitch', channel: 'c', username: 'p1', text: '!move e5', event: 'chat', timestamp: '2026-12-30T00:00:01Z' }],
    ];
    const recordedDurations: number[] = [];
    const rngSeq = [0.0, 0.99];
    const events: EngineEvent[] = [];

    const engine = new MatchEngine({
      adapter,
      gateway: {
        recordWindow: async (dur) => {
          recordedDurations.push(dur);
          return windows.shift() ?? [];
        },
      },
      config: {
        voteMinSeconds: 3,
        voteMaxSeconds: 10,
        votePrefix: '!move ',
        timeControl: 'blitz',
        chatPlatforms: ['twitch'],
        chatChannels: [],
        rematch: true,
      },
      rng: () => rngSeq.shift() ?? 0.5,
      onEvent: (ev) => events.push(ev),
    });

    const finalPhase = await engine.run();

    expect(finalPhase).toBe('game_over');
    expect(recordedDurations).toEqual([3, 10]);
    expect(adapter.submitted).toEqual(['e7e5']);
    expect(adapter.rematches).toBe(2);
    expect(adapter.closed).toBe(true);
    expect(events.some((e) => e.type === 'empty_window')).toBe(true);
    expect(events.some((e) => e.type === 'phase' && e.phase === 'waiting_turn')).toBe(true);
    expect(events.some((e) => e.type === 'phase' && e.phase === 'rematch')).toBe(true);
  });

  test('stops cleanly on abort signal and closes adapter', async () => {
    const ac = new AbortController();
    const adapter = new MockAdapter([stateFrom('g1', [], 'white')]);

    const engine = new MatchEngine({
      adapter,
      gateway: {
        recordWindow: async () => {
          ac.abort();
          return [];
        },
      },
      config: {
        voteMinSeconds: 3,
        voteMaxSeconds: 10,
        votePrefix: '!move ',
        timeControl: 'blitz',
        chatPlatforms: [],
        chatChannels: [],
        rematch: false,
      },
    });

    await engine.run(ac.signal);
    expect(adapter.closed).toBe(true);
    expect(adapter.submitted).toEqual([]);
  });

  test('never calls recordWindow during starting, matchmaking, waiting_turn, game_over, rematch, or when isLive() is false', async () => {
    const phasesSeen: string[] = [];
    let liveChecks = 0;
    let recordCalls = 0;

    const adapter: BoardAdapter = {
      name: 'gated-mock',
      startMatch: async (_tc, _sig, onPhase) => {
        onPhase?.('matchmaking');
        return stateFrom('g1', [], 'white');
      },
      isLive: async () => {
        liveChecks += 1;
        // Not live on first check -> must skip recordWindow and emit matchmaking
        return liveChecks >= 2;
      },
      getState: async () => stateFrom('g1', [], 'white'),
      waitForUpdate: async () => {
        // First waitForUpdate transitions to live white turn; second finishes game
        if (liveChecks === 1) {
          return stateFrom('g1', [], 'white');
        }
        return stateFrom('g1', ['e2e4', 'e7e5'], 'white', 'resign');
      },
      submitMove: async () => stateFrom('g1', ['e2e4'], 'white'),
      rematch: async (_sig, onPhase) => {
        onPhase?.('matchmaking');
        return null;
      },
      previewUrl: () => 'https://example.test/g1',
      close: async () => {},
    };

    const engine = new MatchEngine({
      adapter,
      gateway: {
        recordWindow: async () => {
          recordCalls += 1;
          expect(phasesSeen[phasesSeen.length - 1]).toBe('voting');
          return [
            {
              id: 'm1',
              platform: 'twitch',
              channel: 'c',
              username: 'alice',
              text: '!move e4',
              event: 'chat',
              timestamp: '2026-12-30T00:00:01Z',
            },
          ];
        },
      },
      config: {
        voteMinSeconds: 3,
        voteMaxSeconds: 3,
        votePrefix: '!move ',
        timeControl: 'blitz',
        chatPlatforms: [],
        chatChannels: [],
        rematch: true,
      },
      onEvent: (ev) => {
        if (ev.type === 'phase') phasesSeen.push(ev.phase);
      },
    });

    const finalPhase = await engine.run();
    expect(finalPhase).toBe('game_over');
    expect(recordCalls).toBe(1);
    expect(liveChecks).toBe(2);
    expect(phasesSeen).toEqual([
      'starting',
      'matchmaking',
      'matchmaking',
      'voting',
      'submitting',
      'waiting_turn',
      'game_over',
      'rematch',
      'matchmaking',
      'game_over',
    ]);
    expect(engine.phase).toBe('game_over');
  });

  test('transitions to game_over without calling waitForUpdate or recordWindow when isLive() is false and getState() is ended', async () => {
    let waitCalls = 0;
    let recordCalls = 0;
    const events: EngineEvent[] = [];

    const adapter: BoardAdapter = {
      name: 'ended-on-not-live',
      startMatch: async () => stateFrom('g-resign', [], 'white'),
      isLive: async () => false,
      getState: async () => stateFrom('g-resign', [], 'white', 'resign'),
      waitForUpdate: async () => {
        waitCalls += 1;
        throw new Error('waitForUpdate must not be called when refreshed state is already ended');
      },
      submitMove: async () => {
        throw new Error('submitMove must not be called');
      },
      rematch: async () => null,
      previewUrl: () => 'https://example.test/g-resign',
      close: async () => {},
    };

    const engine = new MatchEngine({
      adapter,
      gateway: {
        recordWindow: async () => {
          recordCalls += 1;
          return [];
        },
      },
      config: {
        voteMinSeconds: 3,
        voteMaxSeconds: 3,
        votePrefix: '!move ',
        timeControl: 'blitz',
        chatPlatforms: [],
        chatChannels: [],
        rematch: false,
      },
      onEvent: (ev) => events.push(ev),
    });

    const finalPhase = await engine.run();
    expect(finalPhase).toBe('game_over');
    expect(waitCalls).toBe(0);
    expect(recordCalls).toBe(0);
    expect(events.some((e) => e.type === 'game_over' && e.state.status === 'resign')).toBe(true);
  });

  test('refreshes adapter.getState() after empty_window and skips wasted recordWindow on game_over/abort', async () => {
    let recordCalls = 0;
    let getStateCalls = 0;
    const events: EngineEvent[] = [];

    const adapter: BoardAdapter = {
      name: 'abort-after-empty',
      startMatch: async () => stateFrom('g2', [], 'white'),
      isLive: async () => true,
      getState: async () => {
        getStateCalls += 1;
        return stateFrom('g2', [], 'white', 'aborted');
      },
      waitForUpdate: async () => stateFrom('g2', [], 'white', 'aborted'),
      submitMove: async () => {
        throw new Error('submitMove should not be called');
      },
      rematch: async () => null,
      previewUrl: () => 'https://example.test/g2',
      close: async () => {},
    };

    const engine = new MatchEngine({
      adapter,
      gateway: {
        recordWindow: async () => {
          recordCalls += 1;
          return [];
        },
      },
      config: {
        voteMinSeconds: 3,
        voteMaxSeconds: 3,
        votePrefix: '!move ',
        timeControl: 'blitz',
        chatPlatforms: [],
        chatChannels: [],
        rematch: false,
      },
      onEvent: (ev) => events.push(ev),
    });

    const finalPhase = await engine.run();
    expect(finalPhase).toBe('game_over');
    expect(recordCalls).toBe(1);
    expect(getStateCalls).toBe(1);
    expect(events.some((e) => e.type === 'empty_window')).toBe(true);
    expect(events.some((e) => e.type === 'game_over' && e.state.status === 'aborted')).toBe(true);
  });

  test('emits live vote_popup and tally events during open voting window while filtering invalid spam', async () => {
    const events: EngineEvent[] = [];
    const adapter = new MockAdapter([
      stateFrom('g3', [], 'white'),
      stateFrom('g3', ['g1f3'], 'white', 'checkmate'),
    ]);

    const engine = new MatchEngine({
      adapter,
      gateway: {
        recordWindow: async (_dur, _filter, _sig, opts?: RecordWindowOptions) => {
          const msgs: ChatMessage[] = [
            { id: '0', platform: 'twitch', channel: 'c', username: 'spammer', text: 'hello chat', event: 'chat', timestamp: '2026-12-30T00:00:00Z' },
            { id: '1', platform: 'twitch', channel: 'c', username: 'bad', text: '!move Ke2', event: 'chat', timestamp: '2026-12-30T00:00:01Z' },
            { id: '2', platform: 'youtube', channel: 'c', username: 'alice', text: '!move Nf3', event: 'chat', timestamp: '2026-12-30T00:00:02Z' },
            { id: '3', platform: 'twitch', channel: 'c', username: 'bob', text: '!move e4', event: 'chat', timestamp: '2026-12-30T00:00:03Z' },
            { id: '4', platform: 'kick', channel: 'c', username: 'carol', text: '!move g1f3', event: 'chat', timestamp: '2026-12-30T00:00:04Z' },
          ];
          for (const m of msgs) {
            opts?.onChatMessage?.(m);
          }
          return msgs;
        },
      },
      config: {
        voteMinSeconds: 3,
        voteMaxSeconds: 3,
        votePrefix: '!move ',
        timeControl: 'blitz',
        chatPlatforms: [],
        chatChannels: [],
        rematch: false,
      },
      onEvent: (ev) => events.push(ev),
    });

    await engine.run();
    const popups = events.filter((e) => e.type === 'vote_popup');
    expect(popups).toEqual([
      { type: 'vote_popup', username: 'alice', platform: 'youtube', san: 'Nf3', uci: 'g1f3' },
      { type: 'vote_popup', username: 'bob', platform: 'twitch', san: 'e4', uci: 'e2e4' },
      { type: 'vote_popup', username: 'carol', platform: 'kick', san: 'Nf3', uci: 'g1f3' },
    ]);
    const tallies = events.filter((e) => e.type === 'tally');
    expect(tallies.length).toBeGreaterThanOrEqual(4);
    const lastTally = tallies[tallies.length - 1];
    expect(lastTally).toEqual({
      type: 'tally',
      validVotes: 3,
      entries: [
        { uci: 'g1f3', san: 'Nf3', count: 2 },
        { uci: 'e2e4', san: 'e4', count: 1 },
      ],
    });
  });
});
