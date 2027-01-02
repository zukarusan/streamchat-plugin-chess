import type { Color, GameState, GameStatus, TimeControl } from './adapters/types.ts';
import { validateControlHost, type BoardAdapterKind } from './config.ts';
import type { EngineEvent, MatchPhase, TallyEntry } from './engine.ts';
import type { TimeControlTallyEntry } from './vote.ts';

const SPEECH_PIECE_NAMES: Record<string, string> = {
  K: 'King',
  Q: 'Queen',
  R: 'Rook',
  B: 'Bishop',
  N: 'Knight',
  k: 'King',
  q: 'Queen',
  r: 'Rook',
  b: 'Bishop',
  n: 'Knight',
};

/** Converts chess SAN (with optional UCI fallback) into concise spoken English for TTS. */
export function formatSanForSpeech(san: string, uci?: string): string {
  let raw = typeof san === 'string' ? san.trim() : '';
  if (!raw && typeof uci === 'string') {
    const u = uci.trim().toLowerCase();
    if (/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(u)) {
      const promoUci = u.length === 5 ? ` promotes to ${SPEECH_PIECE_NAMES[u[4]!] ?? u[4]}` : '';
      return `${u.slice(0, 2)} to ${u.slice(2, 4)}${promoUci}`;
    }
  }
  if (!raw) return '';

  let suffix = '';
  if (raw.endsWith('#')) {
    suffix = ', checkmate';
    raw = raw.slice(0, -1);
  } else if (raw.endsWith('+')) {
    suffix = ', check';
    raw = raw.slice(0, -1);
  }

  if (/^(?:O-O-O|0-0-0)$/i.test(raw)) {
    return `Castle queenside${suffix}`;
  }
  if (/^(?:O-O|0-0)$/i.test(raw)) {
    return `Castle kingside${suffix}`;
  }

  let promoText = '';
  const promoMatch = /=([QRBN])$/i.exec(raw);
  if (promoMatch) {
    promoText = ` promotes to ${SPEECH_PIECE_NAMES[promoMatch[1]!.toUpperCase()] ?? promoMatch[1]}`;
    raw = raw.slice(0, -2);
  }

  if (/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(raw)) {
    const promoUci = raw.length === 5 ? ` promotes to ${SPEECH_PIECE_NAMES[raw[4]!] ?? raw[4]}` : '';
    return `${raw.slice(0, 2)} to ${raw.slice(2, 4)}${promoUci}${promoText}${suffix}`;
  }

  const m = /^([KQRBN])?([a-h]?[1-8]?)(x)?([a-h][1-8])$/.exec(raw);
  if (!m) {
    return `${raw}${promoText}${suffix}`;
  }
  const parts: string[] = [];
  if (m[1]) parts.push(SPEECH_PIECE_NAMES[m[1]] ?? m[1]);
  if (m[2]) parts.push(m[2]);
  if (m[3]) parts.push('takes');
  parts.push(m[4]!);
  return `${parts.join(' ')}${promoText}${suffix}`;
}

export const MAX_OVERLAY_CLIENTS = 16;
export const MAX_POPUPS = 8;
export const MAX_TALLY_ROWS = 6;
export const OVERLAY_SSE_HIGH_WATER_MARK = 64;

export const OVERLAY_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

export interface OverlayVotePopup {
  id: number;
  username: string;
  platform: string;
  san: string;
  uci: string;
  atMs: number;
}

export type OverlayTallyEntry = TallyEntry;

export interface OverlaySnapshot {
  matchTitle: string;
  votePrefix: string;
  timeControl: TimeControl;
  boardAdapter: BoardAdapterKind;
  phase: MatchPhase;
  gameId: string | null;
  fen: string | null;
  myColor: Color | null;
  turn: Color | null;
  moveCount: number;
  lastMoveUci: string | null;
  status: GameStatus | null;
  winner: Color | null;
  voteDurationSeconds: number | null;
  voteEndsAtMs: number | null;
  countdownSeconds: number;
  popups: OverlayVotePopup[];
  tally: OverlayTallyEntry[];
  newGameTally: TimeControlTallyEntry[];
  validVotes: number;
  lastMove: OverlayTallyEntry | null;
  lastOpponentMove: { uci: string; san: string } | null;
  emptyWindow: { durationSeconds: number } | null;
  rematchStatus: string | null;
  ttsEnabled: boolean;
}

export interface OverlayHubOptions {
  matchTitle: string;
  timeControl: TimeControl;
  boardAdapter: BoardAdapterKind;
  votePrefix?: string;
  ttsEnabled?: boolean;
  keepaliveMs?: number;
  now?: () => number;
}

interface OverlayClient {
  controller: ReadableStreamDefaultController<Uint8Array>;
  timer: ReturnType<typeof setInterval>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

const DEFAULT_KEEPALIVE_MS = 15_000;

export class OverlayHub {
  private readonly encoder = new TextEncoder();
  private readonly clients = new Set<OverlayClient>();
  private readonly keepaliveMs: number;
  private readonly now: () => number;
  private popupSeq = 0;
  private snapshot: OverlaySnapshot;

  constructor(opts: OverlayHubOptions) {
    this.keepaliveMs = opts.keepaliveMs ?? DEFAULT_KEEPALIVE_MS;
    this.now = opts.now ?? Date.now;
    this.snapshot = {
      matchTitle: opts.matchTitle,
      votePrefix: opts.votePrefix !== undefined ? opts.votePrefix : '',
      timeControl: opts.timeControl,
      boardAdapter: opts.boardAdapter,
      phase: 'idle',
      gameId: null,
      fen: null,
      myColor: null,
      turn: null,
      moveCount: 0,
      lastMoveUci: null,
      status: null,
      winner: null,
      voteDurationSeconds: null,
      voteEndsAtMs: null,
      countdownSeconds: 0,
      popups: [],
      tally: [],
      newGameTally: [],
      validVotes: 0,
      lastMove: null,
      lastOpponentMove: null,
      emptyWindow: null,
      rematchStatus: null,
      ttsEnabled: opts.ttsEnabled ?? true,
    };
  }

  get clientCount(): number {
    return this.clients.size;
  }

  getSnapshot(): OverlaySnapshot {
    const remaining =
      this.snapshot.voteEndsAtMs !== null
        ? Math.max(0, Math.ceil((this.snapshot.voteEndsAtMs - this.now()) / 1000))
        : 0;
    const isVotingPhase =
      this.snapshot.phase === 'voting' || this.snapshot.phase === 'new_game_voting';
    return {
      ...this.snapshot,
      countdownSeconds: isVotingPhase ? remaining : 0,
      popups: this.snapshot.popups.map((p) => ({ ...p })),
      tally: this.snapshot.tally.map((t) => ({ ...t })),
      newGameTally: this.snapshot.newGameTally.map((t) => ({ ...t })),
      lastMove: this.snapshot.lastMove ? { ...this.snapshot.lastMove } : null,
      lastOpponentMove: this.snapshot.lastOpponentMove
        ? { ...this.snapshot.lastOpponentMove }
        : null,
      emptyWindow: this.snapshot.emptyWindow ? { ...this.snapshot.emptyWindow } : null,
    };
  }

  private applyGameState(state?: GameState): void {
    if (!state) return;
    this.snapshot.gameId = state.gameId;
    this.snapshot.fen = state.fen;
    this.snapshot.myColor = state.myColor;
    this.snapshot.turn = state.turn;
    this.snapshot.moveCount = state.moves.length;
    this.snapshot.lastMoveUci = state.lastMoveUci ?? null;
    this.snapshot.status = state.status;
    this.snapshot.winner = state.winner ?? null;
  }

  applyEvent(ev: EngineEvent): void {
    const nowMs = this.now();
    switch (ev.type) {
      case 'phase': {
        this.snapshot.phase = ev.phase;
        this.applyGameState(ev.state);
        if (ev.phase === 'rematch') {
          this.snapshot.rematchStatus = 'Seeking rematch...';
          this.snapshot.voteEndsAtMs = null;
          this.snapshot.countdownSeconds = 0;
          this.snapshot.emptyWindow = null;
        } else if (ev.phase === 'starting' || ev.phase === 'matchmaking' || ev.phase === 'idle') {
          this.snapshot.voteDurationSeconds = null;
          this.snapshot.voteEndsAtMs = null;
          this.snapshot.countdownSeconds = 0;
          this.snapshot.emptyWindow = null;
          this.snapshot.popups = [];
          this.snapshot.tally = [];
          this.snapshot.newGameTally = [];
          this.snapshot.validVotes = 0;
          if (ev.phase === 'starting' || ev.phase === 'idle') {
            this.snapshot.rematchStatus = null;
            this.snapshot.lastMove = null;
            this.snapshot.lastOpponentMove = null;
          }
        } else if (ev.phase === 'new_game_voting') {
          this.snapshot.emptyWindow = null;
          this.snapshot.rematchStatus = null;
          this.snapshot.popups = [];
          this.snapshot.tally = [];
          this.snapshot.newGameTally = [];
          this.snapshot.validVotes = 0;
        } else if (
          ev.phase === 'waiting_turn' ||
          ev.phase === 'voting' ||
          ev.phase === 'submitting' ||
          ev.phase === 'game_over'
        ) {
          if (ev.phase !== 'voting') {
            this.snapshot.voteEndsAtMs = null;
            this.snapshot.countdownSeconds = 0;
            this.snapshot.emptyWindow = null;
          }
          this.snapshot.rematchStatus = null;
        }
        this.broadcast('match_state', this.getSnapshot());
        break;
      }
      case 'vote_window_start': {
        this.snapshot.phase = 'voting';
        this.snapshot.fen = ev.fen;
        this.snapshot.voteDurationSeconds = ev.durationSeconds;
        this.snapshot.voteEndsAtMs = nowMs + ev.durationSeconds * 1000;
        this.snapshot.countdownSeconds = ev.durationSeconds;
        this.snapshot.popups = [];
        this.snapshot.tally = [];
        this.snapshot.validVotes = 0;
        this.snapshot.rematchStatus = null;
        this.broadcast('countdown', {
          durationSeconds: ev.durationSeconds,
          voteEndsAtMs: this.snapshot.voteEndsAtMs,
          countdownSeconds: ev.durationSeconds,
          fen: ev.fen,
        });
        break;
      }
      case 'vote_popup': {
        this.snapshot.emptyWindow = null;
        const popup: OverlayVotePopup = {
          id: ++this.popupSeq,
          username: ev.username,
          platform: ev.platform,
          san: ev.san,
          uci: ev.uci,
          atMs: nowMs,
        };
        this.snapshot.popups = [popup, ...this.snapshot.popups].slice(0, MAX_POPUPS);
        this.broadcast('vote_popup', popup);
        break;
      }
      case 'tally': {
        this.snapshot.tally = ev.entries.slice(0, MAX_TALLY_ROWS).map((e) => ({ ...e }));
        this.snapshot.validVotes = ev.validVotes;
        this.broadcast('tally', {
          entries: this.snapshot.tally,
          validVotes: ev.validVotes,
        });
        break;
      }
      case 'empty_window': {
        this.snapshot.voteEndsAtMs = null;
        this.snapshot.countdownSeconds = 0;
        this.snapshot.emptyWindow = { durationSeconds: ev.durationSeconds };
        this.broadcast('empty_window', { durationSeconds: ev.durationSeconds });
        break;
      }
      case 'move_submitted': {
        this.snapshot.voteEndsAtMs = null;
        this.snapshot.countdownSeconds = 0;
        this.snapshot.emptyWindow = null;
        this.snapshot.lastMove = { ...ev.move };
        this.applyGameState(ev.state);
        this.broadcast('move_submitted', {
          move: { ...ev.move },
          snapshot: this.getSnapshot(),
        });
        break;
      }
      case 'opponent_move': {
        this.snapshot.lastOpponentMove = { ...ev.move };
        this.applyGameState(ev.state);
        this.broadcast('opponent_move', {
          move: { ...ev.move },
          snapshot: this.getSnapshot(),
        });
        break;
      }
      case 'game_over': {
        this.snapshot.phase = 'game_over';
        this.snapshot.voteEndsAtMs = null;
        this.snapshot.countdownSeconds = 0;
        this.snapshot.emptyWindow = null;
        this.snapshot.rematchStatus = null;
        this.applyGameState(ev.state);
        this.broadcast('game_over', {
          status: ev.state.status,
          winner: ev.state.winner ?? null,
          snapshot: this.getSnapshot(),
        });
        break;
      }
      case 'new_game_vote_window_start': {
        this.snapshot.phase = 'new_game_voting';
        this.snapshot.voteDurationSeconds = ev.durationSeconds;
        this.snapshot.voteEndsAtMs = nowMs + ev.durationSeconds * 1000;
        this.snapshot.countdownSeconds = ev.durationSeconds;
        this.snapshot.popups = [];
        this.snapshot.tally = [];
        this.snapshot.newGameTally = [];
        this.snapshot.validVotes = 0;
        this.snapshot.emptyWindow = null;
        this.snapshot.rematchStatus = null;
        this.broadcast('new_game_vote_window_start', {
          durationSeconds: ev.durationSeconds,
          voteEndsAtMs: this.snapshot.voteEndsAtMs,
          countdownSeconds: ev.durationSeconds,
          currentTimeControl: ev.currentTimeControl,
        });
        break;
      }
      case 'new_game_vote_popup': {
        this.snapshot.emptyWindow = null;
        const popup: OverlayVotePopup = {
          id: ++this.popupSeq,
          username: ev.username,
          platform: ev.platform,
          san: ev.timeControl,
          uci: ev.timeControl,
          atMs: nowMs,
        };
        this.snapshot.popups = [popup, ...this.snapshot.popups].slice(0, MAX_POPUPS);
        this.broadcast('new_game_vote_popup', {
          ...popup,
          timeControl: ev.timeControl,
        });
        break;
      }
      case 'new_game_tally': {
        this.snapshot.newGameTally = ev.entries.slice(0, MAX_TALLY_ROWS).map((e) => ({ ...e }));
        this.snapshot.validVotes = ev.validVotes;
        this.broadcast('new_game_tally', {
          entries: this.snapshot.newGameTally,
          validVotes: ev.validVotes,
        });
        break;
      }
      case 'new_game_selected': {
        this.snapshot.timeControl = ev.timeControl;
        this.snapshot.voteEndsAtMs = null;
        this.snapshot.countdownSeconds = 0;
        this.snapshot.rematchStatus = `Starting ${ev.timeControl} game...`;
        this.broadcast('new_game_selected', {
          timeControl: ev.timeControl,
          votes: ev.votes,
          fallback: ev.fallback,
          snapshot: this.getSnapshot(),
        });
        break;
      }
    }
  }

  resetForAdapterSwitch(boardAdapter: BoardAdapterKind, timeControl?: TimeControl): void {
    this.snapshot = {
      matchTitle: this.snapshot.matchTitle,
      votePrefix: this.snapshot.votePrefix,
      timeControl: timeControl ?? this.snapshot.timeControl,
      boardAdapter,
      phase: 'idle',
      gameId: null,
      fen: null,
      myColor: null,
      turn: null,
      moveCount: 0,
      lastMoveUci: null,
      status: null,
      winner: null,
      voteDurationSeconds: null,
      voteEndsAtMs: null,
      countdownSeconds: 0,
      popups: [],
      tally: [],
      newGameTally: [],
      validVotes: 0,
      lastMove: null,
      lastOpponentMove: null,
      emptyWindow: null,
      rematchStatus: null,
      ttsEnabled: this.snapshot.ttsEnabled,
    };
    this.broadcast('snapshot', this.getSnapshot());
  }

  private removeClient(client: OverlayClient): void {
    clearInterval(client.timer);
    if (client.signal && client.onAbort) {
      client.signal.removeEventListener('abort', client.onAbort);
    }
    this.clients.delete(client);
  }

  private evictClient(client: OverlayClient): void {
    this.removeClient(client);
    try {
      client.controller.close();
    } catch {
      // Ignore already-closed stream controller.
    }
  }

  private sendRaw(client: OverlayClient, chunk: Uint8Array): void {
    if (client.controller.desiredSize !== null && client.controller.desiredSize <= 0) {
      this.evictClient(client);
      return;
    }
    try {
      client.controller.enqueue(chunk);
    } catch {
      this.evictClient(client);
    }
  }

  private broadcast(eventName: string, payload: unknown): void {
    if (this.clients.size === 0) return;
    const chunk = this.encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
    for (const client of Array.from(this.clients)) {
      this.sendRaw(client, chunk);
    }
  }

  subscribe(signal?: AbortSignal): ReadableStream<Uint8Array> | null {
    if (this.clients.size >= MAX_OVERLAY_CLIENTS) {
      return null;
    }

    let client: OverlayClient | null = null;
    return new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          if (signal?.aborted) {
            controller.close();
            return;
          }
          const pingChunk = this.encoder.encode(': ping\n\n');
          const timer = setInterval(() => {
            if (client) {
              this.sendRaw(client, pingChunk);
            }
          }, this.keepaliveMs);
          (timer as { unref?: () => void }).unref?.();
          const entry: OverlayClient = { controller, timer };
          if (signal) {
            const onAbort = () => {
              this.evictClient(entry);
            };
            entry.signal = signal;
            entry.onAbort = onAbort;
            signal.addEventListener('abort', onAbort, { once: true });
          }
          client = entry;
          this.clients.add(entry);
          const snapChunk = this.encoder.encode(
            `event: snapshot\ndata: ${JSON.stringify(this.getSnapshot())}\n\n`,
          );
          this.sendRaw(entry, snapChunk);
        },
        cancel: () => {
          if (client) {
            this.removeClient(client);
          }
        },
      },
      new CountQueuingStrategy({ highWaterMark: OVERLAY_SSE_HIGH_WATER_MARK }),
    );
  }

  closeAll(): void {
    for (const client of Array.from(this.clients)) {
      this.evictClient(client);
    }
  }
}

export const OVERLAY_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Community Chess Overlay</title>
  <link rel="stylesheet" href="/overlay.css">
  <script src="/overlay.js" defer></script>
</head>
<body>
  <div id="overlay-root" class="overlay-root">
    <header class="card overlay-banner">
      <div class="banner-top">
        <div class="title-group">
          <h1 id="match-title" class="match-title">Community Chess</h1>
          <span id="time-control" class="badge badge-tc">blitz</span>
          <span id="board-adapter" class="badge badge-adapter">lichess</span>
        </div>
        <div class="status-group">
          <span id="turn-info" class="meta-text">Waiting for match</span>
          <span id="phase-badge" class="badge badge-phase phase-idle">IDLE</span>
        </div>
      </div>
      <div id="countdown-row" class="countdown-row is-hidden">
        <div class="countdown-head">
          <span id="countdown-label" class="countdown-label">Type a move (e.g. e4, Nf3)</span>
          <span id="countdown-timer" class="countdown-timer">0.0s</span>
        </div>
        <progress id="countdown-progress" class="countdown-progress" max="100" value="0"></progress>
      </div>
      <div id="announcement-banner" class="announcement is-hidden" role="status"></div>
    </header>

    <main class="overlay-main">
      <section id="board-panel" class="card board-panel" aria-label="Chessboard">
        <div id="chess-board" class="chess-board"></div>
        <div id="board-caption" class="board-caption">Waiting for live board...</div>
      </section>

      <aside class="side-panel">
        <section id="tally-card" class="card side-card">
          <div class="card-header">
            <h2 class="card-title">Move Tally</h2>
            <span id="valid-votes-badge" class="badge badge-votes">0 votes</span>
          </div>
          <ol id="tally-list" class="tally-list"></ol>
          <p id="tally-empty" class="empty-note">No votes yet</p>
        </section>

        <section id="popup-card" class="card side-card">
          <div class="card-header">
            <h2 class="card-title">Live Votes</h2>
            <span id="last-move-badge" class="meta-text"></span>
          </div>
          <ul id="popup-list" class="popup-list"></ul>
          <p id="popup-empty" class="empty-note">Waiting for viewer moves</p>
        </section>
      </aside>
    </main>
  </div>
</body>
</html>
`;

export const OVERLAY_CSS = `*, *::before, *::after {
  box-sizing: border-box;
}

html, body {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  background: transparent;
  color: #f4f7fb;
  font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
  -webkit-font-smoothing: antialiased;
}

.overlay-root {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  max-width: 1080px;
  margin: 0 auto;
}

.overlay-root.board-hidden #board-panel {
  display: none;
}

.overlay-root.board-hidden .overlay-main {
  justify-content: flex-end;
}

.card {
  background: rgba(15, 20, 30, 0.88);
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 14px;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
  backdrop-filter: blur(8px);
}

.overlay-banner {
  padding: 12px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.banner-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.title-group, .status-group {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.match-title {
  margin: 0;
  font-size: 20px;
  font-weight: 700;
  letter-spacing: 0.01em;
}

.meta-text {
  font-size: 13px;
  color: #b7c4d8;
}

.badge {
  display: inline-flex;
  align-items: center;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.05em;
}

.badge-tc {
  background: rgba(56, 189, 248, 0.2);
  color: #7dd3fc;
  border: 1px solid rgba(56, 189, 248, 0.4);
}

.badge-adapter {
  background: rgba(167, 139, 250, 0.2);
  color: #ddd6fe;
  border: 1px solid rgba(167, 139, 250, 0.35);
}

.badge-votes {
  background: rgba(34, 197, 94, 0.18);
  color: #86efac;
  border: 1px solid rgba(34, 197, 94, 0.35);
}

.badge-phase {
  background: rgba(148, 163, 184, 0.22);
  color: #e2e8f0;
  border: 1px solid rgba(148, 163, 184, 0.35);
}

.badge-phase.phase-voting {
  background: rgba(34, 197, 94, 0.24);
  color: #bbf7d0;
  border-color: rgba(34, 197, 94, 0.55);
}

.badge-phase.phase-new_game_voting {
  background: rgba(56, 189, 248, 0.24);
  color: #bae6fd;
  border-color: rgba(56, 189, 248, 0.55);
}

.badge-phase.phase-matchmaking,
.badge-phase.phase-rematch {
  background: rgba(250, 204, 21, 0.2);
  color: #fef08a;
  border-color: rgba(250, 204, 21, 0.45);
}

.badge-phase.phase-game_over {
  background: rgba(248, 113, 113, 0.22);
  color: #fecaca;
  border-color: rgba(248, 113, 113, 0.5);
}

.countdown-row {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.countdown-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 14px;
  font-weight: 600;
}

.countdown-timer {
  font-variant-numeric: tabular-nums;
  font-size: 16px;
  font-weight: 800;
  color: #86efac;
}

.countdown-progress {
  width: 100%;
  height: 10px;
  border: none;
  border-radius: 999px;
  overflow: hidden;
  appearance: none;
  background: rgba(255, 255, 255, 0.12);
}

.countdown-progress::-webkit-progress-bar {
  background: rgba(255, 255, 255, 0.12);
  border-radius: 999px;
}

.countdown-progress::-webkit-progress-value {
  background: linear-gradient(90deg, #22c55e, #38bdf8);
  border-radius: 999px;
}

.announcement {
  padding: 8px 12px;
  border-radius: 10px;
  font-size: 14px;
  font-weight: 600;
  background: rgba(56, 189, 248, 0.16);
  border: 1px solid rgba(56, 189, 248, 0.35);
  color: #e0f2fe;
}

.announcement.warn {
  background: rgba(245, 158, 11, 0.2);
  border-color: rgba(245, 158, 11, 0.48);
  color: #fef3c7;
}

.announcement.result {
  background: rgba(248, 113, 113, 0.2);
  border-color: rgba(248, 113, 113, 0.5);
  color: #fee2e2;
}

.is-hidden {
  display: none;
}

.overlay-main {
  display: flex;
  gap: 14px;
  align-items: flex-start;
}

.board-panel {
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex: 0 0 auto;
}

.chess-board {
  display: grid;
  grid-template-columns: repeat(8, 56px);
  grid-template-rows: repeat(8, 56px);
  border-radius: 6px;
  overflow: hidden;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.45), 0 0 0 1px rgba(255, 255, 255, 0.14);
}

.sq {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  user-select: none;
}

.sq-light {
  background: #ebecd0;
  color: #739552;
}

.sq-dark {
  background: #739552;
  color: #ebecd0;
}

.sq-last.sq-light {
  background: #f5f682;
}

.sq-last.sq-dark {
  background: #b9ca43;
}

.chess-board.theme-dark .sq-light {
  background: #94a3b8;
  color: #334155;
}

.chess-board.theme-dark .sq-dark {
  background: #475569;
  color: #cbd5e1;
}

.chess-board.theme-dark .sq-last.sq-light {
  background: #b8be64;
}

.chess-board.theme-dark .sq-last.sq-dark {
  background: #7f8939;
}

.piece-svg {
  width: 86%;
  height: 86%;
  display: block;
  pointer-events: none;
  filter: drop-shadow(0 1.5px 1.5px rgba(0, 0, 0, 0.35));
}

.piece-w .p-body {
  fill: #ffffff;
  stroke: #1f1f1f;
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.piece-w .p-detail {
  fill: none;
  stroke: #1f1f1f;
  stroke-width: 1.5;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.piece-w .p-accent {
  fill: #1f1f1f;
  stroke: none;
}

.piece-b .p-body {
  fill: #262522;
  stroke: #111111;
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.piece-b .p-detail {
  fill: none;
  stroke: #d9d9d9;
  stroke-width: 1.5;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.piece-b .p-accent {
  fill: #d9d9d9;
  stroke: none;
}

.coord {
  position: absolute;
  z-index: 2;
  font-size: 10px;
  font-weight: 700;
  line-height: 1;
  opacity: 0.92;
  pointer-events: none;
}

.coord-rank {
  top: 2px;
  left: 3px;
}

.coord-file {
  bottom: 2px;
  right: 3px;
}

.board-caption {
  font-size: 12px;
  color: #b7c4d8;
  text-align: center;
}

.side-panel {
  flex: 1 1 320px;
  max-width: 420px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.side-card {
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.card-title {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
  letter-spacing: 0.02em;
}

.tally-list, .popup-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.tally-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.tally-row {
  display: flex;
  justify-content: space-between;
  font-size: 14px;
  font-weight: 600;
}

.tally-san {
  color: #f8fafc;
}

.tally-count {
  color: #93c5fd;
  font-variant-numeric: tabular-nums;
}

.tally-bar {
  width: 100%;
  height: 6px;
  border: none;
  border-radius: 999px;
  overflow: hidden;
  appearance: none;
  background: rgba(255, 255, 255, 0.1);
}

.tally-bar::-webkit-progress-bar {
  background: rgba(255, 255, 255, 0.1);
}

.tally-bar::-webkit-progress-value {
  background: linear-gradient(90deg, #38bdf8, #818cf8);
}

.popup-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  border-radius: 9px;
  background: rgba(255, 255, 255, 0.06);
  border: 1px solid rgba(255, 255, 255, 0.08);
  font-size: 13px;
}

.popup-main {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.popup-user {
  font-weight: 700;
  color: #fde68a;
}

.popup-move {
  font-weight: 700;
  color: #86efac;
}

.popup-platform {
  flex: 0 0 auto;
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  padding: 2px 7px;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.22);
  color: #cbd5e1;
}

.empty-note {
  margin: 0;
  font-size: 13px;
  color: #94a3b8;
}
`;

export const OVERLAY_JS = `(function () {
  'use strict';

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var PIECE_SHAPES = {
    p: [
      ['path', { d: 'M 11.5 38.5 C 11.5 35.5 14 33 17.5 31.5 C 18.8 27.5 19.2 24.5 18 22.5 L 27 22.5 C 25.8 24.5 26.2 27.5 27.5 31.5 C 31 33 33.5 35.5 33.5 38.5 Z' }, 'p-body'],
      ['rect', { x: '16.5', y: '19.5', width: '12', height: '3.2', rx: '1.6' }, 'p-body'],
      ['circle', { cx: '22.5', cy: '14.5', r: '5' }, 'p-body'],
      ['path', { d: 'M 18 21.1 L 27 21.1' }, 'p-detail'],
      ['path', { d: 'M 14.5 35.5 L 30.5 35.5' }, 'p-detail']
    ],
    r: [
      ['rect', { x: '9.5', y: '35.5', width: '26', height: '3.5', rx: '1' }, 'p-body'],
      ['rect', { x: '12', y: '32', width: '21', height: '3.5', rx: '0.8' }, 'p-body'],
      ['polygon', { points: '14,32 15.2,17.5 29.8,17.5 31,32' }, 'p-body'],
      ['path', { d: 'M 11.5 17.5 L 11.5 9.5 L 15.8 9.5 L 15.8 12.8 L 19.8 12.8 L 19.8 9.5 L 25.2 9.5 L 25.2 12.8 L 29.2 12.8 L 29.2 9.5 L 33.5 9.5 L 33.5 17.5 Z' }, 'p-body'],
      ['path', { d: 'M 14.2 17.5 L 30.8 17.5' }, 'p-detail'],
      ['path', { d: 'M 13.5 32 L 31.5 32' }, 'p-detail'],
      ['path', { d: 'M 11.5 35.5 L 33.5 35.5' }, 'p-detail']
    ],
    n: [
      ['rect', { x: '9.5', y: '35.5', width: '26', height: '3.5', rx: '1' }, 'p-body'],
      ['path', { d: 'M 13.5 35.5 C 13.5 29.5 18 26.5 20.5 23.5 L 14.5 25.5 C 12.2 26 10.2 24.4 10.5 22.2 L 12.5 17.5 C 13.8 14.2 16.5 11.8 19.5 10.5 L 20.5 7 L 23.8 9.8 C 29.5 10.5 34.5 16.5 34.2 26.5 C 34 30.5 33 33.5 32.5 35.5 Z' }, 'p-body'],
      ['path', { d: 'M 24.5 13 C 29 14.8 31.2 20 30.6 28.5' }, 'p-detail'],
      ['path', { d: 'M 20.5 23.5 C 22 21.8 22.5 19.8 21.5 18.2' }, 'p-detail'],
      ['path', { d: 'M 12 35.5 L 33 35.5' }, 'p-detail'],
      ['circle', { cx: '17.5', cy: '15.2', r: '1.4' }, 'p-accent'],
      ['circle', { cx: '13.2', cy: '22.4', r: '0.9' }, 'p-accent']
    ],
    b: [
      ['path', { d: 'M 10.5 38.5 C 10.5 35.5 13.5 33.8 16.5 33 L 28.5 33 C 31.5 33.8 34.5 35.5 34.5 38.5 Z' }, 'p-body'],
      ['path', { d: 'M 16.5 33 C 17.8 30 18.2 27.5 17.5 25.5 L 27.5 25.5 C 26.8 27.5 27.2 30 28.5 33 Z' }, 'p-body'],
      ['path', { d: 'M 16.5 25.5 C 13.2 22.2 13.5 15.5 22.5 10.2 C 31.5 15.5 31.8 22.2 28.5 25.5 Z' }, 'p-body'],
      ['circle', { cx: '22.5', cy: '8.2', r: '2.4' }, 'p-body'],
      ['path', { d: 'M 22.5 14.5 L 22.5 21.5' }, 'p-detail'],
      ['path', { d: 'M 19.5 17.8 L 25.5 17.8' }, 'p-detail'],
      ['path', { d: 'M 16.5 25.5 L 28.5 25.5' }, 'p-detail'],
      ['path', { d: 'M 14.5 35.5 L 30.5 35.5' }, 'p-detail']
    ],
    q: [
      ['path', { d: 'M 14.5 32 L 8.5 14.5 L 16.5 22 L 15 11.5 L 20.5 21 L 22.5 10.5 L 24.5 21 L 30 11.5 L 28.5 22 L 36.5 14.5 L 30.5 32 Z' }, 'p-body'],
      ['path', { d: 'M 11.5 38.5 C 11.5 35.5 13 33.5 15 32 L 30 32 C 32 33.5 33.5 35.5 33.5 38.5 Z' }, 'p-body'],
      ['circle', { cx: '8', cy: '13.5', r: '2' }, 'p-body'],
      ['circle', { cx: '14.8', cy: '10.2', r: '2' }, 'p-body'],
      ['circle', { cx: '22.5', cy: '9', r: '2.2' }, 'p-body'],
      ['circle', { cx: '30.2', cy: '10.2', r: '2' }, 'p-body'],
      ['circle', { cx: '37', cy: '13.5', r: '2' }, 'p-body'],
      ['path', { d: 'M 14.2 28.5 C 18.5 27.2 26.5 27.2 30.8 28.5' }, 'p-detail'],
      ['path', { d: 'M 14.5 32 C 18.5 30.8 26.5 30.8 30.5 32' }, 'p-detail'],
      ['path', { d: 'M 13.5 35.5 C 18 34.4 27 34.4 31.5 35.5' }, 'p-detail']
    ],
    k: [
      ['path', { d: 'M 20.8 5.5 L 24.2 5.5 L 24.2 8.2 L 26.8 8.2 L 26.8 11.2 L 24.2 11.2 L 24.2 16.5 L 20.8 16.5 L 20.8 11.2 L 18.2 11.2 L 18.2 8.2 L 20.8 8.2 Z' }, 'p-body'],
      ['path', { d: 'M 13.5 31.5 C 9 25.8 8.5 18.2 13 15.2 C 16.8 12.8 20.5 14.5 22.5 17 C 24.5 14.5 28.2 12.8 32 15.2 C 36.5 18.2 36 25.8 31.5 31.5 Z' }, 'p-body'],
      ['path', { d: 'M 11.5 38.5 C 11.5 35.2 12.8 33 14.5 31.5 L 30.5 31.5 C 32.2 33 33.5 35.2 33.5 38.5 Z' }, 'p-body'],
      ['path', { d: 'M 22.5 17 L 22.5 28.5' }, 'p-detail'],
      ['path', { d: 'M 14.5 28.5 C 18.5 27 26.5 27 30.5 28.5' }, 'p-detail'],
      ['path', { d: 'M 14.5 32 C 18.5 30.6 26.5 30.6 30.5 32' }, 'p-detail'],
      ['path', { d: 'M 13.5 35.5 C 18 34.3 27 34.3 31.5 35.5' }, 'p-detail']
    ]
  };
  var FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  var MAX_POPUPS = ${MAX_POPUPS};
  var MAX_TALLY = ${MAX_TALLY_ROWS};

  var rootEl = document.getElementById('overlay-root');
  var titleEl = document.getElementById('match-title');
  var tcEl = document.getElementById('time-control');
  var adapterEl = document.getElementById('board-adapter');
  var turnInfoEl = document.getElementById('turn-info');
  var phaseEl = document.getElementById('phase-badge');
  var countdownRowEl = document.getElementById('countdown-row');
  var countdownLabelEl = document.getElementById('countdown-label');
  var countdownTimerEl = document.getElementById('countdown-timer');
  var countdownProgressEl = document.getElementById('countdown-progress');
  var announcementEl = document.getElementById('announcement-banner');
  var boardEl = document.getElementById('chess-board');
  var boardCaptionEl = document.getElementById('board-caption');
  var validVotesEl = document.getElementById('valid-votes-badge');
  var tallyListEl = document.getElementById('tally-list');
  var tallyEmptyEl = document.getElementById('tally-empty');
  var lastMoveEl = document.getElementById('last-move-badge');
  var popupListEl = document.getElementById('popup-list');
  var popupEmptyEl = document.getElementById('popup-empty');

  var params = new URLSearchParams(window.location.search);
  var hideBoard = params.get('board') === '0';
  if (hideBoard && rootEl) {
    rootEl.classList.add('board-hidden');
  }
  var themeParam = (params.get('theme') || '').trim().toLowerCase();
  if (themeParam === 'dark' && boardEl) {
    boardEl.classList.add('theme-dark');
  }
  var ttsParam = params.get('tts');
  var ttsQueryOverride = ttsParam === '0' ? false : ttsParam === '1' ? true : null;

  var PIECE_NAMES = {
    K: 'King', Q: 'Queen', R: 'Rook', B: 'Bishop', N: 'Knight',
    k: 'King', q: 'Queen', r: 'Rook', b: 'Bishop', n: 'Knight'
  };
  var EMPTY_NUDGE_COOLDOWN_MS = 20000;
  var TTS_DEDUP_MS = 1500;
  var lastSpokenText = '';
  var lastSpokenAtMs = 0;
  var lastEmptyNudgeAtMs = 0;
  var lastOpponentMoveSpokenAtMs = 0;
  var lastGameOverSpokenAtMs = 0;
  var pendingUtterances = 0;
  var speechEpoch = 0;

  var state = {
    matchTitle: 'Community Chess',
    votePrefix: '',
    timeControl: 'blitz',
    boardAdapter: 'lichess',
    phase: 'idle',
    fen: null,
    myColor: null,
    turn: null,
    moveCount: 0,
    lastMoveUci: null,
    status: null,
    winner: null,
    voteDurationSeconds: null,
    voteEndsAtMs: null,
    countdownSeconds: 0,
    popups: [],
    tally: [],
    newGameTally: [],
    validVotes: 0,
    lastMove: null,
    lastOpponentMove: null,
    emptyWindow: null,
    rematchStatus: null,
    ttsEnabled: true
  };

  function isTtsEnabled() {
    if (ttsQueryOverride !== null) return ttsQueryOverride;
    return Boolean(state.ttsEnabled);
  }

  function formatSanForSpeech(san, uci) {
    var raw = typeof san === 'string' ? san.trim() : '';
    if (!raw && typeof uci === 'string') {
      var u = uci.trim().toLowerCase();
      if (/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(u)) {
        var promoUci = u.length === 5 ? ' promotes to ' + (PIECE_NAMES[u[4]] || u[4]) : '';
        return u.slice(0, 2) + ' to ' + u.slice(2, 4) + promoUci;
      }
    }
    if (!raw) return '';

    var suffix = '';
    if (raw.slice(-1) === '#') {
      suffix = ', checkmate';
      raw = raw.slice(0, -1);
    } else if (raw.slice(-1) === '+') {
      suffix = ', check';
      raw = raw.slice(0, -1);
    }

    if (/^(?:O-O-O|0-0-0)$/i.test(raw)) {
      return 'Castle queenside' + suffix;
    }
    if (/^(?:O-O|0-0)$/i.test(raw)) {
      return 'Castle kingside' + suffix;
    }

    var promoText = '';
    var promoMatch = /=([QRBN])$/i.exec(raw);
    if (promoMatch) {
      promoText = ' promotes to ' + (PIECE_NAMES[promoMatch[1].toUpperCase()] || promoMatch[1]);
      raw = raw.slice(0, -2);
    }

    if (/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(raw)) {
      var pUci = raw.length === 5 ? ' promotes to ' + (PIECE_NAMES[raw[4]] || raw[4]) : '';
      return raw.slice(0, 2) + ' to ' + raw.slice(2, 4) + pUci + promoText + suffix;
    }

    var m = /^([KQRBN])?([a-h]?[1-8]?)(x)?([a-h][1-8])$/.exec(raw);
    if (!m) {
      return raw + promoText + suffix;
    }
    var parts = [];
    if (m[1]) parts.push(PIECE_NAMES[m[1]] || m[1]);
    if (m[2]) parts.push(m[2]);
    if (m[3]) parts.push('takes');
    parts.push(m[4]);
    return parts.join(' ') + promoText + suffix;
  }

  function speakText(text, opts) {
    var phrase = typeof text === 'string' ? text.trim() : '';
    if (!phrase || !isTtsEnabled()) return;
    if (
      typeof window === 'undefined' ||
      !('speechSynthesis' in window) ||
      typeof SpeechSynthesisUtterance !== 'function'
    ) {
      return;
    }
    var nowMs = Date.now();
    var allowQueue = Boolean(opts && opts.queue);
    if (phrase === lastSpokenText && nowMs - lastSpokenAtMs < TTS_DEDUP_MS) {
      return;
    }
    try {
      var synth = window.speechSynthesis;
      if (!allowQueue || pendingUtterances >= 2) {
        speechEpoch += 1;
        synth.cancel();
        pendingUtterances = 0;
      }
      var myEpoch = speechEpoch;
      var settled = false;
      var utter = new SpeechSynthesisUtterance(phrase);
      utter.lang = 'en-US';
      utter.rate = 1.05;
      pendingUtterances += 1;
      var finish = function () {
        if (settled || myEpoch !== speechEpoch) return;
        settled = true;
        if (pendingUtterances > 0) pendingUtterances -= 1;
      };
      utter.onend = finish;
      utter.onerror = finish;
      lastSpokenText = phrase;
      lastSpokenAtMs = nowMs;
      synth.speak(utter);
    } catch (_err) {
      // Ignore speech synthesis errors when browser audio is unavailable.
    }
  }

  function clearChildren(node) {
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function formatPhaseLabel(phase) {
    return String(phase || 'idle').replace(/_/g, ' ').toUpperCase();
  }

  function parseFenGrid(fen) {
    var grid = [];
    for (var r = 0; r < 8; r++) {
      grid.push([null, null, null, null, null, null, null, null]);
    }
    if (!fen || typeof fen !== 'string') return grid;
    var placement = fen.split(' ')[0] || '';
    var ranks = placement.split('/');
    if (ranks.length !== 8) return grid;
    for (var row = 0; row < 8; row++) {
      var col = 0;
      var line = ranks[row];
      for (var i = 0; i < line.length && col < 8; i++) {
        var ch = line[i];
        if (ch >= '1' && ch <= '8') {
          col += parseInt(ch, 10);
        } else if (Object.prototype.hasOwnProperty.call(PIECE_SHAPES, ch.toLowerCase())) {
          grid[row][col] = ch;
          col += 1;
        }
      }
    }
    return grid;
  }

  function createPieceSvg(piece) {
    var key = piece.toLowerCase();
    var specs = Object.prototype.hasOwnProperty.call(PIECE_SHAPES, key) ? PIECE_SHAPES[key] : null;
    if (!specs) return null;
    var isWhite = piece === piece.toUpperCase();
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 45 45');
    svg.setAttribute('class', 'piece-svg ' + (isWhite ? 'piece-w' : 'piece-b'));
    svg.setAttribute('aria-hidden', 'true');
    for (var i = 0; i < specs.length; i++) {
      var spec = specs[i];
      var el = document.createElementNS(SVG_NS, spec[0]);
      var attrs = spec[1];
      for (var attr in attrs) {
        if (Object.prototype.hasOwnProperty.call(attrs, attr)) {
          el.setAttribute(attr, attrs[attr]);
        }
      }
      el.setAttribute('class', spec[2]);
      svg.appendChild(el);
    }
    return svg;
  }

  function renderBoard() {
    if (hideBoard || !boardEl) return;
    clearChildren(boardEl);
    var grid = parseFenGrid(state.fen);
    var flipped = state.myColor === 'black';
    var fromSq = state.lastMoveUci && state.lastMoveUci.length >= 4 ? state.lastMoveUci.slice(0, 2) : '';
    var toSq = state.lastMoveUci && state.lastMoveUci.length >= 4 ? state.lastMoveUci.slice(2, 4) : '';

    for (var vr = 0; vr < 8; vr++) {
      for (var vc = 0; vc < 8; vc++) {
        var boardRow = flipped ? 7 - vr : vr;
        var boardCol = flipped ? 7 - vc : vc;
        var sqName = FILES[boardCol] + String(8 - boardRow);
        var isLight = (boardRow + boardCol) % 2 === 0;
        var cell = document.createElement('div');
        cell.className = 'sq ' + (isLight ? 'sq-light' : 'sq-dark');
        if (sqName === fromSq || sqName === toSq) {
          cell.classList.add('sq-last');
        }
        cell.setAttribute('data-square', sqName);

        if (vc === 0) {
          var rLabel = document.createElement('span');
          rLabel.className = 'coord coord-rank';
          rLabel.textContent = String(8 - boardRow);
          cell.appendChild(rLabel);
        }
        if (vr === 7) {
          var fLabel = document.createElement('span');
          fLabel.className = 'coord coord-file';
          fLabel.textContent = FILES[boardCol];
          cell.appendChild(fLabel);
        }

        var piece = grid[boardRow][boardCol];
        if (piece) {
          var pEl = createPieceSvg(piece);
          if (pEl) {
            cell.appendChild(pEl);
          }
        }
        boardEl.appendChild(cell);
      }
    }

    if (boardCaptionEl) {
      if (!state.fen) {
        boardCaptionEl.textContent = 'Waiting for live board...';
      } else {
        var sideText = state.myColor ? 'Playing as ' + state.myColor : 'Live board';
        var moveText = 'Ply ' + String(state.moveCount || 0);
        boardCaptionEl.textContent = sideText + ' \\u2022 ' + moveText;
      }
    }
  }

  function renderCountdown() {
    if (!countdownRowEl || !countdownTimerEl || !countdownProgressEl) return;
    var isNewGameVote = state.phase === 'new_game_voting';
    if (countdownLabelEl) {
      if (isNewGameVote) {
        countdownLabelEl.textContent = 'Vote next game: bullet, blitz, or rapid';
      } else {
        var trimmedPrefix = typeof state.votePrefix === 'string' ? state.votePrefix.trim() : '';
        countdownLabelEl.textContent = trimmedPrefix
          ? 'Vote now! Type ' + trimmedPrefix + ' <SAN/UCI>'
          : 'Type a move (e.g. e4, Nf3)';
      }
    }
    if (
      (state.phase !== 'voting' && !isNewGameVote) ||
      !state.voteEndsAtMs ||
      !state.voteDurationSeconds
    ) {
      countdownRowEl.classList.add('is-hidden');
      countdownTimerEl.textContent = '0.0s';
      countdownProgressEl.value = 0;
      return;
    }
    var remainingMs = Math.max(0, state.voteEndsAtMs - Date.now());
    var maxMs = Math.max(1, state.voteDurationSeconds * 1000);
    var clampedMs = Math.min(remainingMs, maxMs);
    countdownRowEl.classList.remove('is-hidden');
    countdownTimerEl.textContent = (clampedMs / 1000).toFixed(1) + 's';
    countdownProgressEl.max = 100;
    countdownProgressEl.value = Math.round((clampedMs / maxMs) * 100);
  }

  function renderAnnouncement() {
    if (!announcementEl) return;
    announcementEl.className = 'announcement';
    if (state.phase === 'new_game_voting') {
      announcementEl.textContent = 'Next game vote: type bullet, blitz, or rapid in chat';
      return;
    }
    if (state.phase === 'game_over') {
      var resultMsg = 'Game Over \\u2014 ' + String(state.status || 'finished');
      if (state.winner) {
        resultMsg += ' (' + state.winner + ' won)';
      }
      announcementEl.classList.add('result');
      announcementEl.textContent = resultMsg;
      return;
    }
    if (state.phase === 'rematch' || state.rematchStatus) {
      announcementEl.classList.add('warn');
      announcementEl.textContent = state.rematchStatus || 'Seeking rematch...';
      return;
    }
    if (state.phase === 'matchmaking') {
      announcementEl.classList.add('warn');
      announcementEl.textContent = 'Finding opponent... voting opens once game is live';
      return;
    }
    if (state.emptyWindow) {
      announcementEl.classList.add('warn');
      announcementEl.textContent = 'No valid votes \\u2014 retrying...';
      return;
    }
    announcementEl.classList.add('is-hidden');
    announcementEl.textContent = '';
  }

  function renderTally() {
    if (!tallyListEl || !tallyEmptyEl || !validVotesEl) return;
    var total = Number(state.validVotes || 0);
    validVotesEl.textContent = String(total) + (total === 1 ? ' vote' : ' votes');
    clearChildren(tallyListEl);
    var isNewGameVote = state.phase === 'new_game_voting';
    var source = isNewGameVote ? state.newGameTally : state.tally;
    var rows = Array.isArray(source) ? source.slice(0, MAX_TALLY) : [];
    if (rows.length === 0) {
      tallyEmptyEl.textContent = isNewGameVote ? 'Vote bullet, blitz, or rapid' : 'No votes yet';
      tallyEmptyEl.classList.remove('is-hidden');
      return;
    }
    tallyEmptyEl.classList.add('is-hidden');
    for (var i = 0; i < rows.length; i++) {
      var entry = rows[i];
      var li = document.createElement('li');
      li.className = 'tally-item';

      var row = document.createElement('div');
      row.className = 'tally-row';

      var san = document.createElement('span');
      san.className = 'tally-san';
      san.textContent = isNewGameVote
        ? String(entry.timeControl || '').toUpperCase()
        : String(entry.san || entry.uci || '');

      var cnt = document.createElement('span');
      cnt.className = 'tally-count';
      var countNum = Number(entry.count || 0);
      cnt.textContent = String(countNum) + (countNum === 1 ? ' vote' : ' votes');

      row.appendChild(san);
      row.appendChild(cnt);

      var bar = document.createElement('progress');
      bar.className = 'tally-bar';
      bar.max = Math.max(1, total);
      bar.value = Math.min(Math.max(0, countNum), Math.max(1, total));

      li.appendChild(row);
      li.appendChild(bar);
      tallyListEl.appendChild(li);
    }
  }

  function renderPopups() {
    if (!popupListEl || !popupEmptyEl) return;
    if (lastMoveEl) {
      lastMoveEl.textContent = state.lastMove
        ? 'Last: ' + String(state.lastMove.san) + ' (' + String(state.lastMove.count) + ')'
        : '';
    }
    clearChildren(popupListEl);
    var items = Array.isArray(state.popups) ? state.popups.slice(0, MAX_POPUPS) : [];
    if (items.length === 0) {
      popupEmptyEl.classList.remove('is-hidden');
      return;
    }
    popupEmptyEl.classList.add('is-hidden');
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      var li = document.createElement('li');
      li.className = 'popup-item';

      var main = document.createElement('span');
      main.className = 'popup-main';

      var userSpan = document.createElement('span');
      userSpan.className = 'popup-user';
      userSpan.textContent = '@' + String(item.username || 'viewer');

      var arrowText = document.createTextNode(' \\u2192 ');

      var moveSpan = document.createElement('span');
      moveSpan.className = 'popup-move';
      moveSpan.textContent = String(item.san || item.uci || '');

      main.appendChild(userSpan);
      main.appendChild(arrowText);
      main.appendChild(moveSpan);

      var plat = document.createElement('span');
      plat.className = 'popup-platform';
      plat.textContent = String(item.platform || 'chat');

      li.appendChild(main);
      li.appendChild(plat);
      popupListEl.appendChild(li);
    }
  }

  function renderAll() {
    if (titleEl) titleEl.textContent = String(state.matchTitle || 'Community Chess');
    if (tcEl) tcEl.textContent = String(state.timeControl || 'blitz');
    if (adapterEl) adapterEl.textContent = String(state.boardAdapter || 'lichess');
    if (phaseEl) {
      phaseEl.textContent = formatPhaseLabel(state.phase);
      phaseEl.className = 'badge badge-phase phase-' + String(state.phase || 'idle');
    }
    if (turnInfoEl) {
      if (state.myColor && state.turn) {
        var whose = state.turn === state.myColor ? 'Chat turn' : 'Opponent turn';
        turnInfoEl.textContent = whose + ' (' + state.myColor + ') \\u2022 Move ' + String(Math.floor((state.moveCount || 0) / 2) + 1);
      } else {
        turnInfoEl.textContent = 'Waiting for match';
      }
    }
    renderCountdown();
    renderAnnouncement();
    renderBoard();
    renderTally();
    renderPopups();
  }

  function applySnapshot(next) {
    if (!next || typeof next !== 'object') return;
    Object.assign(state, next);
    renderAll();
  }

  function safeParse(raw) {
    try {
      return JSON.parse(raw);
    } catch (_err) {
      return null;
    }
  }

  var es = new EventSource('/overlay/events');
  es.addEventListener('snapshot', function (ev) {
    applySnapshot(safeParse(ev.data));
  });
  es.addEventListener('match_state', function (ev) {
    applySnapshot(safeParse(ev.data));
  });
  es.addEventListener('countdown', function (ev) {
    var data = safeParse(ev.data);
    if (!data) return;
    var isEmptyRetry = Boolean(state.emptyWindow);
    state.phase = 'voting';
    state.rematchStatus = null;
    state.voteDurationSeconds = data.durationSeconds;
    state.voteEndsAtMs = data.voteEndsAtMs;
    state.countdownSeconds = data.countdownSeconds;
    if (data.fen) state.fen = data.fen;
    state.popups = [];
    state.tally = [];
    state.validVotes = 0;
    renderAll();
    if (!isEmptyRetry) {
      var afterOpp = Date.now() - lastOpponentMoveSpokenAtMs < 1500;
      speakText('Your turn. Vote for your move.', { queue: afterOpp });
    }
  });
  es.addEventListener('vote_popup', function (ev) {
    var data = safeParse(ev.data);
    if (!data) return;
    state.emptyWindow = null;
    state.popups = [data].concat(state.popups || []).slice(0, MAX_POPUPS);
    renderAnnouncement();
    renderPopups();
  });
  es.addEventListener('tally', function (ev) {
    var data = safeParse(ev.data);
    if (!data) return;
    state.tally = Array.isArray(data.entries) ? data.entries.slice(0, MAX_TALLY) : [];
    state.validVotes = Number(data.validVotes || 0);
    renderTally();
  });
  es.addEventListener('empty_window', function (ev) {
    var data = safeParse(ev.data);
    if (!data) return;
    state.voteEndsAtMs = null;
    state.countdownSeconds = 0;
    state.emptyWindow = { durationSeconds: data.durationSeconds };
    renderCountdown();
    renderAnnouncement();
    var nowMs = Date.now();
    if (nowMs - lastEmptyNudgeAtMs >= EMPTY_NUDGE_COOLDOWN_MS) {
      lastEmptyNudgeAtMs = nowMs;
      speakText('No votes yet. Type a move in chat.');
    }
  });
  es.addEventListener('move_submitted', function (ev) {
    var data = safeParse(ev.data);
    if (!data) return;
    if (data.snapshot) {
      applySnapshot(data.snapshot);
    } else if (data.move) {
      state.lastMove = data.move;
      renderAll();
    }
    if (data.move) {
      var spoken = formatSanForSpeech(data.move.san, data.move.uci);
      if (spoken) speakText('Chat plays ' + spoken + '.');
    }
  });
  es.addEventListener('opponent_move', function (ev) {
    var data = safeParse(ev.data);
    if (!data) return;
    if (data.snapshot) {
      applySnapshot(data.snapshot);
    } else if (data.move) {
      state.lastOpponentMove = data.move;
      renderAll();
    }
    if (data.move) {
      var spoken = formatSanForSpeech(data.move.san, data.move.uci);
      if (spoken) {
        lastOpponentMoveSpokenAtMs = Date.now();
        speakText('Opponent plays ' + spoken + '.');
      }
    }
  });
  es.addEventListener('game_over', function (ev) {
    var data = safeParse(ev.data);
    if (!data) return;
    if (data.snapshot) {
      applySnapshot(data.snapshot);
    } else {
      state.phase = 'game_over';
      state.status = data.status || 'finished';
      state.winner = data.winner || null;
      renderAll();
    }
    var statusText = String(data.status || state.status || 'finished');
    var winnerText = data.winner || state.winner;
    var phrase = 'Game over.';
    if (winnerText) {
      phrase +=
        ' ' +
        String(winnerText).charAt(0).toUpperCase() +
        String(winnerText).slice(1) +
        ' won by ' +
        statusText +
        '.';
    } else if (statusText) {
      phrase += ' ' + statusText + '.';
    }
    lastGameOverSpokenAtMs = Date.now();
    speakText(phrase);
  });
  es.addEventListener('new_game_vote_window_start', function (ev) {
    var data = safeParse(ev.data);
    if (!data) return;
    state.phase = 'new_game_voting';
    state.rematchStatus = null;
    state.emptyWindow = null;
    state.voteDurationSeconds = data.durationSeconds;
    state.voteEndsAtMs = data.voteEndsAtMs;
    state.countdownSeconds = data.countdownSeconds;
    state.popups = [];
    state.tally = [];
    state.newGameTally = [];
    state.validVotes = 0;
    renderAll();
    var afterOver = Date.now() - lastGameOverSpokenAtMs < 2000;
    speakText('Vote bullet, blitz, or rapid for the next game.', { queue: afterOver });
  });
  es.addEventListener('new_game_vote_popup', function (ev) {
    var data = safeParse(ev.data);
    if (!data) return;
    state.emptyWindow = null;
    state.popups = [data].concat(state.popups || []).slice(0, MAX_POPUPS);
    renderPopups();
  });
  es.addEventListener('new_game_tally', function (ev) {
    var data = safeParse(ev.data);
    if (!data) return;
    state.newGameTally = Array.isArray(data.entries) ? data.entries.slice(0, MAX_TALLY) : [];
    state.validVotes = Number(data.validVotes || 0);
    renderTally();
  });
  es.addEventListener('new_game_selected', function (ev) {
    var data = safeParse(ev.data);
    if (!data) return;
    if (data.snapshot) {
      applySnapshot(data.snapshot);
    } else if (data.timeControl) {
      state.timeControl = data.timeControl;
      state.rematchStatus = 'Starting ' + String(data.timeControl) + ' game...';
      renderAll();
    }
  });

  setInterval(renderCountdown, 250);
  renderAll();
})();
`;

const BASE_SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      ...BASE_SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

function isOriginAllowed(originHeader: string, reqUrl: string, allowedHosts?: Set<string>): boolean {
  const normalized = originHeader.trim().toLowerCase();
  if (!normalized) return false;
  if (allowedHosts) {
    for (const host of allowedHosts) {
      if (normalized === `http://${host}`) {
        return true;
      }
    }
    return false;
  }
  try {
    return normalized === new URL(reqUrl).origin.toLowerCase();
  } catch {
    return false;
  }
}

export function createOverlayHandler(opts: {
  hub: OverlayHub;
  allowedHosts?: Set<string>;
}): (req: Request) => Promise<Response> {
  const { hub, allowedHosts } = opts;

  return async (req: Request): Promise<Response> => {
    if (allowedHosts) {
      const hostHeader = req.headers.get('host')?.trim().toLowerCase() ?? '';
      if (!hostHeader || !allowedHosts.has(hostHeader)) {
        return jsonResponse(403, { error: 'forbidden' });
      }
    }

    const secFetchSite = req.headers.get('sec-fetch-site')?.trim().toLowerCase();
    if (secFetchSite === 'cross-site') {
      return jsonResponse(403, { error: 'forbidden' });
    }

    const originHeader = req.headers.get('origin');
    if (originHeader !== null && !isOriginAllowed(originHeader, req.url, allowedHosts)) {
      return jsonResponse(403, { error: 'forbidden' });
    }

    let pathname: string;
    try {
      pathname = new URL(req.url).pathname;
    } catch {
      return jsonResponse(400, { error: 'Invalid request URL' });
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return jsonResponse(405, { error: 'method not allowed' }, { allow: 'GET, HEAD' });
    }

    const isHead = req.method === 'HEAD';

    switch (pathname) {
      case '/overlay':
        return new Response(isHead ? null : OVERLAY_HTML, {
          status: 200,
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'content-security-policy': OVERLAY_CSP,
            ...BASE_SECURITY_HEADERS,
          },
        });
      case '/overlay.css':
        return new Response(isHead ? null : OVERLAY_CSS, {
          status: 200,
          headers: {
            'content-type': 'text/css; charset=utf-8',
            ...BASE_SECURITY_HEADERS,
          },
        });
      case '/overlay.js':
        return new Response(isHead ? null : OVERLAY_JS, {
          status: 200,
          headers: {
            'content-type': 'application/javascript; charset=utf-8',
            ...BASE_SECURITY_HEADERS,
          },
        });
      case '/overlay/events': {
        if (isHead) {
          return new Response(null, {
            status: 200,
            headers: {
              'content-type': 'text/event-stream; charset=utf-8',
              ...BASE_SECURITY_HEADERS,
            },
          });
        }
        const stream = hub.subscribe(req.signal);
        if (!stream) {
          return jsonResponse(503, { error: 'Too many overlay clients' });
        }
        return new Response(stream, {
          status: 200,
          headers: {
            'content-type': 'text/event-stream; charset=utf-8',
            ...BASE_SECURITY_HEADERS,
          },
        });
      }
      case '/healthz':
        return new Response(isHead ? null : JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            ...BASE_SECURITY_HEADERS,
          },
        });
      default:
        return jsonResponse(404, { error: 'not found' });
    }
  };
}

export interface OverlayServerHandle {
  url: string;
  port: number;
  stop: () => Promise<void>;
}

export function startOverlayServer(opts: {
  host: string;
  port: number;
  hub: OverlayHub;
}): OverlayServerHandle {
  const host = validateControlHost(opts.host);
  const allowedHosts = new Set<string>();
  const handler = createOverlayHandler({
    hub: opts.hub,
    allowedHosts,
  });
  const server = Bun.serve({
    hostname: host,
    port: opts.port,
    idleTimeout: 0,
    fetch: handler,
  });
  const actualPort = server.port ?? opts.port;
  allowedHosts.add(`127.0.0.1:${actualPort}`);
  allowedHosts.add(`localhost:${actualPort}`);
  allowedHosts.add(`[::1]:${actualPort}`);
  return {
    url: server.url.toString().replace(/\/+$/, ''),
    port: actualPort,
    stop: async () => {
      opts.hub.closeAll();
      await server.stop(true);
    },
  };
}
