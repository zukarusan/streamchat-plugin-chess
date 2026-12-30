import type { TimeControl } from './adapters/types.ts';

export type BoardAdapterKind = 'lichess' | 'chesscom';

export interface Config {
  gatewayHttpUrl: string;
  chatPlatforms: string[];
  chatChannels: string[];
  voteMinSeconds: number;
  voteMaxSeconds: number;
  votePrefix: string;
  timeControl: TimeControl;
  boardAdapter: BoardAdapterKind;
  lichessToken: string;
  lichessApiUrl: string;
  lichessOpponent: string;
  rematch: boolean;
  chesscomAckTosRisk: boolean;
  chesscomUserDataDir: string;
  chesscomBaseUrl: string;
}

const TIME_CONTROLS = new Set<TimeControl>(['bullet', 'blitz', 'rapid']);
const ADAPTERS = new Set<BoardAdapterKind>(['lichess', 'chesscom']);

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
  const voteMinSeconds = parsePositiveInt('VOTE_MIN_SECONDS', env.VOTE_MIN_SECONDS, 3);
  const voteMaxSeconds = parsePositiveInt('VOTE_MAX_SECONDS', env.VOTE_MAX_SECONDS, 10);
  if (voteMinSeconds > voteMaxSeconds) {
    throw new Error(
      `Invalid vote window bounds: VOTE_MIN_SECONDS (${voteMinSeconds}) > VOTE_MAX_SECONDS (${voteMaxSeconds})`,
    );
  }

  const timeControlRaw = (env.MATCH_TIME_CONTROL || 'blitz').trim().toLowerCase() as TimeControl;
  if (!TIME_CONTROLS.has(timeControlRaw)) {
    throw new Error(`Invalid MATCH_TIME_CONTROL: "${timeControlRaw}" (expected bullet, blitz, or rapid)`);
  }

  const boardAdapterRaw = (env.BOARD_ADAPTER || 'lichess').trim().toLowerCase() as BoardAdapterKind;
  if (!ADAPTERS.has(boardAdapterRaw)) {
    throw new Error(`Invalid BOARD_ADAPTER: "${boardAdapterRaw}" (expected lichess or chesscom)`);
  }

  const lichessApiUrl = normalizeHttpUrl(
    'LICHESS_API_URL',
    env.LICHESS_API_URL || 'https://lichess.org',
  );

  const rematchRaw = (env.LICHESS_REMATCH || '').trim().toLowerCase();
  const rematch = rematchRaw === 'true' || rematchRaw === '1';

  const ackRaw = (env.CHESSCOM_ACK_TOS_RISK || '').trim().toLowerCase();
  const chesscomAckTosRisk = ackRaw === 'true' || ackRaw === '1';
  const chesscomUserDataDir = (env.CHESSCOM_USER_DATA_DIR || '.chesscom-profile').trim() || '.chesscom-profile';
  const chesscomBaseUrl = normalizeHttpUrl(
    'CHESSCOM_BASE_URL',
    env.CHESSCOM_BASE_URL || 'https://www.chess.com',
  );

  return {
    gatewayHttpUrl,
    chatPlatforms: parseCsv(env.CHAT_PLATFORMS),
    chatChannels: parseCsv(env.CHAT_CHANNELS),
    voteMinSeconds,
    voteMaxSeconds,
    votePrefix: env.VOTE_PREFIX !== undefined ? env.VOTE_PREFIX : '!move ',
    timeControl: timeControlRaw,
    boardAdapter: boardAdapterRaw,
    lichessToken: (env.LICHESS_TOKEN || '').trim(),
    lichessApiUrl,
    lichessOpponent: (env.LICHESS_OPPONENT || '').trim(),
    rematch,
    chesscomAckTosRisk,
    chesscomUserDataDir,
    chesscomBaseUrl,
  };
}
