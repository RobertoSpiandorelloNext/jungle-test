/*
 * Minimal reader of the Prometheus text exposition format served by GET /metrics:
 * samples, counter deltas between two scrapes and quantiles estimated from
 * histogram buckets (linear interpolation inside a bucket, like PromQL's
 * histogram_quantile, so they are only as precise as the bucket boundaries).
 */

export interface Sample {
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly value: number;
}

const SAMPLE_LINE = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})?\s+(\S+)/;
const LABEL = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g;

export function parsePrometheus(text: string): Sample[] {
  const samples: Sample[] = [];
  for (const line of text.split('\n')) {
    if (line === '' || line.startsWith('#')) continue;
    const match = SAMPLE_LINE.exec(line);
    if (match === null) continue;
    const [, name = '', rawLabels = '', rawValue = ''] = match;
    const labels: Record<string, string> = {};
    for (const [, key = '', value = ''] of rawLabels.matchAll(LABEL)) labels[key] = value;
    const value = rawValue === '+Inf' ? Number.POSITIVE_INFINITY : Number(rawValue);
    if (!Number.isNaN(value)) samples.push({ name, labels, value });
  }
  return samples;
}

export async function scrapeMetrics(baseUrl: string, timeoutMs = 10_000): Promise<Sample[]> {
  const response = await fetch(`${baseUrl}/metrics`, { signal: AbortSignal.timeout(timeoutMs) });
  if (response.status !== 200) throw new Error(`GET ${baseUrl}/metrics answered ${response.status}`);
  return parsePrometheus(await response.text());
}

function seriesKey(sample: Sample): string {
  const labels = Object.entries(sample.labels)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join(',');
  return `${sample.name}{${labels}}`;
}

/** `after - before` for every series of `after` (series missing before count from 0). */
export function delta(before: readonly Sample[], after: readonly Sample[]): Sample[] {
  const previous = new Map(before.map((sample) => [seriesKey(sample), sample.value]));
  return after.map((sample) => ({ ...sample, value: sample.value - (previous.get(seriesKey(sample)) ?? 0) }));
}

function matches(sample: Sample, name: string, filter: Readonly<Record<string, string>>): boolean {
  return sample.name === name && Object.entries(filter).every(([key, value]) => sample.labels[key] === value);
}

/** Sum of the samples named `name` whose labels include `filter`. */
export function sum(samples: readonly Sample[], name: string, filter: Readonly<Record<string, string>> = {}): number {
  let total = 0;
  for (const sample of samples) if (matches(sample, name, filter)) total += sample.value;
  return total;
}

/** Max of the samples named `name` (e.g. a gauge over several instances); undefined when absent. */
export function max(samples: readonly Sample[], name: string): number | undefined {
  let result: number | undefined;
  for (const sample of samples) {
    if (sample.name === name && (result === undefined || sample.value > result)) result = sample.value;
  }
  return result;
}

/** Sums grouped by the given labels: `{ "kind=BET,status=PROCESSED": 12, ... }` (zero groups omitted). */
export function sumBy(
  samples: readonly Sample[],
  name: string,
  by: readonly string[],
  filter: Readonly<Record<string, string>> = {},
): Record<string, number> {
  const groups: Record<string, number> = {};
  for (const sample of samples) {
    if (!matches(sample, name, filter)) continue;
    const key = by.map((label) => `${label}=${sample.labels[label] ?? ''}`).join(',');
    groups[key] = (groups[key] ?? 0) + sample.value;
  }
  for (const [key, value] of Object.entries(groups)) if (value === 0) delete groups[key];
  return groups;
}

export interface HistogramEstimate {
  readonly count: number;
  readonly meanMs: number;
  readonly p50Ms: number | undefined;
  readonly p95Ms: number | undefined;
  readonly p99Ms: number | undefined;
}

/**
 * Quantiles (in milliseconds) of a seconds-based histogram, summed over every
 * series that matches `filter` (all instances, all other label values).
 */
export function histogram(
  samples: readonly Sample[],
  baseName: string,
  filter: Readonly<Record<string, string>> = {},
): HistogramEstimate {
  const buckets = new Map<number, number>();
  for (const sample of samples) {
    if (!matches(sample, `${baseName}_bucket`, filter)) continue;
    const le = sample.labels['le'] === '+Inf' ? Number.POSITIVE_INFINITY : Number(sample.labels['le']);
    buckets.set(le, (buckets.get(le) ?? 0) + sample.value);
  }
  const count = sum(samples, `${baseName}_count`, filter);
  const total = sum(samples, `${baseName}_sum`, filter);
  const ordered = [...buckets.entries()].sort(([a], [b]) => a - b);
  const quantile = (q: number): number | undefined => {
    if (count <= 0 || ordered.length === 0) return undefined;
    const rank = q * count;
    let lowerBound = 0;
    let lowerCount = 0;
    for (const [upperBound, cumulative] of ordered) {
      if (cumulative >= rank) {
        if (!Number.isFinite(upperBound)) return lowerBound * 1_000; // beyond the last finite bucket
        const inBucket = cumulative - lowerCount;
        const fraction = inBucket <= 0 ? 0 : (rank - lowerCount) / inBucket;
        return (lowerBound + (upperBound - lowerBound) * fraction) * 1_000;
      }
      lowerBound = upperBound;
      lowerCount = cumulative;
    }
    return undefined;
  };
  return {
    count,
    meanMs: count > 0 ? (total / count) * 1_000 : 0,
    p50Ms: quantile(0.5),
    p95Ms: quantile(0.95),
    p99Ms: quantile(0.99),
  };
}
