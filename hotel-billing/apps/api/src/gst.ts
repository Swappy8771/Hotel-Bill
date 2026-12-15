/**
 * GST billing engine. A pure function: no database, no clock. Money is integer paise, never floats.
 *
 * ASSUMPTIONS (to be confirmed with a chartered accountant before launch):
 *  A1. Intra-state supply: tax is split equally into CGST and SGST (IGST is not handled yet).
 *  A2. Discount is applied to item values first, spread over the items in proportion to their value.
 *  A3. Service charge is calculated on the value of items after discount (excluding tax), and is taxed
 *      at the same rate as the food it relates to, spread over the rate slabs in proportion.
 *  A4. Packaging and delivery charges are taxed the same way as the service charge (A3).
 *  A5. When menu prices include tax, only the items are tax-inclusive. Charges are added on top, with tax.
 *  A6. Composition scheme: no tax is shown or charged (a "Bill of Supply").
 *  A7. Rounding: tax is rounded to the nearest paise (half up) for each of CGST and SGST per rate slab.
 *      The final total is rounded to the rupee as the hotel chooses. The difference is shown as round-off.
 */

export type RoundMode = "nearest_rupee" | "none" | "up" | "down";
export type EngineLine = { id: string; grossPaise: number; ratePercent: number };
export type Discount = { kind: "percent" | "flat"; value: number };   // percent: 0-100 (two decimals ok). flat: paise
export type EngineInput = {
  lines: EngineLine[]; priceIncludesTax: boolean; composition?: boolean; discount?: Discount | null;
  serviceChargePercent?: number; packagingPaise?: number; deliveryPaise?: number; roundMode?: RoundMode;
};
export type Slab = { ratePercent: number; taxablePaise: number; cgstPaise: number; sgstPaise: number };
export type EngineResult = {
  lines: { id: string; grossPaise: number; discountPaise: number; netPaise: number; taxablePaise: number; ratePercent: number }[];
  slabs: Slab[];
  subtotalPaise: number; discountPaise: number; serviceChargePaise: number; packagingPaise: number; deliveryPaise: number;
  taxablePaise: number; cgstPaise: number; sgstPaise: number; exactTotalPaise: number; roundOffPaise: number; totalPaise: number;
};

const isInt = (n: number) => Number.isSafeInteger(n);
/** Integer division rounding half up, for non-negative numbers. */
const divRound = (n: number, d: number) => Math.floor((n + Math.floor(d / 2)) / d);

/** Splits `total` over `weights` in proportion, with no paise lost or invented (largest remainder). */
export function allocate(total: number, weights: number[]): number[] {
  const out = weights.map(() => 0);
  if (total === 0 || weights.length === 0) return out;
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum === 0) { out[0] = total; return out; }
  const T = BigInt(total), S = BigInt(sum);
  const parts = weights.map((w, i) => ({ i, base: (T * BigInt(w)) / S, rem: (T * BigInt(w)) % S }));
  let left = total - parts.reduce((a, p) => a + Number(p.base), 0);
  for (const p of parts) out[p.i] = Number(p.base);
  for (const p of [...parts].sort((a, b) => (a.rem === b.rem ? a.i - b.i : a.rem > b.rem ? -1 : 1))) { if (left <= 0) break; out[p.i]! += 1; left--; }
  return out;
}

export function roundTotal(exact: number, mode: RoundMode): number {
  if (mode === "none") return exact;
  if (mode === "up") return Math.ceil(exact / 100) * 100;
  if (mode === "down") return Math.floor(exact / 100) * 100;
  return divRound(exact, 100) * 100;
}

export function computeBill(input: EngineInput): EngineResult {
  const { lines } = input;
  if (!lines.length) throw new Error("A bill needs at least one item");
  for (const l of lines) if (!isInt(l.grossPaise) || l.grossPaise < 0 || l.ratePercent < 0 || l.ratePercent > 100) throw new Error("Invalid line");
  const packaging = input.packagingPaise ?? 0, delivery = input.deliveryPaise ?? 0, scPct = input.serviceChargePercent ?? 0;
  if (!isInt(packaging) || packaging < 0 || !isInt(delivery) || delivery < 0 || scPct < 0 || scPct > 100) throw new Error("Invalid charge");

  const gross = lines.map((l) => l.grossPaise);
  const subtotal = gross.reduce((a, b) => a + b, 0);

  // Discount, spread over the items in proportion to their value.
  let discount = 0;
  if (input.discount) {
    const { kind, value } = input.discount;
    if (kind === "percent") { if (value < 0 || value > 100) throw new Error("Discount must be between 0 and 100 percent"); discount = divRound(subtotal * Math.round(value * 100), 10000); }
    else { if (!isInt(value) || value < 0) throw new Error("Invalid discount"); discount = value; }
    if (discount > subtotal) throw new Error("Discount cannot be more than the bill");
  }
  const disc = allocate(discount, gross);
  const net = gross.map((g, i) => g - disc[i]!);

  // Group by tax rate (in hundredths of a percent, so 2.5 is 250).
  const rates = [...new Set(lines.map((l) => Math.round(l.ratePercent * 100)))].sort((a, b) => a - b);
  const slabNet = rates.map((r) => lines.reduce((a, l, i) => a + (Math.round(l.ratePercent * 100) === r ? net[i]! : 0), 0));
  const composition = !!input.composition;
  const itemTaxable = rates.map((r, k) => composition || r === 0 ? slabNet[k]! : input.priceIncludesTax ? divRound(slabNet[k]! * 10000, 10000 + r) : slabNet[k]!);

  // Charges are worked out on the tax-free value of the items, then spread over the rate slabs.
  const base = itemTaxable.reduce((a, b) => a + b, 0);
  const serviceCharge = divRound(base * Math.round(scPct * 100), 10000);
  const chargeParts = [serviceCharge, packaging, delivery].map((c) => allocate(c, itemTaxable));
  const chargesSlab = rates.map((_, k) => chargeParts.reduce((a, p) => a + p[k]!, 0));

  const slabs: Slab[] = [], slabTotals: number[] = [];
  rates.forEach((r, k) => {
    const rate = composition ? 0 : r;
    const chargeTaxable = chargesSlab[k]!, taxable = itemTaxable[k]! + chargeTaxable;
    let cgst = 0, sgst = 0, total: number;
    if (rate === 0) total = slabNet[k]! + chargeTaxable;
    else if (input.priceIncludesTax) {
      const itemTax = slabNet[k]! - itemTaxable[k]!;
      const cgstI = divRound(itemTax, 2), cgstC = divRound(chargeTaxable * rate, 20000);
      cgst = cgstI + cgstC; sgst = (itemTax - cgstI) + cgstC;
      total = slabNet[k]! + chargeTaxable + 2 * cgstC;
    } else {
      cgst = sgst = divRound(taxable * rate, 20000);
      total = taxable + cgst + sgst;
    }
    slabs.push({ ratePercent: rate / 100, taxablePaise: taxable, cgstPaise: cgst, sgstPaise: sgst });
    slabTotals.push(total);
  });

  // Per-line taxable value, so the lines on the bill add up to the slab totals exactly.
  const lineTaxable = new Array<number>(lines.length).fill(0);
  rates.forEach((r, k) => {
    const idx = lines.map((l, i) => (Math.round(l.ratePercent * 100) === r ? i : -1)).filter((i) => i >= 0);
    const parts = allocate(itemTaxable[k]!, idx.map((i) => net[i]!));
    idx.forEach((i, j) => (lineTaxable[i] = parts[j]!));
  });

  const exact = slabTotals.reduce((a, b) => a + b, 0);
  const total = roundTotal(exact, input.roundMode ?? "nearest_rupee");
  return {
    lines: lines.map((l, i) => ({ id: l.id, grossPaise: gross[i]!, discountPaise: disc[i]!, netPaise: net[i]!, taxablePaise: lineTaxable[i]!, ratePercent: composition ? 0 : l.ratePercent })),
    slabs, subtotalPaise: subtotal, discountPaise: discount, serviceChargePaise: serviceCharge, packagingPaise: packaging, deliveryPaise: delivery,
    taxablePaise: slabs.reduce((a, s) => a + s.taxablePaise, 0), cgstPaise: slabs.reduce((a, s) => a + s.cgstPaise, 0), sgstPaise: slabs.reduce((a, s) => a + s.sgstPaise, 0),
    exactTotalPaise: exact, roundOffPaise: total - exact, totalPaise: total,
  };
}

/** Indian financial year label for a date, e.g. 2026-04-01 to 2027-03-31 is "2627". */
export function financialYear(isoDate: string): string {
  const [y, m] = isoDate.split("-").map(Number) as [number, number];
  const start = m >= 4 ? y : y - 1;
  return `${String(start % 100).padStart(2, "0")}${String((start + 1) % 100).padStart(2, "0")}`;
}
