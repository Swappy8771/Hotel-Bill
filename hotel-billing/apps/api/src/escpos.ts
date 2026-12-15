// Builds ready-to-print ESC/POS bytes. All ticket layout lives here, on the server, so a layout fix
// ships once for every hotel and the print agent stays a dumb pipe to the printer.
const ESC = 0x1b, GS = 0x1d, LF = 0x0a;

export class Receipt {
  private parts: number[] = [];
  constructor(public readonly paperMm: 58 | 80) { this.parts.push(ESC, 0x40); }          // initialise
  get cols() { return this.paperMm === 58 ? 32 : 48; }
  private raw(...b: number[]) { this.parts.push(...b); return this; }
  // The standard printer code page is ASCII only. Other characters print as "?" (Hindi etc. needs image printing, planned).
  private text(s: string) { for (const ch of s) this.parts.push(ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) < 127 ? ch.charCodeAt(0) : 0x3f); return this; }
  align(a: "left" | "center") { return this.raw(ESC, 0x61, a === "center" ? 1 : 0); }
  bold(on: boolean) { return this.raw(ESC, 0x45, on ? 1 : 0); }
  size(big: boolean) { return this.raw(GS, 0x21, big ? 0x11 : 0x00); }                    // double width and height
  line(s = "") { return this.text(s).raw(LF); }
  rule(ch = "-") { return this.line(ch.repeat(this.cols)); }
  /** Wraps long text to the paper width, indenting continuation lines. */
  wrap(s: string, indent = 0) {
    const width = this.cols - indent; const pad = " ".repeat(indent); let first = true;
    for (const para of s.split("\n")) {
      let cur = "";
      for (const word of para.split(/\s+/).filter(Boolean)) {
        const w = word.length > width ? word.slice(0, width) : word;
        if (cur && (cur + " " + w).length > width) { this.line((first ? "" : pad) + cur); first = false; cur = w; } else cur = cur ? `${cur} ${w}` : w;
      }
      this.line((first ? "" : pad) + cur); first = false;
    }
    return this;
  }
  twoCol(left: string, right: string) {
    const space = Math.max(1, this.cols - left.length - right.length);
    return this.line(left.length + right.length + 1 > this.cols ? `${left.slice(0, this.cols - right.length - 1)} ${right}` : left + " ".repeat(space) + right);
  }
  cut() { return this.raw(LF, LF, LF, GS, 0x56, 0x42, 0x00); }                             // feed and partial cut
  build(): Buffer { return Buffer.from(this.parts); }
}

export type KotLine = { qty: number; name: string; variant?: string | null; addons: string[]; note?: string | null };
export type KotTicket = { kotNo: number; kind: "order" | "void"; section: string; outlet: string; where: string; captain?: string | null; at: Date; lines: KotLine[]; reason?: string | null };

export function renderKot(t: KotTicket, paperMm: 58 | 80): Buffer {
  const r = new Receipt(paperMm);
  r.align("center").bold(true);
  if (t.kind === "void") { r.size(true).line("*** CANCEL ***").size(false).line("STOP PREPARING"); }
  else r.size(true).line(`KOT #${t.kotNo}`).size(false);
  r.bold(false).line(t.section.toUpperCase()).align("left").rule("=");
  r.bold(true).size(true).line(t.where).size(false).bold(false);
  r.twoCol(t.kind === "void" ? `Cancels KOT-ref` : `KOT #${t.kotNo}`, t.at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" }));
  if (t.captain) r.line(`Captain: ${t.captain}`);
  r.rule();
  for (const l of t.lines) {
    r.bold(true).wrap(`${l.qty} x ${l.name}${l.variant ? ` (${l.variant})` : ""}`).bold(false);
    for (const a of l.addons) r.wrap(`+ ${a}`, 3);
    if (l.note) r.wrap(`** ${l.note}`, 3);
  }
  r.rule();
  if (t.reason) r.wrap(`Reason: ${t.reason}`);
  return r.cut().build();
}

export function renderTest(name: string, paperMm: 58 | 80): Buffer {
  const r = new Receipt(paperMm);
  return r.align("center").bold(true).size(true).line("TEST PRINT").size(false).bold(false).line(name).rule().line("If you can read this,").line("the printer is connected.").line(new Date().toLocaleString("en-GB", { timeZone: "Asia/Kolkata" })).cut().build();
}
