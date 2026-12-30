import type { BoardAdapter, GameState, TimeControl } from './adapters/types.ts';
import type { GatewayClient, GatewayFilter } from './gateway.ts';
import { tallyVotes, type WinningMove } from './vote.ts';

export type MatchPhase =
  | 'idle'
  | 'starting'
  | 'waiting_turn'
  | 'voting'
  | 'submitting'
  | 'game_over'
  | 'rematch';

export interface EngineConfig {
  voteMinSeconds: number;
  voteMaxSeconds: number;
  votePrefix: string;
  timeControl: TimeControl;
  chatPlatforms: string[];
  chatChannels: string[];
  rematch: boolean;
}

export type EngineEvent =
  | { type: 'phase'; phase: MatchPhase; previewUrl?: string; state?: GameState }
  | { type: 'vote_window_start'; durationSeconds: number; fen: string }
  | { type: 'empty_window'; durationSeconds: number }
  | { type: 'move_submitted'; move: WinningMove; state: GameState }
  | { type: 'game_over'; state: GameState };

export interface MatchEngineOptions {
  adapter: BoardAdapter;
  gateway: Pick<GatewayClient, 'recordWindow'>;
  config: EngineConfig;
  rng?: () => number;
  onEvent?: (event: EngineEvent) => void;
}

export function randomWindowSeconds(min: number, max: number, rng: () => number = Math.random): number {
  const span = max - min + 1;
  return min + Math.floor(rng() * span);
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return err instanceof Error && err.name === 'AbortError';
}

export class MatchEngine {
  phase: MatchPhase = 'idle';
  private readonly adapter: BoardAdapter;
  private readonly gateway: Pick<GatewayClient, 'recordWindow'>;
  private readonly config: EngineConfig;
  private readonly rng: () => number;
  private readonly onEvent?: (event: EngineEvent) => void;

  constructor(opts: MatchEngineOptions) {
    this.adapter = opts.adapter;
    this.gateway = opts.gateway;
    this.config = opts.config;
    this.rng = opts.rng ?? Math.random;
    this.onEvent = opts.onEvent;
  }

  private setPhase(phase: MatchPhase, state?: GameState): void {
    this.phase = phase;
    this.onEvent?.({
      type: 'phase',
      phase,
      previewUrl: this.adapter.previewUrl(),
      state,
    });
  }

  private buildFilter(): GatewayFilter {
    const filter: GatewayFilter = { events: ['chat'] };
    if (this.config.chatPlatforms.length > 0) filter.platforms = this.config.chatPlatforms;
    if (this.config.chatChannels.length > 0) filter.channels = this.config.chatChannels;
    return filter;
  }

  async run(signal?: AbortSignal): Promise<MatchPhase> {
    const filter = this.buildFilter();

    try {
      this.setPhase('starting');
      let state = await this.adapter.startMatch(this.config.timeControl, signal);

      while (!signal?.aborted) {
        if (state.status !== 'ongoing') {
          this.setPhase('game_over', state);
          this.onEvent?.({ type: 'game_over', state });

          if (!this.config.rematch) {
            return 'game_over';
          }
          this.setPhase('rematch', state);
          const next = await this.adapter.rematch(signal);
          if (!next) {
            return 'game_over';
          }
          state = next;
          continue;
        }

        if (state.turn !== state.myColor) {
          this.setPhase('waiting_turn', state);
          state = await this.adapter.waitForUpdate(signal);
          continue;
        }

        this.setPhase('voting', state);
        const durationSeconds = randomWindowSeconds(
          this.config.voteMinSeconds,
          this.config.voteMaxSeconds,
          this.rng,
        );
        this.onEvent?.({ type: 'vote_window_start', durationSeconds, fen: state.fen });

        const messages = await this.gateway.recordWindow(durationSeconds, filter, signal);
        if (signal?.aborted) break;

        const tally = tallyVotes(messages, state.fen, this.config.votePrefix);
        if (!tally.winner) {
          this.onEvent?.({ type: 'empty_window', durationSeconds });
          continue;
        }

        this.setPhase('submitting', state);
        state = await this.adapter.submitMove(tally.winner.uci, signal);
        this.onEvent?.({ type: 'move_submitted', move: tally.winner, state });
      }
    } catch (err) {
      if (!isAbortError(err, signal)) throw err;
    } finally {
      await this.adapter.close();
    }

    return this.phase;
  }
}
