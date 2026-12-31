/**
 * PostgreSQL's extended protocol sends the bind-parameter count as a 16-bit
 * integer, so one statement takes at most 65,535 parameters. Past that the
 * count wraps and the server rejects the statement with 08P01 ("bind message
 * has N parameter formats but 0 parameters").
 */
export const MAX_BIND_PARAMS = 65_535;

/** How many rows of `columns` bind parameters fit in one statement. */
export function rowsPerInsert(columns: number, maxParams: number = MAX_BIND_PARAMS): number {
  if (!Number.isInteger(columns) || columns < 1) {
    throw new Error(`An insert needs a positive whole number of columns, got ${columns}`);
  }
  const rows = Math.floor(maxParams / columns);
  if (rows < 1) {
    throw new Error(`A row of ${columns} columns exceeds the ${maxParams} bind parameter limit`);
  }
  return rows;
}

/** Splits rows into consecutive batches that each stay within the bind-parameter limit. */
export function insertBatches<T>(
  rows: readonly T[],
  columns: number,
  maxParams: number = MAX_BIND_PARAMS,
): T[][] {
  const size = rowsPerInsert(columns, maxParams);
  const batches: T[][] = [];
  for (let start = 0; start < rows.length; start += size) {
    batches.push(rows.slice(start, start + size));
  }
  return batches;
}

/** `($1, $2), ($3, $4), …` for `rows` rows of `columns` parameters, numbered from $1. */
export function valuesPlaceholders(rows: number, columns: number): string {
  return Array.from(
    { length: rows },
    (_, row) =>
      `(${Array.from({ length: columns }, (__, column) => `$${row * columns + column + 1}`).join(', ')})`,
  ).join(', ');
}
