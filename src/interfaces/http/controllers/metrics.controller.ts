import { Controller, Get, Header, Inject, Res } from '@nestjs/common';
import type { MetricsRegistry } from '../../../infrastructure/observability/metrics-registry';
import { METRICS_REGISTRY } from '../../../infrastructure/observability/tokens';
import type { HttpResponse } from '../http-types';

/** Prometheus scrape endpoint; never authenticated. */
@Controller('metrics')
export class MetricsController {
  constructor(@Inject(METRICS_REGISTRY) private readonly registry: MetricsRegistry) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async scrape(@Res({ passthrough: true }) response: HttpResponse): Promise<string> {
    const text = await this.registry.metrics();
    response.setHeader('Content-Type', this.registry.contentType);
    return text;
  }
}
