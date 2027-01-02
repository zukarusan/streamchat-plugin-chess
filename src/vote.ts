import { Chess } from 'chess.js';
import type { TimeControl } from './adapters/types.ts';
import type { ChatMessage } from './gateway.ts';

export interface WinningMove {
  uci: string;
  san: string;
  count: number;
}

export interface TallyResult {
  winner: WinningMove | null;
  counts: Record<string, number>;
  validVotes: number;
}

export function parseMoveCommand(text: string, prefix = ''): string | null {
  const start = text.trimStart();
  if (prefix.length > 0) {
    if (start.length < prefix.length) return null;
    if (start.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) return null;
    const token = start.slice(prefix.length).trim();
    if (!token || /\s/.test(token)) return null;
    return token;
  }
  const trimmed = start.trim();
  if (!trimmed) return null;
  const optionalMove = /^!move(?:\s+(.*))?$/i.exec(trimmed);
  if (optionalMove) {
    const token = optionalMove[1]?.trim() ?? '';
    if (!token || /\s/.test(token)) return null;
    return token;
  }
  if (/\s/.test(trimmed)) return null;
  return trimmed;
}

const UCI_RE = /^[a-h][1-8][a-h][1-8][qrbn]?$/i;

interface VoterEntry {
  timestampMs: number;
  order: number;
  uci: string;
  san: string;
}

function parseTimestampMs(raw: string): number {
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? 0 : ms;
}

export interface DetailedTallyResult extends TallyResult {
  entries: WinningMove[];
}

export class VoteTracker {
  private readonly prefix: string;
  private readonly bySan = new Map<string, { uci: string; san: string }>();
  private readonly bySanLower = new Map<string, { uci: string; san: string } | null>();
  private readonly byUci = new Map<string, { uci: string; san: string }>();
  private readonly latestByVoter = new Map<string, VoterEntry>();
  private nextOrder = 0;

  constructor(fen: string, prefix = '') {
    this.prefix = prefix;
    const chess = new Chess(fen);
    const legal = chess.moves({ verbose: true });

    const registerLower = (key: string, entry: { uci: string; san: string }) => {
      if (!this.bySanLower.has(key)) {
        this.bySanLower.set(key, entry);
        return;
      }
      const existing = this.bySanLower.get(key);
      if (existing && existing.uci !== entry.uci) {
        this.bySanLower.set(key, null);
      }
    };

    for (const m of legal) {
      const uci = `${m.from}${m.to}${m.promotion ?? ''}`;
      const entry = { uci, san: m.san };
      this.bySan.set(m.san, entry);
      const bare = m.san.replace(/[+#]$/, '');
      if (!this.bySan.has(bare)) this.bySan.set(bare, entry);
      registerLower(m.san.toLowerCase(), entry);
      registerLower(bare.toLowerCase(), entry);
      this.byUci.set(uci, entry);
    }
  }

  add(msg: ChatMessage): { uci: string; san: string } | null {
    const order = this.nextOrder++;
    const token = parseMoveCommand(msg.text, this.prefix);
    if (!token) return null;

    const resolved =
      this.bySan.get(token) ??
      this.bySanLower.get(token.toLowerCase()) ??
      (UCI_RE.test(token) ? this.byUci.get(token.toLowerCase()) : undefined);
    if (!resolved) return null;

    const userKey = msg.user_id?.trim() || msg.username.trim().toLowerCase();
    if (!userKey) return null;
    const voterKey = `${msg.platform.toLowerCase()}\0${userKey}`;
    const timestampMs = parseTimestampMs(msg.timestamp);

    const prev = this.latestByVoter.get(voterKey);
    if (
      !prev ||
      timestampMs > prev.timestampMs ||
      (timestampMs === prev.timestampMs && order > prev.order)
    ) {
      this.latestByVoter.set(voterKey, {
        timestampMs,
        order,
        uci: resolved.uci,
        san: resolved.san,
      });
    }
    return resolved;
  }

  tally(): DetailedTallyResult {
    const votes = Array.from(this.latestByVoter.values()).sort(
      (a, b) => a.timestampMs - b.timestampMs || a.order - b.order,
    );

    const counts: Record<string, number> = {};
    const meta = new Map<
      string,
      { uci: string; san: string; count: number; firstTs: number; firstOrder: number }
    >();

    for (const v of votes) {
      counts[v.uci] = (counts[v.uci] ?? 0) + 1;
      const existing = meta.get(v.uci);
      if (existing) {
        existing.count += 1;
      } else {
        meta.set(v.uci, {
          uci: v.uci,
          san: v.san,
          count: 1,
          firstTs: v.timestampMs,
          firstOrder: v.order,
        });
      }
    }

    const ranked = Array.from(meta.values()).sort(
      (a, b) => b.count - a.count || a.firstTs - b.firstTs || a.firstOrder - b.firstOrder,
    );
    const entries: WinningMove[] = ranked.map((c) => ({
      uci: c.uci,
      san: c.san,
      count: c.count,
    }));

    return {
      winner: entries[0] ?? null,
      counts,
      validVotes: votes.length,
      entries,
    };
  }
}

/**
 * Parses, validates, deduplicates (latest-wins per platform + user_id|lowercase username),
 * and tallies chat votes against the given FEN.
 * Ties break by the earliest surviving vote (timestamp, then arrival order).
 */
export function tallyVotes(messages: ChatMessage[], fen: string, prefix = ''): TallyResult {
  const tracker = new VoteTracker(fen, prefix);
  for (const msg of messages) {
    if (msg) tracker.add(msg);
  }
  const { winner, counts, validVotes } = tracker.tally();
  return { winner, counts, validVotes };
}

const TIME_CONTROL_SET = new Set<TimeControl>(['bullet', 'blitz', 'rapid']);

export interface TimeControlTallyEntry {
  timeControl: TimeControl;
  count: number;
}

export interface TimeControlTallyResult {
  winner: TimeControlTallyEntry | null;
  counts: Record<string, number>;
  validVotes: number;
  entries: TimeControlTallyEntry[];
}

export function parseTimeControlCommand(text: string): TimeControl | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const prefixed = /^!game(?:\s+(.*))?$/i.exec(trimmed);
  const token = (prefixed ? (prefixed[1] ?? '').trim() : trimmed).toLowerCase();
  if (!token || /\s/.test(token)) return null;
  return TIME_CONTROL_SET.has(token as TimeControl) ? (token as TimeControl) : null;
}

interface TimeControlVoterEntry {
  timestampMs: number;
  order: number;
  timeControl: TimeControl;
}

export class TimeControlVoteTracker {
  private readonly latestByVoter = new Map<string, TimeControlVoterEntry>();
  private nextOrder = 0;

  add(msg: ChatMessage): TimeControl | null {
    const order = this.nextOrder++;
    const tc = parseTimeControlCommand(msg.text);
    if (!tc) return null;

    const userKey = msg.user_id?.trim() || msg.username.trim().toLowerCase();
    if (!userKey) return null;
    const voterKey = `${msg.platform.toLowerCase()}\0${userKey}`;
    const timestampMs = parseTimestampMs(msg.timestamp);

    const prev = this.latestByVoter.get(voterKey);
    if (
      !prev ||
      timestampMs > prev.timestampMs ||
      (timestampMs === prev.timestampMs && order > prev.order)
    ) {
      this.latestByVoter.set(voterKey, {
        timestampMs,
        order,
        timeControl: tc,
      });
    }
    return tc;
  }

  tally(): TimeControlTallyResult {
    const votes = Array.from(this.latestByVoter.values()).sort(
      (a, b) => a.timestampMs - b.timestampMs || a.order - b.order,
    );

    const counts: Record<string, number> = {};
    const meta = new Map<
      TimeControl,
      { timeControl: TimeControl; count: number; firstTs: number; firstOrder: number }
    >();

    for (const v of votes) {
      counts[v.timeControl] = (counts[v.timeControl] ?? 0) + 1;
      const existing = meta.get(v.timeControl);
      if (existing) {
        existing.count += 1;
      } else {
        meta.set(v.timeControl, {
          timeControl: v.timeControl,
          count: 1,
          firstTs: v.timestampMs,
          firstOrder: v.order,
        });
      }
    }

    const ranked = Array.from(meta.values()).sort(
      (a, b) => b.count - a.count || a.firstTs - b.firstTs || a.firstOrder - b.firstOrder,
    );
    const entries: TimeControlTallyEntry[] = ranked.map((c) => ({
      timeControl: c.timeControl,
      count: c.count,
    }));

    return {
      winner: entries[0] ?? null,
      counts,
      validVotes: votes.length,
      entries,
    };
  }
}
