// Regular RSI divergences on a chart's own bars, the same rule as the Ratios page's Divergence tab (api/_ratios.py _divergence):
// a swing high (low) is the highest (lowest) close within k bars either side. Bearish: a higher swing high than the one before it
// with a lower RSI. Bullish: a lower swing low with a higher RSI. The two swings are at most `look` bars apart, and the RSI
// has to differ by at least MIN_GAP points. A swing needs k bars after it to be confirmed, so the latest k bars show none.
import { ChartBar } from "./api";

export interface Divergence {
  type: "bull" | "bear";
  from: { date: string; price: number; rsi: number };
  to: { date: string; price: number; rsi: number };
  gap: number; // RSI points between the two swings
  i1: number; // bar index of each swing
  i2: number;
}

const MIN_GAP = 3;
// swing width and the furthest the older swing may be, in bars of each timeframe
const PARAMS: Record<"d" | "w" | "m", { k: number; look: number }> = { d: { k: 5, look: 90 }, w: { k: 3, look: 40 }, m: { k: 2, look: 24 } };

export function findDivergences(bars: ChartBar[], tf: "d" | "w" | "m"): Divergence[] {
  const { k, look } = PARAMS[tf];
  const n = bars.length;
  const out: Divergence[] = [];
  for (const [type, sign] of [["bear", 1], ["bull", -1]] as const) {
    const x = bars.map((b) => b.close * sign);
    const pivots: number[] = [];
    for (let i = k; i < n - k; i++) {
      if (bars[i].rsi14 == null) continue;
      let ok = true;
      for (let j = i - k; j <= i + k && ok; j++) if (x[j] > x[i]) ok = false;
      if (ok) pivots.push(i);
    }
    for (let q = 1; q < pivots.length; q++) {
      const p1 = pivots[q - 1];
      const p2 = pivots[q];
      if (p2 - p1 > look || p2 - p1 <= k) continue;
      const gap = sign * ((bars[p1].rsi14 as number) - (bars[p2].rsi14 as number));
      if (!(x[p2] > x[p1] && gap >= MIN_GAP)) continue;
      const pt = (i: number) => ({ date: bars[i].date, price: bars[i].close, rsi: bars[i].rsi14 as number });
      out.push({ type, from: pt(p1), to: pt(p2), gap: Math.round(gap * 10) / 10, i1: p1, i2: p2 });
    }
  }
  return out.sort((a, b) => (a.to.date < b.to.date ? -1 : 1));
}
