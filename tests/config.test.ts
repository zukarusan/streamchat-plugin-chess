import { describe, expect, test } from 'bun:test';
import { loadConfig } from '../src/config.ts';

describe('loadConfig', () => {
  test('returns safe defaults', () => {
    const cfg = loadConfig({});
    expect(cfg.gatewayHttpUrl).toBe('http://127.0.0.1:18080');
    expect(cfg.voteMinSeconds).toBe(3);
    expect(cfg.voteMaxSeconds).toBe(10);
    expect(cfg.votePrefix).toBe('!move ');
    expect(cfg.timeControl).toBe('blitz');
    expect(cfg.boardAdapter).toBe('lichess');
    expect(cfg.rematch).toBe(false);
    expect(cfg.chesscomAckTosRisk).toBe(false);
    expect(cfg.chesscomUserDataDir).toBe('.chesscom-profile');
    expect(cfg.chesscomBaseUrl).toBe('https://www.chess.com');
  });

  test('fails fast on invalid bounds, urls, or enums', () => {
    expect(() => loadConfig({ VOTE_MIN_SECONDS: '12', VOTE_MAX_SECONDS: '5' })).toThrow();
    expect(() => loadConfig({ VOTE_MIN_SECONDS: '0' })).toThrow();
    expect(() => loadConfig({ GATEWAY_HTTP_URL: 'ftp://bad' })).toThrow();
    expect(() => loadConfig({ MATCH_TIME_CONTROL: 'classical' })).toThrow();
    expect(() => loadConfig({ BOARD_ADAPTER: 'playwright' })).toThrow();
  });
});
