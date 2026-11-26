import { collectDefaultMetrics, type PrometheusContentType, Registry } from '@prometheus-io/client';
import type { AppLogger } from '../../application/ports/logger';

export type MetricsRegistry = Registry<PrometheusContentType>;

export interface MetricsRegistryOptions {
  /** Added to every series as the `instance` label. */
  readonly instanceId: string;
  /** Process and runtime series (CPU, memory, event loop, handles). Default: true. */
  readonly collectRuntimeMetrics?: boolean;
}

/**
 * Dedicated registry (never the library's global one), so several application
 * instances in one process, e.g. in tests, do not collide.
 */
export function createMetricsRegistry(options: MetricsRegistryOptions, logger: AppLogger): MetricsRegistry {
  const registry: MetricsRegistry = new Registry<PrometheusContentType>();
  registry.setDefaultLabels({ instance: options.instanceId });
  if (options.collectRuntimeMetrics !== false) {
    try {
      collectDefaultMetrics({ register: registry });
    } catch (error) {
      // Runtime collectors rely on Node internals; a runtime that lacks one must
      // not prevent the application metrics from being exposed.
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'runtime metrics are not available on this runtime',
      );
    }
  }
  return registry;
}
