import type { BoardAdapter, GameState, TimeControl } from './adapters/types.ts';
import type { ChatMessage, GatewayClient, GatewayFilter, RecordWindowOptions } from './gateway.ts';
import { VoteTracker, type WinningMove } from './vote.ts';

export type MatchPhase =
  | 'idle'
  | 'starting'
  | 'matchmaking'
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

export type TallyEntry = WinningMove;

export type EngineEvent =
  | { type: 'phase'; phase: MatchPhase; previewUrl?: string; state?: GameState }
  | { type: 'vote_window_start'; durationSeconds: number; fen: string }
  | { type: 'vote_popup'; username: string; platform: string; san: string; uci: string }
  | { type: 'tally'; entries: TallyEntry[]; validVotes: number }
  | { type: 'empty_window'; durationSeconds: number }
  | { type: 'move_submitted'; move: WinningMove; state: GameState }
  | { type: 'game_over'; state: GameState };

export interface MatchEngineOptions {
  adapter: BoardAdapter;
  gateway: Pick<GatewayClient, 'recordWindow'>;
  config: EngineConfig;
  rng?: () => number;
  liveVotePreview?: boolean;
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
  private readonly liveVotePreview: boolean;
  private readonly onEvent?: (event: EngineEvent) => void;

  constructor(opts: MatchEngineOptions) {
    this.adapter = opts.adapter;
    this.gateway = opts.gateway;
    this.config = opts.config;
    this.rng = opts.rng ?? Math.random;
    this.liveVotePreview = opts.liveVotePreview ?? Boolean(opts.onEvent);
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
      let state = await this.adapter.startMatch(this.config.timeControl, signal, (adapterPhase) => {
        if (adapterPhase === 'matchmaking') {
          this.setPhase('matchmaking');
        }
      });

      while (!signal?.aborted) {
        if (state.status !== 'ongoing') {
          this.setPhase('game_over', state);
          this.onEvent?.({ type: 'game_over', state });

          if (!this.config.rematch) {
            return 'game_over';
          }
          this.setPhase('rematch', state);
          const next = await this.adapter.rematch(signal, (adapterPhase) => {
            if (adapterPhase === 'matchmaking') {
              this.setPhase('matchmaking', state);
            }
          });
          if (!next) {
            this.setPhase('game_over', state);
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

        if (this.adapter.isLive && !(await this.adapter.isLive())) {
          if (signal?.aborted) break;
          const refreshed = await this.adapter.getState();
          if (signal?.aborted) break;
          if (refreshed.status !== 'ongoing') {
            state = refreshed;
            continue;
          }
          this.setPhase('matchmaking', refreshed);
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

        let recordOpts: RecordWindowOptions | undefined;
        if (this.liveVotePreview && this.onEvent) {
          const previewTracker = new VoteTracker(state.fen, this.config.votePrefix);
          recordOpts = {
            onChatMessage: (msg: ChatMessage) => {
              const resolved = previewTracker.add(msg);
              if (!resolved) return;
              const snap = previewTracker.tally();
              this.onEvent?.({
                type: 'vote_popup',
                username: msg.username,
                platform: msg.platform,
                san: resolved.san,
                uci: resolved.uci,
              });
              this.onEvent?.({
                type: 'tally',
                entries: snap.entries,
                validVotes: snap.validVotes,
              });
            },
          };
        }

        const messages = await this.gateway.recordWindow(durationSeconds, filter, signal, recordOpts);
        if (signal?.aborted) break;

        const finalTracker = new VoteTracker(state.fen, this.config.votePrefix);
        for (const msg of messages) {
          if (msg) finalTracker.add(msg);
        }
        const tally = finalTracker.tally();
        this.onEvent?.({ type: 'tally', entries: tally.entries, validVotes: tally.validVotes });

        if (!tally.winner) {
          this.onEvent?.({ type: 'empty_window', durationSeconds });
          state = await this.adapter.getState();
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
