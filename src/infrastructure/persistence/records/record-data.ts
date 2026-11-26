/**
 * Every data property of a persistence record, all of them required.
 *
 * Records declare their fields with `declare` (no initializers, so the ORM can
 * instantiate them without arguments) and are always built through `of(data)`,
 * which makes the compiler check that no column is forgotten.
 */
export type RecordData<T> = { -readonly [K in keyof T]: T[K] };
