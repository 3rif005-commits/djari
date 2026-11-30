/**
 * Compare the values of one column across several tables: for each value, how many times it is in each table and a status (in all, only in one table, in some). Empty cells never match.
 * @param {tables} tables The tables to compare, two or more.
 * @param {columns} columns The column to compare in each table, in the same order as the tables.
 * @param {boolean} [ignore_case] Ignore upper and lower case (default yes).
 * @param {boolean} [ignore_accents] Ignore accents, é is e (default yes).
 * @returns One row per value: the value, its count in each table, and a status.
 * @effect compute
 */
function compare_values(input, lib) {
  const names = input.tables || [];
  const cols = input.columns || [];
  if (names.length < 2) lib.stop("Give two tables or more.");
  if (cols.length !== names.length) lib.stop("Give one column per table, in the same order as the tables.");
  const o = { case: input.ignore_case !== false, accents: input.ignore_accents !== false };
  const norm = (c) => {
    let e = `regexp_replace(trim(CAST(${c} AS VARCHAR)), '[[:space:]]+', ' ', 'g')`;
    if (o.accents) e = `strip_accents(${e})`;
    if (o.case) e = `lower(${e})`;
    return `NULLIF(${e}, '')`;
  };
  const parts = names.map((n, i) => {
    const t = lib.table(n);
    const c = lib.column(t, cols[i]);
    return { t, c };
  });
  // One count column per table, named after it (made unique).
  const labels = [];
  for (const p of parts) {
    let l = p.t.label, k = 2;
    while (labels.includes(l)) l = `${p.t.label} (${k++})`;
    labels.push(l);
  }
  const all = parts.map((p, i) => `SELECT ${i} AS f, ${norm(lib.q(p.c.name))} AS k, trim(CAST(${lib.q(p.c.name)} AS VARCHAR)) AS v FROM ${p.t.name}`).join(" UNION ALL ");
  const counts = labels.map((l, i) => `count(*) FILTER (WHERE f = ${i}) AS ${lib.q(`${l} count`)}`).join(", ");
  const present = labels.map((l) => `(CASE WHEN ${lib.q(`${l} count`)} > 0 THEN 1 ELSE 0 END)`).join(" + ");
  const only = labels.map((l, i) => `WHEN ${lib.q(`${l} count`)} > 0 THEN ?`).join(" ");
  const sql = `SELECT *, CASE WHEN ${present} = ${labels.length} THEN 'in all' WHEN ${present} = 1 THEN 'only in ' || (CASE ${only} END) ELSE 'in some' END AS status
FROM (SELECT any_value(v) AS value, ${counts} FROM (${all}) WHERE k IS NOT NULL GROUP BY k)
ORDER BY status, value`;
  return lib.result(sql, labels);
}
