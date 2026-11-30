/**
 * Look up each row of a source table in a target table by a key of one or more columns, like XLOOKUP, and bring back target columns. Keys are compared trimmed, and by default without case or accents; an empty key never matches. Each row gets a status: found, not found, empty key, or which duplicate it took.
 * @param {table} source The table whose rows are looked up.
 * @param {columns of source} source_keys The key columns of the source, in order.
 * @param {table} target The table to look in.
 * @param {columns of target} target_keys The key columns of the target, in the same order.
 * @param {columns of target} bring The target columns to bring back.
 * @param {choice first|last|flag|all} [duplicates] When the target has the key several times: take the first, the last, the first and flag it, or all of them (default first).
 * @param {text} [not_found] Text to put in the brought columns when the key isn't found (default: empty).
 * @param {boolean} [ignore_case] Ignore upper and lower case (default yes).
 * @param {boolean} [ignore_accents] Ignore accents (default yes).
 * @param {table} [review] Accepted pairs from a review of match_candidates: a source key that isn't found uses its accepted target key.
 * @returns The source rows with the brought columns, the key and a status.
 * @effect compute
 */
function lookup(input, lib) {
  const s = lib.table(input.source), t = lib.table(input.target);
  const sk = input.source_keys || [], tk = input.target_keys || [];
  const bring = input.bring || [];
  if (!sk.length) lib.stop("Give the source key columns.");
  if (sk.length !== tk.length) lib.stop("Give as many target key columns as source key columns, in the same order.");
  if (!bring.length) lib.stop("Give the target columns to bring back.");
  const dup = input.duplicates || "first";
  if (!["first", "last", "flag", "all"].includes(dup)) lib.stop("duplicates is first, last, flag or all.");
  const o = { case: input.ignore_case !== false, accents: input.ignore_accents !== false };
  const norm = (c) => {
    let e = `regexp_replace(trim(CAST(${c} AS VARCHAR)), '[[:space:]]+', ' ', 'g')`;
    if (o.accents) e = `strip_accents(${e})`;
    if (o.case) e = `lower(${e})`;
    return `NULLIF(${e}, '')`;
  };
  const key = (tab, cols) => {
    const parts = cols.map((n) => norm(lib.q(lib.column(tab, n).name)));
    return parts.length === 1 ? parts[0] : `CASE WHEN ${parts.map((p) => `${p} IS NULL`).join(" OR ")} THEN NULL ELSE concat_ws(' | ', ${parts.join(", ")}) END`;
  };
  // Brought columns keep their names; one the source already has gets " (target)".
  const free = (n) => (s.columns.some((c) => c.name === n) ? `lookup ${n}` : n);
  const keyName = free("key"), statusName = free("status");
  const taken = new Set(s.columns.map((c) => c.name).concat([keyName, statusName]));
  const out = bring.map((n) => {
    const c = lib.column(t, n);
    let as = c.name;
    if (taken.has(as)) as = `${c.name} (target)`;
    taken.add(as);
    return { c, as };
  });
  const params = [];
  const notFound = typeof input.not_found === "string" && input.not_found !== "" ? input.not_found : null;
  const brought = out.map((b, i) => {
    if (notFound === null) return `tg.${lib.q(`b${i}`)} AS ${lib.q(b.as)}`;
    params.push(notFound);
    return `CASE WHEN tg.__k IS NULL THEN ? ELSE CAST(tg.${lib.q(`b${i}`)} AS VARCHAR) END AS ${lib.q(b.as)}`;
  }).join(", ");
  let mapped = "src.__k AS __k2, FALSE AS __via";
  let from = "src";
  if (input.review) {
    const r = lib.table(input.review);
    lib.column(r, "key"); lib.column(r, "candidate_key");
    // Only a key that isn't found exactly uses its accepted pair.
    from = `src LEFT JOIN (SELECT DISTINCT __k AS __f FROM tg0 WHERE __k IS NOT NULL) f ON f.__f = src.__k
  LEFT JOIN (SELECT key AS __from, any_value(candidate_key) AS __to FROM ${r.name} GROUP BY key) m ON m.__from = src.__k`;
    mapped = "CASE WHEN f.__f IS NULL AND m.__to IS NOT NULL THEN m.__to ELSE src.__k END AS __k2, (f.__f IS NULL AND m.__to IS NOT NULL) AS __via";
  }
  const pick = { first: "tg.__i = 1", last: "tg.__i = tg.__n", flag: "tg.__i = 1", all: "TRUE" }[dup];
  const dupText = {
    first: "'duplicate: took the first of ' || tg.__n",
    last: "'duplicate: took the last of ' || tg.__n",
    flag: "'duplicate: ' || tg.__n || ' matches'",
    all: "'duplicate: ' || tg.__i || ' of ' || tg.__n",
  }[dup];
  const sql = `WITH src AS (SELECT *, row_number() OVER () AS __row, ${key(s, sk)} AS __k FROM ${s.name}),
tg0 AS (SELECT ${out.map((b, i) => `${lib.q(b.c.name)} AS ${lib.q(`b${i}`)}`).join(", ")}, ${key(t, tk)} AS __k, row_number() OVER () AS __o FROM ${t.name}),
tg AS (SELECT *, row_number() OVER (PARTITION BY __k ORDER BY __o) AS __i, count(*) OVER (PARTITION BY __k) AS __n FROM tg0 WHERE __k IS NOT NULL),
s2 AS (SELECT src.*, ${mapped} FROM ${from})
SELECT s2.* EXCLUDE (__row, __k, __k2, __via), ${brought}, s2.__k2 AS ${lib.q(keyName)},
  CASE WHEN s2.__k2 IS NULL THEN 'empty key' WHEN tg.__k IS NULL THEN 'not found' WHEN tg.__n > 1 THEN ${dupText} WHEN s2.__via THEN 'found through the review' ELSE 'found' END AS ${lib.q(statusName)}
FROM s2 LEFT JOIN tg ON tg.__k = s2.__k2 AND ${pick}
ORDER BY s2.__row, tg.__i`;
  return lib.result(sql, params);
}
