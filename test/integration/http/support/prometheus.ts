export interface Sample {
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly value: number;
}

const SAMPLE_LINE = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})?\s+(\S+)/;
const LABEL = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g;

/** Parses the Prometheus text exposition format (comments and blank lines skipped). */
export function parseSamples(text: string): Sample[] {
  const samples: Sample[] = [];
  for (const line of text.split('\n')) {
    if (line === '' || line.startsWith('#')) continue;
    const match = SAMPLE_LINE.exec(line);
    if (match === null) continue;
    const [, name = '', rawLabels = '', value = ''] = match;
    const labels: Record<string, string> = {};
    for (const [, key = '', labelValue = ''] of rawLabels.matchAll(LABEL)) labels[key] = labelValue;
    samples.push({ name, labels, value: Number(value) });
  }
  return samples;
}

/** First sample with this name whose labels include all of `labels`. */
export function findSample(
  samples: readonly Sample[],
  name: string,
  labels: Readonly<Record<string, string>> = {},
): Sample | undefined {
  return samples.find(
    (sample) => sample.name === name && Object.entries(labels).every(([key, value]) => sample.labels[key] === value),
  );
}

/**
 * Scrapes `/metrics` until `ready` holds or the deadline passes, then returns
 * the last scrape (assertions report the actual values). HTTP request metrics
 * are recorded when each response finishes, which may trail the client.
 */
export async function scrapeUntil(
  baseUrl: string,
  ready: (samples: readonly Sample[]) => boolean,
  timeoutMs = 2_000,
): Promise<Sample[]> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const samples = parseSamples(await (await fetch(`${baseUrl}/metrics`)).text());
    if (ready(samples) || performance.now() > deadline) return samples;
    await Bun.sleep(10);
  }
}
