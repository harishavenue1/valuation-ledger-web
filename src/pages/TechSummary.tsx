import { useLayoutEffect, useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useData, useScreeners } from "../App";
import { ChartLink, ScreenerLoading, Signed, fmtNum } from "../components/ScreenerTable";
import { useWatchlist } from "../lib/useWatchlist";
import SectorTracker from "./SectorTracker";

// Technical Summary (2026-12-13): which sectors hold the most strong stocks, from two lists the app already has: the Technical page's RS 3M
// percentile (chartistRs) and the Momentum page's rank (sharpeMomentum). Below the ranking, each sector's top 3 with their Technical data.
const OTHER = "Not classified";
const PER_SECTOR = 3;

interface Stock {
  symbol: string;
  sector: string;
  rs: number | null;
  mom: number | null; // Momentum page rank, only when it is in the stock list's data
  inRs: boolean;
  inMom: boolean;
  row: Record<string, any>;
}

interface Sector {
  name: string;
  stocks: Stock[]; // best first
  rsCount: number;
  momCount: number;
  bothCount: number;
}

// in both lists first, then the stronger RS, then the better Momentum rank, then the bigger 3-month move
const byStrength = (a: Stock, b: Stock) =>
  Number(b.inRs && b.inMom) - Number(a.inRs && a.inMom) || (b.rs ?? -1) - (a.rs ?? -1) || (a.mom ?? 9999) - (b.mom ?? 9999) || (b.row.pct_3m ?? -1e9) - (a.row.pct_3m ?? -1e9);

const pct = (v: any) => (v === null || v === undefined ? <span className="text-slate-300">—</span> : <Signed v={v} digits={1} />);

// the Tracker (sectors → stocks → chart) opens first; the ranking tables are the second tab (?view=summary)
export default function TechSummary() {
  const [params, setParams] = useSearchParams();
  const view = params.get("view") === "summary" ? "summary" : "tracker";
  return (
    <div>
      <div className="flex flex-wrap items-end gap-x-4 mb-3 border-b border-slate-200">
        <h1 className="text-xl font-semibold pb-1">📋 Technical Summary</h1>
        <div role="tablist" aria-label="Technical Summary views" className="flex gap-1">
          {([["tracker", "Tracker"], ["summary", "Summary"]] as const).map(([k, l]) => (
            <button
              key={k}
              role="tab"
              aria-selected={view === k}
              onClick={() => setParams(k === "tracker" ? {} : { view: k }, { replace: true })}
              className={`px-3 py-1.5 text-sm -mb-px border-b-2 ${view === k ? "border-indigo-600 text-indigo-600 font-semibold" : "border-transparent text-slate-500 hover:text-slate-700"}`}
            >
              {l}
            </button>
          ))}
        </div>
      </div>
      {view === "tracker" ? <SectorTracker /> : <SectorSummary />}
    </div>
  );
}

function SectorSummary() {
  const { bundle } = useData();
  const navigate = useNavigate();
  const watchlist = useWatchlist();
  const { ready } = useScreeners(["chartistRs", "sharpeMomentum"]);
  const [rsMin, setRsMin] = useState("90");
  const [momTop, setMomTop] = useState("30");
  const [basis, setBasis] = useState<"either" | "both">("either");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const rsCut = Number(rsMin) || 0;
  const momCut = Number(momTop) || 0;

  // the column headings stay below the app's own sticky header while the page scrolls
  const [headerH, setHeaderH] = useState(0);
  useLayoutEffect(() => {
    const header = document.querySelector("header");
    if (!header) return;
    const measure = () => setHeaderH(header.offsetHeight);
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(header);
    return () => watch.disconnect();
  }, []);

  const rsData = bundle.momentum_screeners.chartistRs;
  const momData = bundle.momentum_screeners.sharpeMomentum;

  const sectors = useMemo(() => {
    const tech = new Map<string, Record<string, any>>(((rsData?.rows ?? []) as any[]).map((r) => [String(r.symbol), r]));
    const mom = new Map<string, Record<string, any>>(((momData?.rows ?? []) as any[]).map((r) => [String(r.symbol), r]));
    const stocks: Stock[] = [];
    for (const symbol of new Set([...tech.keys(), ...mom.keys()])) {
      const t = tech.get(symbol);
      const m = mom.get(symbol);
      const rs = t?.rs_3m ?? null;
      const rank = m?.rank ?? null;
      const inRs = rs !== null && rs > rsCut;
      const inMom = rank !== null && rank <= momCut;
      if (basis === "both" ? !(inRs && inMom) : !(inRs || inMom)) continue;
      stocks.push({ symbol, sector: t?.sector || m?.industry || OTHER, rs, mom: rank, inRs, inMom, row: t ?? { price: m?.price, pct_from_ath: m?.from_ath } });
    }
    const by = new Map<string, Stock[]>();
    for (const s of stocks) by.set(s.sector, [...(by.get(s.sector) ?? []), s]);
    const list: Sector[] = [...by].map(([name, ss]) => ({
      name,
      stocks: ss.sort(byStrength),
      rsCount: ss.filter((s) => s.inRs).length,
      momCount: ss.filter((s) => s.inMom).length,
      bothCount: ss.filter((s) => s.inRs && s.inMom).length,
    }));
    // most stocks first, then most in both lists; the unclassified group is never a "top sector"
    return list.sort((a, b) => Number(a.name === OTHER) - Number(b.name === OTHER) || b.stocks.length - a.stocks.length || b.bothCount - a.bothCount || a.name.localeCompare(b.name));
  }, [rsData, momData, rsCut, momCut, basis]);

  if (!ready) return <ScreenerLoading label="Technical Summary" />;

  const total = sectors.reduce((n, s) => n + s.stocks.length, 0);
  const most = Math.max(1, ...sectors.filter((s) => s.name !== OTHER).map((s) => s.stocks.length));
  const jump = (name: string) => document.getElementById(`ts-${name.replace(/[^A-Za-z]+/g, "-")}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
  const num = "px-2 py-1.5 text-center tabular-nums";
  const box = "border border-slate-300 rounded px-2 py-1 text-sm w-16 bg-transparent";

  return (
    <div style={{ "--head": `${headerH}px` } as React.CSSProperties}>
      <p className="text-xs text-slate-500 mb-3">
        Sectors ranked by how many of their stocks have <b>RS 3M</b> above the cut-off (Technical page) or a <b>Momentum</b> rank inside the top N (Momentum page), with the
        best {PER_SECTOR} of each sector below: stocks in both lists first, then by RS 3M, then Momentum rank. Technical data as of {((rsData?.rows ?? []) as any[]).reduce((d: string, r: any) => (r.as_of > d ? r.as_of : d), "") || "—"},
        Momentum as of {momData?.as_of?.slice(0, 10) ?? "—"}.
      </p>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 mb-4 text-sm">
        <label className="flex items-center gap-1.5">
          RS 3M above <input type="number" min={0} max={99} value={rsMin} onChange={(e) => setRsMin(e.target.value)} className={box} />
        </label>
        <label className="flex items-center gap-1.5">
          Momentum top <input type="number" min={1} max={150} value={momTop} onChange={(e) => setMomTop(e.target.value)} className={box} />
        </label>
        <div className="flex gap-1">
          {([["either", "In either list"], ["both", "In both lists"]] as const).map(([k, label]) => (
            <button key={k} onClick={() => setBasis(k)} aria-pressed={basis === k} className={`text-xs px-2.5 py-1.5 rounded border ${basis === k ? "border-indigo-500 text-indigo-600 font-medium" : "border-slate-300 hover:border-slate-400"}`}>
              {label}
            </button>
          ))}
        </div>
        <span className="text-xs text-slate-500">
          {total} stocks in {sectors.filter((s) => s.name !== OTHER).length} sectors
        </span>
      </div>

      {total === 0 ? (
        <div className="text-slate-500 text-sm py-10 text-center border border-slate-200 rounded">No stock passes these cut-offs.</div>
      ) : (
        <>
          <div className="overflow-x-auto lg:overflow-visible border border-slate-200 rounded mb-6 max-w-[900px]">
            <table className="w-full table-fixed text-xs min-w-[640px]">
              {/* sized to what is in them, so a short sector name is not followed by a wide blank before its numbers */}
              <colgroup>
                <col style={{ width: "4%" }} />
                <col style={{ width: "26%" }} />
                <col style={{ width: "10%" }} />
                <col style={{ width: "30%" }} />
                {[0, 1, 2].map((i) => (
                  <col key={i} style={{ width: "10%" }} />
                ))}
              </colgroup>
              <thead className="text-slate-500 lg:[&_th]:sticky lg:[&_th]:z-10 lg:[&_th]:top-[var(--head)] lg:[&_th]:shadow-[0_1px_0_0_rgba(100,116,139,0.35)]">
                <tr>
                  <th className="bg-slate-50 px-2 py-1.5 text-left">#</th>
                  <th className="bg-slate-50 px-2 py-1.5 text-left">Sector</th>
                  <th className={`${num} bg-slate-50`}>Stocks</th>
                  <th className="bg-slate-50 px-2 py-1.5"></th>
                  <th className={`${num} bg-slate-50`}>RS &gt; {rsCut}</th>
                  <th className={`${num} bg-slate-50`}>Mom top {momCut}</th>
                  <th className={`${num} bg-slate-50`}>Both</th>
                </tr>
              </thead>
              <tbody>
                {sectors.map((s, i) => {
                  const top = i < 3 && s.name !== OTHER;
                  return (
                    <tr key={s.name} onClick={() => jump(s.name)} className={`border-t border-slate-100 cursor-pointer hover:bg-slate-50 ${top ? "font-semibold" : ""}`}>
                      <td className="px-2 py-1.5 text-slate-400">{s.name === OTHER ? "" : i + 1}</td>
                      <td className="px-2 py-1.5">{s.name}</td>
                      <td className={num}>{s.stocks.length}</td>
                      <td className="px-2 py-1.5">
                        <div className={`h-2 rounded ${top ? "bg-indigo-500" : "bg-indigo-200"}`} style={{ width: `${Math.min(100, (s.stocks.length / most) * 100)}%` }} />
                      </td>
                      <td className={num}>{s.rsCount}</td>
                      <td className={num}>{s.momCount}</td>
                      <td className={num}>{s.bothCount}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <h2 className="text-base font-semibold mb-2">Top {PER_SECTOR} in each sector</h2>
          <div className="overflow-x-auto lg:overflow-visible border border-slate-200 rounded">
            <table className="w-full table-fixed text-xs min-w-[960px]">
              <colgroup>
                <col style={{ width: `${200 / 13}%` }} />
                {Array.from({ length: 11 }, (_, i) => (
                  <col key={i} style={{ width: `${100 / 13}%` }} />
                ))}
              </colgroup>
              <thead className="text-slate-500 lg:[&_th]:sticky lg:[&_th]:z-10 lg:[&_th]:top-[var(--head)] lg:[&_th]:shadow-[0_1px_0_0_rgba(100,116,139,0.35)]">
                <tr>
                  <th className="bg-slate-50 px-2 py-1.5 text-left">Symbol</th>
                  <th className={`${num} bg-slate-50`}>RS 3M</th>
                  <th className={`${num} bg-slate-50`}>Mom #</th>
                  <th className={`${num} bg-slate-50`}>Price</th>
                  <th className={`${num} bg-slate-50`}>1D %</th>
                  <th className={`${num} bg-slate-50`}>1W %</th>
                  <th className={`${num} bg-slate-50`}>1M %</th>
                  <th className={`${num} bg-slate-50`}>3M %</th>
                  <th className={`${num} bg-slate-50`}>vs ATH %</th>
                  <th className={`${num} bg-slate-50`}>vs 52WH %</th>
                  <th className={`${num} bg-slate-50`}>Mcap ₹ Cr</th>
                  <th className={`${num} bg-slate-50`}>Status</th>
                </tr>
              </thead>
              {sectors.map((s) => {
                const shown = expanded[s.name] ? s.stocks : s.stocks.slice(0, PER_SECTOR);
                return (
                  <tbody key={s.name} id={`ts-${s.name.replace(/[^A-Za-z]+/g, "-")}`}>
                    <tr className="border-t border-slate-200 bg-slate-50">
                      <td colSpan={12} className="px-2 py-1.5">
                        <span className="font-semibold text-sm">{s.name}</span>
                        <span className="text-slate-500 ml-2">
                          {s.stocks.length} stock{s.stocks.length > 1 ? "s" : ""}
                        </span>
                        {s.stocks.length > PER_SECTOR && (
                          <button onClick={() => setExpanded((e) => ({ ...e, [s.name]: !e[s.name] }))} className="ml-3 text-indigo-600 hover:underline">
                            {expanded[s.name] ? `Show top ${PER_SECTOR}` : `Show all ${s.stocks.length}`}
                          </button>
                        )}
                      </td>
                    </tr>
                    {shown.map((x) => {
                      const r = x.row;
                      const starred = watchlist.set.has(x.symbol) || watchlist.held.has(x.symbol);
                      return (
                        <tr key={x.symbol} className="border-t border-slate-100 hover:bg-slate-50">
                          <td className="px-2 py-1.5 whitespace-nowrap">
                            <button
                              onClick={() => watchlist.toggle(x.symbol)}
                              title={watchlist.set.has(x.symbol) ? `Remove ${x.symbol} from the watchlist` : `Add ${x.symbol} to the watchlist`}
                              className={`mr-1 ${watchlist.held.has(x.symbol) ? "text-yellow-400" : watchlist.set.has(x.symbol) ? "text-emerald-500" : "text-slate-300 hover:text-amber-400"}`}
                            >
                              {starred ? "★" : "☆"}
                            </button>
                            <button onClick={() => navigate(`/company/${x.symbol}`)} className="font-semibold text-indigo-600 hover:underline">
                              {x.symbol}
                            </button>
                            <ChartLink symbol={x.symbol} />
                          </td>
                          <td className={`${num} ${x.inRs ? "font-semibold text-emerald-600" : ""}`}>{x.rs ?? "—"}</td>
                          <td className={`${num} ${x.inMom ? "font-semibold text-emerald-600" : ""}`}>{x.mom ?? "—"}</td>
                          <td className={num}>
                            {r.price == null ? (
                              "—"
                            ) : (
                              <a href={`https://www.tradingview.com/chart/?symbol=NSE:${encodeURIComponent(x.symbol.replace(/[&-]/g, "_"))}&interval=W`} target="_blank" rel="noopener noreferrer" className="hover:underline" title={`Open ${x.symbol} on TradingView`}>
                                ₹{fmtNum(r.price, 1)}
                              </a>
                            )}
                          </td>
                          <td className={num}>{pct(r.change_pct)}</td>
                          <td className={num}>{pct(r.w_pct_1w)}</td>
                          <td className={num}>{pct(r.w_pct_1m)}</td>
                          <td className={num}>{pct(r.pct_3m)}</td>
                          <td className={num}>{pct(r.pct_from_ath)}</td>
                          <td className={num}>{pct(r.pct_from_52w_high)}</td>
                          <td className={num}>{r.market_cap_cr == null ? "—" : fmtNum(r.market_cap_cr, 0)}</td>
                          <td className={`${num} text-slate-500`}>{r.status ?? "—"}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                );
              })}
            </table>
          </div>
        </>
      )}
    </div>
  );
}
