import { Receipt } from "./escpos.js";

export type BillView = {
  id: string; invoiceNo: string; status: string; issuedAt: Date | string; priceIncludesTax: boolean; composition: boolean;
  outletName: string; where: string; captain?: string | null; printCount: number;
  seller: { name: string; gstin: string | null; fssai: string | null; address: string | null };
  customer: { name?: string; gstin?: string } | null;
  lines: { name: string; variantName: string | null; addons: string | null; qty: number; unitPricePaise: number; grossPaise: number; discountPaise: number; ratePercent: number }[];
  taxes: { ratePercent: number; taxablePaise: number; cgstPaise: number; sgstPaise: number }[];
  subtotalPaise: number; discountPaise: number; discountReason: string | null; serviceChargePercent: number; serviceChargePaise: number;
  packagingPaise: number; deliveryPaise: number; taxablePaise: number; cgstPaise: number; sgstPaise: number; roundOffPaise: number; totalPaise: number;
  cancelReason?: string | null;
};

export const money = (p: number) => `${p < 0 ? "-" : ""}${Math.floor(Math.abs(p) / 100)}.${String(Math.abs(p) % 100).padStart(2, "0")}`;
const SAC = "996331";   // restaurant and outdoor catering services. ASSUMPTION: confirm with the CA.
const when = (d: Date | string) => new Date(d).toLocaleString("en-GB", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
const title = (b: BillView) => b.composition ? "BILL OF SUPPLY" : "TAX INVOICE";

export function renderBillEscPos(b: BillView, paperMm: 58 | 80): Buffer {
  const r = new Receipt(paperMm);
  r.align("center").bold(true).size(true).wrap(b.seller.name).size(false).bold(false);
  if (b.seller.address) r.wrap(b.seller.address);
  if (b.seller.gstin) r.line(`GSTIN: ${b.seller.gstin}`);
  if (b.seller.fssai) r.line(`FSSAI: ${b.seller.fssai}`);
  r.bold(true).line(title(b)).bold(false);
  if (b.status === "cancelled") r.bold(true).line("*** CANCELLED ***").bold(false);
  if (b.printCount > 0) r.bold(true).line(`DUPLICATE COPY ${b.printCount}`).bold(false);
  r.align("left").rule();
  r.twoCol(`Bill: ${b.invoiceNo}`, "").twoCol(b.where, when(b.issuedAt));
  if (b.customer?.name) r.line(`Customer: ${b.customer.name}`);
  if (b.customer?.gstin) r.line(`Customer GSTIN: ${b.customer.gstin}`);
  r.rule();
  for (const l of b.lines) {
    r.wrap(`${l.qty} x ${l.name}${l.variantName ? ` (${l.variantName})` : ""}`);
    if (l.addons) r.wrap(`+ ${l.addons}`, 3);
    r.twoCol(`   ${l.qty} @ ${money(l.unitPricePaise)}`, money(l.grossPaise));
  }
  r.rule();
  r.twoCol("Subtotal", money(b.subtotalPaise));
  if (b.discountPaise) r.twoCol("Discount", `-${money(b.discountPaise)}`);
  if (b.serviceChargePaise) r.twoCol(`Service charge ${b.serviceChargePercent}%`, money(b.serviceChargePaise));
  if (b.packagingPaise) r.twoCol("Packaging", money(b.packagingPaise));
  if (b.deliveryPaise) r.twoCol("Delivery", money(b.deliveryPaise));
  if (!b.composition) {
    r.rule();
    r.line(`SAC ${SAC}`);
    for (const t of b.taxes.filter((x) => x.ratePercent > 0)) {
      r.twoCol(`Taxable @${t.ratePercent}%`, money(t.taxablePaise));
      r.twoCol(`  CGST ${t.ratePercent / 2}%`, money(t.cgstPaise)); r.twoCol(`  SGST ${t.ratePercent / 2}%`, money(t.sgstPaise));
    }
  }
  if (b.roundOffPaise) r.twoCol("Round off", money(b.roundOffPaise));
  r.rule("=").bold(true).size(true).twoCol("TOTAL", `Rs ${money(b.totalPaise)}`).size(false).bold(false).rule("=");
  if (b.priceIncludesTax && !b.composition) r.line("Menu prices include GST");
  r.align("center").line("Thank you. Visit again!");
  return r.cut().build();
}

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** A4 invoice as a web page. The browser prints it or saves it as a PDF. Every value is escaped. */
export function renderBillHtml(b: BillView): string {
  const rows = b.lines.map((l) => `<tr><td>${esc(l.name)}${l.variantName ? ` (${esc(l.variantName)})` : ""}${l.addons ? `<br><small>+ ${esc(l.addons)}</small>` : ""}</td><td class="n">${l.qty}</td><td class="n">${money(l.unitPricePaise)}</td><td class="n">${l.discountPaise ? money(l.discountPaise) : ""}</td><td class="n">${b.composition ? "" : l.ratePercent + "%"}</td><td class="n">${money(l.grossPaise)}</td></tr>`).join("");
  const tax = b.composition ? "" : `<h3>Tax summary (SAC ${SAC})</h3><table><tr><th>Rate</th><th class="n">Taxable value</th><th class="n">CGST</th><th class="n">SGST</th></tr>${
    b.taxes.map((t) => `<tr><td>${t.ratePercent}%</td><td class="n">${money(t.taxablePaise)}</td><td class="n">${money(t.cgstPaise)}</td><td class="n">${money(t.sgstPaise)}</td></tr>`).join("")}</table>`;
  const line = (label: string, p: number, show = true) => (show ? `<tr><td>${label}</td><td class="n">${money(p)}</td></tr>` : "");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(b.invoiceNo)}</title><style>
  body{font:14px system-ui,sans-serif;margin:24px;color:#111}table{width:100%;border-collapse:collapse;margin:8px 0}th,td{padding:6px;border-bottom:1px solid #ddd;text-align:left}
  .n{text-align:right}h1{margin:0}.top{display:flex;justify-content:space-between}.tot td{font-weight:700;font-size:16px;border-top:2px solid #111}.stamp{color:#c0392b;font-weight:700;font-size:20px}
  @media print{body{margin:0}}</style></head><body>
  <div class="top"><div><h1>${esc(b.seller.name)}</h1>${b.seller.address ? `<div>${esc(b.seller.address)}</div>` : ""}${b.seller.gstin ? `<div>GSTIN: ${esc(b.seller.gstin)}</div>` : ""}${b.seller.fssai ? `<div>FSSAI: ${esc(b.seller.fssai)}</div>` : ""}</div>
  <div style="text-align:right"><h2 style="margin:0">${title(b)}</h2><div>No: <b>${esc(b.invoiceNo)}</b></div><div>${esc(when(b.issuedAt))}</div><div>${esc(b.where)}</div></div></div>
  ${b.status === "cancelled" ? `<p class="stamp">CANCELLED${b.cancelReason ? ": " + esc(b.cancelReason) : ""}</p>` : ""}${b.printCount > 0 ? `<p class="stamp">DUPLICATE COPY</p>` : ""}
  ${b.customer?.name || b.customer?.gstin ? `<p>Billed to: ${esc(b.customer?.name ?? "")} ${b.customer?.gstin ? "GSTIN " + esc(b.customer.gstin) : ""}</p>` : ""}
  <table><tr><th>Item</th><th class="n">Qty</th><th class="n">Rate</th><th class="n">Discount</th><th class="n">GST</th><th class="n">Amount</th></tr>${rows}</table>
  <table style="width:50%;margin-left:auto">${line("Subtotal", b.subtotalPaise)}${line("Discount", -b.discountPaise, !!b.discountPaise)}${line(`Service charge ${b.serviceChargePercent}%`, b.serviceChargePaise, !!b.serviceChargePaise)}
  ${line("Packaging", b.packagingPaise, !!b.packagingPaise)}${line("Delivery", b.deliveryPaise, !!b.deliveryPaise)}${b.composition ? "" : line("CGST", b.cgstPaise)}${b.composition ? "" : line("SGST", b.sgstPaise)}
  ${line("Round off", b.roundOffPaise, !!b.roundOffPaise)}<tr class="tot"><td>Total</td><td class="n">Rs ${money(b.totalPaise)}</td></tr></table>
  ${tax}${b.priceIncludesTax && !b.composition ? "<p><small>Menu prices include GST.</small></p>" : ""}</body></html>`;
}
