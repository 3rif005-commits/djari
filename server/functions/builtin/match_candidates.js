/**
 * For each source key not found exactly in the target, propose the closest target keys with a score from 0 to 100 (Jaro-Winkler similarity), for a person to accept or reject in a review. Nothing is accepted automatically.
 * @param {table} source The table whose keys weren't found.
 * @param {columns of source} source_keys The key columns of the source, in order.
 * @param {table} target The table to look in.
 * @param {columns of target} target_keys The key columns of the target, in the same order.
 * @param {number} [threshold] The lowest score proposed, 0 to 100 (default 85).
 * @param {number} [top] How many candidates per key at most (default 3).
 * @param {boolean} [ignore_case] Ignore upper and lower case (default yes).
 * @param {boolean} [ignore_accents] Ignore accents (default yes).
 * @returns One row per proposed pair: pair, value, candidate, score, rank, key, candidate_key.
 * @effect compute
 */
function match_candidates(input, lib) {
  const s = lib.table(input.source), t = lib.table(input.target);
  const sk = input.source_keys || [], tk = input.target_keys || [];
  if (!sk.length) lib.stop("Give the source key columns.");
  if (sk.length !== tk.length) lib.stop("Give as many target key columns as source key columns, in the same order.");
  const threshold = input.threshold === undefined || input.threshold === null || input.threshold === "" ? 85 : Number(input.threshold);
  const top = input.top === undefined || input.top === null || input.top === "" ? 3 : Math.floor(Number(input.top));
  if (!(threshold >= 0 && threshold <= 100)) lib.stop("threshold is a score from 0 to 100.");
  if (!(top >= 1 && top <= 20)) lib.stop("top is a number from 1 to 20.");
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
  // What a person reads: the key's columns as they are in the file.
  const shown = (tab, cols) => `concat_ws(' | ', ${cols.map((n) => `trim(CAST(${lib.q(lib.column(tab, n).name)} AS VARCHAR))`).join(", ")})`;
  const a = `SELECT k, any_value(d) AS d FROM (SELECT ${key(s, sk)} AS k, ${shown(s, sk)} AS d FROM ${s.name}) WHERE k IS NOT NULL GROUP BY k`;
  const b = `SELECT k, any_value(d) AS d FROM (SELECT ${key(t, tk)} AS k, ${shown(t, tk)} AS d FROM ${t.name}) WHERE k IS NOT NULL GROUP BY k`;
  const u = `SELECT * FROM (${a}) x WHERE NOT EXISTS (SELECT 1 FROM (${b}) y WHERE y.k = x.k)`;
  // Every unmatched key is scored against every target key: keep that bounded.
  const n = lib.read(`SELECT (SELECT count(*) FROM (${u})) * (SELECT count(*) FROM (${b}))`)[0][0];
  if (n > 25000000) lib.stop("Too many pairs to score (more than 25 million): filter the tables first.");
  const sql = `WITH u AS (${u}), b AS (${b}),
c AS (SELECT u.d AS value, b.d AS candidate, round(jaro_winkler_similarity(u.k, b.k) * 100, 1) AS score, u.k AS key, b.k AS candidate_key FROM u CROSS JOIN b),
r AS (SELECT *, row_number() OVER (PARTITION BY key ORDER BY score DESC, candidate) AS rank FROM c WHERE score >= ?)
SELECT row_number() OVER (ORDER BY value, rank) AS pair, value, candidate, score, rank, key, candidate_key FROM r WHERE rank <= ? ORDER BY value, rank`;
  return lib.result(sql, [threshold, top]);
}
