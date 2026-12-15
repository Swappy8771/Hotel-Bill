export type GroupRule = { id: string; name: string; min: number; max: number; addons: Map<string, { name: string; pricePaise: number; available: boolean }> };

/**
 * Checks the add-ons a guest picked for one item against its add-on groups.
 * Pure function: the order sprint calls it before accepting an order line.
 */
export function checkSelection(groups: GroupRule[], selected: string[]): { ok: boolean; errors: string[]; totalPaise: number } {
  const errors: string[] = []; let totalPaise = 0;
  if (new Set(selected).size !== selected.length) errors.push("The same add-on was selected twice");
  const counts = new Map<string, number>();
  for (const id of new Set(selected)) {
    const g = groups.find((x) => x.addons.has(id));
    if (!g) { errors.push("An add-on does not belong to this item"); continue; }
    const a = g.addons.get(id)!;
    if (!a.available) errors.push(`${a.name} is not available`);
    counts.set(g.id, (counts.get(g.id) ?? 0) + 1); totalPaise += a.pricePaise;
  }
  for (const g of groups) {
    const n = counts.get(g.id) ?? 0;
    if (n < g.min) errors.push(`${g.name}: choose at least ${g.min}`);
    if (n > g.max) errors.push(`${g.name}: choose at most ${g.max}`);
  }
  return { ok: errors.length === 0, errors, totalPaise };
}
