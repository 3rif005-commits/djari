/**
 * Stack several tables into one, columns matched by name (a column a table doesn't have is empty for its rows), with a column that says which table each row came from. For monthly exports to consolidate.
 * @param {tables} tables The tables to stack, two or more.
 * @param {text} [source_column] The name of the column that says where each row came from (default source).
 * @returns One table with every row, and the source column first.
 * @effect compute
 */
function stack_tables(input, lib) {
  const names = input.tables || [];
  if (names.length < 2) lib.stop("Give two tables or more.");
  const col = typeof input.source_column === "string" && input.source_column.trim() ? input.source_column.trim() : "source";
  const ts = names.map((n) => lib.table(n));
  if (ts.some((t) => t.columns.some((c) => c.name === col))) lib.stop(`A table already has a column ${col}: choose another source_column.`);
  // A column with different types in different tables: whole numbers and decimals stack as
  // decimals, dates and date-times as date-times; anything else mixed stacks as text.
  const types = new Map();
  for (const t of ts) for (const c of t.columns) {
    if (!types.has(c.name)) types.set(c.name, new Set());
    types.get(c.name).add(c.type);
  }
  const within = (set, family) => [...set].every((x) => family.includes(x));
  const target = (name) => {
    const set = types.get(name);
    if (set.size === 1 || within(set, ["integer", "decimal"])) return null;
    if (within(set, ["date", "datetime"])) return "TIMESTAMP";
    return "VARCHAR";
  };
  const parts = ts.map((t) => `SELECT ? AS ${lib.q(col)}, ${t.columns.map((c) => {
    const to = target(c.name);
    return to ? `CAST(${lib.q(c.name)} AS ${to}) AS ${lib.q(c.name)}` : lib.q(c.name);
  }).join(", ")} FROM ${t.name}`);
  return lib.result(parts.join(" UNION ALL BY NAME "), ts.map((t) => t.label));
}
