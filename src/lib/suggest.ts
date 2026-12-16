/** Edit distance where swapping two neighboring letters counts as one edit. */
export function editDistance(a: string, b: string): number {
  const rows: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) rows[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
      }
    }
  }
  return rows[a.length][b.length];
}

/** The candidate `input` was most likely meant to be, or `undefined` when none is close. */
export function suggest(input: string, candidates: readonly string[]): string | undefined {
  const text = input.toLowerCase();
  const limit = Math.max(1, Math.floor(text.replace(/^-+/, "").length / 3));
  let best: { candidate: string; distance: number } | undefined;
  for (const candidate of candidates) {
    const distance = editDistance(text, candidate.toLowerCase());
    if (distance <= limit && (!best || distance < best.distance)) best = { candidate, distance };
  }
  if (best) return best.candidate;
  // "type" -> "typescript", but only when nothing else starts the same way.
  const longer = text.replace(/^-+/, "").length >= 3 ? candidates.filter((c) => c.toLowerCase().startsWith(text)) : [];
  return longer.length === 1 ? longer[0] : undefined;
}

/** `"oxlnt" (did you mean "oxlint"?)`. */
export function withSuggestion(input: string, candidates: readonly string[]): string {
  const match = suggest(input, candidates);
  return match ? `${input} (did you mean ${match}?)` : input;
}
