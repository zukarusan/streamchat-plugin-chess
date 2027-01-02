export type TimeControl = 'bullet' | 'blitz' | 'rapid';
export type Color = 'white' | 'black';
export type GameStatus = 'ongoing' | 'checkmate' | 'draw' | 'resign' | 'timeout' | 'aborted';

export interface GameState {
  gameId: string;
  fen: string;
  turn: Color;
  myColor: Color;
  status: GameStatus;
  winner?: Color;
  lastMoveUci?: string;
  moves: string[];
}

export type AdapterPhase = 'matchmaking';

export interface BoardAdapter {
  readonly name: string;
  startMatch(
    timeControl: TimeControl,
    signal?: AbortSignal,
    onPhase?: (phase: AdapterPhase) => void,
  ): Promise<GameState>;
  getState(): Promise<GameState>;
  waitForUpdate(signal?: AbortSignal): Promise<GameState>;
  submitMove(uci: string, signal?: AbortSignal): Promise<GameState>;
  rematch(
    signal?: AbortSignal,
    onPhase?: (phase: AdapterPhase) => void,
  ): Promise<GameState | null>;
  startNewGame?(
    timeControl: TimeControl,
    signal?: AbortSignal,
    onPhase?: (phase: AdapterPhase) => void,
  ): Promise<GameState | null>;
  isLive?(): Promise<boolean>;
  previewUrl(): string;
  close(): Promise<void>;
}
