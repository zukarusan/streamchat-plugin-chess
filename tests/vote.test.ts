import { describe, expect, test } from 'bun:test';
import type { ChatMessage } from '../src/gateway.ts';
import { parseMoveCommand, tallyVotes } from '../src/vote.ts';

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

function msg(overrides: Partial<ChatMessage> & { text: string }): ChatMessage {
  return {
    id: overrides.id ?? 'm1',
    platform: overrides.platform ?? 'twitch',
    channel: overrides.channel ?? 'chan',
    user_id: overrides.user_id,
    username: overrides.username ?? 'alice',
    text: overrides.text,
    event: overrides.event ?? 'chat',
    timestamp: overrides.timestamp ?? '2026-12-30T00:00:01Z',
  };
}

describe('parseMoveCommand', () => {
  test('matches case-insensitive prefix and trims move token', () => {
    expect(parseMoveCommand('!move e4')).toBe('e4');
    expect(parseMoveCommand('!MOVE Nf3')).toBe('Nf3');
    expect(parseMoveCommand('  !MoVe   e2e4  ')).toBe('e2e4');
  });

  test('ignores non-commands and malformed move lines', () => {
    expect(parseMoveCommand('e4')).toBeNull();
    expect(parseMoveCommand('!movee4')).toBeNull();
    expect(parseMoveCommand('!move   ')).toBeNull();
    expect(parseMoveCommand('!move e4 please')).toBeNull();
    expect(parseMoveCommand('hello world')).toBeNull();
  });
});

describe('tallyVotes', () => {
  test('accepts SAN and UCI legal moves and ignores illegal or non-command chat', () => {
    const res = tallyVotes(
      [
        msg({ username: 'u1', text: 'nice stream!' }),
        msg({ username: 'u2', text: '!move e4' }),
        msg({ username: 'u3', text: '!move e2e4' }),
        msg({ username: 'u4', text: '!MOVE Nf3' }),
        msg({ username: 'u5', text: '!move e5' }), // wrong side to move (black pawn)
        msg({ username: 'u6', text: '!move Ke2' }), // illegal from startpos
      ],
      START_FEN,
    );

    expect(res.validVotes).toBe(3);
    expect(res.counts).toEqual({ e2e4: 2, g1f3: 1 });
    expect(res.winner).toEqual({ uci: 'e2e4', san: 'e4', count: 2 });
  });

  test('supports promotion UCI and check move without trailing +', () => {
    const fen = 'k7/4P3/8/8/8/8/8/4K3 w - - 0 1';
    const res = tallyVotes(
      [
        msg({ username: 'u1', text: '!move e8=Q' }),
        msg({ username: 'u2', text: '!move e7e8q' }),
      ],
      fen,
    );
    expect(res.validVotes).toBe(2);
    expect(res.winner).toEqual({ uci: 'e7e8q', san: 'e8=Q+', count: 2 });
  });

  test('deduplicates latest-wins per (platform, user_id || username.toLowerCase())', () => {
    const res = tallyVotes(
      [
        msg({ platform: 'twitch', user_id: '123', username: 'Alice', text: '!move e4', timestamp: '2026-12-30T00:00:01Z' }),
        msg({ platform: 'twitch', user_id: '123', username: 'AliceRenamed', text: '!move d4', timestamp: '2026-12-30T00:00:03Z' }),
        msg({ platform: 'twitch', user_id: '123', username: 'AliceRenamed', text: '!move illegal', timestamp: '2026-12-30T00:00:04Z' }),
        msg({ platform: 'youtube', user_id: '123', username: 'alice', text: '!move e4', timestamp: '2026-12-30T00:00:02Z' }),
        msg({ platform: 'kick', username: 'Bob', text: '!move c4', timestamp: '2026-12-30T00:00:01Z' }),
        msg({ platform: 'kick', username: 'bob', text: '!move d4', timestamp: '2026-12-30T00:00:02Z' }),
      ],
      START_FEN,
    );

    expect(res.validVotes).toBe(3);
    expect(res.counts).toEqual({ d2d4: 2, e2e4: 1 });
    expect(res.winner).toEqual({ uci: 'd2d4', san: 'd4', count: 2 });
  });

  test('breaks ties by earliest winning vote timestamp then arrival order', () => {
    const byTimestamp = tallyVotes(
      [
        msg({ username: 'bob', text: '!move d4', timestamp: '2026-12-30T00:00:02Z' }),
        msg({ username: 'alice', text: '!move e4', timestamp: '2026-12-30T00:00:01Z' }),
      ],
      START_FEN,
    );
    expect(byTimestamp.winner).toEqual({ uci: 'e2e4', san: 'e4', count: 1 });

    const byOrder = tallyVotes(
      [
        msg({ username: 'first', text: '!move c4', timestamp: '2026-12-30T00:00:01Z' }),
        msg({ username: 'second', text: '!move d4', timestamp: '2026-12-30T00:00:01Z' }),
      ],
      START_FEN,
    );
    expect(byOrder.winner).toEqual({ uci: 'c2c4', san: 'c4', count: 1 });
  });

  test('returns null winner when no valid votes exist', () => {
    const res = tallyVotes([msg({ username: 'a', text: 'gg' })], START_FEN);
    expect(res).toEqual({ winner: null, counts: {}, validVotes: 0 });
  });

  test('accepts unambiguous case-insensitive SAN (pieces, castling, check-stripped)', () => {
    const fen = '4k3/8/8/8/8/8/PPP2PPP/RNBQK2R w KQ - 0 1';
    const res = tallyVotes(
      [
        msg({ username: 'u1', text: '!move nc3' }),
        msg({ username: 'u2', text: '!move qd4' }),
        msg({ username: 'u3', text: '!move o-o' }),
        msg({ username: 'u4', text: '!move O-O' }),
        msg({ username: 'u5', text: '!move qh5+' }),
        msg({ username: 'u6', text: '!move qh5' }),
      ],
      fen,
    );

    expect(res.validVotes).toBe(6);
    expect(res.counts).toEqual({ b1c3: 1, d1d4: 1, e1g1: 2, d1h5: 2 });
    expect(res.winner).toEqual({ uci: 'e1g1', san: 'O-O', count: 2 });
  });

  test('preserves exact-case SAN precedence when pawn bxc3 and bishop Bxc3 are both legal', () => {
    const fen = '4k3/8/8/B7/8/2n5/1P6/4K3 w - - 0 1';
    const res = tallyVotes(
      [
        msg({ username: 'u1', text: '!move bxc3' }),
        msg({ username: 'u2', text: '!move Bxc3' }),
        msg({ username: 'u3', text: '!move Bxc3' }),
      ],
      fen,
    );

    expect(res.validVotes).toBe(3);
    expect(res.counts).toEqual({ b2c3: 1, a5c3: 2 });
    expect(res.winner).toEqual({ uci: 'a5c3', san: 'Bxc3', count: 2 });
  });

  test('rejects ambiguous mixed-case SAN collisions instead of guessing', () => {
    const fen = '4k3/8/8/B7/8/2n5/1P6/4K3 w - - 0 1';
    const res = tallyVotes(
      [
        msg({ username: 'u1', text: '!move BXC3' }),
        msg({ username: 'u2', text: '!move bXc3' }),
      ],
      fen,
    );

    expect(res).toEqual({ winner: null, counts: {}, validVotes: 0 });
  });
});
