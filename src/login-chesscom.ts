import type { BrowserContext } from 'playwright';
import {
  launchPersistentChessComContext,
  type PersistentChessComContextOptions,
} from './adapters/chesscom.ts';
import { loadConfig } from './config.ts';

export interface LoginChessComDeps {
  env?: Record<string, string | undefined>;
  launchContext?: (opts: PersistentChessComContextOptions) => Promise<BrowserContext>;
  log?: (message: string) => void;
  signal?: AbortSignal;
}

export async function runChessComLogin(deps: LoginChessComDeps = {}): Promise<void> {
  const config = loadConfig(deps.env ?? process.env);
  const log = deps.log ?? console.log;
  const launchContext = deps.launchContext ?? launchPersistentChessComContext;

  const ac = new AbortController();
  const onExternalAbort = () => ac.abort(deps.signal?.reason);
  if (deps.signal) {
    if (deps.signal.aborted) {
      ac.abort(deps.signal.reason);
    } else {
      deps.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  let context: BrowserContext | null = null;
  let contextClosed = false;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const onSignal = (sig: string) => {
    log(`[chess] received ${sig}, closing browser...`);
    ac.abort();
    resolveDone();
  };
  const onSigint = () => onSignal('SIGINT');
  const onSigterm = () => onSignal('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  ac.signal.addEventListener('abort', () => resolveDone(), { once: true });

  try {
    context = await launchContext({
      userDataDir: config.chesscomUserDataDir,
      browserExecutable: config.chesscomBrowserExecutable,
      browserChannel: config.chesscomBrowserChannel,
      autoInstallBrowser: config.chesscomAutoInstallBrowser,
      signal: ac.signal,
    });

    context.once('close', () => {
      contextClosed = true;
      resolveDone();
    });

    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(`${config.chesscomBaseUrl}/play/online`, { waitUntil: 'domcontentloaded' });

    log(`[chess] Browser opened using profile: ${config.chesscomUserDataDir}`);
    log('[chess] Complete Chess.com login / any manual verification inside the browser window.');
    log('[chess] Close the browser window (or press Ctrl+C) when finished, then start the plugin.');

    await done;
  } catch (err) {
    if (contextClosed || ac.signal.aborted) {
      return;
    }
    throw err;
  } finally {
    deps.signal?.removeEventListener('abort', onExternalAbort);
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    if (context && !contextClosed) {
      await context.close().catch(() => {});
    }
  }
}

if (import.meta.main) {
  runChessComLogin()
    .then(() => {
      process.exit(0);
    })
    .catch((err) => {
      console.error(`[chess] fatal: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
