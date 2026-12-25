// Liquidity hunt (stop hunt / liquidity sweep): price wicks through an obvious prior swing high or low, where stop orders sit, and closes back
// on the other side of it. A sweep of a swing HIGH (buy-side liquidity) that closes back below it is bearish; a sweep of a swing LOW
// (sell-side liquidity) that closes back above it is bullish.
// Rule: a swing high (low) is the highest high (lowest low) within k bars either side. The first later bar to trade beyond it, within
// `maxAge` bars of the swing, counts as a hunt only if it CLOSES back inside (below the high / above the low) and in the far half of its own range. A bar that closes beyond the
// level is a breakout, not a hunt, and retires that level.
import { ChartBar } from "./api";

export interface Hunt {
  type: "high" | "low"; // which side's liquidity was taken
  level: number;
  swingDate: string;
  date: string; // the sweep bar
}

const PARAMS: Record<"d" | "w" | "m", { k: number; maxAge: number }> = { d: { k: 8, maxAge: 40 }, w: { k: 5, maxAge: 20 }, m: { k: 3, maxAge: 12 } };

export function findHunts(bars: ChartBar[], tf: "d" | "w" | "m"): Hunt[] {
  const { k, maxAge } = PARAMS[tf];
  const n = bars.length;
  const out: Hunt[] = [];
  for (const side of ["high", "low"] as const) {
    const sign = side === "high" ? 1 : -1;
    const px = (b: ChartBar) => (side === "high" ? b.high : b.low) * sign;
    for (let i = k; i < n - k; i++) {
      let ok = true;
      for (let j = i - k; j <= i + k && ok; j++) if (px(bars[j]) > px(bars[i])) ok = false;
      if (!ok) continue;
      const level = px(bars[i]);
      // look for the first bar after the swing is confirmed that trades beyond it
      for (let j = i + k + 1; j < n && j - i <= maxAge; j++) {
        if (px(bars[j]) <= level) continue;
        // a real rejection: the bar closes back below the level AND in the far half of its own range
        const b = bars[j];
        const mid = (b.high + b.low) / 2;
        if (sign * b.close < level && sign * b.close < sign * mid) out.push({ type: side, level: level * sign, swingDate: bars[i].date, date: bars[j].date });
        break; // a close beyond the level is a breakout: either way the level is used up
      }
    }
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : 1));
}
