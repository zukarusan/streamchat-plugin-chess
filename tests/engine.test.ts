import { describe, expect, test } from 'bun:test';
import { Chess } from 'chess.js';
import type { BoardAdapter, GameState, TimeControl } from '../src/adapters/types.ts';
import {
  MatchEngine,
  randomWindowSeconds,
  voteWindowBounds,
  type EngineEvent,
} from '../src/engine.ts';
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

  test('emits opponent_move with resolved SAN for opening move as Black and after waiting_turn', async () => {
    const events: EngineEvent[] = [];
    const adapter = new MockAdapter([
      stateFrom('g-opp', ['e2e4'], 'black'), // White opened 1. e4 before our first turn
      stateFrom('g-opp', ['e2e4', 'e7e5'], 'black'), // After our 1... e5
      stateFrom('g-opp', ['e2e4', 'e7e5', 'g1f3'], 'black', 'resign'), // Opponent plays 2. Nf3 then resigns
    ]);

    const engine = new MatchEngine({
      adapter,
      gateway: {
        recordWindow: async () => [
          {
            id: 'm1',
            platform: 'twitch',
            channel: 'c',
            username: 'alice',
            text: 'e5',
            event: 'chat',
            timestamp: '2026-12-30T00:00:01Z',
          },
        ],
      },
      config: {
        voteMinSeconds: 3,
        voteMaxSeconds: 3,
        votePrefix: '',
        timeControl: 'blitz',
        chatPlatforms: [],
        chatChannels: [],
        rematch: false,
      },
      onEvent: (ev) => events.push(ev),
    });

    await engine.run();
    const oppMoves = events.filter((e) => e.type === 'opponent_move');
    expect(oppMoves.map((e) => e.move)).toEqual([
      { uci: 'e2e4', san: 'e4' },
      { uci: 'g1f3', san: 'Nf3' },
    ]);
    // Opponent move after waiting_turn must emit before game_over
    const secondOppIdx = events.findIndex(
      (e) => e.type === 'opponent_move' && e.move.san === 'Nf3',
    );
    const gameOverIdx = events.findIndex((e) => e.type === 'game_over');
    expect(secondOppIdx).toBeGreaterThan(-1);
    expect(secondOppIdx).toBeLessThan(gameOverIdx);
  });

  test('exits cleanly to game_over (aborted) when !isLive() persists across empty windows with stale ongoing state', async () => {
    let recordCalls = 0;
    let isLiveCalls = 0;
    const events: EngineEvent[] = [];

    // Pattern A: pre-window isLive() flips true, post-empty isLive() returns false across 2 consecutive empty windows
    const flappingAdapter: BoardAdapter = {
      name: 'stall-2-empty',
      startMatch: async () => stateFrom('g-stall', [], 'white'),
      isLive: async () => {
        isLiveCalls += 1;
        // Call 1 (pre window 1): true; Call 2 (post empty 1): false; Call 3 (pre window 2): true; Call 4 (post empty 2): false
        return isLiveCalls === 1 || isLiveCalls === 3;
      },
      getState: async () => stateFrom('g-stall', [], 'white', 'ongoing'),
      waitForUpdate: async () => {
        throw new Error('waitForUpdate must not hang on stalled board');
      },
      submitMove: async () => {
        throw new Error('submitMove must not be called');
      },
      rematch: async () => null,
      previewUrl: () => 'https://example.test/g-stall',
      close: async () => {},
    };

    const engine = new MatchEngine({
      adapter: flappingAdapter,
      gateway: {
        recordWindow: async () => {
          recordCalls += 1;
          return [];
        },
      },
      config: {
        voteMinSeconds: 3,
        voteMaxSeconds: 3,
        votePrefix: '',
        timeControl: 'blitz',
        chatPlatforms: [],
        chatChannels: [],
        rematch: false,
      },
      onEvent: (ev) => events.push(ev),
    });

    const finalPhase = await engine.run();
    expect(finalPhase).toBe('game_over');
    expect(recordCalls).toBe(2);
    expect(events.filter((e) => e.type === 'empty_window').length).toBe(2);
    expect(events.some((e) => e.type === 'game_over' && e.state.status === 'aborted')).toBe(true);

    // Pattern B: permanently !isLive() after first empty_window exits immediately without wasting another recordWindow
    let permRecords = 0;
    let permLiveCalls = 0;
    const permAdapter: BoardAdapter = {
      name: 'stall-perm',
      startMatch: async () => stateFrom('g-stall2', [], 'white'),
      isLive: async () => {
        permLiveCalls += 1;
        return permLiveCalls === 1;
      },
      getState: async () => stateFrom('g-stall2', [], 'white', 'ongoing'),
      waitForUpdate: async () => {
        throw new Error('waitForUpdate must not hang');
      },
      submitMove: async () => {
        throw new Error('submitMove must not be called');
      },
      rematch: async () => null,
      previewUrl: () => 'https://example.test/g-stall2',
      close: async () => {},
    };
    const permEngine = new MatchEngine({
      adapter: permAdapter,
      gateway: {
        recordWindow: async () => {
          permRecords += 1;
          return [];
        },
      },
      config: {
        voteMinSeconds: 3,
        voteMaxSeconds: 3,
        votePrefix: '',
        timeControl: 'blitz',
        chatPlatforms: [],
        chatChannels: [],
        rematch: false,
      },
    });
    expect(await permEngine.run()).toBe('game_over');
    expect(permRecords).toBe(1);

    // Pattern C: ChessComAdapter-like turn masking when !isLive() (must not deadlock in waitForUpdate)
    let maskedLive = true;
    let maskedRecords = 0;
    const maskedEvents: EngineEvent[] = [];
    const maskedAdapter: BoardAdapter = {
      name: 'stall-masked-turn',
      startMatch: async () => stateFrom('g-masked', [], 'white'),
      isLive: async () => maskedLive,
      getState: async () => {
        const base = stateFrom('g-masked', [], 'white', 'ongoing');
        if (!maskedLive) {
          // Mirrors ChessComAdapter.readVerifiedState masking turn to opponent when !isGameLive()
          return { ...base, turn: 'black' };
        }
        return base;
      },
      waitForUpdate: async () => {
        throw new Error('waitForUpdate must not be called when !isLive() masked turn on empty_window');
      },
      submitMove: async () => {
        throw new Error('submitMove must not be called');
      },
      rematch: async () => null,
      previewUrl: () => 'https://example.test/g-masked',
      close: async () => {},
    };

    const maskedEngine = new MatchEngine({
      adapter: maskedAdapter,
      gateway: {
        recordWindow: async () => {
          maskedRecords += 1;
          maskedLive = false; // Game silently ended mid-window
          return [];
        },
      },
      config: {
        voteMinSeconds: 3,
        voteMaxSeconds: 3,
        votePrefix: '',
        timeControl: 'blitz',
        chatPlatforms: [],
        chatChannels: [],
        rematch: false,
      },
      onEvent: (ev) => maskedEvents.push(ev),
    });
    expect(await maskedEngine.run()).toBe('game_over');
    expect(maskedRecords).toBe(1);
    expect(maskedEvents.some((e) => e.type === 'game_over' && e.state.status === 'aborted')).toBe(
      true,
    );

    // Pattern D: transient !isLive() with turn masking recovers cleanly on next tick without waitForUpdate
    let recLiveStep = 0;
    let recRecords = 0;
    const recAdapter: BoardAdapter = {
      name: 'recover-masked-turn',
      startMatch: async () => stateFrom('g-rec', [], 'white'),
      isLive: async () => {
        recLiveStep += 1;
        // 1: pre-window1 true, 2: post-empty1 false (transient glitch), 3: recovery check true
        return recLiveStep !== 2;
      },
      getState: async () => {
        const base = stateFrom('g-rec', [], 'white', 'ongoing');
        // After empty_window #1 while recLiveStep===1 (before post-empty isLive), mask turn as if !isLive
        return recLiveStep === 1 ? { ...base, turn: 'black' } : base;
      },
      waitForUpdate: async () => {
        throw new Error('waitForUpdate must not be called when board recovers live');
      },
      submitMove: async (uci) => stateFrom('g-rec', [uci], 'white', 'checkmate'),
      rematch: async () => null,
      previewUrl: () => 'https://example.test/g-rec',
      close: async () => {},
    };
    const recEngine = new MatchEngine({
      adapter: recAdapter,
      gateway: {
        recordWindow: async () => {
          recRecords += 1;
          if (recRecords === 1) return [];
          return [
            {
              id: 'm1',
              platform: 'twitch',
              channel: 'c',
              username: 'alice',
              text: 'e4',
              event: 'chat',
              timestamp: '2026-12-30T00:00:01Z',
            },
          ];
        },
      },
      config: {
        voteMinSeconds: 3,
        voteMaxSeconds: 3,
        votePrefix: '',
        timeControl: 'blitz',
        chatPlatforms: [],
        chatChannels: [],
        rematch: false,
      },
    });
    expect(await recEngine.run()).toBe('game_over');
    expect(recRecords).toBe(2);
  });

  test('runs new_game_voting after game_over, passes winning timeControl to startNewGame, and falls back to active timeControl on empty vote', async () => {
    expect(
      voteWindowBounds(
        {
          voteMinSeconds: 3,
          voteMaxSeconds: 10,
          voteMinSecondsExplicit: false,
          voteMaxSecondsExplicit: false,
        },
        'rapid',
      ),
    ).toEqual({ min: 10, max: 60 });

    const startedTcs: TimeControl[] = [];
    const events: EngineEvent[] = [];
    let gameNum = 0;

    const adapter: BoardAdapter = {
      name: 'new-game-mock',
      startMatch: async (tc) => {
        startedTcs.push(tc);
        gameNum = 1;
        return stateFrom('g1', ['e2e4'], 'white', 'checkmate');
      },
      getState: async () => stateFrom(`g${gameNum}`, [], 'white', 'checkmate'),
      waitForUpdate: async () => stateFrom(`g${gameNum}`, [], 'white', 'checkmate'),
      submitMove: async () => stateFrom(`g${gameNum}`, [], 'white', 'checkmate'),
      rematch: async () => null,
      startNewGame: async (tc, _sig, onPhase) => {
        startedTcs.push(tc);
        onPhase?.('matchmaking');
        gameNum += 1;
        if (gameNum === 2) {
          return stateFrom('g2', ['e2e4'], 'white', 'draw');
        }
        return null; // Exit after second new-game vote
      },
      previewUrl: () => `https://example.test/g${gameNum}`,
      close: async () => {},
    };

    let winIdx = 0;
    const engine = new MatchEngine({
      adapter,
      gateway: {
        recordWindow: async (_dur, _filter, _sig, opts?: RecordWindowOptions) => {
          winIdx += 1;
          if (winIdx === 1) {
            const msgs: ChatMessage[] = [
              { id: '1', platform: 'twitch', channel: 'c', username: 'alice', text: 'rapid', event: 'chat', timestamp: '2026-12-30T00:00:01Z' },
              { id: '2', platform: 'youtube', channel: 'c', username: 'bob', text: '!game rapid', event: 'chat', timestamp: '2026-12-30T00:00:02Z' },
              { id: '3', platform: 'kick', channel: 'c', username: 'carol', text: 'bullet', event: 'chat', timestamp: '2026-12-30T00:00:03Z' },
            ];
            for (const m of msgs) opts?.onChatMessage?.(m);
            return msgs;
          }
          // Second new-game vote window is empty -> must fall back to activeTimeControl ('rapid')
          return [];
        },
      },
      config: {
        voteMinSeconds: 3,
        voteMaxSeconds: 3,
        votePrefix: '',
        timeControl: 'blitz',
        chatPlatforms: [],
        chatChannels: [],
        rematch: false,
        newGameVote: true,
      },
      onEvent: (ev) => events.push(ev),
    });

    const finalPhase = await engine.run();
    expect(finalPhase).toBe('game_over');
    expect(startedTcs).toEqual(['blitz', 'rapid', 'rapid']);

    const selected = events.filter((e) => e.type === 'new_game_selected');
    expect(selected).toEqual([
      { type: 'new_game_selected', timeControl: 'rapid', votes: 2, fallback: false },
      { type: 'new_game_selected', timeControl: 'rapid', votes: 0, fallback: true },
    ]);
    expect(events.filter((e) => e.type === 'new_game_vote_popup').length).toBe(3);
    expect(events.some((e) => e.type === 'phase' && e.phase === 'new_game_voting')).toBe(true);
  });

  test('voteWindowBounds switches dynamically when unpinned and respects explicit overrides across new_game_voting', async () => {
    // Omitted flags (undefined) preserve direct EngineConfig bounds for backward compatibility
    expect(voteWindowBounds({ voteMinSeconds: 3, voteMaxSeconds: 10 }, 'rapid')).toEqual({
      min: 3,
      max: 10,
    });
    expect(voteWindowBounds({ voteMinSeconds: 4, voteMaxSeconds: 9 }, 'rapid')).toEqual({
      min: 4,
      max: 9,
    });

    expect(
      voteWindowBounds(
        {
          voteMinSeconds: 3,
          voteMaxSeconds: 10,
          voteMinSecondsExplicit: false,
          voteMaxSecondsExplicit: false,
        },
        'rapid',
      ),
    ).toEqual({ min: 10, max: 60 });
    expect(
      voteWindowBounds(
        {
          voteMinSeconds: 10,
          voteMaxSeconds: 60,
          voteMinSecondsExplicit: false,
          voteMaxSecondsExplicit: false,
        },
        'blitz',
      ),
    ).toEqual({ min: 3, max: 10 });
    expect(
      voteWindowBounds(
        {
          voteMinSeconds: 10,
          voteMaxSeconds: 60,
          voteMinSecondsExplicit: false,
          voteMaxSecondsExplicit: false,
        },
        'bullet',
      ),
    ).toEqual({ min: 3, max: 10 });

    // Single-side pin clamps the unpinned bound cleanly when switching modes
    expect(
      voteWindowBounds(
        {
          voteMinSeconds: 25,
          voteMaxSeconds: 60,
          voteMinSecondsExplicit: true,
          voteMaxSecondsExplicit: false,
        },
        'blitz',
      ),
    ).toEqual({ min: 25, max: 25 });
    expect(
      voteWindowBounds(
        {
          voteMinSeconds: 3,
          voteMaxSeconds: 5,
          voteMinSecondsExplicit: false,
          voteMaxSecondsExplicit: true,
        },
        'rapid',
      ),
    ).toEqual({ min: 5, max: 5 });
    expect(
      voteWindowBounds(
        {
          voteMinSeconds: 15,
          voteMaxSeconds: 20,
          voteMinSecondsExplicit: true,
          voteMaxSecondsExplicit: true,
        },
        'rapid',
      ),
    ).toEqual({ min: 15, max: 20 });

    // Unpinned MatchEngine transitions: blitz (max 10) -> rapid (max 60) -> blitz (max 10)
    const unpinnedDurations: number[] = [];
    let unpinnedGame = 0;
    const unpinnedAdapter: BoardAdapter = {
      name: 'bounds-unpinned',
      startMatch: async () => {
        unpinnedGame = 1;
        return stateFrom('u1', [], 'white'); // white turn in blitz
      },
      getState: async () => stateFrom(`u${unpinnedGame}`, [], 'white'),
      waitForUpdate: async () => stateFrom(`u${unpinnedGame}`, [], 'white'),
      submitMove: async (uci) => stateFrom(`u${unpinnedGame}`, [uci], 'white', 'checkmate'),
      rematch: async () => null,
      startNewGame: async () => {
        unpinnedGame += 1;
        if (unpinnedGame <= 3) return stateFrom(`u${unpinnedGame}`, [], 'white');
        return null;
      },
      previewUrl: () => `https://example.test/u${unpinnedGame}`,
      close: async () => {},
    };

    let unpinnedWin = 0;
    const unpinnedEngine = new MatchEngine({
      adapter: unpinnedAdapter,
      gateway: {
        recordWindow: async (dur) => {
          unpinnedDurations.push(dur);
          unpinnedWin += 1;
          if (unpinnedWin === 1) {
            return [{ id: '1', platform: 'twitch', channel: 'c', username: 'a', text: 'e4', event: 'chat', timestamp: '2026-12-30T00:00:01Z' }];
          }
          if (unpinnedWin === 2) {
            return [{ id: '2', platform: 'twitch', channel: 'c', username: 'a', text: 'rapid', event: 'chat', timestamp: '2026-12-30T00:00:02Z' }];
          }
          if (unpinnedWin === 3) {
            return [{ id: '3', platform: 'twitch', channel: 'c', username: 'a', text: 'd4', event: 'chat', timestamp: '2026-12-30T00:00:03Z' }];
          }
          if (unpinnedWin === 4) {
            return [{ id: '4', platform: 'twitch', channel: 'c', username: 'a', text: 'blitz', event: 'chat', timestamp: '2026-12-30T00:00:04Z' }];
          }
          return [{ id: '5', platform: 'twitch', channel: 'c', username: 'a', text: 'c4', event: 'chat', timestamp: '2026-12-30T00:00:05Z' }];
        },
      },
      config: {
        voteMinSeconds: 3,
        voteMaxSeconds: 10,
        voteMinSecondsExplicit: false,
        voteMaxSecondsExplicit: false,
        votePrefix: '',
        timeControl: 'blitz',
        chatPlatforms: [],
        chatChannels: [],
        rematch: false,
        newGameVote: true,
      },
      rng: () => 0.9999,
    });
    await unpinnedEngine.run();
    // 1: move vote in blitz (10), 2: new-game vote while still blitz (10),
    // 3: move vote in rapid (60), 4: new-game vote while rapid (60),
    // 5: move vote in blitz (10), 6: new-game vote while blitz (10)
    expect(unpinnedDurations).toEqual([10, 10, 60, 60, 10, 10]);

    // Pinned MatchEngine keeps explicit bounds across blitz -> rapid
    const pinnedDurations: number[] = [];
    let pinnedGame = 0;
    const pinnedAdapter: BoardAdapter = {
      name: 'bounds-pinned',
      startMatch: async () => {
        pinnedGame = 1;
        return stateFrom('p1', [], 'white');
      },
      getState: async () => stateFrom(`p${pinnedGame}`, [], 'white'),
      waitForUpdate: async () => stateFrom(`p${pinnedGame}`, [], 'white'),
      submitMove: async (uci) => stateFrom(`p${pinnedGame}`, [uci], 'white', 'checkmate'),
      rematch: async () => null,
      startNewGame: async () => {
        pinnedGame += 1;
        return pinnedGame === 2 ? stateFrom('p2', [], 'white') : null;
      },
      previewUrl: () => `https://example.test/p${pinnedGame}`,
      close: async () => {},
    };

    let pinnedWin = 0;
    const pinnedEngine = new MatchEngine({
      adapter: pinnedAdapter,
      gateway: {
        recordWindow: async (dur) => {
          pinnedDurations.push(dur);
          pinnedWin += 1;
          if (pinnedWin === 2) {
            return [{ id: '2', platform: 'twitch', channel: 'c', username: 'a', text: 'rapid', event: 'chat', timestamp: '2026-12-30T00:00:02Z' }];
          }
          return [{ id: '1', platform: 'twitch', channel: 'c', username: 'a', text: 'e4', event: 'chat', timestamp: '2026-12-30T00:00:01Z' }];
        },
      },
      config: {
        voteMinSeconds: 4,
        voteMaxSeconds: 7,
        voteMinSecondsExplicit: true,
        voteMaxSecondsExplicit: true,
        votePrefix: '',
        timeControl: 'blitz',
        chatPlatforms: [],
        chatChannels: [],
        rematch: false,
        newGameVote: true,
      },
      rng: () => 0.9999,
    });
    await pinnedEngine.run();
    expect(pinnedDurations).toEqual([7, 7, 7, 7]);
  });
});
