import { arch, cpus, release, totalmem, type as osType, version as osVersion } from 'node:os';
import type { SQL } from 'bun';
import { runCommand } from './samplers';

/*
 * Facts about the machine and the infrastructure the numbers were measured on:
 * a load test result means little without them.
 */

export interface ContainerInfo {
  readonly name: string;
  readonly image: string;
  /** "postgres" or "sqs": which dependency the container serves. */
  readonly role: string;
}

export interface EnvironmentInfo {
  readonly os: string;
  readonly cpuModel: string;
  readonly logicalCpus: number;
  readonly memoryGiB: number;
  readonly bun: string;
  readonly postgres: { readonly version: string; readonly settings: Readonly<Record<string, string>> } | undefined;
  readonly ministack: { readonly version?: string; readonly edition?: string } | undefined;
  readonly docker:
    | {
        readonly cpus?: number;
        readonly memoryGiB?: number;
        readonly operatingSystem?: string;
        readonly kernel?: string;
        readonly engine?: string;
      }
    | undefined;
  readonly containers: readonly ContainerInfo[];
}

const POSTGRES_SETTINGS = ['max_connections', 'shared_buffers', 'synchronous_commit', 'fsync'] as const;

export async function collectEnvironment(options: {
  readonly sql: SQL | undefined;
  readonly sqsEndpoint: string | undefined;
  readonly databasePort: number | undefined;
  readonly sqsPort: number | undefined;
}): Promise<EnvironmentInfo> {
  const [postgres, ministack, docker, containers] = await Promise.all([
    postgresInfo(options.sql),
    ministackInfo(options.sqsEndpoint),
    dockerInfo(),
    findContainers(options.databasePort, options.sqsPort),
  ]);
  const cpuList = cpus();
  return {
    os: `${osType()} ${osVersion()} (${release()}, ${arch()})`,
    cpuModel: cpuList[0]?.model.trim() ?? 'unknown',
    logicalCpus: cpuList.length,
    memoryGiB: Math.round((totalmem() / 2 ** 30) * 10) / 10,
    bun: `${Bun.version} (${Bun.revision.slice(0, 9)})`,
    postgres,
    ministack,
    docker,
    containers,
  };
}

async function postgresInfo(sql: SQL | undefined): Promise<EnvironmentInfo['postgres']> {
  if (sql === undefined) return undefined;
  try {
    const [row] = await sql<Array<{ version: string }>>`SELECT version() AS version`;
    const settings: Record<string, string> = {};
    for (const name of POSTGRES_SETTINGS) {
      const [setting] = await sql<Array<{ value: string }>>`SELECT current_setting(${name}) AS value`;
      if (setting !== undefined) settings[name] = setting.value;
    }
    return { version: row?.version ?? 'unknown', settings };
  } catch {
    return undefined;
  }
}

async function ministackInfo(endpoint: string | undefined): Promise<EnvironmentInfo['ministack']> {
  if (endpoint === undefined) return undefined;
  try {
    const response = await fetch(`${endpoint.replace(/\/+$/, '')}/_ministack/health`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (response.status !== 200) return undefined;
    const body = (await response.json()) as { version?: unknown; edition?: unknown };
    return {
      ...(typeof body.version === 'string' ? { version: body.version } : {}),
      ...(typeof body.edition === 'string' ? { edition: body.edition } : {}),
    };
  } catch {
    return undefined;
  }
}

async function dockerInfo(): Promise<EnvironmentInfo['docker']> {
  const output = await runCommand(['docker', 'info', '--format', '{{json .}}'], 15_000);
  if (output === undefined) return undefined;
  try {
    const info = JSON.parse(output) as {
      NCPU?: number;
      MemTotal?: number;
      OperatingSystem?: string;
      KernelVersion?: string;
      ServerVersion?: string;
    };
    return {
      ...(info.NCPU === undefined ? {} : { cpus: info.NCPU }),
      ...(info.MemTotal === undefined ? {} : { memoryGiB: Math.round((info.MemTotal / 2 ** 30) * 10) / 10 }),
      ...(info.OperatingSystem === undefined ? {} : { operatingSystem: info.OperatingSystem }),
      ...(info.KernelVersion === undefined ? {} : { kernel: info.KernelVersion }),
      ...(info.ServerVersion === undefined ? {} : { engine: info.ServerVersion }),
    };
  } catch {
    return undefined;
  }
}

/**
 * Containers publishing the PostgreSQL and SQS host ports (read-only `docker ps`;
 * containers of unrelated stacks are never inspected).
 */
export async function findContainers(databasePort: number | undefined, sqsPort: number | undefined): Promise<ContainerInfo[]> {
  const output = await runCommand(['docker', 'ps', '--format', '{{.Names}}\t{{.Image}}\t{{.Ports}}'], 15_000);
  if (output === undefined) return [];
  const found: ContainerInfo[] = [];
  for (const line of output.split(/\r?\n/)) {
    const [name = '', image = '', ports = ''] = line.split('\t');
    if (name === '' || name.startsWith('supabase_')) continue;
    if (databasePort !== undefined && ports.includes(`:${databasePort}->`)) found.push({ name, image, role: 'postgres' });
    else if (sqsPort !== undefined && ports.includes(`:${sqsPort}->`)) found.push({ name, image, role: 'sqs' });
  }
  return found;
}

/** Port of a URL, with the scheme default when it is implicit. */
export function portOf(url: string | undefined, fallback: number): number | undefined {
  if (url === undefined) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.port === '' ? fallback : Number(parsed.port);
  } catch {
    return undefined;
  }
}
