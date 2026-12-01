// Exam-day checklist ticks saved in localStorage. Client-safe, no imports.

/**
 * Read saved ticks. Current saves are item texts. Legacy saves are positions in the list as it was
 * then; they are resolved against `items` (best effort) and `migrated` tells the caller to re-save.
 * Anything malformed yields no ticks.
 */
export function restoreTicks(saved: unknown, items: readonly string[]): { ticked: Set<string>; migrated: boolean } {
  if (!Array.isArray(saved)) return { ticked: new Set(), migrated: false };
  const ticked = new Set<string>();
  let migrated = false;
  for (const x of saved) {
    if (typeof x === "string") ticked.add(x);
    else if (typeof x === "number" && Number.isInteger(x) && x >= 0 && x < items.length) {
      ticked.add(items[x]);
      migrated = true;
    } else if (typeof x === "number") migrated = true;
  }
  return { ticked, migrated };
}
