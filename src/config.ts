import type { TimeControl } from './adapters/types.ts';

export type BoardAdapterKind = 'lichess' | 'chesscom';

export interface Config {
  gatewayHttpUrl: string;
  gatewayAdminToken: string;
  chatPlatforms: string[];
  chatChannels: string[];
  voteMinSeconds: number;
  voteMaxSeconds: number;
  voteMinSecondsExplicit: boolean;
  voteMaxSecondsExplicit: boolean;
  votePrefix: string;
  timeControl: TimeControl;
  boardAdapter: BoardAdapterKind;
  lichessToken: string;
  lichessApiUrl: string;
  lichessOpponent: string;
  rematch: boolean;
  newGameVote: boolean;
  chesscomAckTosRisk: boolean;
  chesscomUserDataDir: string;
  chesscomBaseUrl: string;
  chesscomBrowserExecutable: string;
  chesscomBrowserChannel: string;
  chesscomAutoInstallBrowser: boolean;
  chesscomManualStart: boolean;
  controlHost: string;
  controlPort: number | null;
  controlToken: string;
  overlayHost: string;
  overlayPort: number | null;
  overlayMatchTitle: string;
  overlayTtsEnabled: boolean;
}

const MAX_OVERLAY_MATCH_TITLE_LENGTH = 80;
const DEFAULT_OVERLAY_MATCH_TITLE = 'Community Chess';

const TIME_CONTROLS = new Set<TimeControl>(['bullet', 'blitz', 'rapid']);

export function defaultVoteWindowBounds(timeControl: TimeControl): { min: number; max: number } {
  return timeControl === 'rapid' ? { min: 10, max: 60 } : { min: 3, max: 10 };
}
const ADAPTERS = new Set<BoardAdapterKind>(['lichess', 'chesscom']);
const CONTROL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

export function validateControlHost(host: string): string {
  const normalized = host.trim().toLowerCase();
  if (!CONTROL_HOSTS.has(normalized)) {
    throw new Error(
      `Invalid control host: "${host}" (expected loopback host: 127.0.0.1, localhost, or ::1)`,
    );
  }
  return normalized;
}

export function parseBoardAdapter(raw: unknown): BoardAdapterKind {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid boardAdapter: expected string, got ${typeof raw}`);
  }
  const normalized = raw.trim().toLowerCase();
  if (!ADAPTERS.has(normalized as BoardAdapterKind)) {
    throw new Error(`Invalid boardAdapter: "${raw}" (expected lichess or chesscom)`);
  }
  return normalized as BoardAdapterKind;
}

function parseOptionalPort(name: string, raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === '') return null;
  const trimmed = raw.trim();
  const n = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || !Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`Invalid ${name}: expected integer in 1..65535, got "${raw}"`);
  }
  return n;
}

function parseCsv(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parsePositiveInt(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`Invalid ${name}: expected positive integer, got "${raw}"`);
  }
  return n;
}

function parseBooleanEnv(name: string, raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  throw new Error(`Invalid ${name}: expected true, false, 1, or 0, got "${raw}"`);
}

function normalizeHttpUrl(name: string, raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${name}: "${raw}" is not a valid URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid ${name}: must use http or https scheme`);
  }
  return trimmed;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const gatewayHttpUrl = normalizeHttpUrl(
    'GATEWAY_HTTP_URL',
    env.GATEWAY_HTTP_URL || 'http://127.0.0.1:18080',
  );
  const timeControlRaw = (env.MATCH_TIME_CONTROL || 'blitz').trim().toLowerCase() as TimeControl;
  if (!TIME_CONTROLS.has(timeControlRaw)) {
    throw new Error(`Invalid MATCH_TIME_CONTROL: "${timeControlRaw}" (expected bullet, blitz, or rapid)`);
  }

  const defaultBounds = defaultVoteWindowBounds(timeControlRaw);
  const voteMinSecondsExplicit =
    env.VOTE_MIN_SECONDS !== undefined && env.VOTE_MIN_SECONDS.trim() !== '';
  const voteMaxSecondsExplicit =
    env.VOTE_MAX_SECONDS !== undefined && env.VOTE_MAX_SECONDS.trim() !== '';
  const voteMinSeconds = parsePositiveInt('VOTE_MIN_SECONDS', env.VOTE_MIN_SECONDS, defaultBounds.min);
  const voteMaxSeconds = parsePositiveInt('VOTE_MAX_SECONDS', env.VOTE_MAX_SECONDS, defaultBounds.max);
  if (voteMinSeconds > voteMaxSeconds) {
    throw new Error(
      `Invalid vote window bounds: VOTE_MIN_SECONDS (${voteMinSeconds}) > VOTE_MAX_SECONDS (${voteMaxSeconds})`,
    );
  }

  const boardAdapterRaw = parseBoardAdapter(env.BOARD_ADAPTER || 'lichess');

  const lichessApiUrl = normalizeHttpUrl(
    'LICHESS_API_URL',
    env.LICHESS_API_URL || 'https://lichess.org',
  );

  const rematchRaw = (env.LICHESS_REMATCH || '').trim().toLowerCase();
  const rematch = rematchRaw === 'true' || rematchRaw === '1';
  const newGameVote = parseBooleanEnv('NEW_GAME_VOTE', env.NEW_GAME_VOTE, false);

  const ackRaw = (env.CHESSCOM_ACK_TOS_RISK || '').trim().toLowerCase();
  const chesscomAckTosRisk = ackRaw === 'true' || ackRaw === '1';
  const chesscomUserDataDir = (env.CHESSCOM_USER_DATA_DIR || '.chesscom-profile').trim() || '.chesscom-profile';
  const chesscomBaseUrl = normalizeHttpUrl(
    'CHESSCOM_BASE_URL',
    env.CHESSCOM_BASE_URL || 'https://www.chess.com',
  );
  const chesscomBrowserExecutable = (env.CHESSCOM_BROWSER_EXECUTABLE || '').trim();
  const chesscomBrowserChannel = (env.CHESSCOM_BROWSER_CHANNEL || '').trim();
  if (chesscomBrowserExecutable && chesscomBrowserChannel) {
    throw new Error('Cannot set both CHESSCOM_BROWSER_EXECUTABLE and CHESSCOM_BROWSER_CHANNEL');
  }
  const autoInstallRaw = (env.CHESSCOM_AUTO_INSTALL_BROWSER || '').trim().toLowerCase();
  const chesscomAutoInstallBrowser = autoInstallRaw === 'true' || autoInstallRaw === '1';
  const manualStartRaw = (env.CHESSCOM_MANUAL_START || '').trim().toLowerCase();
  const chesscomManualStart = manualStartRaw === 'true' || manualStartRaw === '1';

  const controlHost = validateControlHost(
    env.PLUGIN_CONTROL_HOST !== undefined && env.PLUGIN_CONTROL_HOST.trim() !== ''
      ? env.PLUGIN_CONTROL_HOST
      : '127.0.0.1',
  );
  const controlPortRaw =
    env.PLUGIN_CONTROL_PORT !== undefined && env.PLUGIN_CONTROL_PORT.trim() !== ''
      ? env.PLUGIN_CONTROL_PORT
      : env.CONTROL_PORT;
  const controlPort = parseOptionalPort('control port', controlPortRaw);
  const controlToken = (env.PLUGIN_CONTROL_TOKEN || '').trim();

  const overlayHost = validateControlHost(
    env.PLUGIN_OVERLAY_HOST !== undefined && env.PLUGIN_OVERLAY_HOST.trim() !== ''
      ? env.PLUGIN_OVERLAY_HOST
      : '127.0.0.1',
  );
  const overlayPort = parseOptionalPort('PLUGIN_OVERLAY_PORT', env.PLUGIN_OVERLAY_PORT);
  if (controlPort !== null && overlayPort !== null && overlayPort === controlPort) {
    throw new Error(
      `Invalid PLUGIN_OVERLAY_PORT: port ${overlayPort} conflicts with PLUGIN_CONTROL_PORT`,
    );
  }
  const rawTitle = (env.OVERLAY_MATCH_TITLE ?? '').trim();
  const overlayMatchTitle =
    rawTitle.slice(0, MAX_OVERLAY_MATCH_TITLE_LENGTH).trim() || DEFAULT_OVERLAY_MATCH_TITLE;
  const overlayTtsEnabled = parseBooleanEnv('OVERLAY_TTS_ENABLED', env.OVERLAY_TTS_ENABLED, true);

  return {
    gatewayHttpUrl,
    gatewayAdminToken: (env.GATEWAY_ADMIN_TOKEN || env.ADMIN_TOKEN || '').trim(),
    chatPlatforms: parseCsv(env.CHAT_PLATFORMS),
    chatChannels: parseCsv(env.CHAT_CHANNELS),
    voteMinSeconds,
    voteMaxSeconds,
    voteMinSecondsExplicit,
    voteMaxSecondsExplicit,
    votePrefix: env.VOTE_PREFIX !== undefined ? env.VOTE_PREFIX : '',
    timeControl: timeControlRaw,
    boardAdapter: boardAdapterRaw,
    lichessToken: (env.LICHESS_TOKEN || '').trim(),
    lichessApiUrl,
    lichessOpponent: (env.LICHESS_OPPONENT || '').trim(),
    rematch,
    newGameVote,
    chesscomAckTosRisk,
    chesscomUserDataDir,
    chesscomBaseUrl,
    chesscomBrowserExecutable,
    chesscomBrowserChannel,
    chesscomAutoInstallBrowser,
    chesscomManualStart,
    controlHost,
    controlPort,
    controlToken,
    overlayHost,
    overlayPort,
    overlayMatchTitle,
    overlayTtsEnabled,
  };
}
