import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Subprocess } from 'bun';

/**
 * Runs real application processes (`bun run src/main.ts`) for multi-instance
 * tests. Children are spawned with `process.execPath` (the real Bun binary, not a
 * shell shim) so that killing them never leaves orphans holding ports.
 *
 * - `stop()` is graceful and cross-platform: it sends an IPC `{ type: 'shutdown' }`
 *   message, handled by src/main.ts exactly like SIGTERM.
 * - `kill()` simulates a crash (SIGKILL / TerminateProcess): nothing runs after it.
 */

export const REPO_ROOT = resolve(import.meta.dir, '..', '..');
const LOG_DIR = join(REPO_ROOT, 'test', '.logs');

export interface InstanceOptions {
  readonly name: string;
  /** Environment for the child, merged over a minimal inherited base. */
  readonly env: Readonly<Record<string, string>>;
  /** 0 picks a free port. */
  readonly port?: number;
  readonly readyTimeoutMs?: number;
}

export class AppInstance {
  private constructor(
    readonly name: string,
    readonly port: number,
    readonly logFile: string,
    private readonly process: Subprocess,
  ) {}

  static async start(options: InstanceOptions): Promise<AppInstance> {
    mkdirSync(LOG_DIR, { recursive: true });
    const port = options.port !== undefined && options.port > 0 ? options.port : await freePort();
    const logFile = join(LOG_DIR, `${options.name}-${Date.now()}.log`);
    const child = Bun.spawn([process.execPath, 'run', 'src/main.ts'], {
      cwd: REPO_ROOT,
      env: {
        PATH: process.env.PATH ?? '',
        SystemRoot: process.env.SystemRoot ?? '',
        NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS ?? '',
        NODE_ENV: 'test',
        HOST: '127.0.0.1',
        INSTANCE_ID: options.name,
        ...options.env,
        PORT: String(port),
      },
      stdin: 'ignore',
      stdout: Bun.file(logFile),
      stderr: Bun.file(`${logFile}.err`),
      ipc: () => undefined,
      serialization: 'json',
    });
    const instance = new AppInstance(options.name, port, logFile, child);
    await instance.waitForReady(options.readyTimeoutMs ?? 45_000);
    return instance;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get pid(): number {
    return this.process.pid;
  }

  get exited(): Promise<number> {
    return this.process.exited;
  }

  isRunning(): boolean {
    return this.process.exitCode === null && this.process.signalCode === null;
  }

  async waitForReady(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!this.isRunning()) {
        throw new Error(`${this.name} exited during start-up (code ${this.process.exitCode}).\n${this.logs()}`);
      }
      try {
        const response = await fetch(`${this.url}/health/ready`, { signal: AbortSignal.timeout(1_000) });
        if (response.status === 200) return;
      } catch {
        // not listening yet
      }
      await Bun.sleep(200);
    }
    throw new Error(`${this.name} not ready after ${timeoutMs} ms.\n${this.logs()}`);
  }

  /** Graceful shutdown through IPC; falls back to a hard kill after `timeoutMs`. */
  async stop(timeoutMs = 30_000): Promise<number> {
    if (!this.isRunning()) return this.process.exitCode ?? -1;
    try {
      this.process.send({ type: 'shutdown' });
    } catch {
      // IPC channel already closed
    }
    const code = await Promise.race([this.process.exited, Bun.sleep(timeoutMs).then(() => null)]);
    if (code === null) {
      this.process.kill('SIGKILL');
      return this.process.exited;
    }
    return code;
  }

  /** Simulates a crash: the process gets no chance to ack, commit or clean up. */
  async kill(): Promise<void> {
    if (!this.isRunning()) return;
    this.process.kill('SIGKILL');
    await this.process.exited;
  }

  logs(maxChars = 6_000): string {
    const read = (path: string): string => {
      try {
        return readFileSync(path, 'utf8');
      } catch {
        return '';
      }
    };
    const text = `${read(this.logFile)}${read(`${this.logFile}.err`)}`;
    return text.length > maxChars ? text.slice(-maxChars) : text;
  }
}

/** A group of instances sharing the same environment (database, queues). */
export class InstanceCluster {
  private readonly instances: AppInstance[] = [];

  constructor(private readonly baseEnv: Readonly<Record<string, string>>) {}

  get members(): readonly AppInstance[] {
    return this.instances;
  }

  async start(count: number, prefix: string, extraEnv: (index: number) => Record<string, string> = () => ({})): Promise<AppInstance[]> {
    const started = await Promise.all(
      Array.from({ length: count }, (_, index) =>
        AppInstance.start({ name: `${prefix}-${index + 1}`, env: { ...this.baseEnv, ...extraEnv(index) } }),
      ),
    );
    this.instances.push(...started);
    return started;
  }

  async add(name: string, extraEnv: Record<string, string> = {}): Promise<AppInstance> {
    const instance = await AppInstance.start({ name, env: { ...this.baseEnv, ...extraEnv } });
    this.instances.push(instance);
    return instance;
  }

  async stopAll(): Promise<void> {
    await Promise.all(this.instances.map((instance) => instance.stop()));
  }

  async killAll(): Promise<void> {
    await Promise.all(this.instances.map((instance) => instance.kill()));
  }

  /** Round-robin target selection, like a load balancer. */
  pick(index: number): AppInstance {
    const running = this.instances.filter((instance) => instance.isRunning());
    const chosen = running[index % running.length];
    if (chosen === undefined) throw new Error('no running instance');
    return chosen;
  }
}

async function freePort(): Promise<number> {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') });
  const { port } = server;
  await server.stop(true);
  if (port === undefined) throw new Error('could not allocate a port');
  return port;
}
