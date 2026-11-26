import { type DynamicModule, Global, Module } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { CLOCK, SystemClock } from '../shared/clock';
import { FAULT_INJECTOR, ProcessKillingFaultInjector } from '../shared/fault-injection';
import { ID_GENERATOR, UuidV7Generator } from '../shared/ids';
import { LIFECYCLE_STATE, LifecycleState } from '../shared/lifecycle';

/** Process-wide primitives: configuration, clock, ids, lifecycle flag, fault injection. */
@Global()
@Module({})
export class CoreModule {
  static forRoot(config: AppConfig): DynamicModule {
    return {
      module: CoreModule,
      providers: [
        { provide: APP_CONFIG, useValue: config },
        { provide: CLOCK, useValue: new SystemClock() },
        { provide: ID_GENERATOR, useValue: new UuidV7Generator() },
        { provide: LIFECYCLE_STATE, useValue: new LifecycleState() },
        {
          provide: FAULT_INJECTOR,
          useValue: ProcessKillingFaultInjector.fromEnvironment(config.nodeEnv, config.faultInjection),
        },
      ],
      exports: [APP_CONFIG, CLOCK, ID_GENERATOR, LIFECYCLE_STATE, FAULT_INJECTOR],
    };
  }
}
