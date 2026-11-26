import { runCommand } from './samplers';

/*
 * Where the host CPU went during the window, by process group. Only the groups
 * that matter to the measurement are named (Bun: instances and load generator;
 * Docker Desktop / WSL: the VM running PostgreSQL and MiniStack and the port
 * forwarding from localhost into it); every other process is summed into one
 * group, so the report never lists the applications of the machine.
 * Windows only (PowerShell Get-Process); other platforms report nothing.
 */

export interface ProcessGroupUsage {
  readonly group: string;
  readonly cores: number;
  readonly processes: number;
}

type Snapshot = Map<number, { readonly name: string; readonly cpuS: number }>;

const GROUPS: ReadonlyArray<readonly [string, RegExp]> = [
  ['bun (instâncias e gerador)', /^bun$/i],
  ['Docker Desktop / WSL (VM, encaminhamento de portas)', /^(vmmem.*|vmwp|wsl.*|com\.docker\..*|docker.*|Docker Desktop|vpnkit.*)$/i],
];
const OTHERS = 'outros processos do host';

export async function processCpuSnapshot(): Promise<Snapshot | undefined> {
  if (process.platform !== 'win32') return undefined;
  const output = await runCommand(
    [
      'powershell',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Get-Process | Where-Object { $_.CPU -ne $null } | Select-Object Id,ProcessName,CPU | ConvertTo-Json -Compress',
    ],
    20_000,
  );
  if (output === undefined) return undefined;
  try {
    const rows = JSON.parse(output) as Array<{ Id?: number; ProcessName?: string; CPU?: number }>;
    const snapshot: Snapshot = new Map();
    for (const row of Array.isArray(rows) ? rows : [rows]) {
      if (typeof row.Id === 'number' && typeof row.ProcessName === 'string' && typeof row.CPU === 'number') {
        snapshot.set(row.Id, { name: row.ProcessName, cpuS: row.CPU });
      }
    }
    return snapshot;
  } catch {
    return undefined;
  }
}

/** Mean cores used per group between two snapshots (processes present in both). */
export function processGroupUsage(
  before: Snapshot | undefined,
  after: Snapshot | undefined,
  elapsedS: number,
): ProcessGroupUsage[] {
  if (before === undefined || after === undefined || elapsedS <= 0) return [];
  const usage = new Map<string, { cpuS: number; processes: number }>();
  for (const [id, current] of after) {
    const previous = before.get(id);
    if (previous === undefined || previous.name !== current.name) continue;
    const used = current.cpuS - previous.cpuS;
    if (used <= 0) continue;
    const group = GROUPS.find(([, pattern]) => pattern.test(current.name))?.[0] ?? OTHERS;
    const entry = usage.get(group) ?? { cpuS: 0, processes: 0 };
    entry.cpuS += used;
    entry.processes += 1;
    usage.set(group, entry);
  }
  return [...usage.entries()]
    .map(([group, entry]) => ({ group, cores: Math.round((entry.cpuS / elapsedS) * 100) / 100, processes: entry.processes }))
    .sort((a, b) => b.cores - a.cores);
}
