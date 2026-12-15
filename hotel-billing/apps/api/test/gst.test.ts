import { describe, it, expect } from "vitest";
import { computeBill, allocate, financialYear, roundTotal, type EngineInput } from "../src/gst.js";

const L = (id: string, rupees: number, rate = 5) => ({ id, grossPaise: Math.round(rupees * 100), ratePercent: rate });

describe("allocate", () => {
  it("never loses or invents a paise, and is proportional", () => {
    expect(allocate(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(allocate(10, [3, 0, 7])).toEqual([3, 0, 7]);
    expect(allocate(5, [0, 0])).toEqual([5, 0]);
    expect(allocate(0, [4, 5])).toEqual([0, 0]);
  });
});

describe("worked examples (reviewed by hand)", () => {
  it("Rs 700 food at 5%, 10% service charge: tax is on food plus service charge", () => {
    const r = computeBill({ lines: [L("a", 280), L("b", 420)], priceIncludesTax: false, serviceChargePercent: 10 });
    expect(r).toMatchObject({ subtotalPaise: 70000, serviceChargePaise: 7000, taxablePaise: 77000, cgstPaise: 1925, sgstPaise: 1925, exactTotalPaise: 80850 });
    expect(r.totalPaise).toBe(80900);          // 808.50 rounds half up to 809
    expect(r.roundOffPaise).toBe(50);
  });

  it("tax-inclusive prices: the guest pays exactly the menu price", () => {
    const r = computeBill({ lines: [L("a", 105)], priceIncludesTax: true });
    expect(r).toMatchObject({ taxablePaise: 10000, cgstPaise: 250, sgstPaise: 250, totalPaise: 10500, roundOffPaise: 0 });
  });

  it("two tax rates give two slabs; service charge is split between them by value", () => {
    const r = computeBill({ lines: [L("food", 200, 5), L("drink", 100, 18)], priceIncludesTax: false, serviceChargePercent: 10 });
    expect(r.serviceChargePaise).toBe(3000);
    expect(r.slabs).toEqual([
      { ratePercent: 5, taxablePaise: 20000 + 2000, cgstPaise: 550, sgstPaise: 550 },    // 220.00 at 2.5% each = 5.50
      { ratePercent: 18, taxablePaise: 10000 + 1000, cgstPaise: 990, sgstPaise: 990 },   // 110.00 at 9% each
    ]);
    expect(r.exactTotalPaise).toBe(33000 + 1100 + 1980);
  });

  it("percent discount comes off the items before tax and charges", () => {
    const r = computeBill({ lines: [L("a", 500)], priceIncludesTax: false, discount: { kind: "percent", value: 10 }, serviceChargePercent: 10 });
    expect(r).toMatchObject({ discountPaise: 5000, serviceChargePaise: 4500, taxablePaise: 49500, cgstPaise: 1238, sgstPaise: 1238 });   // 12.375 rounds up to 12.38 each
  });

  it("flat discount is spread over the lines in proportion", () => {
    const r = computeBill({ lines: [L("a", 100), L("b", 300)], priceIncludesTax: false, discount: { kind: "flat", value: 4000 } });
    expect(r.lines.map((l) => l.discountPaise)).toEqual([1000, 3000]);
  });

  it("packaging and delivery are taxed like the food; exempt items carry no tax", () => {
    const r = computeBill({ lines: [L("a", 100, 5), L("liquor", 100, 0)], priceIncludesTax: false, packagingPaise: 2000, deliveryPaise: 3000, roundMode: "none" });
    expect(r.slabs).toEqual([{ ratePercent: 0, taxablePaise: 12500, cgstPaise: 0, sgstPaise: 0 }, { ratePercent: 5, taxablePaise: 12500, cgstPaise: 313, sgstPaise: 313 }]);
    expect(r.totalPaise).toBe(25000 + 626);
  });

  it("composition scheme: no tax at all", () => {
    const r = computeBill({ lines: [L("a", 100)], priceIncludesTax: true, composition: true, serviceChargePercent: 10 });
    expect(r).toMatchObject({ cgstPaise: 0, sgstPaise: 0, serviceChargePaise: 1000, totalPaise: 11000 });
  });

  it("round-off modes", () => {
    expect([roundTotal(80850, "nearest_rupee"), roundTotal(80849, "nearest_rupee"), roundTotal(80801, "up"), roundTotal(80899, "down"), roundTotal(80851, "none")]).toEqual([80900, 80800, 80900, 80800, 80851]);
  });

  it("refuses bad input", () => {
    const base: EngineInput = { lines: [L("a", 100)], priceIncludesTax: false };
    expect(() => computeBill({ ...base, lines: [] })).toThrow();
    expect(() => computeBill({ ...base, discount: { kind: "flat", value: 10001 } })).toThrow(/more than the bill/);
    expect(() => computeBill({ ...base, discount: { kind: "percent", value: 101 } })).toThrow();
    expect(() => computeBill({ ...base, lines: [{ id: "x", grossPaise: 10.5, ratePercent: 5 }] })).toThrow();
  });
});

describe("financial year", () => {
  it("runs April to March", () => {
    expect([financialYear("2026-03-31"), financialYear("2026-04-01"), financialYear("2026-12-15"), financialYear("2027-01-01")]).toEqual(["2526", "2627", "2627", "2627"]);
  });
});

// Random bills must always add up. 20,000 cases with a fixed seed, so a failure can be reproduced.
describe("invariants on random bills", () => {
  let seed = 12345; const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
  const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)]!;

  it("everything adds up, for every combination of options", () => {
    for (let n = 0; n < 20000; n++) {
      const count = 1 + Math.floor(rnd() * 6);
      const lines = Array.from({ length: count }, (_, i) => ({ id: `l${i}`, grossPaise: Math.floor(rnd() * 500000), ratePercent: pick([0, 5, 12, 18, 28]) }));
      const subtotal = lines.reduce((a, l) => a + l.grossPaise, 0);
      const input: EngineInput = {
        lines, priceIncludesTax: rnd() < 0.5, composition: rnd() < 0.1, serviceChargePercent: pick([0, 5, 7.5, 10]),
        packagingPaise: rnd() < 0.3 ? Math.floor(rnd() * 5000) : 0, deliveryPaise: rnd() < 0.2 ? Math.floor(rnd() * 8000) : 0,
        roundMode: pick(["nearest_rupee", "none", "up", "down"] as const),
        discount: rnd() < 0.4 ? (rnd() < 0.5 ? { kind: "percent" as const, value: Math.floor(rnd() * 10001) / 100 } : { kind: "flat" as const, value: Math.floor(rnd() * (subtotal + 1)) }) : null,
      };
      const r = computeBill(input);
      const ctx = JSON.stringify(input);
      expect(r.subtotalPaise, ctx).toBe(subtotal);
      expect(r.lines.reduce((a, l) => a + l.discountPaise, 0), ctx).toBe(r.discountPaise);
      expect(r.lines.every((l) => l.netPaise === l.grossPaise - l.discountPaise && l.netPaise >= 0 && l.taxablePaise >= 0), ctx).toBe(true);
      expect(r.slabs.reduce((a, s) => a + s.taxablePaise, 0), ctx).toBe(r.taxablePaise);
      // taxable value of the bill = items' taxable values + all charges
      expect(r.lines.reduce((a, l) => a + l.taxablePaise, 0) + r.serviceChargePaise + r.packagingPaise + r.deliveryPaise, ctx).toBe(r.taxablePaise);
      // the money adds up: taxable + tax = total (the item values already include tax when prices are tax-inclusive)
      const itemNet = r.subtotalPaise - r.discountPaise;
      const expectedExact = input.priceIncludesTax && !input.composition
        ? itemNet + r.serviceChargePaise + r.packagingPaise + r.deliveryPaise + chargeTax(r, input)
        : r.taxablePaise + r.cgstPaise + r.sgstPaise;
      expect(r.exactTotalPaise, ctx).toBe(expectedExact);
      expect(r.totalPaise, ctx).toBe(r.exactTotalPaise + r.roundOffPaise);
      expect(Math.abs(r.roundOffPaise), ctx).toBeLessThan(100);
      expect(Math.abs(r.cgstPaise - r.sgstPaise), ctx).toBeLessThanOrEqual(r.slabs.length);   // CGST and SGST differ only by odd-paise splits
      if (input.composition) expect(r.cgstPaise + r.sgstPaise, ctx).toBe(0);
    }
  });

  it("a tax-inclusive bill with no extras costs exactly the menu price", () => {
    for (let n = 0; n < 5000; n++) {
      const lines = Array.from({ length: 1 + Math.floor(rnd() * 5) }, (_, i) => ({ id: `l${i}`, grossPaise: Math.floor(rnd() * 400000), ratePercent: pick([0, 5, 18]) }));
      const r = computeBill({ lines, priceIncludesTax: true, roundMode: "none" });
      expect(r.totalPaise).toBe(lines.reduce((a, l) => a + l.grossPaise, 0));
    }
  });
});

// Tax on the charges only (tax-inclusive items already carry their own tax inside the item value)
function chargeTax(r: ReturnType<typeof computeBill>, input: EngineInput) {
  const itemTax = r.slabs.reduce((a, s) => a + s.cgstPaise + s.sgstPaise, 0) - r.slabs.reduce((a, s) => a + (s.taxablePaise - 0) * 0, 0);
  const inclTaxInItems = r.lines.reduce((a, l) => a + (l.netPaise - l.taxablePaise), 0);   // tax contained in the item values
  void input;
  return itemTax - inclTaxInItems;
}
