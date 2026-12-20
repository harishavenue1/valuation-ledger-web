import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useData, useScreeners } from "../App";
import RunButton from "../components/RunButton";
import { MethodologyNote, ScreenerLoading } from "../components/ScreenerTable";
import SectorChecklist from "./SectorChecklist";
import { channelSince, LEADER_GROUPS, rankSectors, ratioView, silverView, valuationView, type View } from "./ratioViews";

// 2026-11-29 — "create a ratios page and include all mentioned here" (StrategicAlpha Weekly Community Connect, 28 Nov 2026, youtube irvL9YJACyE),
// then "make ratios page as charts not a table". Data: api/_ratios.py (NSE daily index file + Yahoo gold / silver / rupee).

type Pt = [string, number, number?];
export interface Line { label: string; color: string; points: { t: number; v: number }[]; width?: number; dash?: string }
export interface Level { y: number; label: string; color: string }
interface Marker { t: number; label: string }
export interface Segment { a: { t: number; v: number }; b: { t: number; v: number }; color: string; label: string; below?: boolean; dash?: string }

// Series colours from the validated reference palette (blue, orange, violet); grey for guides
export const BLUE = "#2a78d6", ORANGE = "#eb6834", VIOLET = "#8b5cf6", GUIDE = "#8a93a6";
export const ts = (d: string) => new Date(d + "T00:00:00").getTime();
const monthYear = (t: number) => new Date(t).toLocaleDateString("en-IN", { month: "short", year: "numeric" });
const fmtV = (v: number) => (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : Math.abs(v) >= 1 ? v.toFixed(2) : v.toFixed(4));

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(520);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(Math.max(280, el.clientWidth)));
    ro.observe(el);
    setW(Math.max(280, el.clientWidth));
    return () => ro.disconnect();
  }, []);
  return { ref, w };
}

function niceTicks(lo: number, hi: number, n = 4) {
  const span = hi - lo || Math.abs(hi) || 1;
  const raw = span / n, mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-6; v += step) out.push(v);
  return out;
}

export function Chart({ lines, levels = [], marker, from, height = 230, label, capSpikes = false, segments = [], exactDates = false }: { lines: Line[]; levels?: Level[]; marker?: Marker; from: number; height?: number; label: string; capSpikes?: boolean; segments?: Segment[]; exactDates?: boolean }) {
  const { ref, w } = useWidth();
  const [hover, setHover] = useState<number | null>(null);
  const shown = lines.map((l) => ({ ...l, points: l.points.filter((p) => p.t >= from) }));
  const base = shown[0]?.points ?? [];
  if (base.length < 2) return <div ref={ref} className="text-xs text-slate-400 py-10 text-center">Not enough history for this range.</div>;
  const t0 = base[0].t, t1 = base[base.length - 1].t;
  const vals = shown.flatMap((l) => l.points.map((p) => p.v)).concat(levels.map((l) => l.y));
  let lo = Math.min(...vals), hi = Math.max(...vals);
  // NSE's own index P/E ran into the hundreds (thousands in 2016) when combined earnings were near zero; cut the axis so the rest stays readable
  const mid = [...vals].sort((a, b) => a - b)[Math.floor(vals.length / 2)];
  const cut = capSpikes && hi > mid * 3 ? mid * 3 : null;
  if (cut != null) hi = cut;
  const pad = (hi - lo || 1) * (segments.length ? 0.14 : 0.07); // room for the labels on marked swings
  lo -= pad; hi += pad;
  const L = 46, R = 8, T = 8, B = 20;
  const x = (t: number) => L + ((t - t0) / (t1 - t0 || 1)) * (w - L - R);
  const y = (v: number) => T + (1 - (Math.min(v, cut ?? v) - lo) / (hi - lo)) * (height - T - B);
  const ticks = niceTicks(lo, hi);
  const step = ticks.length > 1 ? ticks[1] - ticks[0] : 1;
  const decimals = [0, 1, 2, 3, 4].find((d) => Math.abs(step * 10 ** d - Math.round(step * 10 ** d)) < 1e-6) ?? 4;
  const path = (pts: { t: number; v: number }[]) => pts.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join("");
  const years: number[] = [];
  for (let yr = new Date(t0).getFullYear() + 1; yr <= new Date(t1).getFullYear(); yr++) years.push(yr);
  const every = Math.max(1, Math.ceil(years.length / Math.max(2, Math.floor((w - L) / 52))));
  const monthTicks = years.length < 2 ? base.filter((_, i) => i % Math.ceil(base.length / 6) === 0) : [];
  const hi_ = hover == null ? null : base[hover];
  const onMove = (clientX: number, rect: DOMRect) => {
    const t = t0 + ((clientX - rect.left - L) / (w - L - R)) * (t1 - t0);
    let best = 0;
    for (let i = 1; i < base.length; i++) if (Math.abs(base[i].t - t) < Math.abs(base[best].t - t)) best = i;
    setHover(best);
  };
  return (
    <div ref={ref} className="relative w-full">
      <svg width={w} height={height} role="img" aria-label={label} className="block text-slate-500"
        onMouseMove={(e) => onMove(e.clientX, e.currentTarget.getBoundingClientRect())} onMouseLeave={() => setHover(null)}
        onTouchStart={(e) => onMove(e.touches[0].clientX, e.currentTarget.getBoundingClientRect())} onTouchMove={(e) => onMove(e.touches[0].clientX, e.currentTarget.getBoundingClientRect())}>
        {ticks.map((v) => (
          <g key={v}>
            <line x1={L} x2={w - R} y1={y(v)} y2={y(v)} stroke="currentColor" strokeOpacity={0.14} />
            <text x={L - 6} y={y(v) + 3} textAnchor="end" fontSize={10} fill="currentColor">{v.toFixed(decimals)}</text>
          </g>
        ))}
        {!monthTicks.length && years.filter((_, i) => i % every === 0).map((yr) => {
          const px = x(new Date(yr, 0, 1).getTime());
          return <text key={yr} x={px} y={height - 6} textAnchor="middle" fontSize={10} fill="currentColor">{yr}</text>;
        })}
        {monthTicks.map((p) => <text key={p.t} x={x(p.t)} y={height - 6} textAnchor="middle" fontSize={10} fill="currentColor">{new Date(p.t).toLocaleDateString("en-IN", { month: "short" })}{new Date(p.t).getMonth() === 0 ? ` ${new Date(p.t).getFullYear()}` : ""}</text>)}
        {marker && marker.t > t0 && marker.t < t1 && (
          <g>
            <line x1={x(marker.t)} x2={x(marker.t)} y1={T} y2={height - B} stroke={GUIDE} strokeDasharray="2 3" />
            <text x={x(marker.t) + 4} y={T + 9} fontSize={10} fill="currentColor">{marker.label}</text>
          </g>
        )}
        {levels.map((l) => (
          <line key={l.label} x1={L} x2={w - R} y1={y(l.y)} y2={y(l.y)} stroke={l.color} strokeWidth={1.25} strokeDasharray="6 4" />
        ))}
        {[...shown].reverse().map((l) => l.points.length > 1 && <path key={l.label} d={path(l.points)} fill="none" stroke={l.color} strokeWidth={l.width ?? 2} strokeDasharray={l.dash} strokeLinejoin="round" />)}
        <circle cx={x(base[base.length - 1].t)} cy={y(base[base.length - 1].v)} r={4} fill={shown[0].color} stroke="#fff" strokeWidth={1.5} />
        {segments.map((s) => (
          <g key={`${s.label}-${s.a.t}-${s.b.t}`}>
            <line x1={x(s.a.t)} y1={y(s.a.v)} x2={x(s.b.t)} y2={y(s.b.v)} stroke={s.color} strokeWidth={2.5} strokeDasharray={s.dash} strokeLinecap="round" />
            {[s.a, s.b].map((p) => <circle key={p.t} cx={x(p.t)} cy={y(p.v)} r={3.5} fill={s.color} />)}
            <text x={Math.max(L + 40, Math.min(x(s.b.t), w - R - 2))} y={s.below ? y(Math.min(s.a.v, s.b.v)) + 14 : y(Math.max(s.a.v, s.b.v)) - 7} textAnchor="end" fontSize={11} fontWeight={600} fill={s.color}>{s.label}</text>
          </g>
        ))}
        {hi_ && (
          <g pointerEvents="none">
            <line x1={x(hi_.t)} x2={x(hi_.t)} y1={T} y2={height - B} stroke="currentColor" strokeOpacity={0.45} />
            <circle cx={x(hi_.t)} cy={y(hi_.v)} r={4} fill={shown[0].color} stroke="#fff" strokeWidth={1.5} />
          </g>
        )}
      </svg>
      {cut != null && <div className="text-[10px] text-slate-400">Axis cut at {cut.toFixed(0)}: NSE's published figure spiked higher in some months (hover to see it).</div>}
      {hi_ && (
        <div className="pointer-events-none absolute top-1 rounded border border-slate-200 bg-white px-2 py-1 text-[11px] shadow-sm text-slate-700 whitespace-nowrap"
          style={x(hi_.t) > w / 2 ? { right: w - x(hi_.t) + 10 } : { left: x(hi_.t) + 10 }}>
          <div className="font-semibold">{exactDates ? new Date(hi_.t).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) : monthYear(hi_.t)}</div>
          {shown.map((l) => {
            const p = l.points.find((q) => q.t === hi_.t);
            return p ? <div key={l.label}><span className="inline-block w-2.5 h-0.5 align-middle mr-1" style={{ background: l.color }} />{l.label}: <b>{fmtV(p.v)}</b></div> : null;
          })}
        </div>
      )}
    </div>
  );
}

export const Legend = ({ items }: { items: { label: string; color: string; dash?: boolean }[] }) => (
  <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-slate-500 mt-1">
    {items.map((i) => (
      <span key={i.label} className="flex items-center gap-1">
        <span className="inline-block w-4" style={{ borderTop: `2px ${i.dash ? "dashed" : "solid"} ${i.color}` }} />{i.label}
      </span>
    ))}
  </div>
);

const pct = (v: number | null | undefined) => (v == null ? "—" : `${v > 0 ? "+" : ""}${v}%`);
export const Stat = ({ k, v, tone, title }: { k: string; v: string; tone?: "up" | "down" | "warn"; title?: string }) => (
  <span className="rounded border border-slate-200 px-1.5 py-0.5 text-[11px] text-slate-500 whitespace-nowrap" title={title}>
    {k} <b className={tone === "up" ? "text-emerald-600" : tone === "down" ? "text-red-600" : tone === "warn" ? "text-amber-600" : "text-slate-700"}>{v}</b>
  </span>
);
const chgStat = (k: string, v: number | null) => <Stat k={k} v={pct(v)} tone={v == null ? undefined : v >= 0 ? "up" : "down"} />;

const RANGES: [string, string][] = [["all", "All"], ["10y", "10Y"], ["covid", "Since COVID"], ["3y", "3Y"], ["1y", "1Y"]];
function rangeStart(r: string) {
  if (r === "all") return 0;
  if (r === "covid") return ts("2020-03-01");
  const d = new Date();
  d.setFullYear(d.getFullYear() - (r === "10y" ? 10 : r === "3y" ? 3 : 1));
  return d.getTime();
}

const TONE: Record<View["tone"], string> = {
  up: "text-emerald-600 border-emerald-600",
  down: "text-red-600 border-red-600",
  warn: "text-amber-600 border-amber-600",
  flat: "text-slate-600 border-slate-400",
};

const Card = ({ view, note, children }: { view: View; note?: string; children: React.ReactNode }) => (
  <div className="rounded-lg border border-slate-200 bg-white grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_330px]">
    <div className="p-3 min-w-0">{children}</div>
    <aside className="p-3 border-t lg:border-t-0 lg:border-l border-slate-200" aria-label="View">
      <div className="text-[10px] uppercase tracking-wide text-slate-400 mb-1">View from the trend</div>
      <div className={`inline-block rounded border px-2 py-0.5 text-sm font-semibold ${TONE[view.tone]}`}>{view.label}</div>
      <ul className="mt-2 space-y-1.5 text-xs leading-relaxed text-slate-700 list-disc pl-4">
        {view.points.map((p) => <li key={p}>{p}</li>)}
      </ul>
      {view.watch && <p className="mt-2 text-xs leading-relaxed text-slate-700"><b>Watch: </b>{view.watch}</p>}
      {note && <p className="mt-2 pt-2 border-t border-slate-200 text-[11px] text-slate-500">{note}</p>}
    </aside>
  </div>
);

// every sector in leadership order; bars show the average 30/60/90 day change against the Nifty 50, right of the middle line = beating it
function Leaderboard({ ranked, onPick }: { ranked: ReturnType<typeof rankSectors>; onPick: (symbol: string) => void }) {
  const max = Math.max(1, ...ranked.map((x) => Math.abs(x.score)));
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-3">
      {LEADER_GROUPS.map((g, gi) => {
        const members = ranked.filter((x) => x.group === gi);
        return (
          <div key={g.title} className="mb-2 last:mb-0">
            <div className="flex items-center gap-2 mb-1">
              <span className={`rounded border px-1.5 text-[11px] font-semibold ${TONE[g.tone]}`}>{g.title}</span>
              <span className="text-[11px] text-slate-400">{members.length || "none right now"}</span>
            </div>
            {members.map(({ r, score, rank }) => (
              <button key={r.symbol} onClick={() => onPick(r.symbol)}
                className="w-full grid grid-cols-[22px_132px_minmax(0,1fr)_52px] sm:grid-cols-[22px_220px_minmax(0,1fr)_52px] items-center gap-2 py-0.5 text-left rounded hover:bg-slate-50"
                title={`30 days ${pct(r.chg_1m)}, 60 days ${pct(r.chg_60d)}, 90 days ${pct(r.chg_3m)} against the Nifty 50. Click for the chart.`}>
                <span className="text-[11px] text-slate-400 text-right tabular-nums">{rank}</span>
                <span className="text-xs text-slate-700 truncate">{r.sector}{r.series.length < 36 && <span className="text-slate-400"> (short history)</span>}</span>
                <span className="relative block h-3">
                  <span className="absolute inset-y-0 left-1/2 w-px" style={{ background: GUIDE }} />
                  <span className="absolute inset-y-0.5" style={{
                    background: score >= 0 ? BLUE : ORANGE, width: `${(Math.abs(score) / max) * 50}%`,
                    ...(score >= 0 ? { left: "50%", borderRadius: "0 4px 4px 0" } : { right: "50%", borderRadius: "4px 0 0 4px" }),
                  }} />
                </span>
                <span className="text-xs text-slate-700 text-right tabular-nums">{score > 0 ? "+" : ""}{score.toFixed(1)}%</span>
              </button>
            ))}
          </div>
        );
      })}
      <Legend items={[{ label: "Beating the Nifty 50", color: BLUE }, { label: "Trailing it", color: ORANGE }]} />
    </div>
  );
}

const TOP_SECTORS = 5;

function SectorSection({ rows, from }: { rows: any[]; from: number }) {
  const ranked = useMemo(() => rankSectors(rows), [rows]);
  const [all, setAll] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  useEffect(() => {
    if (!picked) return;
    document.getElementById(`sector-${picked}`)?.scrollIntoView({ block: "center" });
    setPicked(null);
  }, [picked, all]);
  if (!ranked.length) return null;
  const pick = (symbol: string) => {
    if (ranked.findIndex((x) => x.r.symbol === symbol) >= TOP_SECTORS) setAll(true);
    setPicked(symbol);
  };
  return (
    <section className="mb-6">
      <h2 className="text-sm font-semibold text-slate-700">Sector leadership</h2>
      <p className="text-xs text-slate-500 mb-2">
        {ranked.length} sectors, leader first. The score is how much each sector's index gained or lost against the Nifty 50 over 30, 60 and 90 days, with equal weight on each
        (measured to the nearest week). Some sectors overlap, such as Bank, Private Bank and Financial Services. The video of 28 Nov picked Bank (broken out of a five-year range against the Nifty)
        and Realty (index broken out; ratio in a symmetrical pattern).
      </p>
      <div className="grid grid-cols-1 gap-3">
        <Leaderboard ranked={ranked} onPick={pick} />
        {ranked.slice(0, all ? ranked.length : TOP_SECTORS).map(({ r, rank }) => (
          <div key={r.symbol} id={`sector-${r.symbol}`} className="min-w-0"><RatioCard r={r} from={from} rank={rank} /></div>
        ))}
      </div>
      {ranked.length > TOP_SECTORS && (
        <button className="mt-2 px-3 py-1 rounded-full border border-slate-300 text-xs text-slate-600 hover:border-slate-400" onClick={() => setAll(!all)}>
          {all ? `Show only the top ${TOP_SECTORS} charts` : `Show all ${ranked.length} sector charts`}
        </button>
      )}
    </section>
  );
}

function RatioCard({ r, from, rank }: { r: any; from: number; rank?: number }) {
  const main: Line = { label: "Ratio", color: BLUE, points: (r.series as Pt[]).map((p) => ({ t: ts(p[0]), v: p[1] })) };
  const ma: Line = { label: `${r.ma_months}-month average`, color: ORANGE, width: 1.5, points: (r.series as Pt[]).map((p) => ({ t: ts(p[0]), v: p[2] as number })) };
  const ch: Line[] = r.channel
    ? [1, 2].map((i) => ({ label: i === 1 ? "Channel low" : "Channel high", color: GUIDE, width: 1.25, dash: "4 3", points: r.channel.lines.map((p: number[] & string[]) => ({ t: ts(p[0] as unknown as string), v: p[i] as unknown as number })) }))
    : [];
  const levels: Level[] = (r.zones ?? []).map((z: any) => ({ y: z.y, label: z.label, color: VIOLET }));
  const m = r.macd_m;
  return (
    <Card view={ratioView(r)} note={r.note}>
      <div className="flex flex-wrap items-baseline gap-x-2">
        <a href={`https://www.tradingview.com/chart/?symbol=${encodeURIComponent(r.tv)}`} target="_blank" rel="noreferrer" className="font-semibold text-sm text-indigo-700 hover:underline" title={`Open ${r.tv} on TradingView`}>{rank ? `${rank}. ` : ""}{r.name} ↗</a>
        <span className="ml-auto text-lg font-semibold tabular-nums text-slate-800">{fmtV(r.now)}</span>
      </div>
      <div className="flex flex-wrap gap-1 mt-1 mb-1">
        {r.group === "sector" ? <>{chgStat("30D", r.chg_1m)}{chgStat("60D", r.chg_60d)}{chgStat("90D", r.chg_3m)}</> : <>{chgStat("1M", r.chg_1m)}{chgStat("3M", r.chg_3m)}{chgStat("1Y", r.chg_1y)}</>}
        <Stat k="Pctile" v={String(r.pctile)} title={`${r.pctile}% of readings since ${r.from.slice(0, 4)} were lower`} />
        <Stat k={`vs ${r.ma_months}M avg`} v={pct(r.vs_ma)} tone={r.vs_ma >= 0 ? "up" : "down"} />
        {m && <Stat k="Monthly MACD" v={`${m.above ? "above signal" : "below signal"}${m.near_cross ? ", near cross" : ""}`} tone={m.near_cross ? "warn" : m.above ? "up" : "down"} title={m.since ? `${m.above ? "Above" : "Below"} since ${m.since}` : undefined} />}
        {r.group !== "allocation" && r.vs_prior5y_high != null && <Stat k="vs prior 5Y high" v={pct(r.vs_prior5y_high)} tone={r.vs_prior5y_high > 0 ? "up" : undefined} title="Against the highest month-end of the five years before the last three months; above zero = a breakout" />}
        {r.channel && <Stat k="In channel" v={`${r.channel.pos_sd > 0 ? "+" : ""}${r.channel.pos_sd} of ±2`} tone={Math.abs(r.channel.pos_sd) >= 2 ? "warn" : undefined} title="Distance from the middle of the trend channel, in standard deviations. -2 is the lower line, +2 the upper." />}
      </div>
      <Chart label={`${r.name}, monthly since ${r.from.slice(0, 4)}, now ${fmtV(r.now)}`} lines={[main, ma, ...ch]} levels={levels} from={from} />
      <Legend items={[{ label: "Ratio", color: BLUE }, { label: ma.label, color: ORANGE }, ...(r.channel ? [{ label: `Channel ${channelSince(r.channel.from)}`, color: GUIDE, dash: true }] : []), ...(levels.length ? [{ label: `Zones: ${levels.map((l) => `${Number(fmtV(l.y))}${/[a-z]/i.test(l.label) ? ` (${l.label})` : ""}`).join(" and ")}`, color: VIOLET, dash: true }] : [])]} />
    </Card>
  );
}

function SilverCard({ s, from }: { s: any; from: number }) {
  const line: Line = { label: "Silver $/oz", color: BLUE, points: s.series.map((p: Pt) => ({ t: ts(p[0]), v: p[1] })) };
  const above = s.now >= s.level;
  return (
    <Card view={silverView(s)} note="The video reads a 45-year cup-and-handle being retested: a quarterly close back above the $48 to $50 zone keeps the long uptrend; a close below it could mean a long sideways spell.">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <a href="https://www.tradingview.com/chart/?symbol=TVC%3ASILVER" target="_blank" rel="noreferrer" className="font-semibold text-sm text-indigo-700 hover:underline">Silver price: the quarterly level ↗</a>
        <span className="ml-auto text-lg font-semibold tabular-nums text-slate-800">${s.now}</span>
      </div>
      <div className="flex flex-wrap gap-1 mt-1 mb-1">
        <Stat k="Now" v={above ? "above $50" : "below $50"} tone={above ? "up" : "down"} />
        {s.last_quarter_close != null && <Stat k={`${s.last_quarter} quarter close`} v={`$${s.last_quarter_close}`} />}
        <Stat k="This quarter's high" v={`$${s.quarter_high}`} />
        <Stat k="Quarter closes" v={new Date(s.quarter_ends + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short" })} tone="warn" />
      </div>
      <Chart label={`Silver price in US dollars, now ${s.now}`} lines={[line]} levels={[{ y: 50, label: "$50", color: VIOLET }, { y: 48, label: "$48", color: GUIDE }]} from={from} />
      <Legend items={[{ label: "Silver (COMEX), month-end", color: BLUE }, { label: "$50", color: VIOLET, dash: true }, { label: "$48", color: GUIDE, dash: true }]} />
    </Card>
  );
}

function ValuationCard({ v, metric, from }: { v: any; metric: "pe" | "pb"; from: number }) {
  const d = v[metric];
  if (!d) return null;
  const name = metric === "pe" ? "P/E" : "P/B";
  const line: Line = { label: name, color: BLUE, points: d.series.map((p: Pt) => ({ t: ts(p[0]), v: p[1] })) };
  const levels: Level[] = [{ y: d.med, label: `all-history median ${d.med}`, color: ORANGE }];
  if (d.med_new != null && Math.abs(d.med_new - d.med) > 0.005) levels.push({ y: d.med_new, label: `since Apr 2021 median ${d.med_new}`, color: VIOLET });
  const gap = (m: number) => Math.round((d.now / m - 1) * 100);
  const g = (k: string, m: number) => <Stat k={k} v={`${gap(m) > 0 ? "+" : ""}${gap(m)}%`} tone={gap(m) <= 0 ? "up" : "down"} title={`Today ${d.now} against a median of ${m}; below zero = cheaper than the median`} />;
  return (
    <Card view={valuationView(v, metric)}>
      <div className="flex items-baseline gap-2">
        <span className="font-semibold text-sm text-slate-800">{v.index} {name}</span>
        <span className="ml-auto text-lg font-semibold tabular-nums text-slate-800">{d.now}</span>
      </div>
      <div className="flex flex-wrap gap-1 mt-1 mb-1">
        {g(`vs median since ${d.from}`, d.med)}
        {d.med_new != null && g("vs median since Apr 2021", d.med_new)}
        <Stat k="Pctile" v={String(d.pctile)} title={`${d.pctile}% of weeks since ${d.from} were lower`} />
      </div>
      <Chart capSpikes={metric === "pe"} label={`${v.index} ${name} since ${d.from}, now ${d.now}`} lines={[line]} levels={levels} marker={metric === "pe" ? { t: ts("2021-04-01"), label: "P/E method changed" } : undefined} from={from} height={200} />
      <Legend items={[{ label: name, color: BLUE }, { label: `Median since ${d.from}: ${d.med}`, color: ORANGE, dash: true }, ...(levels.length > 1 ? [{ label: `Median since Apr 2021: ${d.med_new}`, color: VIOLET, dash: true }] : [])]} />
    </Card>
  );
}

interface Section { title: string; ids: string[]; blurb: string }
const LARGE_CAPS: Section = { title: "Large caps vs the rest", ids: ["N500_N50", "MSC400_N50", "SC250_N50", "MC250_N50"], blurb: "The video: the last two months were a pause inside an uptrend since COVID, not a change of trend; worry if the channel breaks or the monthly MACD crosses down." };
const ALLOCATION: Section = { title: "Asset allocation", ids: ["EQ_GOLD", "GOLD_SILVER"], blurb: "The video: equity against gold is back in the zone that favours owning more equity and less gold; within precious metals, silver looks cheap against gold." };

function RatioSection({ sec, byId, from, children }: { sec: Section; byId: Map<string, any>; from: number; children?: React.ReactNode }) {
  return (
    <section className="mb-6">
      <h2 className="text-sm font-semibold text-slate-700">{sec.title}</h2>
      <p className="text-xs text-slate-500 mb-2">{sec.blurb}</p>
      <div className="grid grid-cols-1 gap-3">
        {sec.ids.map((id) => (byId.get(id) ? <RatioCard key={id} r={byId.get(id)} from={from} /> : null))}
        {children}
      </div>
    </section>
  );
}

// ---- Divergence tab: RSI(14) divergence of each sector index ÷ Nifty 50 (computed by api/_ratios.py), one card per sector with the swings marked
type Pt3 = [string, number, number]; // date, ratio, RSI
interface Diverge { type: "bear" | "bull"; gap: number; forming: boolean; from: Pt3; to: Pt3; broken?: boolean; ago?: number; since?: number }
interface Side { type: "bear" | "bull" | null; rsi: number; gap?: number; forming?: boolean; from?: Pt3; to?: Pt3; ago?: number; since?: number; all?: Diverge[]; series?: Pt3[]; hi?: Pt3 | null; lo?: Pt3 | null }
interface DivRow { symbol: string; sector: string; tv: string; d: Side | null; w: Side | null }
type Frame = "w" | "d";
const BEAR = "#dc2626", BULL = "#059669";
const shortDay = (d: string) => new Date(d + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short" });
const longDay = (d: string) => new Date(d + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
const kindName = (t: "bear" | "bull") => (t === "bear" ? "Bearish" : "Bullish");
const strength = (x: { gap?: number; forming?: boolean }) => `${(x.gap ?? 0) >= 5 ? "clear" : "slight"}${x.forming ? ", still forming" : ""}`;
const fine = (v: number) => v.toFixed(v >= 10 ? 2 : v >= 1 ? 3 : 4);
const signalText = (x: Diverge) => `${kindName(x.type)} (${strength(x)}): ratio ${fine(x.from[1])} → ${fine(x.to[1])}, RSI ${Math.round(x.from[2])} → ${Math.round(x.to[2])}, ${shortDay(x.from[0])} to ${shortDay(x.to[0])}.`;

function divergenceView(r: DivRow, frame: Frame, chg: number | null | undefined): View {
  const side = r[frame]!, other = r[frame === "w" ? "d" : "w"];
  const name = frame === "w" ? "Weekly" : "Daily", otherName = frame === "w" ? "Daily" : "Weekly";
  const last = side.all?.[side.all.length - 1];
  const points: string[] = [];
  if (side.type) {
    points.push(signalText(side as Diverge));
    if (side.ago != null && side.since != null) points.push(`Second swing ${side.ago} ${frame === "w" ? "week" : "day"}${side.ago === 1 ? "" : "s"} ago; the ratio is ${side.since > 0 ? "+" : ""}${side.since}% from it now.`);
  } else {
    points.push(`No ${name.toLowerCase()} divergence is still standing.`);
    if (last) points.push(`Last one seen: ${kindName(last.type).toLowerCase()}, ${longDay(last.from[0])} to ${longDay(last.to[0])}${last.broken ? ", cancelled since" : ""}.`);
  }
  points.push(`${otherName}: ${other?.type ? `${kindName(other.type).toLowerCase()} divergence (${strength(other)})` : "no divergence"}.`);
  if (chg != null) points.push(`${chg >= 0 ? "Ahead of" : "Behind"} the Nifty 50 by ${Math.abs(chg)}% over 30 days.`);
  const now = side.series?.[side.series.length - 1]?.[1];
  const watch: string[] = [];
  if (!side.type && now != null) {
    if (side.hi && now <= side.hi[1]) watch.push(`bearish if the ratio tops ${fine(side.hi[1])} with RSI under ${Math.round(side.hi[2])}`);
    if (side.lo && now >= side.lo[1]) watch.push(`bullish if it falls below ${fine(side.lo[1])} with RSI above ${Math.round(side.lo[2])}`);
  }
  return {
    label: side.type ? `${kindName(side.type)} divergence` : `No ${name.toLowerCase()} divergence`,
    tone: side.type === "bear" ? "down" : side.type === "bull" ? "up" : "flat",
    points,
    watch: side.type === "bear" ? `The sector's lead is losing momentum. Cancelled if the ratio closes above ${fine(side.to![1])}.`
      : side.type === "bull" ? `The sector's lag is losing momentum, which is not yet a turn. Cancelled if the ratio closes below ${fine(side.to![1])}.`
      : watch.length ? `${watch.join("; ")}.`.replace(/^b/, "B") : undefined,
  };
}

function DivergenceCard({ r, frame, chg }: { r: DivRow; frame: Frame; chg: number | null | undefined }) {
  const side = r[frame]!;
  const series = side.series ?? [];
  const t0 = series.length ? ts(series[0][0]) : 0;
  const segments = (i: 1 | 2): Segment[] =>
    (side.all ?? []).filter((x) => ts(x.from[0]) >= t0).map((x) => ({
      a: { t: ts(x.from[0]), v: x.from[i] }, b: { t: ts(x.to[0]), v: x.to[i] }, color: x.type === "bear" ? BEAR : BULL,
      label: i === 1 ? kindName(x.type) : "", below: x.type === "bull", dash: x.forming ? "5 3" : undefined,
    }));
  const ratio: Line = { label: "Ratio", color: BLUE, points: series.map((p) => ({ t: ts(p[0]), v: p[1] })) };
  const rsi: Line = { label: "RSI", color: VIOLET, width: 1.5, points: series.map((p) => ({ t: ts(p[0]), v: p[2] })) };
  const unit = frame === "w" ? "weekly" : "daily";
  return (
    <Card view={divergenceView(r, frame, chg)}>
      <div className="flex flex-wrap items-baseline gap-x-2">
        <a href={`https://www.tradingview.com/chart/?symbol=${encodeURIComponent(r.tv)}&interval=${frame === "w" ? "W" : "D"}`} target="_blank" rel="noreferrer" className="font-semibold text-sm text-indigo-700 hover:underline" title={`Open ${r.tv} on TradingView`}>{r.sector} ÷ Nifty 50 ↗</a>
        <span className="text-[11px] text-slate-400">{unit}</span>
        <span className="ml-auto text-lg font-semibold tabular-nums text-slate-800">{series.length ? fmtV(series[series.length - 1][1]) : "—"}</span>
      </div>
      <Chart exactDates label={`${r.sector} divided by Nifty 50, ${unit}`} lines={[ratio]} segments={segments(1)} from={0} height={200} />
      <div className="text-[11px] text-slate-500 mt-1">RSI(14) of the ratio · now {Math.round(side.rsi)}</div>
      <Chart exactDates label={`RSI of ${r.sector} divided by Nifty 50, ${unit}`} lines={[rsi]} levels={[{ y: 70, label: "70", color: GUIDE }, { y: 30, label: "30", color: GUIDE }]} segments={segments(2)} from={0} height={120} />
      <Legend items={[{ label: "Ratio", color: BLUE }, { label: "RSI", color: VIOLET }, { label: "Bearish divergence", color: BEAR }, { label: "Bullish divergence", color: BULL }]} />
    </Card>
  );
}

function DivergenceSection({ data, rows }: { data: { rows: DivRow[]; as_of: string | null } | undefined; rows: any[] }) {
  const [frame, setFrame] = useState<Frame>("w");
  const [only, setOnly] = useState(false);
  if (!data?.rows?.some((r) => r.w?.series || r.d?.series)) return <div className="text-sm text-slate-500 py-10 text-center">No divergence charts yet. Click Run now.</div>;
  const chg = new Map<string, number | null>(rows.map((r) => [r.symbol, r.chg_1m]));
  const other: Frame = frame === "w" ? "d" : "w";
  // a signal on the chosen timeframe first, then one on the other, then the rest; by name within each
  const rank = (r: DivRow) => (r[frame]?.type ? 0 : r[other]?.type ? 1 : 2);
  const list = data.rows.filter((r) => r[frame]?.series && (!only || r[frame]?.type)).sort((a, b) => rank(a) - rank(b) || a.sector.localeCompare(b.sector));
  const count = (f: Frame, type: string) => data.rows.filter((r) => r[f]?.type === type).length;
  const chip = (on: boolean) => `px-2.5 py-0.5 rounded-full border text-xs ${on ? "bg-indigo-600 text-white border-indigo-600" : "border-slate-300 text-slate-600 hover:border-slate-400"}`;
  return (
    <section>
      <h2 className="text-sm font-semibold text-slate-700">RSI divergence: each sector ÷ Nifty 50</h2>
      <p className="text-xs text-slate-500 mb-2">
        <b>Bearish</b>: the ratio made a higher swing high than the one before, but RSI made a lower one. <b>Bullish</b>: a lower swing low with a higher RSI. Lines on the
        charts mark every one in the period shown (dashed = still forming); the label beside a chart is about the current one, which stands until the ratio closes beyond its
        second swing (for up to 3 months on weekly, 5 weeks on daily). RSI gaps under 2 points are ignored. Data to{" "}
        {data.as_of ? shortDay(data.as_of) : "—"}.
      </p>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mb-3 text-xs text-slate-500">
        <span className="flex gap-1">
          <button className={chip(frame === "w")} onClick={() => setFrame("w")}>Weekly</button>
          <button className={chip(frame === "d")} onClick={() => setFrame("d")}>Daily</button>
        </span>
        {(["w", "d"] as const).map((f) => (
          <span key={f}>
            {f === "w" ? "Weekly" : "Daily"} now: <b className="text-red-600">{count(f, "bear")} bearish</b>, <b className="text-emerald-600">{count(f, "bull")} bullish</b>
          </span>
        ))}
        <label className="text-slate-600">
          <input type="checkbox" checked={only} onChange={(e) => setOnly(e.target.checked)} className="mr-1 align-middle" />
          Only current {frame === "w" ? "weekly" : "daily"} divergences
        </label>
      </div>
      <div className="grid grid-cols-1 gap-3">
        {list.map((r) => <DivergenceCard key={r.symbol + frame} r={r} frame={frame} chg={chg.get(r.symbol)} />)}
        {list.length === 0 && <div className="rounded-lg border border-slate-200 py-8 text-center text-sm text-slate-500">No sector has a current {frame === "w" ? "weekly" : "daily"} divergence.</div>}
      </div>
    </section>
  );
}

// the open tab lives in the address (?tab=sectors), so it survives a refresh and can be bookmarked
const TABS: [string, string][] = [["ratios", "Index ratios"], ["sectors", "Sector leaders"], ["divergence", "Divergence"], ["checklist", "Checklist"], ["metals", "Gold & silver"], ["valuation", "Index valuations"]];

export default function Ratios() {
  const { bundle } = useData();
  const { ready } = useScreeners(["ratioBoard"]);
  const entry: any = bundle.momentum_screeners.ratioBoard;
  const [range, setRange] = useState("all");
  const [metric, setMetric] = useState<"pe" | "pb">("pe");
  const from = useMemo(() => rangeStart(range), [range]);
  const [params, setParams] = useSearchParams();
  const tab = TABS.find(([k]) => k === params.get("tab"))?.[0] ?? "ratios";
  const chip = (on: boolean) => `px-2.5 py-0.5 rounded-full border text-xs ${on ? "bg-indigo-600 text-white border-indigo-600" : "border-slate-300 text-slate-600 hover:border-slate-400"}`;
  if (!ready) return <ScreenerLoading label="Ratios" />;
  const byId = new Map<string, any>((entry?.rows ?? []).map((r: any) => [r.symbol, r]));
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 mb-1">
        <h1 className="text-xl font-semibold">⚖️ Ratios</h1>
        <span className="text-slate-500 text-sm">leadership, allocation and valuation in charts</span>
        {entry?.history?.last && <span className="text-xs text-slate-400">NSE data to {entry.history.last}</span>}
        <RunButton screener="ratioBoard" />
      </div>
      <MethodologyNote>
        Built from StrategicAlpha's Weekly Community Connect of 28 Nov 2026 (<a className="underline" href="https://www.youtube.com/watch?v=irvL9YJACyE" target="_blank" rel="noreferrer">video</a>). The lines under each tab's heading are what that video said then; the charts and numbers are live.
        <br /><br />
        <b>A ratio</b> rising means the first item is beating the second. Charts show month-end points (index ratios and valuations use one NSE trading day a week). <b>Pctile</b> is the share of past readings that were lower.
        <b> Monthly MACD</b> (12, 26, 9) compares the MACD line with its signal line; "near cross" means the gap is small. The video does not give the settings for its moving average or draw rules for its channel, so these are our choices:
        a 20-month average, and a straight channel fitted since March 2020 (two standard deviations either side). The equity ÷ gold zones are the lowest and highest fifth of the history shown.
        <br /><br />
        <b>The view beside each chart</b> is written by fixed rules from the latest numbers and does not change with the range you pick.
        Sectors are ranked and labelled only on the average of their 30, 60 and 90 day change against the Nifty 50; their other lines are background. For the other ratios: above a rising 20-month average is "leading"; a rising average with the ratio under it, or down 3% or more in 3 months, is a "pause"; above a falling average is "turning" (above a flat one, "gaining"); below an average that is not rising means the other side is leading. The average counts as flat if it moved under 1% in 6 months.
        For valuations: within 5% of a median is "about usual".
        <br /><br />
        <b>Valuation caution:</b> from April 2021 NSE calculates index P/E on consolidated earnings. A ten-year P/E median mixes the two methods, so each chart also shows the median since the change. Nifty Microcap 250 history starts in 2021.
        <br /><br />
        <b>Divergence tab:</b> RSI(14) is calculated on each sector ÷ Nifty 50 ratio. A swing high or low is the highest or lowest close within 5 days (daily) or 3 weeks (weekly) either side.
        It charts daily points for about 6 months and weekly points for about 14 months, so the Range buttons do not apply there.
        <br /><br />
        The video also covers September-quarter sales and profit by index and a money-flow heatmap; those are not on this page. These are gauges, not signals or advice.
      </MethodologyNote>
      <div role="tablist" aria-label="Ratios sections" className="flex gap-1 overflow-x-auto overflow-y-hidden whitespace-nowrap border-b border-slate-200 mb-3">
        {TABS.map(([k, l]) => (
          <button key={k} role="tab" aria-selected={tab === k} onClick={() => setParams({ tab: k }, { replace: true })}
            className={`px-3 py-1.5 text-sm -mb-px border-b-2 ${tab === k ? "border-indigo-600 text-indigo-600 font-semibold" : "border-transparent text-slate-500 hover:text-slate-700"}`}>
            {l}
          </button>
        ))}
      </div>
      <div className={`flex flex-wrap items-center gap-1.5 mb-3 ${tab === "divergence" || tab === "checklist" ? "hidden" : ""}`}>
        <span className="text-xs text-slate-500">Range:</span>
        {RANGES.map(([k, l]) => <button key={k} className={chip(range === k)} onClick={() => setRange(k)}>{l}</button>)}
      </div>
      {!entry?.rows?.length ? (
        <div className="text-sm text-slate-500 py-10 text-center">No data yet. Click Run now.</div>
      ) : (
        <div role="tabpanel">
          {tab === "ratios" && <RatioSection sec={LARGE_CAPS} byId={byId} from={from} />}
          {tab === "sectors" && <SectorSection rows={entry.rows} from={from} />}
          {tab === "divergence" && <DivergenceSection data={entry.divergence} rows={entry.rows} />}
          {tab === "checklist" && <SectorChecklist data={entry.checklist} />}
          {tab === "metals" && (
            <RatioSection sec={ALLOCATION} byId={byId} from={from}>
              {entry.silver && <SilverCard s={entry.silver} from={from} />}
            </RatioSection>
          )}
          {tab === "valuation" && (
            <section>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold text-slate-700">Valuation against its own medians</h2>
                <button className={chip(metric === "pe")} onClick={() => setMetric("pe")}>P/E</button>
                <button className={chip(metric === "pb")} onClick={() => setMetric("pb")}>P/B</button>
              </div>
              <p className="text-xs text-slate-500 mb-2">The video: Nifty 50, Smallcap 250 and Microcap 250 look cheap against their medians; midcaps look relatively expensive, mainly on P/B. Check each claim on the charts.</p>
              <div className="grid grid-cols-1 gap-3">
                {(entry.valuation ?? []).map((v: any) => <ValuationCard key={v.index + metric} v={v} metric={metric} from={from} />)}
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
