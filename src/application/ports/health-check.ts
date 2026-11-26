export const DATABASE_HEALTH_CHECK = Symbol('DatabaseHealthCheck');
export const BROKER_HEALTH_CHECK = Symbol('BrokerHealthCheck');

export interface HealthStatus {
  readonly up: boolean;
  readonly latencyMs: number;
  readonly error?: string;
}

/** Cheap reachability probe of one dependency. Must never throw and must time out quickly. */
export interface DependencyHealthCheck {
  readonly name: string;
  check(): Promise<HealthStatus>;
}
