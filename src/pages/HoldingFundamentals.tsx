import { useState } from "react";
import { Link } from "react-router-dom";
import { useData, useScreeners } from "../App";
import RunButton from "../components/RunButton";
import { ScreenerLoading } from "../components/ScreenerTable";

// 2026-11-29 — "add one more tab for fundamentals of stocks held with sales growth, margins, eps growth for last 4 qtrs", then
// "remove EPS growth (YoY) and replace it with ROE for same last 4 qtrs and also remove ROCE", then "have EPS as well along with ROCE
// for the same qtrs", "add a PE over qtr for last 4 qtrs as on the results declared" and "add a scroll to view all, keep cols equidistant",
// then "remove the ROE (Screener) column ... increase all durations to 6 Qtrs" and "a check box kind of filter so we can compare the
// params side by side for all N qtrs".
// Data: api/_pf_fundamentals.py (Screener quarterly results), updated only by Run now.

type Growth = number | "turned" | "to loss" | "loss" | null;
interface Quarter { sales: number | null; sales_g: Growth; opm: number | null; opm_chg: number | null; npm: number | null; npm_chg: number | null; eps: number | null; eps_g: Growth; np_g: Growth; oi_share: number | null; roe: number | null; equity_moved: boolean; oi_ttm: number | null; roce: number | null; capital_moved: boolean; at_result: AtResult | null }
interface AtResult { at: string; pe: number | null; on: string; price: number; eps: number; rough: boolean; nse_price?: number; void?: boolean }
interface Co { symbol: string; pe?: number | null; roe?: number | null; roce?: number | null; roe_year_calc?: number | null; roce_year_calc?: number | null; pe_gap?: number | null; from_standalone?: string[]; mixed?: boolean; basis: string; half_yearly: boolean; lender?: boolean; latest: string; checked: string; q: Record<string, Quarter> }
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
// change in ROE from the quarter before; under half a point counts as no change
const roeMove = (now?: Quarter, before?: Quarter) => (now?.roe == null || before?.roe == null || Math.abs(now.roe - before.roe) < 0.5 ? 0 : now.roe > before.roe ? 1 : -1);
// how far this page's own method is from Screener's ROE for the latest full year, in points
const ROE_GAP = 5;
const PE_GAP = 10; // per cent: today's P/E by the result-date method against Screener's
const COL = 68; // px: every figure column has the same width

// EPS growth that does not follow profit growth: usually new shares, a split / bonus, or a changed minority share
const sharesMoved = (q: Quarter) => typeof q.eps_g === "number" && typeof q.np_g === "number" && Math.abs((1 + q.eps_g / 100) / (1 + q.np_g / 100 || 1e-9) - 1) > 0.25;
const rupees = (v: number) => v.toLocaleString("en-IN", { maximumFractionDigits: Math.abs(v) >= 100 ? 0 : 2, minimumFractionDigits: Math.abs(v) >= 100 ? 0 : 2 });
const shortDay = (d: string) => new Date(d + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "2-digit" });
const Flag = ({ children }: { children: string }) => <span className="text-amber-600 text-[10px] align-super">{children}</span>;
const None = ({ why }: { why?: string }) => <span className="text-slate-400" title={why}>—</span>;

function GrowthText({ g }: { g: Growth }) {
  if (g == null) return <span className="text-slate-400">—</span>;
  if (typeof g === "string") return <span className={g === "turned" ? "text-emerald-600" : "text-red-600"}>{g === "turned" ? "to profit" : g}</span>;
  const text = Math.abs(g) > 999 ? `${g > 0 ? "+" : "−"}999%+` : `${g > 0 ? "+" : ""}${Math.round(g)}%`;
  return <span className={`${g > 0 ? "text-emerald-600" : g < 0 ? "text-red-600" : ""} ${g >= 20 ? "font-semibold" : ""}`}>{text}</span>;
}

// the column groups that can be ticked on and off; the choice is remembered in this browser only
const PARAMS: [string, string][] = [["sales", "Sales growth"], ["margin", "Margin"], ["eps", "EPS"], ["pe", "P/E on result day"], ["roeq", "ROE"], ["roceq", "ROCE"]];
const PARAMS_KEY = "pf-fundamentals-params";
function savedParams(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(PARAMS_KEY) ?? "null");
    if (Array.isArray(v)) {
      const known = PARAMS.map(([k]) => k).filter((k) => v.includes(k));
      if (known.length) return known;
    }
  } catch { /* storage blocked or unreadable: show everything */ }
  return PARAMS.map(([k]) => k);
}

type Filter = "all" | "bothUp" | "epsUp" | "roeUp" | "roe15" | "weak" | "marginUp";

const RATIOS: ["pe", string, string][] = [
  ["pe", "P/E (TTM)", "Screener's Stock P/E: price over the last twelve months' earnings"],
];

export default function HoldingFundamentals({ holdings }: { holdings: Holding[] }) {
  const { bundle } = useData();
  const { ready } = useScreeners(["pfFundamentals"]);
  const entry: any = bundle.momentum_screeners.pfFundamentals;
  const [margin, setMargin] = useState<"opm" | "npm">("opm");
  const [filter, setFilter] = useState<Filter>("all");
  const [find, setFind] = useState("");
  const [sort, setSort] = useState<{ k: string; dir: 1 | -1 }>({ k: "weight", dir: -1 });
  const [picked, setPicked] = useState<string[]>(savedParams);
  const pick = (next: string[]) => {
    const ordered = PARAMS.map(([k]) => k).filter((k) => next.includes(k));
    setPicked(ordered);
    // a column that has just been hidden should not go on deciding the row order
    if (sort.k.includes("|") && !ordered.includes(sort.k.split("|")[0])) setSort({ k: "weight", dir: -1 });
    try { localStorage.setItem(PARAMS_KEY, JSON.stringify(ordered)); } catch { /* not remembered, still works */ }
  };
  if (!ready) return <ScreenerLoading label="Fundamentals" />;

  const byHeld = new Map(holdings.map((h) => [h.symbol, h]));
  const all = ((entry?.rows ?? []) as Co[]).filter((c) => byHeld.has(c.symbol)).map((c) => {
    const h = byHeld.get(c.symbol)!;
    const labels = Object.keys(c.q).sort((a, b) => qNum(a) - qNum(b));
    const now = c.q[c.latest];
    const prev = c.q[labels[labels.indexOf(c.latest) - 1]];
    const gap = c.roe != null && c.roe_year_calc != null ? c.roe_year_calc - c.roe : null;
    const roceGap = c.roce != null && c.roce_year_calc != null ? c.roce_year_calc - c.roce : null;
    const returnOff = [gap, roceGap].some((g) => g != null && Math.abs(g) > ROE_GAP);
    return { ...c, name: bundle.stocks[c.symbol]?.name ?? h.name ?? c.symbol, weight: h.pct_of_portfolio ?? 0, now, prev, returnOff };
  });
  const newest = all.reduce((m, c) => Math.max(m, qNum(c.latest)), 0);
  const cols = newest ? [15, 12, 9, 6, 3, 0].map((back) => qLabel(newest - back)) : [];

  const test: Record<Filter, (c: (typeof all)[number]) => boolean> = {
    all: () => true,
    bothUp: (c) => up(c.now.sales_g) && roeMove(c.now, c.prev) > 0,
    epsUp: (c) => up(c.now.sales_g) && up(c.now.eps_g),
    roeUp: (c) => roeMove(c.now, c.prev) > 0,
    roe15: (c) => (c.now.roe ?? -1) >= 15,
    marginUp: (c) => (c.now[`${margin}_chg`] ?? 0) > 0,
    weak: (c) => down(c.now.sales_g) || roeMove(c.now, c.prev) < 0,
  };
  const sortValue = (c: (typeof all)[number]): number | string | null => {
    if (sort.k === "weight") return c.weight;
    if (sort.k === "name") return c.name.toLowerCase();
    if (sort.k === "pe") return c.pe ?? null;
    const [metric, label] = sort.k.split("|");
    const q = c.q[label];
    if (!q) return null;
    if (metric === "sales") return rankOf(q.sales_g);
    if (metric === "eps") return rankOf(q.eps_g); // rupees of EPS cannot be compared across companies: sort by their growth
    if (metric === "pe") return q.at_result?.pe ?? null;
    if (metric === "roeq") return q.roe;
    if (metric === "roceq") return q.roce;
    return q[margin];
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
    <th key={k} className={`px-0.5 py-1 text-center font-semibold whitespace-nowrap ${extra}`}>
      <button className="hover:text-slate-800" onClick={() => setSort((s) => (s.k === k ? { k, dir: (-s.dir) as 1 | -1 } : { k, dir: k === "name" ? 1 : -1 }))}>
        {label}{sort.k === k ? (sort.dir === 1 ? " ▲" : " ▼") : ""}
      </button>
    </th>
  );
  const edge = "border-l border-slate-200";
  const GROUPS: [string, string][] = ([
    ["sales", "Sales growth (YoY)"], ["margin", margin === "opm" ? "Operating margin" : "Net margin"], ["eps", "EPS ₹"],
    ["pe", "P/E on result day"], ["roeq", "ROE, 12 months"], ["roceq", "ROCE, 12 months"],
  ] as [string, string][]).filter(([k]) => picked.includes(k));

  // one figure cell for a company and quarter, by column group
  const cell = (group: string, c: (typeof shown)[number], label: string, i: number) => {
    const q = c.q[label];
    let body = <None />, title: string | undefined;
    if (group === "sales") {
      body = <GrowthText g={q?.sales_g ?? null} />;
      if (q?.sales != null) title = `Sales ₹${q.sales.toLocaleString("en-IN")} Cr`;
    } else if (group === "margin") {
      const v = q?.[margin], d = q?.[`${margin}_chg`];
      if (v != null) body = <span className={d == null || d === 0 ? "" : d > 0 ? "text-emerald-600" : "text-red-600"}>{Math.round(v)}%</span>;
      if (d != null) title = `${d > 0 ? "+" : ""}${d} points on the year`;
    } else if (group === "eps") {
      if (q?.eps != null) {
        body = <><span className={up(q.eps_g) ? "text-emerald-600" : down(q.eps_g) ? "text-red-600" : ""}>{rupees(q.eps)}</span>
          {sharesMoved(q) && <Flag>†</Flag>}{(q.oi_share ?? 0) > 30 && <Flag>◆</Flag>}</>;
        title = [typeof q.eps_g === "number" ? `${q.eps_g > 0 ? "+" : ""}${Math.round(q.eps_g)}% on the year` : q.eps_g,
          typeof q.np_g === "number" ? `net profit ${q.np_g > 0 ? "+" : ""}${Math.round(q.np_g)}%` : null,
          q.oi_share != null ? `other income ${q.oi_share}% of pre-tax profit` : null].filter(Boolean).join(" · ");
      }
    } else if (group === "pe") {
      const r = q?.at_result;
      if (!r) body = <None why="No result date found on NSE for this quarter, or no share price for it" />;
      else if (r.void) body = <None why="Not shown: the old share prices were adjusted by an amount that is not a split or bonus (such as a demerger), so price and earnings no longer match" />;
      else {
        body = <>{r.pe == null ? <span className="text-red-600">loss</span> : r.pe.toFixed(1)}{r.rough && <Flag>†</Flag>}</>;
        title = `Results out ${shortDay(r.at.slice(0, 10))} ${r.at.slice(11)} · close ${shortDay(r.on)} ₹${rupees(r.price)} ÷ 12-month EPS ₹${r.eps}${r.nse_price ? ` · the NSE close that day was ₹${rupees(r.nse_price)}; the price here is adjusted for a later split, bonus or rights issue` : ""}${r.rough ? " · shares or price were adjusted, so this is rough" : ""}`;
      }
    } else {
      const isRoe = group === "roeq", v = isRoe ? q?.roe : q?.roce, before = c.q[qLabel(qNum(label) - 3)];
      const was = isRoe ? before?.roe : before?.roce;
      const move = v == null || was == null || Math.abs(v - was) < 0.5 ? 0 : v > was ? 1 : -1;
      if (v == null) body = <None why={!isRoe && c.lender ? "Not meaningful for a bank or lender" : "Needs four quarters of figures and a balance sheet for that date"} />;
      else body = <><span className={`${move > 0 ? "text-emerald-600" : move < 0 ? "text-red-600" : ""} ${v >= 15 ? "font-semibold" : ""}`}>{Math.round(v)}%</span>
        {(isRoe ? q!.equity_moved : q!.capital_moved) && <Flag>‡</Flag>}{(q!.oi_ttm ?? 0) > 30 && <Flag>◆</Flag>}</>;
      if (v != null && q?.oi_ttm != null) title = `Other income ${q.oi_ttm}% of the year's pre-tax profit`;
    }
    return <td key={group + label} className={`px-1 text-center tabular-nums whitespace-nowrap ${i === 0 ? edge : ""}`} title={title}>{body}</td>;
  };
  const day = (d?: string) => (d ? new Date(d + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) : null);

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 mb-1 text-xs text-slate-500">
        <span>{entry?.as_of ? <>Results last read <b className="text-slate-700">{day(entry.as_of)}</b>.</> : "Not read yet."}</span>
        <RunButton screener="pfFundamentals" />
        <span>Updates only when you press it (about 2 to 4 minutes).</span>
        {entry?.waiting > 0 && <span className="text-amber-600">{entry.waiting} companies still to be read: press Run now again.</span>}
        {entry?.nse_failed > 0 && <span className="text-amber-600">NSE did not answer for {entry.nse_failed} companies, so new result-day P/Es may be missing: update from your Mac.</span>}
        {holdings.length > all.length && entry?.rows && <span className="text-amber-600">{holdings.length - all.length} held without results here (new holding or no table on Screener).</span>}
      </div>
      <details className="text-xs text-slate-500 mb-2">
        <summary className="cursor-pointer">How these are worked out, and what the marks mean</summary>
        <ul className="mt-1 list-disc pl-5 space-y-0.5">
          <li><b>P/E (TTM)</b> is the figure at the top of the company's Screener page on the day last read (<b>S</b> = from the standalone page).</li>
          <li><b>Sales growth</b>, margin and <b>EPS</b> are Screener's quarterly results. Sales growth is against the same quarter a year earlier; margin and EPS colours show the change over that year (hover for the numbers).</li>
          <li><b>P/E on result day</b> is calculated here: the first close after the quarter's results were published (date from NSE) ÷ EPS of the 12 months including that quarter. For today's price this method is typically within about 1% of Screener's P/E, but not for every company.</li>
          <li><b>Quarterly ROE and ROCE</b> are calculated here, since Screener publishes neither: 12 months' net profit ÷ average equity, and 12 months' profit before interest and tax ÷ average equity plus borrowings. Screener shows balance sheets only for March year ends and the latest half-year, so other dates are estimated between them. Colour shows the change from the quarter before. No ROCE for banks and lenders.</li>
          <li><b>†</b> the share count or price was adjusted (new shares, a split, bonus or rights issue), so EPS growth or the P/E is rough. Result-day P/Es are not shown where a demerger-type adjustment makes them wrong. <b>‡</b> equity or capital jumped or fell sharply that year. <b>◆</b> other income was over 30% of pre-tax profit, which may include a one-off.</li>
          <li><b>ROE/ROCE check</b> or <b>P/E check</b> beside a name: this page's method is well away from Screener's own figure for that company (more than {ROE_GAP} points, or {PE_GAP}% on P/E).</li>
          <li>Consolidated figures, except where marked <b>standalone</b> (Screener has no consolidated ones, or its consolidated table is behind or has gaps) or <b>part standalone</b>.</li>
        </ul>
      </details>
      {total > 0 && (
        <p className="text-xs text-slate-600 mb-2">
          By current portfolio weight across these {all.length} companies, latest quarter: <b>{share((c) => atLeast(c.now.sales_g, 20))}%</b> grew sales 20% or more,{" "}
          <b>{share((c) => atLeast(c.now.eps_g, 20))}%</b> grew EPS 20% or more, <b>{share(test.roe15)}%</b> have a 12-month ROE of 15% or more, and <b className="text-red-600">{share(test.weak)}%</b> had sales down on the year or ROE down on the quarter before.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2 mb-2 text-xs">
        <button className={chip(filter === "all")} onClick={() => setFilter("all")}>All</button>
        <button className={chip(filter === "bothUp")} onClick={() => setFilter("bothUp")} title="Latest quarter: sales up on the year and ROE higher than the quarter before">Sales and ROE up</button>
        <button className={chip(filter === "epsUp")} onClick={() => setFilter("epsUp")} title="Latest quarter: sales and EPS both up on the year">Sales and EPS up</button>
        <button className={chip(filter === "roeUp")} onClick={() => setFilter("roeUp")} title="Latest 12-month ROE higher than the quarter before">ROE rising</button>
        <button className={chip(filter === "roe15")} onClick={() => setFilter("roe15")}>ROE 15% or more</button>
        <button className={chip(filter === "marginUp")} onClick={() => setFilter("marginUp")}>Margin up</button>
        <button className={chip(filter === "weak")} onClick={() => setFilter("weak")}>Sales or ROE down</button>
        <span className="text-slate-300">|</span>
        <span className="text-slate-500">Margin:</span>
        <button className={chip(margin === "opm")} onClick={() => setMargin("opm")}>Operating</button>
        <button className={chip(margin === "npm")} onClick={() => setMargin("npm")} title="Net profit as a share of sales; use this for banks and lenders">Net</button>
        <input value={find} onChange={(e) => setFind(e.target.value)} placeholder="Search name or symbol" className="border border-slate-300 rounded px-2 py-0.5 bg-white w-48" />
        <span className="text-slate-500">{shown.length} of {all.length} shown</span>
      </div>
      <fieldset className="flex flex-wrap items-center gap-x-4 gap-y-1 mb-2 text-xs text-slate-700">
        <legend className="sr-only">Figures to compare</legend>
        <span className="text-slate-500">Compare:</span>
        {PARAMS.map(([k, label]) => (
          <label key={k} className="flex items-center gap-1 cursor-pointer select-none">
            <input type="checkbox" className="accent-indigo-600" checked={picked.includes(k)} onChange={(e) => pick(e.target.checked ? [...picked, k] : picked.filter((x) => x !== k))} />
            {label}
          </label>
        ))}
        <button className="text-indigo-700 hover:underline disabled:opacity-40 disabled:no-underline" disabled={picked.length === PARAMS.length} onClick={() => pick(PARAMS.map(([k]) => k))}>Tick all</button>
        <button className="text-indigo-700 hover:underline disabled:opacity-40 disabled:no-underline" disabled={!picked.length} onClick={() => pick([])}>Clear</button>
        {!picked.length && <span className="text-amber-600">Tick a box to show its quarters.</span>}
      </fieldset>
      <div className="fund-scroll overflow-auto max-h-[max(22rem,calc(100vh-22rem))] rounded-lg border border-slate-200 bg-white [--co:150px] sm:[--co:230px]">
        <table className="table-fixed text-[13px]" style={{ width: `calc(var(--co) + ${(1 + RATIOS.length + GROUPS.length * cols.length) * COL}px)` }}>
          <colgroup>
            <col style={{ width: "var(--co)" }} />
            {Array.from({ length: 1 + RATIOS.length + GROUPS.length * cols.length }, (_, i) => <col key={i} style={{ width: COL }} />)}
          </colgroup>
          <thead className="text-xs text-slate-500 bg-slate-50 sticky top-0 z-20">
            <tr>
              <th rowSpan={2} className="px-2 text-left font-semibold sticky left-0 bg-slate-50 z-10"><button onClick={() => setSort((s) => ({ k: "name", dir: s.k === "name" ? ((-s.dir) as 1 | -1) : 1 }))}>Company{sort.k === "name" ? (sort.dir === 1 ? " ▲" : " ▼") : ""}</button></th>
              <th rowSpan={2} className="px-1 text-center font-semibold"><button onClick={() => setSort((s) => ({ k: "weight", dir: s.k === "weight" ? ((-s.dir) as 1 | -1) : -1 }))}>Weight{sort.k === "weight" ? (sort.dir === 1 ? " ▲" : " ▼") : ""}</button></th>
              {RATIOS.map(([k, label, title]) => (
                <th key={k} rowSpan={2} className="px-1 text-center font-semibold leading-tight" title={title}>
                  <button onClick={() => setSort((s) => ({ k, dir: s.k === k ? ((-s.dir) as 1 | -1) : k === "pe" ? 1 : -1 }))}>{label}{sort.k === k ? (sort.dir === 1 ? " ▲" : " ▼") : ""}</button>
                </th>
              ))}
              {GROUPS.map(([g, label]) => <th key={g} colSpan={cols.length} className={`pt-1.5 text-center ${edge}`}>{label}</th>)}
            </tr>
            <tr>
              {GROUPS.map(([g]) => cols.map((c, i) => head(`${g}|${c}`, shortQ(c), i === 0 ? edge : "")))}
            </tr>
          </thead>
          <tbody>
            {shown.map((c) => (
              <tr key={c.symbol} className="border-t border-slate-100 hover:bg-slate-50 h-11">
                <td className="px-2 text-left sticky left-0 bg-white z-10" title={c.name}>
                  <div className="truncate">
                    {bundle.stocks[c.symbol] ? <Link to={`/company/${encodeURIComponent(c.symbol)}`} className="font-medium text-indigo-700 hover:underline">{c.name}</Link> : <span className="font-medium">{c.name}</span>}
                  </div>
                  <div className="truncate text-[10px] leading-tight space-x-1">
                    <a href={`https://www.screener.in/company/${encodeURIComponent(c.symbol)}/${c.basis === "consolidated" ? "consolidated/" : ""}#quarters`} target="_blank" rel="noreferrer" className="text-slate-400 hover:text-indigo-600">Screener ↗</a>
                    {c.mixed && <span className="text-amber-600" title="Some quarters here, or the year-ago ones they are compared with, are standalone figures (Screener marks them (S)), so a growth number can compare unlike bases">part standalone</span>}
                    {c.basis !== "consolidated" && <span className="text-amber-600" title={c.basis === "standalone only" ? "Screener has only standalone figures for these quarters" : "The consolidated table is behind or has gaps"}>standalone</span>}
                    {c.half_yearly && <span className="text-slate-500">half-yearly</span>}
                    {c.lender && <span className="text-slate-500" title="No operating margin: use the Net margin view">lender</span>}
                    {c.returnOff && <span className="text-amber-600" title={`Latest full year, this page vs Screener: ROE ${c.roe_year_calc}% vs ${c.roe}%, ROCE ${c.roce_year_calc ?? "—"}% vs ${c.roce ?? "—"}%. Treat this company's quarterly figures with care.`}>ROE/ROCE check</span>}
                    {c.pe_gap != null && Math.abs(c.pe_gap) > PE_GAP && <span className="text-amber-600" title={`For today's price this page's method gives a P/E ${c.pe_gap > 0 ? "+" : ""}${c.pe_gap}% from Screener's. Treat its result-day P/Es with care.`}>P/E check</span>}
                    {c.latest !== qLabel(newest) && <span className="text-amber-600">only to {shortQ(c.latest)}</span>}
                  </div>
                </td>
                <td className="px-1 text-center tabular-nums">{c.weight.toFixed(1)}%</td>
                {RATIOS.map(([k]) => {
                  const v = c[k], alone = c.from_standalone?.includes(k);
                  return (
                    <td key={k} className="px-1 text-center tabular-nums whitespace-nowrap">
                      {v == null ? <None why="Screener shows no P/E (usually a loss over the last twelve months)" />
                        : <span title={alone ? "From Screener's standalone page: the consolidated page shows none" : undefined}>
                          {v.toLocaleString("en-IN", { maximumFractionDigits: 1, minimumFractionDigits: 1 })}{alone && <span className="text-[10px] text-slate-400"> S</span>}
                        </span>}
                    </td>
                  );
                })}
                {GROUPS.map(([g]) => cols.map((label, i) => cell(g, c, label, i)))}
              </tr>
            ))}
            {!shown.length && <tr><td colSpan={2 + RATIOS.length + GROUPS.length * Math.max(cols.length, 1)} className="px-3 py-6 text-left text-slate-500 text-sm">{all.length ? "Nothing matches this filter." : "No data yet. Press Run now."}</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}
