// D3.6 · A line diff for the Compare view: which lines only the disk has,
// which only yours has, and which both share.
export type DiffLine = { kind: "same" | "disk" | "mine"; text: string };

export function lineDiff(disk: string, mine: string): DiffLine[] {
  const a = disk.split("\n"), b = mine.split("\n");
  // Long notes: skip the shared start and end, then LCS on the middle.
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length, eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  const A = a.slice(s, ea), B = b.slice(s, eb);
  const out: DiffLine[] = a.slice(0, s).map((text) => ({ kind: "same", text }));
  if (A.length * B.length > 4_000_000) {
    // Loops, not push(...many): a spread of 100,000s of lines overflows the stack (D6.4).
    for (const text of A) out.push({ kind: "disk", text });
    for (const text of B) out.push({ kind: "mine", text });
  } else {
    const L = Array.from({ length: A.length + 1 }, () => new Uint32Array(B.length + 1));
    for (let i = A.length - 1; i >= 0; i--) for (let j = B.length - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    let i = 0, j = 0;
    while (i < A.length && j < B.length) {
      if (A[i] === B[j]) { out.push({ kind: "same", text: A[i] }); i++; j++; }
      else if (L[i + 1][j] >= L[i][j + 1]) out.push({ kind: "disk", text: A[i++] });
      else out.push({ kind: "mine", text: B[j++] });
    }
    while (i < A.length) out.push({ kind: "disk", text: A[i++] });
    while (j < B.length) out.push({ kind: "mine", text: B[j++] });
  }
  for (const text of a.slice(ea)) out.push({ kind: "same", text });
  return out;
}
