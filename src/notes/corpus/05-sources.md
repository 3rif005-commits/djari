---
id: sources
title: Sources and embeds
sources: [464dce8c9483, ee128069a5c7]
---

The best month was [July, B2:C7](src://464dce8c9483#table=0&r=B2:C7), see also [budget Q3](src://ee128069a5c7#table=1).

```table
file: sales-50k.csv
table: 0
title: North, best first
columns: region, revenue
filter: {"column":"region","op":"eq","value":"North"}
sort: revenue desc
limit: 10
```

```table
result: r_12
```

```table
file: budget.xlsx
table: 1
columns: ["Month, name","Cost"]
sort: [{"column":"Cost asc","dir":"desc"}]
view: grid
```
