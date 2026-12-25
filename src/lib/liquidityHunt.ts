// Liquidity hunt, as taught in the "Liquidity Hunting + RSI divergence" video (Learning Charts with Mokshit Sharma, youtu.be/uBaMHeLc2V0):
//   1. an important level: support (resistance) that price has rejected at least twice, so everyone knows it and stops sit just beyond it;
//   2. the hunt: price breaks beyond the level (it looks like a breakdown / breakout) and takes those stops;
//   3. an RSI divergence forms BEYOND the level: a lower low below support with a higher RSI low (a higher high above resistance with a lower RSI high);
//   4. the entry is not the divergence itself: it is the break of the swing between the divergence's two points (the highest high between the two lows
//      for a long, the lowest low between the two highs for a short), confirmed by a close; a retest of that break is a bonus (not required here);
//   5. stop beyond the hunt's extreme; the video books 40-50% at 1:1, moves the stop to cost, trails the rest, and wants at least 1:2.
// The video uses 1h with 5/15-minute divergences; these charts are daily / weekly / monthly, so level, hunt and divergence are all read on the chart's own bars.
// A setup is shown once the divergence beyond the level exists ("Liq hunt"); the entry marker appears when the swing breaks. Hunts whose swing never
// broke within `maxEntry` bars are dropped. Results are measured from the entry close: stop first on any bar that touches both (the cautious reading).
import { ChartBar } from "./api";
import { Divergence } from "./rsiDivergence";

export interface Hunt {
  side: "long" | "short"; // long = support hunted below, short = resistance hunted above
  level: number; // the hunted support / resistance (the lowest / highest of its touches)
  levelFrom: string; // first touch
  sweepDate: string; // first bar beyond the level
  huntDate: string; // the divergence's second swing, beyond the level
  trigger: number; // the swing whose break is the entry
  entryDate: string | null; // null: the divergence is there but the swing has not broken yet
  entry: number | null;
  stop: number | null;
  result: "open" | "1R" | "2R" | "stop" | null; // best reached after the entry; null before it
  div: Divergence;
}

const PARAMS: Record<"d" | "w" | "m", { k: number; tol: number; look: number; maxAfter: number; maxEntry: number }> = {
  d: { k: 5, tol: 0.01, look: 250, maxAfter: 30, maxEntry: 20 },
  w: { k: 3, tol: 0.025, look: 104, maxAfter: 12, maxEntry: 8 },
  m: { k: 2, tol: 0.05, look: 36, maxAfter: 6, maxEntry: 4 },
};

export function findHunts(bars: ChartBar[], tf: "d" | "w" | "m", divs: Divergence[]): Hunt[] {
  const { k, tol, look, maxAfter, maxEntry } = PARAMS[tf];
  const n = bars.length;
  const pivots = (side: "low" | "high"): number[] => {
    const sign = side === "high" ? 1 : -1;
    const v = (i: number) => (side === "high" ? bars[i].high : bars[i].low) * sign;
    const out: number[] = [];
    for (let i = k; i < n - k; i++) {
      let ok = true;
      for (let j = i - k; j <= i + k && ok; j++) if (v(j) > v(i)) ok = false;
      if (ok) out.push(i);
    }
    return out;
  };
  const piv = { low: pivots("low"), high: pivots("high") };
  const out: Hunt[] = [];
  for (const d of divs) {
    const long = d.type === "bull";
    const side = long ? "low" : "high";
    const val = (i: number) => (long ? bars[i].low : bars[i].high);
    const beyond = (i: number, level: number) => (long ? bars[i].low < level : bars[i].high > level);
    const { i1, i2 } = d;
    // 1-2. the most recent level (two touches within tol) that was broken before the divergence's second swing and is still beaten there
    let best: { level: number; a: number; b: number; c: number } | null = null;
    const ps = piv[side].filter((i) => i < i2);
    for (const b of ps) {
      for (const a of ps) {
        if (a >= b - 2 * k || b - a > look) continue;
        if (Math.abs(val(a) - val(b)) / val(b) > tol) continue;
        const level = long ? Math.min(val(a), val(b)) : Math.max(val(a), val(b));
        if (!beyond(i2, level)) continue;
        let c = -1;
        for (let j = b + 1; j <= i2; j++) if (beyond(j, level)) { c = j; break; }
        if (c < 0 || i2 - c > maxAfter) continue;
        if (!best || b > best.b || (b === best.b && a > best.a)) best = { level, a, b, c };
      }
    }
    if (!best) continue;
    // 4. the swing between the divergence's two points is the trigger
    let trigger = long ? -Infinity : Infinity;
    for (let j = Math.min(i1, i2); j <= Math.max(i1, i2); j++) trigger = long ? Math.max(trigger, bars[j].high) : Math.min(trigger, bars[j].low);
    let huntLow = long ? Infinity : -Infinity; // the hunt's extreme so far
    for (let j = best.c; j <= i2; j++) huntLow = long ? Math.min(huntLow, bars[j].low) : Math.max(huntLow, bars[j].high);
    let e = -1;
    let dead = false;
    for (let j = i2 + 1; j < n && j - i2 <= maxEntry; j++) {
      if (long ? bars[j].close < huntLow : bars[j].close > huntLow) { dead = true; break; } // a fresh extreme close: this hunt is over
      if (long ? bars[j].close > trigger : bars[j].close < trigger) { e = j; break; }
    }
    if (dead) continue;
    const base = { side: long ? ("long" as const) : ("short" as const), level: best.level, levelFrom: bars[best.a].date, sweepDate: bars[best.c].date, huntDate: bars[i2].date, trigger, div: d };
    if (e < 0) {
      if (n - 1 - i2 <= maxEntry) out.push({ ...base, entryDate: null, entry: null, stop: null, result: null }); // still waiting for the swing to break
      continue;
    }
    let stop = huntLow;
    for (let j = i2 + 1; j <= e; j++) stop = long ? Math.min(stop, bars[j].low) : Math.max(stop, bars[j].high);
    const entry = bars[e].close;
    const R = Math.abs(entry - stop);
    if (!(R > 0)) continue;
    let result: Hunt["result"] = "open";
    let reached: "1R" | "2R" | null = null;
    for (let j = e + 1; j < n; j++) {
      if (long ? bars[j].low <= stop : bars[j].high >= stop) { result = reached ?? "stop"; break; }
      if (long ? bars[j].high >= entry + 2 * R : bars[j].low <= entry - 2 * R) { result = "2R"; break; }
      if (long ? bars[j].high >= entry + R : bars[j].low <= entry - R) reached = "1R";
      if (j === n - 1) result = reached ?? "open";
    }
    out.push({ ...base, entryDate: bars[e].date, entry, stop, result });
  }
  // one setup per divergence is already guaranteed; drop exact duplicates of the same entry bar
  const seen = new Set<string>();
  return out.filter((h) => { const key = h.side + (h.entryDate ?? h.huntDate); if (seen.has(key)) return false; seen.add(key); return true; }).sort((a, b) => (a.huntDate < b.huntDate ? -1 : 1));
}
