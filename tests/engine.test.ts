import { describe, expect, test } from 'bun:test';
import { Chess } from 'chess.js';
import type { BoardAdapter, GameState, TimeControl } from '../src/adapters/types.ts';
import { MatchEngine, randomWindowSeconds, type EngineEvent } from '../src/engine.ts';
import type { ChatMessage } from '../src/gateway.ts';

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
});
