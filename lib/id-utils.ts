export function generateId(): string {
  return Math.random().toString(36).slice(2, 9);
}

export function labelToId(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .trim()
    .replace(/\s+/g, "_")
    .slice(0, 40);
}

/**
 * Returns `base` if it's free, otherwise appends `_2`, `_3`, … until it doesn't
 * collide with anything in `taken`. Used so label-derived ids stay unique.
 */
export function uniqueId(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  if (!used.has(base)) return base;
  let n = 2;
  while (used.has(`${base}_${n}`)) n++;
  return `${base}_${n}`;
}
