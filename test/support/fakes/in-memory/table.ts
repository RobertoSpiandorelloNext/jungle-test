import { PermanentInfrastructureError, UniqueViolationError } from '../../../../src/application/errors';

/** A unique index (or constraint), reported by name on violation as PostgreSQL does. */
export interface UniqueIndex<Row> {
  readonly name: string;
  /** Indexed key of the row, or `null` when the row is outside a partial index. */
  readonly key: (row: Row) => string | null;
}

export interface TableDefinition<Row> {
  readonly name: string;
  readonly primaryKey: { readonly name: string; readonly key: (row: Row) => string };
  /** Checked in declaration order, so the first declared constraint is the one reported. */
  readonly uniqueIndexes: readonly UniqueIndex<Row>[];
}

/** Committed rows of one table, keyed by primary key. Rows are immutable snapshots. */
export class Table<Row> {
  private readonly rows = new Map<string, Row>();

  constructor(readonly definition: TableDefinition<Row>) {}

  keyOf(row: Row): string {
    return this.definition.primaryKey.key(row);
  }

  get(key: string): Row | undefined {
    return this.rows.get(key);
  }

  all(): Row[] {
    return [...this.rows.values()];
  }

  /** Live view: rows committed later by other units of work become visible. */
  live(): ReadonlyMap<string, Row> {
    return this.rows;
  }

  snapshot(): ReadonlyMap<string, Row> {
    return new Map(this.rows);
  }

  /** Direct write that bypasses every constraint. Only for commits and test seeding. */
  put(row: Row): void {
    this.rows.set(this.keyOf(row), row);
  }
}

/**
 * One transaction's view of a table: its private writes over the committed rows.
 *
 * Under READ COMMITTED the committed side is live (rows committed meanwhile by
 * other units of work become visible to later statements); under REPEATABLE
 * READ it is the snapshot taken when the transaction started. Unique indexes are
 * always checked against the live committed rows, like PostgreSQL does.
 */
export class TableView<Row> {
  private readonly writes = new Map<string, Row>();
  private readonly insertedKeys = new Set<string>();

  constructor(
    private readonly table: Table<Row>,
    private readonly visible: ReadonlyMap<string, Row>,
    private readonly readOnly: boolean,
  ) {}

  get(key: string): Row | undefined {
    return this.writes.get(key) ?? this.visible.get(key);
  }

  /** Every visible row: committed rows overridden by this transaction's writes. */
  rows(): Row[] {
    const merged = new Map(this.visible);
    for (const [key, row] of this.writes) merged.set(key, row);
    return [...merged.values()];
  }

  insert(row: Row): void {
    this.assertWritable('INSERT');
    const key = this.table.keyOf(row);
    if (this.get(key) !== undefined || this.table.get(key) !== undefined) {
      throw new UniqueViolationError(this.table.definition.primaryKey.name);
    }
    this.assertUnique(row, key);
    this.writes.set(key, row);
    this.insertedKeys.add(key);
  }

  update(row: Row): void {
    this.assertWritable('UPDATE');
    const key = this.table.keyOf(row);
    if (this.get(key) === undefined) {
      throw new PermanentInfrastructureError(`Row ${key} does not exist in ${this.table.definition.name}`);
    }
    this.assertUnique(row, key);
    this.writes.set(key, row);
  }

  /** Re-checks this transaction's writes against rows committed meanwhile by other units of work. */
  verifyCommit(): void {
    for (const [key, row] of this.writes) {
      if (this.insertedKeys.has(key) && this.table.get(key) !== undefined) {
        throw new UniqueViolationError(this.table.definition.primaryKey.name);
      }
      this.assertUnique(row, key);
    }
  }

  apply(): void {
    for (const row of this.writes.values()) this.table.put(row);
  }

  private assertUnique(row: Row, key: string): void {
    for (const index of this.table.definition.uniqueIndexes) {
      const value = index.key(row);
      if (value === null) continue;
      for (const [otherKey, other] of this.uniquenessCandidates()) {
        if (otherKey !== key && index.key(other) === value) {
          throw new UniqueViolationError(index.name);
        }
      }
    }
  }

  private *uniquenessCandidates(): Generator<[string, Row]> {
    for (const [key, row] of this.table.live()) {
      if (!this.writes.has(key)) yield [key, row];
    }
    yield* this.writes;
  }

  private assertWritable(statement: string): void {
    if (this.readOnly) {
      throw new PermanentInfrastructureError(`cannot execute ${statement} in a read-only transaction`);
    }
  }
}
