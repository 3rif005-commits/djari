/**
 * Totals of orders for each month of a date column: how many orders, the quantity and the amount.
 * @param {table} table The orders table.
 * @param {column of table} date The shipping date column.
 * @param {column of table} quantity The quantity column (a whole number).
 * @param {column of table} amount The amount column (a number).
 * @returns One row per month: month, orders, quantity, amount.
 * @effect compute
 */
function orders_per_month(input, lib) {
  const t = lib.table(input.table);
  const d = lib.column(t, input.date);
  const q = lib.column(t, input.quantity);
  const a = lib.column(t, input.amount);
  if (d.type !== "date" && d.type !== "datetime") lib.stop("The date column must hold dates.");
  return lib.result(`SELECT strftime(date_trunc('month', ${lib.q(d.name)}), '%Y-%m') AS month, count(*) AS orders, sum(${lib.q(q.name)}) AS quantity, round(sum(${lib.q(a.name)}), 2) AS amount FROM ${t.name} GROUP BY 1 ORDER BY 1`);
}
