import { Histogram } from '@prometheus-io/client';
import type { MetricsRegistry } from './metrics-registry';
import { LATENCY_BUCKETS } from './prometheus-wallet-metrics';

/** Route label for requests that matched no route (keeps the label set bounded). */
export const UNMATCHED_ROUTE = 'unmatched';

export interface HttpRequestLabels {
  readonly method: string;
  /** Route template (`/wallets/:walletId`), never the concrete path. */
  readonly route: string;
  readonly status: number;
}

/** Server-side latency of HTTP requests; `_count` doubles as the request counter. */
export class HttpServerMetrics {
  private readonly requestDuration: Histogram<'method' | 'route' | 'status'>;

  constructor(registry: MetricsRegistry) {
    this.requestDuration = new Histogram({
      name: 'wallet_http_request_duration_seconds',
      help: 'HTTP request duration, by method, route template and status code.',
      labelNames: ['method', 'route', 'status'] as const,
      buckets: [...LATENCY_BUCKETS],
      registers: [registry],
    });
  }

  observeRequest(labels: HttpRequestLabels, seconds: number): void {
    if (!Number.isFinite(seconds) || seconds < 0) return;
    this.requestDuration.observe(
      { method: labels.method, route: labels.route, status: String(labels.status) },
      seconds,
    );
  }
}
