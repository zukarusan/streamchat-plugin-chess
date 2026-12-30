import { Chess } from 'chess.js';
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

export function parseMoveCommand(text: string, prefix = '!move '): string | null {
  const start = text.trimStart();
  if (prefix.length > 0) {
    if (start.length < prefix.length) return null;
    if (start.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) return null;
    const token = start.slice(prefix.length).trim();
    if (!token || /\s/.test(token)) return null;
    return token;
  }
  const token = start.trim();
  if (!token || /\s/.test(token)) return null;
  return token;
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

/**
 * Parses, validates, deduplicates (latest-wins per platform + user_id|lowercase username),
 * and tallies chat votes against the given FEN.
 * Ties break by the earliest surviving vote (timestamp, then arrival order).
 */
export function tallyVotes(messages: ChatMessage[], fen: string, prefix = '!move '): TallyResult {
  const chess = new Chess(fen);
  const legal = chess.moves({ verbose: true });
  const bySan = new Map<string, { uci: string; san: string }>();
  const bySanLower = new Map<string, { uci: string; san: string } | null>();
  const byUci = new Map<string, { uci: string; san: string }>();

  const registerLower = (key: string, entry: { uci: string; san: string }) => {
    if (!bySanLower.has(key)) {
      bySanLower.set(key, entry);
      return;
    }
    const existing = bySanLower.get(key);
    if (existing && existing.uci !== entry.uci) {
      bySanLower.set(key, null);
    }
  };

  for (const m of legal) {
    const uci = `${m.from}${m.to}${m.promotion ?? ''}`;
    const entry = { uci, san: m.san };
    bySan.set(m.san, entry);
    const bare = m.san.replace(/[+#]$/, '');
    if (!bySan.has(bare)) bySan.set(bare, entry);
    registerLower(m.san.toLowerCase(), entry);
    registerLower(bare.toLowerCase(), entry);
    byUci.set(uci, entry);
  }

  const latestByVoter = new Map<string, VoterEntry>();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg) continue;
    const token = parseMoveCommand(msg.text, prefix);
    if (!token) continue;

    const resolved =
      bySan.get(token) ??
      bySanLower.get(token.toLowerCase()) ??
      (UCI_RE.test(token) ? byUci.get(token.toLowerCase()) : undefined);
    if (!resolved) continue;

    const userKey = msg.user_id?.trim() || msg.username.trim().toLowerCase();
    if (!userKey) continue;
    const voterKey = `${msg.platform.toLowerCase()}\0${userKey}`;
    const timestampMs = parseTimestampMs(msg.timestamp);

    const prev = latestByVoter.get(voterKey);
    if (!prev || timestampMs > prev.timestampMs || (timestampMs === prev.timestampMs && i > prev.order)) {
      latestByVoter.set(voterKey, {
        timestampMs,
        order: i,
        uci: resolved.uci,
        san: resolved.san,
      });
    }
  }

  const votes = Array.from(latestByVoter.values()).sort(
    (a, b) => a.timestampMs - b.timestampMs || a.order - b.order,
  );

  const counts: Record<string, number> = {};
  const meta = new Map<string, { uci: string; san: string; count: number; firstTs: number; firstOrder: number }>();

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

  let best: { uci: string; san: string; count: number; firstTs: number; firstOrder: number } | null = null;
  for (const cand of meta.values()) {
    if (
      !best ||
      cand.count > best.count ||
      (cand.count === best.count &&
        (cand.firstTs < best.firstTs || (cand.firstTs === best.firstTs && cand.firstOrder < best.firstOrder)))
    ) {
      best = cand;
    }
  }

  return {
    winner: best ? { uci: best.uci, san: best.san, count: best.count } : null,
    counts,
    validVotes: votes.length,
  };
}
