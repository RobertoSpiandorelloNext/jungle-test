import { beforeAll, describe, expect, test } from 'bun:test';
import { type MikroORM } from '@mikro-orm/postgresql';
import { Test } from '@nestjs/testing';
import { DATABASE_HEALTH_CHECK, type DependencyHealthCheck } from '../../../src/application/ports/health-check';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../src/application/ports/unit-of-work';
import { loadConfig } from '../../../src/config/app-config';
import { MikroOrmUnitOfWork } from '../../../src/infrastructure/persistence/mikro-orm-unit-of-work';
import { MIKRO_ORM } from '../../../src/infrastructure/persistence/tokens';
import { CoreModule } from '../../../src/modules/core.module';
import { PersistenceModule } from '../../../src/modules/persistence.module';
import { ensureTestDatabase, testDatabaseUrl, withAdminSql } from '../../support/database';

describe('PersistenceModule', () => {
  beforeAll(() => ensureTestDatabase(), 60_000);

  test('provides the ORM, a working unit of work and the readiness probe, and closes the pool on shutdown', async () => {
    const instanceId = `persistence-module-${process.pid}`;
    const config = loadConfig({ ...process.env, DATABASE_URL: testDatabaseUrl(), INSTANCE_ID: instanceId, DB_POOL_MAX: '2' });
    const moduleRef = await Test.createTestingModule({
      imports: [CoreModule.forRoot(config), PersistenceModule],
    }).compile();
    await moduleRef.init();

    const orm = moduleRef.get<MikroORM>(MIKRO_ORM);
    const uow = moduleRef.get<UnitOfWork>(UNIT_OF_WORK);
    const health = moduleRef.get<DependencyHealthCheck>(DATABASE_HEALTH_CHECK);
    expect(uow).toBeInstanceOf(MikroOrmUnitOfWork);
    expect(health.name).toBe('postgres');
    expect(await health.check()).toMatchObject({ up: true });
    expect(await uow.run((scope) => scope.transactions.countPendingReferences(), { readOnly: true })).toBeNumber();

    // Sessions are labelled with the instance id.
    const [sessions] = await withAdminSql(
      (sql) => sql<{ count: number }[]>`
        SELECT count(*)::int AS count FROM pg_stat_activity WHERE application_name = ${instanceId}`,
    );
    expect(sessions?.count).toBeGreaterThan(0);

    await moduleRef.close();
    expect(await orm.isConnected()).toBe(false);
  }, 30_000);
});
