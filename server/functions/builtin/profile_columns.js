/**
 * Profile a table's columns: for each column its type, how many cells are filled and empty, and how many different values it has. Counts only.
 * @param {table} table The table.
 * @returns One row per column: position, column, type, rows, filled, empty, distinct_values.
 * @effect compute
 */
function profile_columns(input, lib) {
  const t = lib.table(input.table);
  if (!t.columns.length) lib.stop("The table has no columns.");
  const params = [];
  const parts = t.columns.map((c, i) => {
    params.push(c.name, c.type);
    const v = `NULLIF(trim(CAST(${lib.q(c.name)} AS VARCHAR)), '')`;
    return `SELECT ${i + 1} AS position, ? AS ${lib.q("column")}, ? AS type, count(*) AS rows, count(${v}) AS filled, count(*) - count(${v}) AS empty, count(DISTINCT ${v}) AS distinct_values FROM ${t.name}`;
  });
  return lib.result(`SELECT * FROM (${parts.join(" UNION ALL ")}) ORDER BY position`, params);
}
