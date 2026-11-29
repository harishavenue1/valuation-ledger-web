// 2026-11-29 — "instead of just charts, lets have a chart and its view, a short view based on trend".
// Every sentence here comes from fixed rules over the live numbers, so the view changes when the data does.

export type Tone = "up" | "down" | "warn" | "flat";
export interface View { label: string; tone: Tone; points: string[]; watch?: string }
type State = "lead" | "turn" | "gain" | "pause" | "behind";

const num = (v: number) => String(Number(Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : Math.abs(v) >= 1 ? v.toFixed(2) : v.toFixed(Math.abs(v) >= 0.1 ? 3 : 4)));
const signed = (v: number) => `${v > 0 ? "+" : ""}${Math.round(v * 10) / 10}%`;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// [numerator, denominator]: a rising ratio means the first is beating the second
const SIDES: Record<string, [string, string]> = {
  N500_N50: ["broader market", "Nifty 50"],
  MSC400_N50: ["mid and small caps", "Nifty 50"],
  SC250_N50: ["small caps", "Nifty 50"],
  MC250_N50: ["microcaps", "Nifty 50"],
  EQ_GOLD: ["equity", "gold"],
  GOLD_SILVER: ["gold", "silver"],
};

// a channel is fitted from March 2020, or from the first month there is data for (microcaps: May 2021)
export const channelSince = (from: string) => (from < "2020-04-01" ? "since COVID" : `since ${new Date(from + "T00:00:00").toLocaleDateString("en-IN", { month: "short", year: "numeric" })}`);

export function ratioView(r: any): View {
  if (r.group === "sector") return sectorView(r);
  const [a, b] = SIDES[r.symbol] ?? ["the top item", "the bottom item"];
  const series: any[] = r.series;
  const ma: number = series[series.length - 1][2];
  const ma6 = series.length > 6 ? (ma / series[series.length - 7][2] - 1) * 100 : 0;
  const slope = ma6 > 1 ? "rising" : ma6 < -1 ? "falling" : "flat";
  const above = r.vs_ma >= 0;
  const m = r.macd_m, w = r.macd_w;

  let state: State;
  if (slope === "rising") state = above && !(r.chg_3m <= -3) ? "lead" : "pause";
  else if (above) state = slope === "falling" ? "turn" : "gain";
  else state = "behind";

  const label = {
    lead: `${cap(a)} leading`,
    pause: `Pause: ${a} giving up ground`,
    turn: `Turning towards ${a}`,
    gain: `${cap(a)} gaining, longer trend flat`,
    behind: `${cap(b)} leading`,
  }[state];
  const tone: Tone = state === "lead" ? "up" : state === "behind" ? "down" : state === "pause" ? "warn" : "flat";

  const points: string[] = [];
  points.push(Math.abs(r.vs_ma) < 2
    ? `Sitting on its 20-month average (${signed(r.vs_ma)}), which is ${slope === "flat" ? "flat" : `still ${slope}`}.`
    : `${Math.abs(r.vs_ma)}% ${above ? "above" : "below"} its 20-month average, which is ${slope}.`);
  if (r.chg_3m != null && r.chg_1y != null) points.push(`Ratio ${signed(r.chg_3m)} in 3 months, ${signed(r.chg_1y)} in 1 year.`);
  if (m) {
    let t = `Monthly momentum (MACD) ${m.above ? "positive" : "negative"}${m.since ? ` since ${m.since}` : ""}${m.near_cross ? `, close to turning ${m.above ? "down" : "up"}` : ""}.`;
    if (w && w.above !== m.above) t += ` Weekly has already turned ${w.above ? "up" : "down"}.`;
    points.push(t);
  }

  if (r.channel) {
    const [, low, high] = r.channel.lines[r.channel.lines.length - 1];
    const p = r.channel.pos_sd;
    const since = channelSince(r.channel.from);
    points.push(p <= -2 ? `Below the channel ${since} (lower line ${num(low)}).`
      : p >= 2 ? `Above the channel ${since} (upper line ${num(high)}).`
      : `Inside the channel ${since}, ${p <= -1 ? "near its lower side" : p >= 1 ? "near its upper side" : "around the middle"} (lines ${num(low)} to ${num(high)}).`);
  } else if (r.symbol === "EQ_GOLD" && r.zones?.length === 2) {
    const lo = r.zones[0].y, hi = r.zones[1].y;
    points.push(r.now <= lo ? `Inside the low zone (under ${num(lo)}), where this chart favours equity over gold.`
      : r.now <= lo * 1.02 ? `At the top edge of the low zone (${num(lo)}), which favours equity over gold.`
      : r.now >= hi ? `In the high zone (over ${num(hi)}), where this chart favours gold over equity.`
      : `Between the zones: ${num(lo)} favours equity, ${num(hi)} favours gold.`);
  } else if (r.symbol === "GOLD_SILVER") {
    points.push(r.now > 100 ? "Above 100: silver is unusually cheap against gold."
      : r.now >= 80 ? `Inside the 80 to 100 zone: silver is cheap against gold${above ? ", but gold is still beating it for now" : ""}.`
      : "Below 80: silver is no longer cheap against gold.");
  }

  if (series.length < 36) points.push(`Short history (NSE's daily file has it only from ${new Date(r.from + "T00:00:00").toLocaleDateString("en-IN", { month: "short", year: "numeric" })}), so give this less weight.`);

  const low = r.channel ? r.channel.lines[r.channel.lines.length - 1][1] : null;
  const breakLine = low != null ? `the ratio breaks the channel's lower line (${num(low)})` : above ? `a month ends below the 20-month average (${num(ma)})` : "the 20-month average stops rising";
  let watch: string;
  if (state === "lead") watch = `Weaker if ${m?.above ? "monthly momentum turns down or " : ""}${breakLine}.`;
  else if (state === "pause") watch = `${above ? "Back on track if the ratio turns up again" : `Back on track if it closes a month above ${num(ma)}`}. Trend in doubt if ${m?.above ? "monthly momentum turns down or " : ""}${breakLine}.`;
  else if (state === "turn" || state === "gain") watch = `Confirmed if the 20-month average turns up. Fails if a month ends back below it (${num(ma)}).`;
  else watch = `Improves if a month ends above the 20-month average (${num(ma)})${m && !m.above ? " and monthly momentum turns up" : ""}.`;

  return { label, tone, points, watch };
}

// 2026-11-29 — "ideally too late to compare the multiple timeframes ... give equal weights to 30, 60 and 90 days": sector leadership is the plain
// average of the sector / Nifty 50 ratio's change over 30, 60 and 90 days. Each window includes the latest month, so recent moves count most.
function leaderScore(r: any): number | null {
  const parts = [r.chg_1m, r.chg_60d, r.chg_3m];
  return parts.some((v) => v == null) ? null : (parts[0] + parts[1] + parts[2]) / 3;
}

function sectorView(r: any): View {
  const score = leaderScore(r);
  const beating = score != null && score > 0;
  const series: any[] = r.series;
  const ma: number = series[series.length - 1][2];
  const points: string[] = [];
  if (score == null) points.push("Not enough history for the 30, 60 and 90 day figures.");
  else {
    const parts: number[] = [r.chg_1m, r.chg_60d, r.chg_3m];
    points.push(`Against the Nifty 50: ${signed(parts[0])} in 30 days, ${signed(parts[1])} in 60, ${signed(parts[2])} in 90. Average ${signed(score)}.`);
    points.push(parts.every((v) => v > 0) ? "Ahead over all three windows."
      : parts.every((v) => v <= 0) ? "Behind over all three windows."
      : beating ? (r.chg_1m > 0 ? "Ahead on average, with the last 30 days positive." : "Still ahead on average, but behind over the last 30 days: the lead is fading.")
      : r.chg_1m > 0 ? "Behind on average, but ahead over the last 30 days: starting to recover." : "Behind on average, and over the last 30 days.");
  }
  const w = r.macd_w;
  if (w) points.push(`Weekly momentum (MACD) ${w.above ? "positive" : "negative"}${w.since ? ` since ${w.since}` : ""}${w.near_cross ? `, close to turning ${w.above ? "down" : "up"}` : ""}.`);
  points.push(`Longer background, not used for the order: ${Math.abs(r.vs_ma)}% ${r.vs_ma >= 0 ? "above" : "below"} its 20-month average (${num(ma)}).`);
  if (r.vs_prior5y_high != null) points.push(r.vs_prior5y_high > 0
    ? `${r.vs_prior5y_high}% above its earlier five-year high: a breakout on the ratio.`
    : `${Math.abs(r.vs_prior5y_high)}% below its earlier five-year high.`);
  if (series.length < 36) points.push(`Short history: NSE's daily file has it only from ${new Date(r.from + "T00:00:00").toLocaleDateString("en-IN", { month: "short", year: "numeric" })}.`);
  return {
    label: score == null ? "No reading yet" : beating ? "Beating the Nifty" : "Trailing the Nifty",
    tone: score == null ? "flat" : beating ? "up" : "down",
    points,
    watch: score == null ? undefined : beating ? "Drops out of the leaders if the 30/60/90 day average turns negative." : "Joins the leaders once the 30/60/90 day average turns positive.",
  };
}

export const LEADER_GROUPS: { title: string; tone: Tone }[] = [
  { title: "Beating the Nifty (30, 60, 90 day average)", tone: "up" },
  { title: "Trailing the Nifty", tone: "down" },
];

export function rankSectors(rows: any[]) {
  return rows
    .filter((r) => r.group === "sector" && leaderScore(r) != null)
    .map((r) => ({ r, score: leaderScore(r) as number }))
    .sort((a, b) => b.score - a.score)
    .map((x, i) => ({ ...x, group: x.score > 0 ? 0 : 1, rank: i + 1 }));
}

export function silverView(s: any): View {
  const values: number[] = s.series.map((p: any) => p[1]);
  const last20 = values.slice(-20);
  const avg = last20.reduce((x, y) => x + y, 0) / last20.length;
  const vsAvg = (s.now / avg - 1) * 100;
  const chg3 = values.length > 3 ? (s.now / values[values.length - 4] - 1) * 100 : null;
  const zone = s.now > 50 ? "above" : s.now >= 48 ? "in" : "below";
  const ends = new Date(s.quarter_ends + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short" });
  const points = [
    zone === "below" ? `$${s.now}, ${Math.round((1 - s.now / 48) * 100)}% under the bottom of the $48 to $50 zone.`
      : zone === "in" ? `$${s.now}, inside the $48 to $50 zone.` : `$${s.now}, above the $48 to $50 zone.`,
    `${Math.abs(Math.round(vsAvg))}% ${vsAvg >= 0 ? "above" : "below"} its 20-month average ($${avg.toFixed(1)})${chg3 != null ? `; ${signed(chg3)} in 3 months` : ""}.`,
  ];
  if (s.last_quarter_close != null) points.push(`The ${s.last_quarter} quarter closed at $${s.last_quarter_close}; this quarter's high is $${s.quarter_high}.`);
  return {
    label: zone === "below" ? "Breakout not holding so far" : zone === "in" ? "Testing the breakout zone" : "Holding above the zone",
    tone: zone === "below" ? "down" : zone === "in" ? "warn" : "up",
    points,
    watch: `What counts is the quarterly close on ${ends}: above $50 keeps the long uptrend; below $48 points to a long sideways spell.`,
  };
}

// within 5% of a median counts as "about usual"
const side = (now: number, med: number) => (now < med * 0.95 ? -1 : now > med * 1.05 ? 1 : 0);

function verdict(d: any): { label: string; tone: Tone } {
  const sides = [side(d.now, d.med), ...(d.med_new != null ? [side(d.now, d.med_new)] : [])];
  const lo = Math.min(...sides), hi = Math.max(...sides);
  if (lo === -1 && hi === -1) return { label: "Cheaper than usual", tone: "up" };
  if (lo === 1 && hi === 1) return { label: "Dearer than usual", tone: "down" };
  if (lo === 0 && hi === 0) return { label: "About usual", tone: "flat" };
  if (lo === -1 && hi === 1) return { label: "Mixed: depends on the median", tone: "warn" };
  return lo === -1 ? { label: "Usual to cheap", tone: "up" } : { label: "Usual to dear", tone: "warn" };
}

export function valuationView(v: any, metric: "pe" | "pb"): View {
  const d = v[metric];
  const name = metric === "pe" ? "P/E" : "P/B";
  const other = v[metric === "pe" ? "pb" : "pe"];
  const gap = (med: number) => {
    const g = Math.round((d.now / med - 1) * 100);
    return g === 0 ? "level with" : `${Math.abs(g)}% ${g < 0 ? "below" : "above"}`;
  };
  const twoMedians = d.med_new != null && Math.abs(d.med_new - d.med) > 0.005;
  const points = [
    `${cap(gap(d.med))} its median since ${d.from}${twoMedians ? `, ${gap(d.med_new)} the median since Apr 2021` : ""}.`,
    `${d.pctile}% of weeks since ${d.from} were lower.`,
  ];
  const s: any[] = d.series;
  if (s.length > 12) {
    const old = s[s.length - 13][1];
    const chg = (d.now / old - 1) * 100;
    points.push(Math.abs(chg) < 3 ? `About where it was a year ago (${old}).` : `${chg < 0 ? "Down" : "Up"} from ${old} a year ago.`);
  }
  if (other) {
    const o = verdict(other);
    points.push(`${metric === "pe" ? "P/B" : "P/E"} cross-check: ${o.label.charAt(0).toLowerCase()}${o.label.slice(1)}.`);
  }
  return {
    ...verdict(d),
    points,
    watch: metric === "pe" && twoMedians ? `Give more weight to the median since Apr 2021: NSE changed how ${name} is calculated then.` : undefined,
  };
}
