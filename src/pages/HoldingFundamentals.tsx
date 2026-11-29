import { useState } from "react";
import { Link } from "react-router-dom";
import { useData, useScreeners } from "../App";
import RunButton from "../components/RunButton";
import { ScreenerLoading } from "../components/ScreenerTable";

// 2026-11-29 — "add one more tab for fundamentals of stocks held with sales growth, margins, eps growth for last 4 qtrs".
// Data: api/_pf_fundamentals.py (Screener quarterly results), updated only by Run now.

type Growth = number | "turned" | "to loss" | "loss" | null;
interface Quarter { sales: number | null; sales_g: Growth; opm: number | null; opm_chg: number | null; npm: number | null; npm_chg: number | null; eps: number | null; eps_g: Growth; np_g: Growth; oi_share: number | null }
interface Co { symbol: string; pe?: number | null; roe?: number | null; roce?: number | null; from_standalone?: string[]; mixed?: boolean; basis: string; half_yearly: boolean; lender?: boolean; latest: string; checked: string; q: Record<string, Quarter> }
export interface Holding { symbol: string; name?: string; pct_of_portfolio?: number | null }

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const qNum = (label: string) => { const [m, y] = label.split(" "); return Number(y) * 12 + MONTHS.indexOf(m); };
const qLabel = (n: number) => `${MONTHS[n % 12]} ${Math.floor(n / 12)}`;
const shortQ = (label: string) => label.replace(" 20", " ");

// a loss turned into a profit ranks above any percentage, a loss below any
const rankOf = (g: Growth) => (typeof g === "number" ? g : g === "turned" ? 1e9 : g == null ? null : -1e9);
const up = (g: Growth) => g === "turned" || (typeof g === "number" && g > 0);
const down = (g: Growth) => g === "to loss" || g === "loss" || (typeof g === "number" && g < 0);
const atLeast = (g: Growth, x: number) => g === "turned" || (typeof g === "number" && g >= x);

function GrowthText({ g }: { g: Growth }) {
  if (g == null) return <span className="text-slate-400">—</span>;
  if (typeof g === "string") return <span className={g === "turned" ? "text-emerald-600" : "text-red-600"}>{g === "turned" ? "to profit" : g}</span>;
  const text = Math.abs(g) > 999 ? `${g > 0 ? "+" : "−"}999%+` : `${g > 0 ? "+" : ""}${Math.round(g)}%`;
  return <span className={`${g > 0 ? "text-emerald-600" : g < 0 ? "text-red-600" : ""} ${g >= 20 ? "font-semibold" : ""}`}>{text}</span>;
}

// EPS growth that does not follow profit growth: usually new shares, a split / bonus, or a changed minority share
function sharesMoved(q: Quarter) {
  return typeof q.eps_g === "number" && typeof q.np_g === "number" && Math.abs((1 + q.eps_g / 100) / (1 + q.np_g / 100 || 1e-9) - 1) > 0.25;
}

const RATIOS: ["pe" | "roe" | "roce", string, string][] = [
  ["pe", "P/E (TTM)", "Screener's Stock P/E: price over the last twelve months' earnings"],
  ["roe", "ROE", "Return on equity, as Screener shows it"],
  ["roce", "ROCE", "Return on capital employed, as Screener shows it"],
];

type Filter = "all" | "bothUp" | "accel" | "weak" | "marginUp";

export default function HoldingFundamentals({ holdings }: { holdings: Holding[] }) {
  const { bundle } = useData();
  const { ready } = useScreeners(["pfFundamentals"]);
  const entry: any = bundle.momentum_screeners.pfFundamentals;
  const [margin, setMargin] = useState<"opm" | "npm">("opm");
  const [filter, setFilter] = useState<Filter>("all");
  const [find, setFind] = useState("");
  const [sort, setSort] = useState<{ k: string; dir: 1 | -1 }>({ k: "weight", dir: -1 });
  if (!ready) return <ScreenerLoading label="Fundamentals" />;

  const byHeld = new Map(holdings.map((h) => [h.symbol, h]));
  const all = ((entry?.rows ?? []) as Co[]).filter((c) => byHeld.has(c.symbol)).map((c) => {
    const h = byHeld.get(c.symbol)!;
    const labels = Object.keys(c.q).sort((a, b) => qNum(a) - qNum(b));
    const now = c.q[c.latest];
    const prev = c.q[labels[labels.indexOf(c.latest) - 1]];
    return { ...c, name: bundle.stocks[c.symbol]?.name ?? h.name ?? c.symbol, weight: h.pct_of_portfolio ?? 0, now, prev };
  });
  const newest = all.reduce((m, c) => Math.max(m, qNum(c.latest)), 0);
  const cols = newest ? [9, 6, 3, 0].map((back) => qLabel(newest - back)) : [];

  const test: Record<Filter, (c: (typeof all)[number]) => boolean> = {
    all: () => true,
    bothUp: (c) => up(c.now.sales_g) && up(c.now.eps_g),
    accel: (c) => !!c.prev && typeof c.now.eps_g === "number" && typeof c.prev.eps_g === "number" && c.now.eps_g > c.prev.eps_g && c.now.eps_g > 0,
    marginUp: (c) => (c.now[`${margin}_chg`] ?? 0) > 0,
    weak: (c) => down(c.now.sales_g) || down(c.now.eps_g),
  };
  const sortValue = (c: (typeof all)[number]): number | string | null => {
    if (sort.k === "weight") return c.weight;
    if (sort.k === "name") return c.name.toLowerCase();
    if (sort.k === "pe" || sort.k === "roe" || sort.k === "roce") return c[sort.k] ?? null;
    const [metric, label] = sort.k.split("|");
    const q = c.q[label];
    if (!q) return null;
    return metric === "sales" ? rankOf(q.sales_g) : metric === "eps" ? rankOf(q.eps_g) : q[margin];
  };
  const t = find.trim().toLowerCase();
  const shown = all.filter(test[filter]).filter((c) => !t || c.symbol.toLowerCase().includes(t) || c.name.toLowerCase().includes(t))
    .sort((a, b) => {
      const x = sortValue(a), y = sortValue(b);
      if (x == null && y == null) return 0;
      if (x == null) return 1;
      if (y == null) return -1;
      return (x < y ? -1 : x > y ? 1 : 0) * sort.dir;
    });

  // share of these companies' current value (by portfolio weight), judged on each one's latest quarter
  const total = all.reduce((s, c) => s + c.weight, 0);
  const share = (f: (c: (typeof all)[number]) => boolean) => (total ? Math.round((all.filter(f).reduce((s, c) => s + c.weight, 0) / total) * 100) : 0);

  const chip = (on: boolean) => `px-2 py-0.5 rounded-full border text-xs ${on ? "bg-indigo-600 text-white border-indigo-600" : "border-slate-300 text-slate-600 hover:border-slate-400"}`;
  const head = (k: string, label: string, extra = "") => (
    <th key={k} className={`px-1.5 py-1 text-center font-semibold whitespace-nowrap ${extra}`}>
      <button className="hover:text-slate-800" onClick={() => setSort((s) => (s.k === k ? { k, dir: (-s.dir) as 1 | -1 } : { k, dir: k === "name" ? 1 : -1 }))}>
        {label}{sort.k === k ? (sort.dir === 1 ? " ▲" : " ▼") : ""}
      </button>
    </th>
  );
  const edge = "border-l border-slate-200";
  const marginName = margin === "opm" ? "Operating margin" : "Net margin";
  const day = (d?: string) => (d ? new Date(d + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) : null);

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 mb-1 text-xs text-slate-500">
        <span>{entry?.as_of ? <>Results last read <b className="text-slate-700">{day(entry.as_of)}</b>.</> : "Not read yet."}</span>
        <RunButton screener="pfFundamentals" />
        <span>Updates only when you press it (about 2 to 4 minutes).</span>
        {entry?.waiting > 0 && <span className="text-amber-600">{entry.waiting} companies still to be read: press Run now again.</span>}
        {holdings.length > all.length && entry?.rows && <span className="text-amber-600">{holdings.length - all.length} held without results here (new holding or no table on Screener).</span>}
      </div>
      <p className="text-xs text-slate-500 mb-2">
        From Screener's quarterly results. <b>P/E (TTM)</b>, <b>ROE</b> and <b>ROCE</b> are the figures at the top of the company's Screener page on the day last read (<b>S</b> = taken from the standalone page). <b>Sales growth</b> and <b>EPS growth</b> compare each quarter with the same quarter a year earlier; margin colour shows the change over that year.
        Consolidated figures, except where marked <b>standalone</b> (Screener has no consolidated ones, or its consolidated table is behind or has gaps) or <b>part standalone</b>.
        <b> †</b> EPS growth differs a lot from profit growth (often new shares, a split or bonus). <b>◆</b> other income was over 30% of pre-tax profit, so EPS may include a one-off.
      </p>
      {total > 0 && (
        <p className="text-xs text-slate-600 mb-2">
          By current portfolio weight across these {all.length} companies, latest quarter: <b>{share((c) => atLeast(c.now.sales_g, 20))}%</b> grew sales 20% or more,{" "}
          <b>{share((c) => atLeast(c.now.eps_g, 20))}%</b> grew EPS 20% or more, and <b className="text-red-600">{share(test.weak)}%</b> had sales or EPS down.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2 mb-2 text-xs">
        <button className={chip(filter === "all")} onClick={() => setFilter("all")}>All</button>
        <button className={chip(filter === "bothUp")} onClick={() => setFilter("bothUp")}>Sales and EPS up</button>
        <button className={chip(filter === "accel")} onClick={() => setFilter("accel")} title="Latest EPS growth is positive and higher than the quarter before">EPS growth speeding up</button>
        <button className={chip(filter === "marginUp")} onClick={() => setFilter("marginUp")}>Margin up</button>
        <button className={chip(filter === "weak")} onClick={() => setFilter("weak")}>Sales or EPS down</button>
        <span className="text-slate-300">|</span>
        <span className="text-slate-500">Margin:</span>
        <button className={chip(margin === "opm")} onClick={() => setMargin("opm")}>Operating</button>
        <button className={chip(margin === "npm")} onClick={() => setMargin("npm")} title="Net profit as a share of sales; use this for banks and lenders">Net</button>
        <input value={find} onChange={(e) => setFind(e.target.value)} placeholder="Search name or symbol" className="border border-slate-300 rounded px-2 py-0.5 bg-white w-48" />
        <span className="text-slate-500">{shown.length} of {all.length} shown</span>
      </div>
      <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
        <table className="w-full text-[13px] min-w-[76rem]">
          <thead className="text-xs text-slate-500 bg-slate-50">
            <tr>
              <th rowSpan={2} className="px-2 text-left font-semibold sticky left-0 bg-slate-50 z-[1]"><button onClick={() => setSort((s) => ({ k: "name", dir: s.k === "name" ? ((-s.dir) as 1 | -1) : 1 }))}>Company{sort.k === "name" ? (sort.dir === 1 ? " ▲" : " ▼") : ""}</button></th>
              <th rowSpan={2} className="px-1.5 text-center font-semibold"><button onClick={() => setSort((s) => ({ k: "weight", dir: s.k === "weight" ? ((-s.dir) as 1 | -1) : -1 }))}>Weight{sort.k === "weight" ? (sort.dir === 1 ? " ▲" : " ▼") : ""}</button></th>
              {RATIOS.map(([k, label, title]) => (
                <th key={k} rowSpan={2} className="px-1.5 text-center font-semibold whitespace-nowrap" title={title}>
                  <button onClick={() => setSort((s) => ({ k, dir: s.k === k ? ((-s.dir) as 1 | -1) : k === "pe" ? 1 : -1 }))}>{label}{sort.k === k ? (sort.dir === 1 ? " ▲" : " ▼") : ""}</button>
                </th>
              ))}
              <th colSpan={cols.length} className={`pt-1.5 text-center ${edge}`}>Sales growth (YoY)</th>
              <th colSpan={cols.length} className={`pt-1.5 text-center ${edge}`}>{marginName}</th>
              <th colSpan={cols.length} className={`pt-1.5 text-center ${edge}`}>EPS growth (YoY)</th>
            </tr>
            <tr>
              {["sales", "margin", "eps"].map((m) => cols.map((c, i) => head(`${m}|${c}`, shortQ(c), i === 0 ? edge : "")))}
            </tr>
          </thead>
          <tbody>
            {shown.map((c) => (
              <tr key={c.symbol} className="border-t border-slate-100 hover:bg-slate-50 h-9">
                <td className="px-2 text-left whitespace-nowrap max-w-[9.5rem] sm:max-w-[17rem] truncate sticky left-0 bg-white z-[1]" title={c.name}>
                  {bundle.stocks[c.symbol] ? <Link to={`/company/${encodeURIComponent(c.symbol)}`} className="font-medium text-indigo-700 hover:underline">{c.name}</Link> : <span className="font-medium">{c.name}</span>}
                  <a href={`https://www.screener.in/company/${encodeURIComponent(c.symbol)}/${c.basis === "consolidated" ? "consolidated/" : ""}#quarters`} target="_blank" rel="noreferrer" className="ml-1 text-slate-400 hover:text-indigo-600" title="Quarterly results on Screener">↗</a>
                  {c.mixed && <span className="ml-1 text-[10px] text-amber-600" title="Some quarters here, or the year-ago ones they are compared with, are standalone figures (Screener marks them (S)), so a growth number can compare unlike bases">part standalone</span>}
                  {c.basis !== "consolidated" && <span className="ml-1 text-[10px] text-amber-600" title={c.basis === "standalone only" ? "Screener has only standalone figures for these quarters" : "The consolidated table is behind or has gaps"}>standalone</span>}
                  {c.half_yearly && <span className="ml-1 text-[10px] text-slate-500">half-yearly</span>}
                  {c.lender && <span className="ml-1 text-[10px] text-slate-500" title="No operating margin: use the Net margin view">lender</span>}
                  {c.latest !== qLabel(newest) && <span className="ml-1 text-[10px] text-amber-600">only to {shortQ(c.latest)}</span>}
                </td>
                <td className="px-1.5 text-center tabular-nums">{c.weight.toFixed(1)}%</td>
                {RATIOS.map(([k]) => {
                  const v = c[k], alone = c.from_standalone?.includes(k);
                  return (
                    <td key={k} className="px-1.5 text-center tabular-nums whitespace-nowrap">
                      {v == null ? <span className="text-slate-400" title={k === "pe" ? "Screener shows no P/E (usually a loss over the last twelve months)" : "Screener shows no figure"}>—</span>
                        : <span title={alone ? "From Screener's standalone page: the consolidated page shows none" : undefined}>
                          {k === "pe" ? v.toLocaleString("en-IN", { maximumFractionDigits: 1, minimumFractionDigits: 1 }) : `${Math.round(v)}%`}{alone && <span className="text-[10px] text-slate-400"> S</span>}
                        </span>}
                    </td>
                  );
                })}
                {cols.map((label, i) => {
                  const q = c.q[label];
                  return <td key={"s" + label} className={`px-1.5 text-center tabular-nums ${i === 0 ? edge : ""}`} title={q?.sales != null ? `Sales ₹${q.sales.toLocaleString("en-IN")} Cr` : undefined}><GrowthText g={q?.sales_g ?? null} /></td>;
                })}
                {cols.map((label, i) => {
                  const q = c.q[label], v = q?.[margin], d = q?.[`${margin}_chg`];
                  return (
                    <td key={"m" + label} className={`px-1.5 text-center tabular-nums ${i === 0 ? edge : ""}`} title={d != null ? `${d > 0 ? "+" : ""}${d} points on the year` : undefined}>
                      {v == null ? <span className="text-slate-400">—</span> : <span className={d == null || d === 0 ? "" : d > 0 ? "text-emerald-600" : "text-red-600"}>{Math.round(v)}%</span>}
                    </td>
                  );
                })}
                {cols.map((label, i) => {
                  const q = c.q[label];
                  return (
                    <td key={"e" + label} className={`px-1.5 text-center tabular-nums whitespace-nowrap ${i === 0 ? edge : ""}`}
                      title={q?.eps != null ? `EPS ₹${q.eps}${typeof q.np_g === "number" ? ` · net profit ${q.np_g > 0 ? "+" : ""}${Math.round(q.np_g)}%` : ""}${q.oi_share != null ? ` · other income ${q.oi_share}% of pre-tax profit` : ""}` : undefined}>
                      <GrowthText g={q?.eps_g ?? null} />
                      {q && sharesMoved(q) && <span className="text-amber-600">†</span>}
                      {q && (q.oi_share ?? 0) > 30 && <span className="text-amber-600 text-[9px] align-super">◆</span>}
                    </td>
                  );
                })}
              </tr>
            ))}
            {!shown.length && <tr><td colSpan={2 + RATIOS.length + 3 * Math.max(cols.length, 1)} className="px-3 py-6 text-center text-slate-500 text-sm">{all.length ? "Nothing matches this filter." : "No data yet. Press Run now."}</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}
