import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useData, useScreeners } from "../App";
import { useWatchlist } from "../lib/useWatchlist";
import SymbolPicker from "../components/SymbolPicker";
import { chartCache, chartKey, loadChart } from "../lib/chartData";
import { api, ApiError, ChartResponse } from "../lib/api";
import { ChartHandle, prefetchDrawings } from "../components/ChartDrawings";
import { EyeIcon } from "../components/icons";
import IndicatorSettings from "../components/IndicatorSettings";
import { IndSettings, loadInd, ribbonLens, saveInd, serverInputs } from "../lib/indicator";
import ZonesMenu, { useZones, ZoneView } from "../components/ZonesMenu";
import CandlestickChart, { DEFAULT_LINE_VISIBILITY, LEVEL_COLORS, LineVisibility, visibleLevels } from "../components/CandlestickChart";
import { Signed, fmtNum } from "../components/ScreenerTable";
import { buildTechMom } from "../lib/techMom";
import { AnchorSpec, DEFAULT_ANCHORS, computeAvwap } from "../lib/avwap";

// 2026-09-27 ("give controls to modify the lines, as I did on trading
// view") — persisted the same way AllTechnicals' own column picker is
// (localStorage, loaded once at mount) so a toggle sticks across
// visits instead of resetting to the Pine script's own defaults every
// time.
let journalP: Promise<{ entries: any[]; sells?: any[] }> | null = null;
const journalOnce = () => (journalP ??= api.getJournal().catch((e) => { journalP = null; throw e; }));

const LINES_STORAGE_KEY = "portfolioChartsLines";
const LINE_TOGGLES: { key: keyof LineVisibility; label: string }[] = [
  { key: "logScale", label: "Log Scale (price axis)" },
  { key: "ema1", label: "EMA1 (12W)" },
  { key: "ema2", label: "EMA2 (21W)" },
  { key: "slowEma", label: "Slow EMA (33W)" },
  { key: "qbUpper", label: "QB Upper Band" },
  { key: "qbTrail", label: "QB Trail (34W)" },
  { key: "smLines", label: "SmartMoney Lines (EMA10/EMA20/Trend)" },
  { key: "smChannel", label: "SmartMoney Channel" },
  { key: "volume", label: "Volume" },
  { key: "rsi", label: "RSI pane" },
  { key: "rsiDiv", label: "RSI divergence markers" },
  { key: "liq", label: "Liquidity hunts" },
  { key: "rs", label: "Relative Strength panes (vs Nifty 500)" },
  { key: "avgBuy", label: "My average buy price" },
  { key: "tradeMarks", label: "My buys & sells (ledger)" },
  { key: "lvlAth", label: "ATH level" },
  { key: "lvl8", label: "Prior high 2M (8W)" },
  { key: "lvl13", label: "Prior high 3M (13W)" },
  { key: "lvl26", label: "Prior high 6M (26W)" },
  { key: "lvl39", label: "Prior high 9M (39W)" },
  { key: "lvl52", label: "Prior high 1Y (52W)" },
];

function loadLineVisibility(): LineVisibility {
  try {
    const raw = localStorage.getItem(LINES_STORAGE_KEY);
    if (raw) return { ...DEFAULT_LINE_VISIBILITY, ...JSON.parse(raw) };
  } catch {
    // localStorage unavailable/corrupt — fall through to default
  }
  return DEFAULT_LINE_VISIBILITY;
}

// 2026-09-27 ("lets have dedicated page for charts with all my
// holdings on the list, with just a up and down the stocks chart
// should load the company chart and default to our indicator and
// weekly timeframe, also make chart full screen") — replaces the
// plain single-stock /chart/:symbol page (folded in here, that route
// is gone) with a proper workspace: every holding in a side list,
// ArrowUp/ArrowDown to move through them, the chart itself using the
// page's full width instead of a narrow centered column. Weekly
// timeframe + this account's own 3 signal systems (quantBollinger/
// myLongTermInvestingStrategy/SmartMoney) is the ONLY mode this chart
// has — see CandlestickChart.tsx and api/momentum_screeners.py's
// chartData module comment — so "default to" is automatic, not a
// toggle.
// bars on screen for each range button, per timeframe (as the server counts them)
const CHART_RANGE_BARS = {
  d: { "6mo": 126, "1y": 252, "2y": 504, "5y": 1260 },
  w: { "6mo": 26, "1y": 52, "2y": 104, "5y": 260 },
  m: { "6mo": 6, "1y": 12, "2y": 24, "5y": 60 },
};
const RANGES: { key: "6mo" | "1y" | "2y" | "5y"; label: string }[] = [
  { key: "6mo", label: "6M" },
  { key: "1y", label: "1Y" },
  { key: "2y", label: "2Y" },
  { key: "5y", label: "5Y" },
];

export default function PortfolioCharts() {
  const { bundle } = useData();
  const watchlist = useWatchlist();
  const navigate = useNavigate();
  const { symbol = "" } = useParams();
  const { ready: holdingsReady } = useScreeners(["portfolioAllocation", "chartistRs", "sharpeMomentum"]);
  const [qs] = useSearchParams();

  // 2026-12-06 ("a charts page with all the list technicals/mom/techMom like we had earlier"): the sidebar can browse any of four lists, all read live from the
  // screeners' own data (no saved snapshot): My Portfolio, Technical (the NSE 750 of the Technical page, by RS 3M), Momentum (the Sharpe Momentum stocks, by
  // Mom #) and Tech + Mom (the same stocks by Mix #). One shape for all of them; `metric` is the first column (allocation %, RS 3M, Mom # or Mix #).
  interface Holding {
    symbol: string;
    metric: number | null;
    day_change_pct: number | null;
    pct_from_ath: number | null;
    pct_from_52w_high: number | null;
    avg_price?: number | null; // portfolio only: the buy average
    pnl_pct?: number | null; // portfolio only: gain/loss on that average
    rs?: number | null; // portfolio only: the Technical page's RS 3M (percentile among the NSE 750), when it has the stock
    name?: string; // company name, for the search box
    sector?: string; // sector / industry, for the filter
  }
  type Src = "portfolio" | "technical" | "momentum" | "techmom";
  const SOURCES: [Src, string, string][] = [["portfolio", "My Portfolio", "Alloc"], ["technical", "Technical", "RS 3M"], ["momentum", "Momentum", "Mom #"], ["techmom", "Tech + Mom", "Mix #"]];
  const RANKED: Src[] = ["momentum", "techmom"]; // the first column is a rank: 1 is best, so the first click sorts it ascending
  const SRC_KEY = "chartsListSource2";
  // the stock list beside the chart can be hidden for a wider chart; remembered on this browser
  const [listHidden, setListHidden] = useState(() => {
    try { return localStorage.getItem("chartsListHidden") === "1"; } catch { return false; }
  });
  function toggleList() {
    setListHidden(!listHidden);
    try { localStorage.setItem("chartsListHidden", listHidden ? "0" : "1"); } catch { /* best-effort */ }
  }
  const [source, setSourceState] = useState<Src>(() => {
    const q = qs.get("list");
    if (q && SOURCES.some(([k]) => k === q)) return q as Src;
    try { const v = localStorage.getItem(SRC_KEY); if (v && SOURCES.some(([k]) => k === v)) return v as Src; } catch { /* default */ }
    return "portfolio";
  });
  function setSource(sv: Src) {
    setSourceState(sv);
    try { localStorage.setItem(SRC_KEY, sv); } catch { /* best-effort */ }
  }
  const [techView, setTechView] = useState<"all" | "rs80" | "setups">("all");
  const go = (sym: string, list: Src = source, replace = false) => navigate(`/portfolio-charts/${encodeURIComponent(sym)}?list=${list}`, { replace });

  const pfAvg = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of bundle.momentum_screeners.portfolioAllocation?.rows ?? []) if (r.symbol && r.avg_price > 0) m.set(r.symbol, Number(r.avg_price));
    return m;
  }, [bundle.momentum_screeners.portfolioAllocation]);
  const avgPrice = pfAvg.get(symbol) ?? null;

  // your ledger: buys and sells from the Trade Journal for this stock, plus the average buy date of what you still hold (from the tradebooks, via Portfolio Allocation)
  const [journal, setJournal] = useState<{ entries: any[]; sells?: any[] } | null>(null);
  useEffect(() => {
    let live = true;
    journalOnce().then((j) => live && setJournal(j)).catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  const trades = useMemo(() => {
    const out: { date: string; side: "B" | "S" | "AVG"; qty?: number; price?: number }[] = [];
    for (const e of journal?.entries ?? []) if (e.symbol === symbol && e.date && e.qty > 0) out.push({ date: e.date, side: "B", qty: e.qty, price: e.price });
    for (const e of journal?.sells ?? []) if (e.symbol === symbol && e.date && e.qty > 0) out.push({ date: e.date, side: "S", qty: e.qty, price: e.price });
    const row = (bundle.momentum_screeners.portfolioAllocation?.rows ?? []).find((r: any) => r.symbol === symbol);
    if (row && row.hold_days > 0 && row.avg_price > 0) {
      const d = new Date(Date.now() - row.hold_days * 86400000).toISOString().slice(0, 10);
      out.push({ date: d, side: "AVG", price: Number(row.avg_price) });
    }
    return out;
  }, [journal, symbol, bundle.momentum_screeners.portfolioAllocation]);

  const pfHoldings = useMemo(() => {
    const rows = bundle.momentum_screeners.portfolioAllocation?.rows ?? [];
    const rsOf = new Map<string, number>(((bundle.momentum_screeners.chartistRs?.rows ?? []) as any[]).filter((t) => t.rs_3m != null).map((t) => [t.symbol as string, t.rs_3m as number]));
    const seen = new Set<string>();
    const out: Holding[] = [];
    for (const r of rows) {
      if (!r.symbol || seen.has(r.symbol)) continue;
      seen.add(r.symbol);
      out.push({ symbol: r.symbol, metric: r.pct_of_portfolio ?? 0, day_change_pct: r.day_change_pct ?? null, pct_from_ath: r.pct_from_ath ?? null, pct_from_52w_high: r.pct_from_52w_high ?? null, avg_price: r.avg_price ?? null, pnl_pct: r.pnl_pct ?? null, rs: rsOf.get(r.symbol) ?? null, name: r.name ?? "", sector: r.sector ?? "" });
    }
    out.sort((a, b) => (b.metric ?? 0) - (a.metric ?? 0));
    return out;
  }, [bundle.momentum_screeners.portfolioAllocation, bundle.momentum_screeners.chartistRs]);

  const owned = useMemo(() => new Set(pfHoldings.map((h) => h.symbol)), [pfHoldings]);
  const techMomRows = useMemo(() => buildTechMom(bundle.momentum_screeners.sharpeMomentum, bundle.momentum_screeners.chartistRs, owned), [bundle.momentum_screeners.sharpeMomentum, bundle.momentum_screeners.chartistRs, owned]);
  const lists = useMemo<Record<Src, Holding[]>>(() => {
    const h = (r: any, metric: number | null): Holding => ({ symbol: r.symbol, metric, day_change_pct: r.change_pct ?? null, pct_from_ath: r.pct_from_ath ?? r.from_ath ?? null, pct_from_52w_high: r.pct_from_52w_high ?? null, name: r.name ?? "", sector: r.sector ?? r.industry ?? "" });
    const techRows = ((bundle.momentum_screeners.chartistRs?.rows ?? []) as any[]).filter((r) => r.in750 !== false && r.rs_3m != null)
      .filter((r) => (techView === "rs80" ? r.rs_3m >= 80 : techView === "setups" ? ["Breakout", "Ready", "In base"].includes(r.status) : true))
      .sort((a, b) => b.rs_3m - a.rs_3m);
    return {
      portfolio: pfHoldings,
      technical: techRows.map((r) => h(r, r.rs_3m)),
      momentum: techMomRows.map((r) => h(r, r.mom_rank)),
      techmom: [...techMomRows].sort((a, b) => a.mix_rank - b.mix_rank).map((r) => h(r, r.mix_rank)),
    };
  }, [pfHoldings, techMomRows, techView, bundle.momentum_screeners.chartistRs]);
  const holdingsAll = lists[source];
  // the search dialog's tabs
  const symbolLists = useMemo(
    () => [
      { label: "My Portfolio", symbols: lists.portfolio.map((h) => h.symbol) },
      { label: "Watchlist", symbols: bundle.watchlist?.tickers ?? [] },
      { label: "Technical", symbols: lists.technical.map((h) => h.symbol) },
      { label: "Momentum", symbols: lists.momentum.map((h) => h.symbol) },
    ],
    [lists, bundle.watchlist],
  );
  // every stock the app knows by name, for the top bar's symbol box: the whole Technical scan, Momentum, your holdings and watchlist
  const symbolOptions = useMemo(() => {
    const m = new Map<string, string>();
    const add = (sym: string, name?: string) => sym && (!m.get(sym) || (name && m.get(sym) === "")) && m.set(sym, name ?? "");
    for (const r of (bundle.momentum_screeners.chartistRs?.rows ?? []) as any[]) add(r.symbol, r.name);
    for (const l of Object.values(lists)) for (const h of l) add(h.symbol, h.name);
    for (const t of bundle.watchlist?.tickers ?? []) add(t);
    return [...m].map(([symbol, name]) => ({ symbol, name }));
  }, [lists, bundle.momentum_screeners.chartistRs, bundle.watchlist]);
  // find a stock out of hundreds: free text on symbol / company name, and a sector filter built from the sectors present in this list
  const [query, setQuery] = useState("");
  const [sectorSel, setSectorSel] = useState("");
  const sectorOptions = useMemo(() => [...new Set(holdingsAll.map((h) => h.sector).filter((x): x is string => !!x))].sort((a, b) => a.localeCompare(b)), [holdingsAll]);
  const sectorActive = sectorSel && sectorOptions.includes(sectorSel) ? sectorSel : "";
  const qNeedle = query.trim().toLowerCase();
  const holdings = useMemo(
    () => holdingsAll.filter((h) => (!sectorActive || h.sector === sectorActive) && (!qNeedle || h.symbol.toLowerCase().includes(qNeedle) || (h.name ?? "").toLowerCase().includes(qNeedle))),
    [holdingsAll, sectorActive, qNeedle],
  );
  const ranked = RANKED.includes(source);
  const metricLabel = SOURCES.find(([k]) => k === source)![2];

  // 2026-09-28 ("add sort option on columns") — click a header to sort
  // by it, click again to flip direction; nulls always sort last
  // regardless of direction (same convention GenericTable's own
  // compareVals uses elsewhere in this app). Arrow-key browsing
  // follows whatever order is currently ON SCREEN, not always the
  // underlying allocation-weight order — see sortedHoldings below,
  // used for both the list and the up/down navigation.
  type SortKey = "symbol" | "metric" | "day_change_pct" | "pct_from_ath" | "pct_from_52w_high" | "avg_price" | "pnl_pct" | "rs";
  const [sortKey, setSortKey] = useState<SortKey | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");

  // switching list resets to that list's own natural order
  useEffect(() => {
    setSortKey(null);
  }, [source, techView]);

  function clickSort(key: SortKey) {
    if (key === sortKey) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir(key === "symbol" || (key === "metric" && ranked) ? "asc" : "desc");
    }
  }

  const sortedHoldings = useMemo(() => {
    const copy = [...holdings];
    if (!sortKey) return copy; // portfolio: allocation order (pre-sorted); technicals: the table's own order
    copy.sort((a, b) => {
      let cmp: number;
      if (sortKey === "symbol") {
        cmp = a.symbol.localeCompare(b.symbol);
      } else {
        const av = a[sortKey];
        const bv = b[sortKey];
        if (av == null && bv == null) cmp = 0;
        else if (av == null) cmp = 1; // nulls last regardless of direction
        else if (bv == null) cmp = -1;
        else cmp = av - bv;
      }
      return sortDir === "desc" ? -cmp : cmp;
    });
    return copy;
  }, [holdings, sortKey, sortDir]);

  const currentIndex = sortedHoldings.findIndex((h) => h.symbol === symbol);

  // No symbol in the URL yet (first visit to /portfolio-charts): land on the top of the current list. Any symbol in the url is charted even if it is not in
  // the sidebar list (a link from elsewhere, or a stock typed in). `replace: true` so this doesn't spam browser history.
  useEffect(() => {
    if (sortedHoldings.length === 0 || currentIndex !== -1 || !holdingsReady) return;
    if (!symbol) go(sortedHoldings[0].symbol, source, true);
  }, [holdingsReady, sortedHoldings, currentIndex, symbol, source]); // eslint-disable-line react-hooks/exhaustive-deps

  // ArrowUp/ArrowDown move to the previous/next holding IN THE CURRENT
  // ON-SCREEN ORDER (sortedHoldings, not the raw allocation order) —
  // clamped, not wrapping, at the list's ends. Ignored while typing in
  // an input (the range buttons and sidebar are plain buttons/links,
  // not inputs, but this guard is a cheap, standard precaution).
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      if (sortedHoldings.length === 0) return;
      if (currentIndex === -1) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          go(sortedHoldings[0].symbol); // the chart's stock is filtered out: ↓ jumps to the first match
        }
        return;
      }
      if (e.key === "ArrowUp" && currentIndex > 0) {
        e.preventDefault();
        go(sortedHoldings[currentIndex - 1].symbol);
      } else if (e.key === "ArrowDown" && currentIndex < sortedHoldings.length - 1) {
        e.preventDefault();
        go(sortedHoldings[currentIndex + 1].symbol);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [sortedHoldings, currentIndex, source]); // eslint-disable-line react-hooks/exhaustive-deps

  // the range buttons set how much is on screen (1Y on opening); five years are always loaded, so scrolling left shows the older bars
  const [range, setRange] = useState<"6mo" | "1y" | "2y" | "5y">("1y");
  // D / W / M. Signals (RSI>66, QB, SM markers) are weekly-only, as in the Pine
  // script; D and M show candles, volume, the EMA/band lines and the levels.
  const [tf, setTf] = useState<"d" | "w" | "m">("w");
  const sfx = tf === "d" ? "D" : tf === "m" ? "M" : "W";
  function pickTf(next: "d" | "w" | "m") {
    setTf(next);
    setRange(next === "m" ? "5y" : "1y"); // one year of monthly bars is only 12 candles
  }
  const [view, setView] = useState<ZoneView | null>(null); // set while the chart is scrolled back from the latest candle
  const zoneTool = useZones(symbol, tf, view);
  const [data, setData] = useState<ChartResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [lineVisibility, setLineVisibility] = useState<LineVisibility>(() => loadLineVisibility());
  const [linesOpen, setLinesOpen] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [ind, setInd] = useState<IndSettings>(() => loadInd());
  const [indOpen, setIndOpen] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  const chartHandle = useRef<ChartHandle | null>(null);
  function snapshot() {
    const c = chartHandle.current?.chart.takeScreenshot();
    if (!c) return;
    c.toBlob((blob) => {
      if (!blob) return;
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `${symbol}-${tf.toUpperCase()}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    });
  }
  function fullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else cardRef.current?.requestFullscreen?.();
  }
  const sInputs = serverInputs(ind.inputs);
  const inputsSig = sInputs ? JSON.stringify(sInputs) : "";
  function applyInd(next: IndSettings, nextLines: LineVisibility) {
    setInd(next);
    saveInd(next);
    setLineVisibility(nextLines);
  }
  const rib = ribbonLens(ind.inputs, tf);

  // Anchored VWAPs (optional — all three slots are OFF until switched on, and
  // are remembered per stock because an anchor date only means something for
  // that stock's own top/bottom/event)
  const anchorKey = `chartAnchors:${symbol}`;
  const [anchors, setAnchors] = useState<AnchorSpec[]>(DEFAULT_ANCHORS);
  const [pickIdx, setPickIdx] = useState<number | null>(null);
  useEffect(() => {
    try {
      const raw = localStorage.getItem(anchorKey);
      setAnchors(raw ? DEFAULT_ANCHORS.map((d, i) => ({ ...d, ...(JSON.parse(raw)[i] ?? {}) })) : DEFAULT_ANCHORS);
    } catch {
      setAnchors(DEFAULT_ANCHORS);
    }
    setPickIdx(null);
  }, [anchorKey]);
  function updateAnchor(i: number, patch: Partial<AnchorSpec>) {
    setAnchors((prev) => {
      const next = prev.map((a, j) => (j === i ? { ...a, ...patch } : a));
      try {
        localStorage.setItem(anchorKey, JSON.stringify(next));
      } catch {
        // best-effort
      }
      return next;
    });
  }
  useEffect(() => {
    if (pickIdx == null) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setPickIdx(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pickIdx]);

  useEffect(() => {
    try {
      localStorage.setItem(LINES_STORAGE_KEY, JSON.stringify(lineVisibility));
    } catch {
      // best-effort persistence only
    }
  }, [lineVisibility]);

  function toggleLine(key: keyof LineVisibility) {
    setLineVisibility((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  useEffect(() => {
    if (!symbol) return;
    let cancelled = false;
    setError("");
    prefetchDrawings(symbol); // fetched alongside the chart, not after it
    // a stock seen in the last few minutes (or prefetched as a neighbour in the list) opens at once
    const hit = chartCache.get(chartKey(symbol, "5y", tf, inputsSig));
    if (hit) {
      setData(hit.res);
      setLoading(false);
      if (Date.now() - hit.at < 5 * 60_000) return;
    } else setLoading(true);
    loadChart(symbol, "5y", tf, sInputs)
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch((e) => {
        if (!cancelled && !hit) setError(e instanceof ApiError ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [symbol, tf, inputsSig]);

  // once this chart is up, warm the next and previous stocks in the list so ↑/↓ browsing is instant
  useEffect(() => {
    if (loading || currentIndex < 0) return;
    const near = [1, -1, 2, -2].map((d) => sortedHoldings[currentIndex + d]?.symbol).filter(Boolean) as string[];
    const t = window.setTimeout(() => near.forEach((sy) => chartCache.has(chartKey(sy, "5y", tf, inputsSig)) || loadChart(sy, "5y", tf, sInputs).catch(() => {})), 400);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, symbol, tf, currentIndex, inputsSig]);

  const bars = data?.bars ?? [];
  const last = bars[bars.length - 1];
  const prev = bars[bars.length - 2];
  const weekChangePct = last && prev ? ((last.close - prev.close) / prev.close) * 100 : null;

  // a stock in the address opens without waiting for the lists; only the bare /portfolio-charts page needs them to pick one
  if (!holdingsReady && !symbol) return <div className="text-sm text-slate-400 text-center py-16">Loading the lists…</div>;

  // fills the window under the header: the shell's 24px bottom padding is pulled back (-mb-5) so nothing is left empty below the chart
  return (
    <div className="flex gap-4 -mb-5" style={{ height: "calc(100vh - 84px)" }}>
      {indOpen && <IndicatorSettings ind={ind} lines={lineVisibility} onApply={applyInd} onClose={() => setIndOpen(false)} />}
      <div className={`w-80 shrink-0 overflow-y-auto border border-slate-200 rounded-lg ${listHidden ? "hidden" : ""}`}>
        <div className="sticky top-0 bg-slate-50 text-[10px] text-slate-400 border-b border-slate-200">
          <div className="grid grid-cols-4 gap-1 px-2 pt-2 pb-1">
            {SOURCES.map(([k, label]) => (
              <button
                key={k}
                onClick={() => {
                  setSource(k);
                  const first = lists[k][0];
                  if (first) go(first.symbol, k);
                }}
                className={`text-[11px] py-1 rounded border leading-tight ${k === source ? "bg-indigo-600 text-white border-indigo-600" : "border-slate-300 text-slate-600 hover:border-slate-400"}`}
              >
                {label}
              </button>
            ))}
          </div>
          {source === "technical" && (
            <div className="flex gap-1 px-2 pb-1">
              {([["all", "All 750"], ["rs80", "RS 3M 80+"], ["setups", "Setups"]] as const).map(([k, l]) => (
                <button key={k} onClick={() => setTechView(k)} className={`px-2 py-0.5 rounded-full border text-[10px] ${techView === k ? "bg-indigo-100 text-indigo-700 border-indigo-300" : "border-slate-300 text-slate-500"}`}>{l}</button>
              ))}
            </div>
          )}
          <div className="flex gap-1 px-2 pb-1">
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && sortedHoldings[0]) go(sortedHoldings[0].symbol);
                if (e.key === "Escape") setQuery("");
              }}
              placeholder="🔍 Search symbol or name"
              className="min-w-0 flex-1 border border-slate-300 rounded px-2 py-1 text-[11px] bg-transparent text-slate-700 placeholder:text-slate-400"
            />
            <select
              value={sectorActive}
              onChange={(e) => setSectorSel(e.target.value)}
              className="w-[40%] border border-slate-300 rounded px-1 py-1 text-[11px] bg-transparent text-slate-600"
              title="Filter by sector / industry"
            >
              <option value="">All sectors</option>
              {sectorOptions.map((x) => (
                <option key={x} value={x}>
                  {x}
                </option>
              ))}
            </select>
          </div>
          <div className="px-2 py-1">
            {holdings.length}{holdings.length !== holdingsAll.length ? ` of ${holdingsAll.length}` : ""} {source === "portfolio" ? "holdings" : "stocks"} · {source === "technical" ? "Technical page, by RS 3M" : source === "momentum" ? "Sharpe Momentum, by Mom #" : source === "techmom" ? "Tech + Mom, by Mix #" : "by allocation"} · ↑↓ to browse
          </div>
          <div className={`grid ${source === "portfolio" ? "grid-cols-[1fr_36px_36px_24px_32px_44px]" : "grid-cols-[1fr_38px_38px_38px_42px]"} gap-1 px-2 pb-1 font-medium`}>
            {(
              [
                ["symbol", "Symbol"],
                ["metric", metricLabel],
                ["day_change_pct", "Day%"],
                ...(source === "portfolio"
                  ? [["rs", "RS"], ["pnl_pct", "P&L%"], ["avg_price", "Avg ₹"]]
                  : [["pct_from_ath", "ATH%"], ["pct_from_52w_high", "52WH%"]]),
              ] as [SortKey, string][]
            ).map(([key, label]) => (
              <button key={key} onClick={() => clickSort(key)} className={`text-right first:text-left hover:text-slate-700 ${sortKey === key ? "text-slate-700 font-semibold" : ""}`}>
                {label} {sortKey === key ? (sortDir === "desc" ? "▼" : "▲") : ""}
              </button>
            ))}
          </div>
        </div>
        {holdings.length === 0 && (
          <div className="p-3 text-xs text-slate-500">
            {holdingsAll.length > 0 ? "No stock in this list matches — clear the search or sector filter, or try another tab." : source === "portfolio" ? "No portfolio holdings yet — run the PortfolioAllocation skill first." : "Nothing in this list yet — run its screener first (Momentum or Technical page)."}
          </div>
        )}
        {sortedHoldings.map((h) => (
          <button
            key={h.symbol}
            onClick={() => go(h.symbol)}
            className={`w-full grid ${source === "portfolio" ? "grid-cols-[1fr_36px_36px_24px_32px_44px]" : "grid-cols-[1fr_38px_38px_38px_42px]"} gap-1 items-center px-2 py-1.5 text-xs text-left border-b border-slate-100 ${
              h.symbol === symbol ? "bg-indigo-50 text-indigo-700 font-semibold" : "text-slate-600 hover:bg-slate-50"
            }`}
          >
            <span className="truncate">
              <span
                role="button"
                tabIndex={-1}
                onClick={(e) => {
                  e.stopPropagation();
                  watchlist.toggle(h.symbol);
                }}
                title={watchlist.set.has(h.symbol) ? `Remove ${h.symbol} from the watchlist` : `Add ${h.symbol} to the watchlist`}
                className={`mr-1 cursor-pointer ${watchlist.held.has(h.symbol) ? "text-yellow-400" : watchlist.set.has(h.symbol) ? "text-emerald-500" : "text-slate-300 hover:text-amber-400"}`}
              >
                {watchlist.set.has(h.symbol) || watchlist.held.has(h.symbol) ? "★" : "☆"}
              </span>
              {h.symbol}
            </span>
            <span className="tabular-nums text-slate-400 text-right shrink-0">{source === "portfolio" ? <>{fmtNum(h.metric, 1)}%</> : fmtNum(h.metric, 0)}</span>
            <span className="text-right">
              <Signed v={h.day_change_pct} digits={1} />
            </span>
            {source === "portfolio" ? (
              <>
                <span className={`tabular-nums text-right ${h.rs == null ? "text-slate-300" : h.rs >= 80 ? "text-emerald-600" : h.rs < 50 ? "text-red-500" : "text-slate-500"}`} title="RS 3M from the Technical page (percentile among the NSE 750)">{h.rs == null ? "—" : h.rs}</span>
                <span className="text-right">
                  <Signed v={h.pnl_pct ?? null} digits={0} />
                </span>
                <span className="tabular-nums text-slate-500 text-right">{h.avg_price == null ? "—" : fmtNum(h.avg_price, 0)}</span>
              </>
            ) : (
              <>
                <span className="text-right">
                  <Signed v={h.pct_from_ath} digits={0} />
                </span>
                <span className="text-right">
                  <Signed v={h.pct_from_52w_high} digits={0} />
                </span>
              </>
            )}
          </button>
        ))}
      </div>

      <div className="flex-1 min-w-0 flex flex-col">
        {/* a TradingView-style dark card: top bar, left drawing banner, chart, bottom range strip */}
        <div ref={cardRef} className="flex-1 min-h-0 flex flex-col rounded-lg border border-[#2a2e39] overflow-hidden" style={{ background: "#131722" }}>
          <div className="shrink-0 flex items-center gap-1 px-2 h-11 border-b border-[#2a2e39] text-[13px] text-[#d1d4dc] relative z-30">
            <button
              onClick={toggleList}
              aria-pressed={!listHidden}
              aria-label={listHidden ? "Show the stock list" : "Hide the stock list"}
              title={listHidden ? "Show the stock list" : "Hide the stock list (↑↓ still browse it)"}
              className={`h-8 w-8 shrink-0 rounded hover:bg-[#2a2e39] flex items-center justify-center ${listHidden ? "text-[#787b86]" : "text-[#5b8def]"}`}
            >
              <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
                <path d="M3 4h14v12H3zM8 4v12" />
              </svg>
            </button>
            <SymbolPicker symbol={symbol} options={symbolOptions} lists={symbolLists} search={(q) => api.searchSymbols(q).then((r) => r.results)} onPick={(s) => go(s)} typeToOpen={!indOpen && pickIdx == null} />
            {last && (
              <>
                <span className="tabular-nums">{fmtNum(last.close, 2)}</span>
                <span className={"tabular-nums text-xs " + ((weekChangePct ?? 0) >= 0 ? "text-[#389d8b]" : "text-[#d9894a]")}>
                  {weekChangePct == null ? "" : `${weekChangePct >= 0 ? "+" : ""}${weekChangePct.toFixed(2)}%`}
                </span>
              </>
            )}
            <div className="w-px h-5 bg-[#2a2e39] mx-1.5" />
            {(
              [
                ["d", "D"],
                ["w", "W"],
                ["m", "M"],
              ] as ["d" | "w" | "m", string][]
            ).map(([k, label]) => (
              <button
                key={k}
                onClick={() => pickTf(k)}
                className={"w-8 h-8 rounded text-[13px] " + (tf === k ? "bg-[#2a2e39] text-[#5b8def] font-semibold" : "text-[#d1d4dc] hover:bg-[#2a2e39]")}
                title={k === "d" ? "Daily bars" : k === "w" ? "Weekly bars (signals shown)" : "Monthly bars"}
              >
                {label}
              </button>
            ))}
            <div className="w-px h-5 bg-[#2a2e39] mx-1.5" />
            <div className="flex items-center rounded hover:bg-[#2a2e39]/50" title="Your Pine indicator: EMAs + Buy + Sell + SmartMoney">
              <button onClick={() => setIndOpen(true)} className="h-8 px-2.5 rounded-l hover:bg-[#2a2e39] flex items-center gap-1.5" title="Open the indicator's Inputs / Style / Visibility settings">
                <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5">
                  <path d="M3 17V9M8 17V4M13 17v-6M18 17V7" />
                </svg>
                Indicators
              </button>
              <button
                onClick={() => {
                  const next = { ...ind, hidden: !ind.hidden };
                  setInd(next);
                  saveInd(next);
                }}
                className="h-8 w-8 rounded-r hover:bg-[#2a2e39] flex items-center justify-center"
                title={ind.hidden ? "Show EMAs+Buy+Sell+SmartMoney" : "Hide EMAs+Buy+Sell+SmartMoney (candles and volume stay)"}
              >
                <EyeIcon off={ind.hidden} size={16} />
              </button>
            </div>
            <ZonesMenu z={zoneTool} />
            <button
              onClick={() => toggleLine("rsi")}
              aria-pressed={lineVisibility.rsi !== false}
              className={`h-8 px-2.5 rounded hover:bg-[#2a2e39] text-[13px] shrink-0 ${lineVisibility.rsi !== false ? "text-[#5b8def]" : "text-[#787b86]"}`}
              title={lineVisibility.rsi !== false ? "Hide the RSI pane" : "Show the RSI pane"}
            >
              RSI
            </button>
            <button
              onClick={() => toggleLine("rsiDiv")}
              aria-pressed={lineVisibility.rsiDiv !== false}
              className={`h-8 px-2.5 rounded hover:bg-[#2a2e39] text-[13px] shrink-0 ${lineVisibility.rsiDiv !== false ? "text-[#5b8def]" : "text-[#787b86]"}`}
              title={lineVisibility.rsiDiv !== false ? "Hide the RSI divergence markers" : "Show RSI divergences (price makes a new swing high/low, RSI does not)"}
            >
              Div
            </button>
            <button
              onClick={() => toggleLine("liq")}
              aria-pressed={lineVisibility.liq !== false}
              className={`h-8 px-2.5 rounded hover:bg-[#2a2e39] text-[13px] shrink-0 ${lineVisibility.liq !== false ? "text-[#5b8def]" : "text-[#787b86]"}`}
              title={lineVisibility.liq !== false ? "Hide the liquidity hunts" : "Show liquidity hunts (a level price rejected twice is broken, an RSI divergence forms beyond it, then the swing between its two points breaks)"}
            >
              Liq
            </button>
            <button
              onClick={() => toggleLine("rs")}
              aria-pressed={lineVisibility.rs !== false}
              className={`h-8 px-2.5 rounded hover:bg-[#2a2e39] text-[13px] shrink-0 ${lineVisibility.rs !== false ? "text-[#5b8def]" : "text-[#787b86]"}`}
              title={lineVisibility.rs !== false ? "Hide the relative strength lines (vs Nifty 500)" : "Show the relative strength lines (vs Nifty 500)"}
            >
              RS
            </button>
            <div className="w-px h-5 bg-[#2a2e39] mx-1.5" />
            <div id="chart-draw-slot" className="flex items-center gap-0.5 min-w-0 overflow-x-auto" style={{ scrollbarWidth: "none" }} />
            {symbol && (
              <>
                <div className="w-px h-5 bg-[#2a2e39] mx-1.5" />
                <button
                  onClick={() => watchlist.toggle(symbol)}
                  className={`h-8 px-2.5 rounded hover:bg-[#2a2e39] flex items-center gap-1.5 text-[13px] shrink-0 ${watchlist.set.has(symbol) ? "text-emerald-400" : "text-[#d1d4dc]"}`}
                  title={watchlist.set.has(symbol) ? `${symbol} is on your watchlist — click to remove` : `Add ${symbol} to your watchlist`}
                >
                  <span className="text-[16px] leading-none">{watchlist.set.has(symbol) ? "★" : "☆"}</span>
                  <span>{watchlist.set.has(symbol) ? "Watching" : "Watchlist"}</span>
                </button>
                <a
                  // TradingView writes & and - as _ (M_M, BAJAJ_AUTO); a BSE-only stock drops its group suffix
                  href={`https://www.tradingview.com/chart/?symbol=${data?.exchange === "BSE" ? "BSE" : "NSE"}%3A${encodeURIComponent((data?.exchange === "BSE" ? symbol.replace(/-[A-Z0-9]{1,2}$/, "") : symbol).replace(/[&-]/g, "_"))}&interval=${tf.toUpperCase()}`}
                  target="_blank"
                  rel="noreferrer"
                  className="h-8 px-2.5 rounded hover:bg-[#2a2e39] flex items-center text-[13px] text-[#d1d4dc] shrink-0"
                  title={`Open ${symbol} on TradingView`}
                >
                  TradingView ↗
                </a>
              </>
            )}
            <div className="ml-auto flex items-center gap-0.5 shrink-0">
            <div className="relative">
              <button
                onClick={() => setLinesOpen((v) => !v)}
                className="h-8 px-2.5 rounded text-[13px] text-[#d1d4dc] hover:bg-[#2a2e39] flex items-center gap-1.5"
              >
                <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5"><circle cx="10" cy="10" r="2.6" /><path d="M10 2.5v2.2M10 15.3v2.2M2.5 10h2.2M15.3 10h2.2M4.7 4.7l1.6 1.6M13.7 13.7l1.6 1.6M4.7 15.3l1.6-1.6M13.7 6.3l1.6-1.6" /></svg>
                Settings
              </button>
              {linesOpen && (
                <div className="absolute right-0 top-full mt-1 z-40 w-72 p-2 border border-[#2a2e39] rounded-lg bg-[#1c2030] text-[#d1d4dc] shadow-lg">
                  {LINE_TOGGLES.map((t) => (
                    <label key={t.key} className="flex items-center gap-2 text-xs py-1 px-1 cursor-pointer hover:bg-[#2a2e39] rounded">
                      <input type="checkbox" checked={lineVisibility[t.key]} onChange={() => toggleLine(t.key)} />
                      {t.label}
                    </label>
                  ))}
                  <div className="mt-2 pt-2 border-t border-[#2a2e39]">
                    <div className="text-[11px] font-semibold text-[#8a8f99] px-1 mb-1" title="Average price paid by everyone who bought since the anchor day, with standard-deviation bands. Off until you switch one on.">
                      Anchored VWAP (optional)
                    </div>
                    {anchors.map((a, i) => (
                      <div key={i} className="flex items-center gap-1 px-1 py-1 text-xs">
                        <input type="checkbox" checked={a.enabled} onChange={(e) => updateAnchor(i, { enabled: e.target.checked })} disabled={!a.date} title={a.date ? "Show this anchored VWAP" : "Pick a date first"} />
                        <span className="inline-block w-2 h-2 rounded-full shrink-0" style={{ background: a.color }} />
                        <input
                          type="date"
                          value={a.date}
                          onChange={(e) => updateAnchor(i, { date: e.target.value, enabled: !!e.target.value })}
                          className="border border-[#363a45] bg-[#131722] rounded px-1 py-0.5 text-[11px] w-28"
                        />
                        <button
                          onClick={() => {
                            setPickIdx(i);
                            setLinesOpen(false);
                          }}
                          className="px-1.5 py-0.5 rounded border border-[#363a45] hover:bg-[#2a2e39]"
                          title="Click a bar on the chart to anchor here"
                        >
                          📍
                        </button>
                        <select value={a.bands} onChange={(e) => updateAnchor(i, { bands: parseInt(e.target.value, 10) })} className="border border-[#363a45] bg-[#131722] rounded px-0.5 py-0.5 text-[11px]" title="Standard-deviation bands each side">
                          {[0, 1, 2, 3].map((n) => (
                            <option key={n} value={n}>
                              ±{n}σ
                            </option>
                          ))}
                        </select>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
              <button onClick={snapshot} className="h-8 w-8 rounded hover:bg-[#2a2e39] flex items-center justify-center" title="Save the chart as an image (candles and indicator; drawings are not included)">
                <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
                  <path d="M3 6h3l1.5-2h5L14 6h3v10H3zM10 13.5a2.6 2.6 0 100-5.2 2.6 2.6 0 000 5.2z" />
                </svg>
              </button>
              <button onClick={fullscreen} className="h-8 w-8 rounded hover:bg-[#2a2e39] flex items-center justify-center" title="Full screen">
                <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                  <path d="M3 7V3h4M13 3h4v4M17 13v4h-4M7 17H3v-4" />
                </svg>
              </button>
            </div>
          </div>

        {last && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-[#8a8f99] px-3 py-1 shrink-0">
            <span>
              <span className="inline-block w-2 h-2 rounded-full mr-1" style={{ background: "#d4aa00" }} />
              EMA1 ({rib[0]}{sfx}) {fmtNum(last.ema1, 2)}
            </span>
            <span>
              <span className="inline-block w-2 h-2 rounded-full mr-1" style={{ background: "#94a3b8" }} />
              EMA2 ({rib[1]}{sfx}) {fmtNum(last.ema2, 2)}
            </span>
            <span>
              <span className="inline-block w-2 h-2 rounded-full mr-1" style={{ background: "#47b027" }} />
              Slow EMA ({rib[2]}{sfx}) {fmtNum(last.slow_ema, 2)}
            </span>
            <span>
              <span className="inline-block w-2 h-2 rounded-full bg-sky-500 mr-1" />
              QB Upper {fmtNum(last.qb_upper, 2)}
            </span>
            <span>
              <span className="inline-block w-2 h-2 rounded-full bg-orange-500 mr-1" />
              QB Trail (34{sfx}) {fmtNum(last.qb_trail, 2)}
            </span>
            {lineVisibility.rsi !== false && (
              <span>
                <span className="inline-block w-2 h-2 rounded-full mr-1" style={{ background: "#7e57c2" }} />
                RSI {ind.inputs.rsiLen} {fmtNum(last.rsi14, 1)}
              </span>
            )}
            {lineVisibility.rs !== false && (
              <>
                <span>
                  <span className="inline-block w-2 h-2 rounded-full bg-teal-600 mr-1" />
                  RS {ind.inputs.rsA} vs N500 {fmtNum((last as any).rs_a, 2)}
                </span>
                <span>
                  <span className="inline-block w-2 h-2 rounded-full bg-teal-600 mr-1" />
                  RS {ind.inputs.rsB} vs N500 {fmtNum((last as any).rs_b, 2)}
                </span>
              </>
            )}
            {visibleLevels(data?.levels, lineVisibility).map((lv) => (
              <span key={lv.key} title={`highest weekly high on ${lv.date}`}>
                <span className="inline-block w-2 h-0.5 mr-1 align-middle" style={{ background: LEVEL_COLORS[lv.key] }} />
                {lv.label} {fmtNum(lv.price, 2)}
              </span>
            ))}
            {anchors.map((a, i) => {
              if (!a.enabled || !a.date) return null;
              const pts = computeAvwap(bars, a.date);
              const lastPt = pts[pts.length - 1];
              if (!lastPt) return null;
              return (
                <span key={`av${i}`} title={`Anchored VWAP from ${a.date} (volume-weighted average typical price since then)`}>
                  <span className="inline-block w-2 h-0.5 mr-1 align-middle" style={{ background: a.color }} />
                  AVWAP {a.date} {fmtNum(lastPt.vwap, 2)} ({lastPt.vwap ? ((last.close / lastPt.vwap - 1) * 100).toFixed(1) : "—"}%)
                </span>
              );
            })}
            <span className="ml-auto text-[#5d606b]">{tf === "w" ? "week of" : tf === "m" ? "month of" : "bar"} {last.date}</span>
          </div>
        )}

        {pickIdx != null && (
          <div className="text-xs px-3 py-1.5 mx-2 mb-1 rounded border border-indigo-300 bg-indigo-50 text-indigo-700 shrink-0">
            Click a bar on the chart to anchor VWAP {pickIdx + 1} there — <button onClick={() => setPickIdx(null)} className="underline">cancel</button> (or press Esc)
          </div>
        )}
          {loading && <div className="text-sm text-[#787b86] text-center py-16 shrink-0">Loading {symbol}…</div>}
          {!loading && error && <div className="text-sm text-[#d9894a] text-center py-16 shrink-0">{error}</div>}
          {!loading && !error && bars.length === 0 && <div className="text-sm text-[#787b86] text-center py-16 shrink-0">No chart data for {symbol}.</div>}
          {!loading && !error && bars.length > 0 && (
            <div className="flex-1 min-h-0">
              <CandlestickChart
                bars={bars}
                showBars={CHART_RANGE_BARS[tf][range]}
                lines={lineVisibility}
                levels={data?.levels}
                anchors={anchors}
                drawKey={symbol}
                onReady={(h) => (chartHandle.current = h)}
                ind={ind}
                tf={tf}
                avgPrice={avgPrice}
                trades={trades}
                zones={zoneTool.zones}
                zonesAsOf={zoneTool.asOf}
                brokenZones={zoneTool.broken}
                onView={zoneTool.cfg.on ? setView : undefined}
                pickMode={pickIdx != null}
                onPick={(d) => {
                  if (pickIdx == null) return;
                  updateAnchor(pickIdx, { date: d, enabled: true });
                  setPickIdx(null);
                }}
              />
            </div>
          )}

          <div className="shrink-0 flex items-center gap-0.5 px-2 h-9 border-t border-[#2a2e39] text-[12px]">
            {RANGES.map((r) => (
              <button key={r.key} onClick={() => setRange(r.key)} className={"px-2 h-7 rounded " + (range === r.key ? "text-[#5b8def] bg-[#2a2e39]" : "text-[#b2b5be] hover:bg-[#2a2e39]")}>
                {r.label}
              </button>
            ))}
            <div className="relative ml-3">
              <button onClick={() => setNoteOpen((v) => !v)} aria-expanded={noteOpen} className={"px-2 h-7 rounded " + (noteOpen ? "text-[#5b8def] bg-[#2a2e39]" : "text-[#787b86] hover:bg-[#2a2e39]")} title="How the indicators on this chart are calculated">
                ⓘ How is this calculated?
              </button>
              {noteOpen && (
                <div className="absolute bottom-full left-0 mb-2 w-[min(900px,calc(100vw-120px))] max-h-[60vh] overflow-y-auto rounded-lg border border-[#2a2e39] bg-[#1e222d] p-3 text-[12px] leading-relaxed text-[#b2b5be] shadow-xl z-40">
                  Weekly bars, ported line-for-line from this account's own "EMAs+Buy+Sell+SmartMoney" Pine Script — 3 systems, not generic
                  indicators. <b>EMA1/EMA2/Slow EMA</b> (12W/21W/33W on OHLC4) are myLongTermInvestingStrategy's own ribbon — 🔽 aqua "RSI&gt;66"
                  marker when close is above all three AND weekly RSI &gt; 66 (fresh cross only), ✕ orange when close crosses below the slow EMA.
                  {" "}
                  <b>QB Upper/QB Trail</b> are quantBollinger's 55W-SMA+3.7σ band and 34W EMA trail — 🔼 lime "QB" marker on a weekly close breaking
                  above the band, 🔽 red "QB" on a weekly close breaking below the trail. <b>SM Entry/SM Sell/SM Close</b> are SmartMoney (Vivek
                  Equity Tool) — an EMA(10)/EMA(20) vs SMA(40) trend inside a Wilder-ATR(40)×0.618 neutral channel, driving a state machine carried
                  bar-to-bar. The <b>RSI pane</b> under the price is RSI({ind.inputs.rsiLen}) on the chart's own timeframe with {ind.inputs.rsiUp} / {ind.inputs.rsiMid} / {ind.inputs.rsiLo} guides, zoomed to the values on screen as on TradingView (length, guides and the strategy's RSI&gt;{ind.inputs.rsiThr} threshold: Indicators → Inputs); the RSI button hides it. <b>Div</b> marks regular RSI divergences (a swing high/low in price that RSI does not confirm). <b>Liq</b> is the liquidity-hunt setup from the Learning Charts video: a level price rejected at least twice is broken (stops taken), an RSI divergence forms beyond it (amber "Liq hunt"), and the swing between the divergence's two points then breaks ("Liq long" / "Liq short", with ✓1R / ✓2R / ✗ for what followed, measured from the entry close, stop first when one bar touches both). The video reads it on 1h with 5/15-minute divergences; here everything is read on the chart's own timeframe. Fetched fresh from Yahoo Finance on each visit — not cached.
                </div>
              )}
            </div>
            <span className="ml-auto text-[#5d606b]">
              {tf === "w" ? "week of" : tf === "m" ? "month of" : "bar"} {last?.date}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
