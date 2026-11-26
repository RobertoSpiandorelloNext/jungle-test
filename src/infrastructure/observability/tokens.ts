/** Prometheus registry holding every series exposed on `GET /metrics`. */
export const METRICS_REGISTRY = Symbol('MetricsRegistry');

/**
 * Root pino logger of the process. Application code depends on the AppLogger
 * port (APP_LOGGER); this token exists for framework adapters and tests.
 */
export const ROOT_LOGGER = Symbol('RootLogger');
