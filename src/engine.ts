import { Chess } from 'chess.js';
import type { BoardAdapter, GameState, TimeControl } from './adapters/types.ts';
import { defaultVoteWindowBounds } from './config.ts';
import type { ChatMessage, GatewayClient, GatewayFilter, RecordWindowOptions } from './gateway.ts';
import {
  TimeControlVoteTracker,
  VoteTracker,
  type TimeControlTallyEntry,
  type WinningMove,
} from './vote.ts';

export type MatchPhase =
  | 'idle'
  | 'starting'
  | 'matchmaking'
  | 'waiting_turn'
  | 'voting'
  | 'submitting'
  | 'game_over'
  | 'new_game_voting'
  | 'rematch';

export interface EngineConfig {
  voteMinSeconds: number;
  voteMaxSeconds: number;
  voteMinSecondsExplicit?: boolean;
  voteMaxSecondsExplicit?: boolean;
  votePrefix: string;
  timeControl: TimeControl;
  chatPlatforms: string[];
  chatChannels: string[];
  rematch: boolean;
  newGameVote?: boolean;
}

export type TallyEntry = WinningMove;

export type EngineEvent =
  | { type: 'phase'; phase: MatchPhase; previewUrl?: string; state?: GameState }
  | { type: 'vote_window_start'; durationSeconds: number; fen: string }
  | { type: 'vote_popup'; username: string; platform: string; san: string; uci: string }
  | { type: 'tally'; entries: TallyEntry[]; validVotes: number }
  | { type: 'empty_window'; durationSeconds: number }
  | { type: 'move_submitted'; move: WinningMove; state: GameState }
  | { type: 'opponent_move'; move: { uci: string; san: string }; state: GameState }
  | { type: 'game_over'; state: GameState }
  | { type: 'new_game_vote_window_start'; durationSeconds: number; currentTimeControl: TimeControl }
  | { type: 'new_game_vote_popup'; username: string; platform: string; timeControl: TimeControl }
  | { type: 'new_game_tally'; entries: TimeControlTallyEntry[]; validVotes: number }
  | { type: 'new_game_selected'; timeControl: TimeControl; votes: number; fallback: boolean };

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

export type VoteWindowConfig = Pick<
  EngineConfig,
  'voteMinSeconds' | 'voteMaxSeconds' | 'voteMinSecondsExplicit' | 'voteMaxSecondsExplicit'
>;

export function voteWindowBounds(
  config: VoteWindowConfig,
  activeTimeControl: TimeControl,
): { min: number; max: number } {
  const defaults = defaultVoteWindowBounds(activeTimeControl);
  const minPinned = config.voteMinSecondsExplicit !== false;
  const maxPinned = config.voteMaxSecondsExplicit !== false;

  let min = minPinned ? config.voteMinSeconds : defaults.min;
  let max = maxPinned ? config.voteMaxSeconds : defaults.max;

  if (minPinned && !maxPinned) {
    max = Math.max(min, max);
  } else if (!minPinned && maxPinned) {
    min = Math.min(min, max);
  } else if (min > max) {
    throw new Error(`Invalid vote window bounds: voteMinSeconds (${min}) > voteMaxSeconds (${max})`);
  }

  return { min, max };
}

function resolveMoveSan(
  prevFen: string | null,
  state: GameState,
): { uci: string; san: string } | null {
  const uci = state.lastMoveUci || state.moves[state.moves.length - 1];
  if (!uci || uci.length < 4) return null;

  if (prevFen) {
    try {
      const chess = new Chess(prevFen);
      const moved = chess.move({
        from: uci.slice(0, 2),
        to: uci.slice(2, 4),
        promotion: uci.length > 4 ? uci[4] : undefined,
      });
      if (moved) return { uci, san: moved.san };
    } catch {
      // Fall through to full move-history replay.
    }
  }

  if (state.moves.length > 0) {
    try {
      const chess = new Chess();
      let lastSan = '';
      for (const m of state.moves) {
        if (m.length < 4) {
          lastSan = '';
          break;
        }
        const res = chess.move({
          from: m.slice(0, 2),
          to: m.slice(2, 4),
          promotion: m.length > 4 ? m[4] : undefined,
        });
        if (!res) {
          lastSan = '';
          break;
        }
        lastSan = res.san;
      }
      if (lastSan) return { uci, san: lastSan };
    } catch {
      // Fall through to raw UCI fallback.
    }
  }

  return { uci, san: uci };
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
  private activeTimeControl: TimeControl;

  constructor(opts: MatchEngineOptions) {
    this.adapter = opts.adapter;
    this.gateway = opts.gateway;
    this.config = opts.config;
    this.rng = opts.rng ?? Math.random;
    this.liveVotePreview = opts.liveVotePreview ?? Boolean(opts.onEvent);
    this.onEvent = opts.onEvent;
    this.activeTimeControl = opts.config.timeControl;
  }

  private voteWindowBounds(): { min: number; max: number } {
    return voteWindowBounds(this.config, this.activeTimeControl);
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

  private emitOpeningOpponentMoveIfNeeded(state: GameState): void {
    if (state.turn === state.myColor && state.moves.length === 1) {
      const opp = resolveMoveSan(null, state);
      if (opp) {
        this.onEvent?.({ type: 'opponent_move', move: opp, state });
      }
    }
  }

  async run(signal?: AbortSignal): Promise<MatchPhase> {
    const filter = this.buildFilter();

    try {
      this.setPhase('starting');
      let state = await this.adapter.startMatch(this.activeTimeControl, signal, (adapterPhase) => {
        if (adapterPhase === 'matchmaking') {
          this.setPhase('matchmaking');
        }
      });
      this.emitOpeningOpponentMoveIfNeeded(state);
      let lastObservedFen: string | null = state.fen;
      let lastObservedMovesLen = state.moves.length;
      let consecutiveNonLiveEmpty = 0;

      while (!signal?.aborted) {
        if (state.status !== 'ongoing') {
          this.setPhase('game_over', state);
          this.onEvent?.({ type: 'game_over', state });

          if (this.config.newGameVote) {
            const bounds = this.voteWindowBounds();
            const durationSeconds = randomWindowSeconds(bounds.min, bounds.max, this.rng);
            this.setPhase('new_game_voting', state);
            this.onEvent?.({
              type: 'new_game_vote_window_start',
              durationSeconds,
              currentTimeControl: this.activeTimeControl,
            });

            let recordOpts: RecordWindowOptions | undefined;
            if (this.liveVotePreview && this.onEvent) {
              const previewTracker = new TimeControlVoteTracker();
              recordOpts = {
                onChatMessage: (msg: ChatMessage) => {
                  const tc = previewTracker.add(msg);
                  if (!tc) return;
                  const snap = previewTracker.tally();
                  this.onEvent?.({
                    type: 'new_game_vote_popup',
                    username: msg.username,
                    platform: msg.platform,
                    timeControl: tc,
                  });
                  this.onEvent?.({
                    type: 'new_game_tally',
                    entries: snap.entries,
                    validVotes: snap.validVotes,
                  });
                },
              };
            }

            const messages = await this.gateway.recordWindow(
              durationSeconds,
              filter,
              signal,
              recordOpts,
            );
            if (signal?.aborted) break;

            const finalTracker = new TimeControlVoteTracker();
            for (const msg of messages) {
              if (msg) finalTracker.add(msg);
            }
            const tcTally = finalTracker.tally();
            this.onEvent?.({
              type: 'new_game_tally',
              entries: tcTally.entries,
              validVotes: tcTally.validVotes,
            });

            const fallback = !tcTally.winner;
            const nextTc: TimeControl = tcTally.winner
              ? tcTally.winner.timeControl
              : this.activeTimeControl;
            const votes = tcTally.winner ? tcTally.winner.count : 0;
            this.activeTimeControl = nextTc;
            this.onEvent?.({
              type: 'new_game_selected',
              timeControl: nextTc,
              votes,
              fallback,
            });

            const next = this.adapter.startNewGame
              ? await this.adapter.startNewGame(nextTc, signal, (adapterPhase) => {
                  if (adapterPhase === 'matchmaking') {
                    this.setPhase('matchmaking', state);
                  }
                })
              : await this.adapter.rematch(signal, (adapterPhase) => {
                  if (adapterPhase === 'matchmaking') {
                    this.setPhase('matchmaking', state);
                  }
                });
            if (!next) {
              this.setPhase('game_over', state);
              return 'game_over';
            }
            state = next;
            consecutiveNonLiveEmpty = 0;
            this.emitOpeningOpponentMoveIfNeeded(state);
            lastObservedFen = state.fen;
            lastObservedMovesLen = state.moves.length;
            continue;
          }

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
          consecutiveNonLiveEmpty = 0;
          this.emitOpeningOpponentMoveIfNeeded(state);
          lastObservedFen = state.fen;
          lastObservedMovesLen = state.moves.length;
          continue;
        }

        let liveVerified = false;
        if (consecutiveNonLiveEmpty > 0 && this.adapter.isLive) {
          const liveNow = await this.adapter.isLive();
          if (signal?.aborted) break;
          if (!liveNow) {
            const refreshed = await this.adapter.getState();
            if (signal?.aborted) break;
            consecutiveNonLiveEmpty = 0;
            state =
              refreshed.status !== 'ongoing' ? refreshed : { ...refreshed, status: 'aborted' };
            continue;
          }
          state = await this.adapter.getState();
          if (signal?.aborted) break;
          if (state.status !== 'ongoing') {
            consecutiveNonLiveEmpty = 0;
            continue;
          }
          liveVerified = true;
        }

        if (state.turn !== state.myColor) {
          this.setPhase('waiting_turn', state);
          const next = await this.adapter.waitForUpdate(signal);
          if (signal?.aborted) break;
          if (next.moves.length > lastObservedMovesLen) {
            const opp = resolveMoveSan(lastObservedFen, next);
            if (opp) {
              this.onEvent?.({ type: 'opponent_move', move: opp, state: next });
            }
          }
          state = next;
          lastObservedFen = state.fen;
          lastObservedMovesLen = state.moves.length;
          continue;
        }

        if (!liveVerified && this.adapter.isLive && !(await this.adapter.isLive())) {
          if (signal?.aborted) break;
          const refreshed = await this.adapter.getState();
          if (signal?.aborted) break;
          if (refreshed.status !== 'ongoing') {
            consecutiveNonLiveEmpty = 0;
            state = refreshed;
            continue;
          }
          this.setPhase('matchmaking', refreshed);
          state = await this.adapter.waitForUpdate(signal);
          lastObservedFen = state.fen;
          lastObservedMovesLen = state.moves.length;
          continue;
        }

        this.setPhase('voting', state);
        const bounds = this.voteWindowBounds();
        const durationSeconds = randomWindowSeconds(bounds.min, bounds.max, this.rng);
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
          if (signal?.aborted) break;
          if (state.status !== 'ongoing') {
            consecutiveNonLiveEmpty = 0;
            continue;
          }
          if (this.adapter.isLive) {
            const live = await this.adapter.isLive();
            if (signal?.aborted) break;
            if (live) {
              consecutiveNonLiveEmpty = 0;
            } else {
              consecutiveNonLiveEmpty += 1;
              if (consecutiveNonLiveEmpty >= 2) {
                consecutiveNonLiveEmpty = 0;
                state = { ...state, status: 'aborted' };
                continue;
              }
            }
          }
          lastObservedFen = state.fen;
          lastObservedMovesLen = state.moves.length;
          continue;
        }

        consecutiveNonLiveEmpty = 0;
        this.setPhase('submitting', state);
        state = await this.adapter.submitMove(tally.winner.uci, signal);
        lastObservedFen = state.fen;
        lastObservedMovesLen = state.moves.length;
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
