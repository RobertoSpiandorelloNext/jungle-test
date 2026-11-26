import 'reflect-metadata';
import { startService } from './bootstrap';
import { loadConfig } from './config/app-config';

/** Hard deadline after which the process exits even if shutdown is stuck. */
const SHUTDOWN_FORCE_EXIT_MARGIN_MS = 10_000;

async function main(): Promise<void> {
  const config = loadConfig();
  const service = await startService(config);

  const stop = (reason: string): void => {
    const timer = setTimeout(() => {
      process.stderr.write(`${JSON.stringify({ level: 'fatal', msg: 'shutdown deadline exceeded', reason })}\n`);
      process.exit(1);
    }, config.shutdownGraceMs + SHUTDOWN_FORCE_EXIT_MARGIN_MS);
    timer.unref();
    service.shutdown(reason).then(
      () => process.exit(0),
      (error: unknown) => {
        process.stderr.write(`${JSON.stringify({ level: 'fatal', msg: 'shutdown failed', error: String(error) })}\n`);
        process.exit(1);
      },
    );
  };

  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));
  // Cross-platform graceful trigger for supervisors and tests (on Windows a
  // signal sent by another process always terminates without running handlers).
  process.on('message', (message: unknown) => {
    if (typeof message === 'object' && message !== null && (message as { type?: unknown }).type === 'shutdown') {
      stop('ipc');
    }
  });
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${JSON.stringify({ level: 'fatal', msg: 'failed to start', error: error instanceof Error ? error.stack ?? error.message : String(error) })}\n`,
  );
  process.exit(1);
});
