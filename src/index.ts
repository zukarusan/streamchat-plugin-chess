import { ChessComAdapter } from './adapters/chesscom.ts';
import { LichessBotAdapter } from './adapters/lichess.ts';
import type { BoardAdapter } from './adapters/types.ts';
import { loadConfig, type Config } from './config.ts';
import { RuntimeController, startControlServer } from './control.ts';
import { MatchEngine, type EngineEvent } from './engine.ts';
import { GatewayClient } from './gateway.ts';
import { OverlayHub, startOverlayServer, type OverlayServerHandle } from './overlay.ts';

function createAdapter(config: Config): BoardAdapter {
  if (config.boardAdapter === 'chesscom') {
    return new ChessComAdapter({
      ackTosRisk: config.chesscomAckTosRisk,
      userDataDir: config.chesscomUserDataDir,
      baseUrl: config.chesscomBaseUrl,
      browserExecutable: config.chesscomBrowserExecutable,
      browserChannel: config.chesscomBrowserChannel,
      autoInstallBrowser: config.chesscomAutoInstallBrowser,
      manualStart: config.chesscomManualStart,
    });
  }
  return new LichessBotAdapter({
    token: config.lichessToken,
    apiUrl: config.lichessApiUrl,
    opponent: config.lichessOpponent,
    rematch: config.rematch,
  });
}

function logEngineEvent(ev: EngineEvent): void {
  switch (ev.type) {
    case 'phase':
      console.log(
        `[chess] phase=${ev.phase}${ev.previewUrl ? ` url=${ev.previewUrl}` : ''}`,
      );
      break;
    case 'vote_window_start':
      console.log(`[chess] voting open for ${ev.durationSeconds}s`);
      break;
    case 'vote_popup':
    case 'tally':
      break;
    case 'empty_window':
      console.log(`[chess] no valid votes in ${ev.durationSeconds}s window, retrying`);
      break;
    case 'move_submitted':
      console.log(
        `[chess] played ${ev.move.san} (${ev.move.uci}) with ${ev.move.count} vote(s)`,
      );
      break;
    case 'opponent_move':
      console.log(`[chess] opponent played ${ev.move.san} (${ev.move.uci})`);
      break;
    case 'game_over':
      console.log(
        `[chess] game over status=${ev.state.status}${ev.state.winner ? ` winner=${ev.state.winner}` : ''}`,
      );
      break;
    case 'new_game_vote_window_start':
      console.log(
        `[chess] new-game vote open for ${ev.durationSeconds}s (current=${ev.currentTimeControl})`,
      );
      break;
    case 'new_game_vote_popup':
    case 'new_game_tally':
      break;
    case 'new_game_selected':
      console.log(
        `[chess] next game time control: ${ev.timeControl}${ev.fallback ? ' (fallback)' : ` (${ev.votes} vote(s))`}`,
      );
      break;
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const gateway = new GatewayClient({
    baseUrl: config.gatewayHttpUrl,
    adminToken: config.gatewayAdminToken,
  });
  const ac = new AbortController();

  const onSignal = (sig: string) => {
    console.log(`[chess] received ${sig}, shutting down...`);
    ac.abort();
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  let overlayHub: OverlayHub | null = null;
  let overlayServer: OverlayServerHandle | null = null;
  if (config.overlayPort !== null) {
    overlayHub = new OverlayHub({
      matchTitle: config.overlayMatchTitle,
      timeControl: config.timeControl,
      boardAdapter: config.boardAdapter,
      votePrefix: config.votePrefix,
      ttsEnabled: config.overlayTtsEnabled,
    });
    overlayServer = startOverlayServer({
      host: config.overlayHost,
      port: config.overlayPort,
      hub: overlayHub,
    });
    console.log(`[chess] overlay server listening on ${overlayServer.url}/overlay`);
  }

  const handleEvent = (ev: EngineEvent) => {
    logEngineEvent(ev);
    overlayHub?.applyEvent(ev);
  };

  try {
    if (config.controlPort !== null) {
      const controller = new RuntimeController({
        config,
        createAdapter,
        gateway,
        liveVotePreview: overlayHub !== null,
        onEvent: handleEvent,
        onAdapterSwitch: (adapterKind, timeControl) => {
          overlayHub?.resetForAdapterSwitch(adapterKind, timeControl);
        },
      });
      const server = startControlServer({
        host: config.controlHost,
        port: config.controlPort,
        token: config.controlToken,
        controller,
      });
      console.log(`[chess] control server listening on ${server.url}`);
      try {
        await controller.start(ac.signal);
      } finally {
        await server.stop();
        await controller.stop();
      }
      return;
    }

    const adapter = createAdapter(config);
    const engine = new MatchEngine({
      adapter,
      gateway,
      config,
      liveVotePreview: overlayHub !== null,
      onEvent: handleEvent,
    });

    await engine.run(ac.signal);
  } finally {
    await overlayServer?.stop();
  }
}

main().catch((err) => {
  console.error(`[chess] fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
