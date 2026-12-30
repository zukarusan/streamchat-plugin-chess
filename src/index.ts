import { ChessComAdapter } from './adapters/chesscom.ts';
import { LichessBotAdapter } from './adapters/lichess.ts';
import type { BoardAdapter } from './adapters/types.ts';
import { loadConfig } from './config.ts';
import { MatchEngine } from './engine.ts';
import { GatewayClient } from './gateway.ts';

function createAdapter(config: ReturnType<typeof loadConfig>): BoardAdapter {
  if (config.boardAdapter === 'chesscom') {
    return new ChessComAdapter({
      ackTosRisk: config.chesscomAckTosRisk,
      userDataDir: config.chesscomUserDataDir,
      baseUrl: config.chesscomBaseUrl,
    });
  }
  return new LichessBotAdapter({
    token: config.lichessToken,
    apiUrl: config.lichessApiUrl,
    opponent: config.lichessOpponent,
    rematch: config.rematch,
  });
}

async function main(): Promise<void> {
  const config = loadConfig();
  const adapter = createAdapter(config);
  const gateway = new GatewayClient({ baseUrl: config.gatewayHttpUrl });
  const ac = new AbortController();

  const onSignal = (sig: string) => {
    console.log(`[chess] received ${sig}, shutting down...`);
    ac.abort();
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  const engine = new MatchEngine({
    adapter,
    gateway,
    config,
    onEvent: (ev) => {
      switch (ev.type) {
        case 'phase':
          console.log(
            `[chess] phase=${ev.phase}${ev.previewUrl ? ` url=${ev.previewUrl}` : ''}`,
          );
          break;
        case 'vote_window_start':
          console.log(`[chess] voting open for ${ev.durationSeconds}s`);
          break;
        case 'empty_window':
          console.log(`[chess] no valid votes in ${ev.durationSeconds}s window, retrying`);
          break;
        case 'move_submitted':
          console.log(
            `[chess] played ${ev.move.san} (${ev.move.uci}) with ${ev.move.count} vote(s)`,
          );
          break;
        case 'game_over':
          console.log(
            `[chess] game over status=${ev.state.status}${ev.state.winner ? ` winner=${ev.state.winner}` : ''}`,
          );
          break;
      }
    },
  });

  await engine.run(ac.signal);
}

main().catch((err) => {
  console.error(`[chess] fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
