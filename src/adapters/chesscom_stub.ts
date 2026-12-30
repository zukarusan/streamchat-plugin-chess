import type { BoardAdapter, GameState, TimeControl } from './types.ts';

export const CHESSCOM_TOS_ERROR =
  'Chess.com adapter is disabled: automating moves on standard Chess.com accounts violates Chess.com Terms of Service and Fair Play policy and risks permanent account bans. Use the official Lichess Bot API adapter (BOARD_ADAPTER=lichess) instead.';

export class ChessComUnsupportedError extends Error {
  constructor(message = CHESSCOM_TOS_ERROR) {
    super(message);
    this.name = 'ChessComUnsupportedError';
  }
}

export class ChessComStubAdapter implements BoardAdapter {
  readonly name = 'chesscom-stub';

  async startMatch(_timeControl: TimeControl, _signal?: AbortSignal): Promise<GameState> {
    throw new ChessComUnsupportedError();
  }

  async getState(): Promise<GameState> {
    throw new ChessComUnsupportedError();
  }

  async waitForUpdate(_signal?: AbortSignal): Promise<GameState> {
    throw new ChessComUnsupportedError();
  }

  async submitMove(_uci: string, _signal?: AbortSignal): Promise<GameState> {
    throw new ChessComUnsupportedError();
  }

  async rematch(_signal?: AbortSignal): Promise<GameState | null> {
    throw new ChessComUnsupportedError();
  }

  previewUrl(): string {
    return '';
  }

  async close(): Promise<void> {}
}
