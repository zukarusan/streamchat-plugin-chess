import { describe, expect, test } from 'bun:test';
import { defaultVoteWindowBounds, loadConfig } from '../src/config.ts';

describe('loadConfig', () => {
  test('returns safe defaults', () => {
    const cfg = loadConfig({});
    expect(cfg.gatewayHttpUrl).toBe('http://127.0.0.1:18080');
    expect(cfg.voteMinSeconds).toBe(3);
    expect(cfg.voteMaxSeconds).toBe(10);
    expect(cfg.voteMinSecondsExplicit).toBe(false);
    expect(cfg.voteMaxSecondsExplicit).toBe(false);
    expect(cfg.votePrefix).toBe('');
    expect(loadConfig({ VOTE_PREFIX: '!move ' }).votePrefix).toBe('!move ');
    expect(cfg.timeControl).toBe('blitz');
    expect(cfg.boardAdapter).toBe('lichess');
    expect(cfg.rematch).toBe(false);
    expect(cfg.newGameVote).toBe(false);
    expect(cfg.chesscomAckTosRisk).toBe(false);
    expect(cfg.chesscomUserDataDir).toBe('.chesscom-profile');
    expect(cfg.chesscomBaseUrl).toBe('https://www.chess.com');
    expect(cfg.chesscomBrowserExecutable).toBe('');
    expect(cfg.chesscomBrowserChannel).toBe('');
    expect(cfg.chesscomAutoInstallBrowser).toBe(false);
    expect(cfg.chesscomManualStart).toBe(false);
    expect(cfg.overlayHost).toBe('127.0.0.1');
    expect(cfg.overlayPort).toBeNull();
    expect(cfg.overlayMatchTitle).toBe('Community Chess');
    expect(cfg.overlayTtsEnabled).toBe(true);
  });

  test('parses chesscom browser configuration and rejects mutually exclusive options', () => {
    const withExec = loadConfig({
      CHESSCOM_BROWSER_EXECUTABLE: '  C:\\Program Files\\Google\\Chrome\\chrome.exe  ',
      CHESSCOM_AUTO_INSTALL_BROWSER: 'TRUE',
    });
    expect(withExec.chesscomBrowserExecutable).toBe(
      'C:\\Program Files\\Google\\Chrome\\chrome.exe',
    );
    expect(withExec.chesscomBrowserChannel).toBe('');
    expect(withExec.chesscomAutoInstallBrowser).toBe(true);

    const withChannel = loadConfig({
      CHESSCOM_BROWSER_CHANNEL: ' msedge ',
      CHESSCOM_AUTO_INSTALL_BROWSER: '1',
    });
    expect(withChannel.chesscomBrowserExecutable).toBe('');
    expect(withChannel.chesscomBrowserChannel).toBe('msedge');
    expect(withChannel.chesscomAutoInstallBrowser).toBe(true);

    expect(loadConfig({ CHESSCOM_MANUAL_START: 'true' }).chesscomManualStart).toBe(true);
    expect(loadConfig({ CHESSCOM_MANUAL_START: '1' }).chesscomManualStart).toBe(true);
    expect(loadConfig({ CHESSCOM_MANUAL_START: 'false' }).chesscomManualStart).toBe(false);

    expect(() =>
      loadConfig({
        CHESSCOM_BROWSER_EXECUTABLE: '/usr/bin/chromium',
        CHESSCOM_BROWSER_CHANNEL: 'chrome',
      }),
    ).toThrow('Cannot set both CHESSCOM_BROWSER_EXECUTABLE and CHESSCOM_BROWSER_CHANNEL');
  });

  test('fails fast on invalid bounds, urls, or enums', () => {
    expect(() => loadConfig({ VOTE_MIN_SECONDS: '12', VOTE_MAX_SECONDS: '5' })).toThrow();
    expect(() => loadConfig({ VOTE_MIN_SECONDS: '0' })).toThrow();
    expect(() => loadConfig({ GATEWAY_HTTP_URL: 'ftp://bad' })).toThrow();
    expect(() => loadConfig({ MATCH_TIME_CONTROL: 'classical' })).toThrow();
    expect(() => loadConfig({ BOARD_ADAPTER: 'playwright' })).toThrow();
  });

  test('defaults vote window bounds by MATCH_TIME_CONTROL and respects explicit overrides', () => {
    expect(defaultVoteWindowBounds('bullet')).toEqual({ min: 3, max: 10 });
    expect(defaultVoteWindowBounds('blitz')).toEqual({ min: 3, max: 10 });
    expect(defaultVoteWindowBounds('rapid')).toEqual({ min: 10, max: 60 });

    const bulletCfg = loadConfig({ MATCH_TIME_CONTROL: 'bullet' });
    expect(bulletCfg.voteMinSeconds).toBe(3);
    expect(bulletCfg.voteMaxSeconds).toBe(10);
    expect(bulletCfg.voteMinSecondsExplicit).toBe(false);
    expect(bulletCfg.voteMaxSecondsExplicit).toBe(false);

    const rapidCfg = loadConfig({ MATCH_TIME_CONTROL: 'rapid', VOTE_MIN_SECONDS: '  ', VOTE_MAX_SECONDS: '' });
    expect(rapidCfg.voteMinSeconds).toBe(10);
    expect(rapidCfg.voteMaxSeconds).toBe(60);
    expect(rapidCfg.voteMinSecondsExplicit).toBe(false);
    expect(rapidCfg.voteMaxSecondsExplicit).toBe(false);

    const rapidMinPinned = loadConfig({ MATCH_TIME_CONTROL: 'rapid', VOTE_MIN_SECONDS: '15' });
    expect(rapidMinPinned.voteMinSeconds).toBe(15);
    expect(rapidMinPinned.voteMaxSeconds).toBe(60);
    expect(rapidMinPinned.voteMinSecondsExplicit).toBe(true);
    expect(rapidMinPinned.voteMaxSecondsExplicit).toBe(false);

    const rapidMaxPinned = loadConfig({ MATCH_TIME_CONTROL: 'rapid', VOTE_MAX_SECONDS: '45' });
    expect(rapidMaxPinned.voteMinSeconds).toBe(10);
    expect(rapidMaxPinned.voteMaxSeconds).toBe(45);
    expect(rapidMaxPinned.voteMinSecondsExplicit).toBe(false);
    expect(rapidMaxPinned.voteMaxSecondsExplicit).toBe(true);

    const rapidBothPinned = loadConfig({
      MATCH_TIME_CONTROL: 'rapid',
      VOTE_MIN_SECONDS: '5',
      VOTE_MAX_SECONDS: '20',
    });
    expect(rapidBothPinned.voteMinSeconds).toBe(5);
    expect(rapidBothPinned.voteMaxSeconds).toBe(20);
    expect(rapidBothPinned.voteMinSecondsExplicit).toBe(true);
    expect(rapidBothPinned.voteMaxSecondsExplicit).toBe(true);

    expect(() => loadConfig({ MATCH_TIME_CONTROL: 'rapid', VOTE_MIN_SECONDS: '61' })).toThrow(
      /Invalid vote window bounds/,
    );
    expect(() => loadConfig({ MATCH_TIME_CONTROL: 'rapid', VOTE_MAX_SECONDS: '9' })).toThrow(
      /Invalid vote window bounds/,
    );
    expect(() =>
      loadConfig({ MATCH_TIME_CONTROL: 'rapid', VOTE_MIN_SECONDS: '30', VOTE_MAX_SECONDS: '20' }),
    ).toThrow(/Invalid vote window bounds/);
  });

  test('parses overlay host, port, and title, and rejects non-loopback or port collisions', () => {
    const cfg = loadConfig({
      PLUGIN_OVERLAY_HOST: ' localhost ',
      PLUGIN_OVERLAY_PORT: '18082',
      OVERLAY_MATCH_TITLE: '  Friday Night Chess  ',
    });
    expect(cfg.overlayHost).toBe('localhost');
    expect(cfg.overlayPort).toBe(18082);
    expect(cfg.overlayMatchTitle).toBe('Friday Night Chess');

    const longTitle = loadConfig({ OVERLAY_MATCH_TITLE: 'A'.repeat(150) });
    expect(longTitle.overlayMatchTitle.length).toBeLessThanOrEqual(80);

    const blankTitle = loadConfig({ OVERLAY_MATCH_TITLE: '   ' });
    expect(blankTitle.overlayMatchTitle).toBe('Community Chess');

    expect(() => loadConfig({ PLUGIN_OVERLAY_HOST: '0.0.0.0' })).toThrow();
    expect(() => loadConfig({ PLUGIN_OVERLAY_PORT: '0' })).toThrow();
    expect(() => loadConfig({ PLUGIN_OVERLAY_PORT: '70000' })).toThrow();
    expect(() => loadConfig({ PLUGIN_OVERLAY_PORT: 'abc' })).toThrow();
    expect(() =>
      loadConfig({
        PLUGIN_CONTROL_PORT: '18082',
        PLUGIN_OVERLAY_PORT: '18082',
      }),
    ).toThrow(/conflicts with PLUGIN_CONTROL_PORT/);
  });

  test('parses OVERLAY_TTS_ENABLED and NEW_GAME_VOTE strictly', () => {
    expect(loadConfig({ OVERLAY_TTS_ENABLED: '' }).overlayTtsEnabled).toBe(true);
    expect(loadConfig({ OVERLAY_TTS_ENABLED: '  true ' }).overlayTtsEnabled).toBe(true);
    expect(loadConfig({ OVERLAY_TTS_ENABLED: '1' }).overlayTtsEnabled).toBe(true);
    expect(loadConfig({ OVERLAY_TTS_ENABLED: 'FALSE' }).overlayTtsEnabled).toBe(false);
    expect(loadConfig({ OVERLAY_TTS_ENABLED: '0' }).overlayTtsEnabled).toBe(false);
    expect(() => loadConfig({ OVERLAY_TTS_ENABLED: 'yes' })).toThrow(/OVERLAY_TTS_ENABLED/);

    expect(loadConfig({ NEW_GAME_VOTE: '' }).newGameVote).toBe(false);
    expect(loadConfig({ NEW_GAME_VOTE: 'true' }).newGameVote).toBe(true);
    expect(loadConfig({ NEW_GAME_VOTE: ' 1 ' }).newGameVote).toBe(true);
    expect(loadConfig({ NEW_GAME_VOTE: 'false' }).newGameVote).toBe(false);
    expect(loadConfig({ NEW_GAME_VOTE: '0' }).newGameVote).toBe(false);
    expect(() => loadConfig({ NEW_GAME_VOTE: 'maybe' })).toThrow(/NEW_GAME_VOTE/);
  });
});
