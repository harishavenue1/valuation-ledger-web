import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useData, useScreeners } from "../App";
import { api, ApiError, ChartResponse } from "../lib/api";
import { prefetchDrawings } from "../components/ChartDrawings";
import { EyeIcon } from "../components/icons";
import IndicatorSettings from "../components/IndicatorSettings";
import { IndSettings, loadInd, ribbonLens, saveInd, serverInputs } from "../lib/indicator";
import CandlestickChart, { DEFAULT_LINE_VISIBILITY, LEVEL_COLORS, LineVisibility, visibleLevels } from "../components/CandlestickChart";
import { MethodologyNote, Signed, fmtNum } from "../components/ScreenerTable";
import { buildTechMom } from "../lib/techMom";
import { AnchorSpec, DEFAULT_ANCHORS, computeAvwap } from "../lib/avwap";

// 2026-09-27 ("give controls to modify the lines, as I did on trading
// view") — persisted the same way AllTechnicals' own column picker is
// (localStorage, loaded once at mount) so a toggle sticks across
// visits instead of resetting to the Pine script's own defaults every
// time.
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
const RANGES: { key: "6mo" | "1y" | "2y" | "5y"; label: string }[] = [
  { key: "6mo", label: "6M" },
  { key: "1y", label: "1Y" },
  { key: "2y", label: "2Y" },
  { key: "5y", label: "5Y" },
];

// Chart responses kept for the session: the same stock/range/timeframe opens instantly and its neighbours are fetched ahead.
const chartCache = new Map<string, { at: number; res: Awaited<ReturnType<typeof api.getChartData>> }>();
const chartKey = (sy: string, range: string, tf: string, inputsSig = "") => `${sy}|${range}|${tf}|${inputsSig}`;
function loadChart(sy: string, range: "6mo" | "1y" | "2y" | "5y", tf: "d" | "w" | "m", inputs: Record<string, number> | null = null) {
  return api.getChartData(sy, range, tf, inputs).then((res) => {
    if (chartCache.size > 80) chartCache.delete(chartCache.keys().next().value as string);
    chartCache.set(chartKey(sy, range, tf, inputs ? JSON.stringify(inputs) : ""), { at: Date.now(), res });
    return res;
  });
}

export default function PortfolioCharts() {
  const { bundle } = useData();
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
  }
  type Src = "portfolio" | "technical" | "momentum" | "techmom";
  const SOURCES: [Src, string, string][] = [["portfolio", "My Portfolio", "Alloc"], ["technical", "Technical", "RS 3M"], ["momentum", "Momentum", "Mom #"], ["techmom", "Tech + Mom", "Mix #"]];
  const RANKED: Src[] = ["momentum", "techmom"]; // the first column is a rank: 1 is best, so the first click sorts it ascending
  const SRC_KEY = "chartsListSource2";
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

  const pfHoldings = useMemo(() => {
    const rows = bundle.momentum_screeners.portfolioAllocation?.rows ?? [];
    const seen = new Set<string>();
    const out: Holding[] = [];
    for (const r of rows) {
      if (!r.symbol || seen.has(r.symbol)) continue;
      seen.add(r.symbol);
      out.push({ symbol: r.symbol, metric: r.pct_of_portfolio ?? 0, day_change_pct: r.day_change_pct ?? null, pct_from_ath: r.pct_from_ath ?? null, pct_from_52w_high: r.pct_from_52w_high ?? null });
    }
    out.sort((a, b) => (b.metric ?? 0) - (a.metric ?? 0));
    return out;
  }, [bundle.momentum_screeners.portfolioAllocation]);

  const owned = useMemo(() => new Set(pfHoldings.map((h) => h.symbol)), [pfHoldings]);
  const techMomRows = useMemo(() => buildTechMom(bundle.momentum_screeners.sharpeMomentum, bundle.momentum_screeners.chartistRs, owned), [bundle.momentum_screeners.sharpeMomentum, bundle.momentum_screeners.chartistRs, owned]);
  const lists = useMemo<Record<Src, Holding[]>>(() => {
    const h = (r: any, metric: number | null): Holding => ({ symbol: r.symbol, metric, day_change_pct: r.change_pct ?? null, pct_from_ath: r.pct_from_ath ?? r.from_ath ?? null, pct_from_52w_high: r.pct_from_52w_high ?? null });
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
  const holdings = lists[source];
  const ranked = RANKED.includes(source);
  const metricLabel = SOURCES.find(([k]) => k === source)![2];

  // 2026-09-28 ("add sort option on columns") — click a header to sort
  // by it, click again to flip direction; nulls always sort last
  // regardless of direction (same convention GenericTable's own
  // compareVals uses elsewhere in this app). Arrow-key browsing
  // follows whatever order is currently ON SCREEN, not always the
  // underlying allocation-weight order — see sortedHoldings below,
  // used for both the list and the up/down navigation.
  type SortKey = "symbol" | "metric" | "day_change_pct" | "pct_from_ath" | "pct_from_52w_high";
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
      if (sortedHoldings.length === 0 || currentIndex === -1) return;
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

  const [range, setRange] = useState<"6mo" | "1y" | "2y" | "5y">("2y");
  // D / W / M. Signals (RSI>66, QB, SM markers) are weekly-only, as in the Pine
  // script; D and M show candles, volume, the EMA/band lines and the levels.
  const [tf, setTf] = useState<"d" | "w" | "m">("w");
  const sfx = tf === "d" ? "D" : tf === "m" ? "M" : "W";
  function pickTf(next: "d" | "w" | "m") {
    setTf(next);
    setRange(next === "d" ? "1y" : next === "w" ? "2y" : "5y");
  }
  const [data, setData] = useState<ChartResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [lineVisibility, setLineVisibility] = useState<LineVisibility>(() => loadLineVisibility());
  const [linesOpen, setLinesOpen] = useState(false);
  const [ind, setInd] = useState<IndSettings>(() => loadInd());
  const [indOpen, setIndOpen] = useState(false);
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
    const hit = chartCache.get(chartKey(symbol, range, tf, inputsSig));
    if (hit) {
      setData(hit.res);
      setLoading(false);
      if (Date.now() - hit.at < 5 * 60_000) return;
    } else setLoading(true);
    loadChart(symbol, range, tf, sInputs)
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
  }, [symbol, range, tf, inputsSig]);

  // once this chart is up, warm the next and previous stocks in the list so ↑/↓ browsing is instant
  useEffect(() => {
    if (loading || currentIndex < 0) return;
    const near = [1, -1, 2, -2].map((d) => sortedHoldings[currentIndex + d]?.symbol).filter(Boolean) as string[];
    const t = window.setTimeout(() => near.forEach((sy) => chartCache.has(chartKey(sy, range, tf, inputsSig)) || loadChart(sy, range, tf, sInputs).catch(() => {})), 400);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, symbol, range, tf, currentIndex, inputsSig]);

  const bars = data?.bars ?? [];
  // an anchor older than the loaded bars needs more history: widen to 5Y
  useEffect(() => {
    if (!bars.length || range === "5y") return;
    const earliest = anchors.filter((a) => a.enabled && a.date).map((a) => a.date).sort()[0];
    if (earliest && earliest < bars[0].date) setRange("5y");
  }, [bars, anchors, range]);
  const last = bars[bars.length - 1];
  const prev = bars[bars.length - 2];
  const weekChangePct = last && prev ? ((last.close - prev.close) / prev.close) * 100 : null;

  // a stock in the address opens without waiting for the lists; only the bare /portfolio-charts page needs them to pick one
  if (!holdingsReady && !symbol) return <div className="text-sm text-slate-400 text-center py-16">Loading the lists…</div>;

  return (
    <div className="flex gap-4" style={{ height: "calc(100vh - 130px)" }}>
      {indOpen && <IndicatorSettings ind={ind} lines={lineVisibility} onApply={applyInd} onClose={() => setIndOpen(false)} />}
      <div className="w-80 shrink-0 overflow-y-auto border border-slate-200 rounded-lg">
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
          <div className="px-2 py-1">
            {holdings.length} {source === "portfolio" ? "holdings" : "stocks"} · {source === "technical" ? "Technical page, by RS 3M" : source === "momentum" ? "Sharpe Momentum, by Mom #" : source === "techmom" ? "Tech + Mom, by Mix #" : "by allocation"} · ↑↓ to browse
          </div>
          <div className="grid grid-cols-[1fr_38px_38px_38px_42px] gap-1 px-2 pb-1 font-medium">
            {(
              [
                ["symbol", "Symbol"],
                ["metric", metricLabel],
                ["day_change_pct", "Day%"],
                ["pct_from_ath", "ATH%"],
                ["pct_from_52w_high", "52WH%"],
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
            {source === "portfolio" ? "No portfolio holdings yet — run the PortfolioAllocation skill first." : "Nothing in this list yet — run its screener first (Momentum or Technical page)."}
          </div>
        )}
        {sortedHoldings.map((h) => (
          <button
            key={h.symbol}
            onClick={() => go(h.symbol)}
            className={`w-full grid grid-cols-[1fr_38px_38px_38px_42px] gap-1 items-center px-2 py-1.5 text-xs text-left border-b border-slate-100 ${
              h.symbol === symbol ? "bg-indigo-50 text-indigo-700 font-semibold" : "text-slate-600 hover:bg-slate-50"
            }`}
          >
            <span className="truncate">{h.symbol}</span>
            <span className="tabular-nums text-slate-400 text-right shrink-0">{source === "portfolio" ? <>{fmtNum(h.metric, 1)}%</> : fmtNum(h.metric, 0)}</span>
            <span className="text-right">
              <Signed v={h.day_change_pct} digits={1} />
            </span>
            <span className="text-right">
              <Signed v={h.pct_from_ath} digits={0} />
            </span>
            <span className="text-right">
              <Signed v={h.pct_from_52w_high} digits={0} />
            </span>
          </button>
        ))}
      </div>

      <div className="flex-1 min-w-0 flex flex-col">
        <div className="flex items-center gap-3 mb-1 shrink-0">
          <h1 className="text-xl font-semibold">📈 {symbol}</h1>
          {last && (
            <>
              <span className="text-lg font-semibold tabular-nums">₹{fmtNum(last.close, 2)}</span>
              <Signed v={weekChangePct} digits={2} />
              <span className="text-[10px] text-slate-400">{tf === "w" ? "this week" : tf === "m" ? "this month" : "today"}</span>
            </>
          )}
          <div className="ml-auto flex items-center gap-2">
            <div className="flex items-center rounded border border-slate-300 text-xs text-slate-600 overflow-hidden" title="Your Pine indicator: EMAs + Buy + Sell + SmartMoney">
              <button onClick={() => setIndOpen(true)} className="px-2.5 py-1 hover:bg-slate-100" title="Open the indicator's Inputs / Style / Visibility settings">
                📊 EMAs+Buy+Sell+SmartMoney
              </button>
              <button
                onClick={() => {
                  const next = { ...ind, hidden: !ind.hidden };
                  setInd(next);
                  saveInd(next);
                }}
                className="px-2 py-1 border-l border-slate-300 hover:bg-slate-100 flex items-center"
                title={ind.hidden ? "Show the indicator" : "Hide the indicator (candles and volume stay)"}
              >
                <EyeIcon off={ind.hidden} size={16} />
              </button>
            </div>
            <div className="relative">
              <button
                onClick={() => setLinesOpen((v) => !v)}
                className="text-xs px-2.5 py-1 rounded border border-slate-300 text-slate-600 hover:border-slate-400"
              >
                ⚙️ Chart Settings {linesOpen ? "▲" : "▼"}
              </button>
              {linesOpen && (
                <div className="absolute right-0 top-full mt-1 z-20 w-72 p-2 border border-slate-200 rounded-lg bg-white shadow-lg">
                  {LINE_TOGGLES.map((t) => (
                    <label key={t.key} className="flex items-center gap-2 text-xs py-1 px-1 cursor-pointer hover:bg-slate-50 rounded">
                      <input type="checkbox" checked={lineVisibility[t.key]} onChange={() => toggleLine(t.key)} />
                      {t.label}
                    </label>
                  ))}
                  <div className="mt-2 pt-2 border-t border-slate-200">
                    <div className="text-[11px] font-semibold text-slate-500 px-1 mb-1" title="Average price paid by everyone who bought since the anchor day, with standard-deviation bands. Off until you switch one on.">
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
                          className="border border-slate-300 rounded px-1 py-0.5 text-[11px] w-28"
                        />
                        <button
                          onClick={() => {
                            setPickIdx(i);
                            setLinesOpen(false);
                          }}
                          className="px-1.5 py-0.5 rounded border border-slate-300 hover:border-slate-400"
                          title="Click a bar on the chart to anchor here"
                        >
                          📍
                        </button>
                        <select value={a.bands} onChange={(e) => updateAnchor(i, { bands: parseInt(e.target.value, 10) })} className="border border-slate-300 rounded px-0.5 py-0.5 text-[11px]" title="Standard-deviation bands each side">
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
            <div className="flex gap-1">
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
                  className={`text-xs px-2.5 py-1 rounded border ${
                    tf === k ? "bg-indigo-600 text-white border-indigo-600" : "border-slate-300 text-slate-600 hover:border-slate-400"
                  }`}
                  title={k === "d" ? "Daily bars" : k === "w" ? "Weekly bars (signals shown)" : "Monthly bars"}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="flex gap-1">
              {RANGES.map((r) => (
                <button
                  key={r.key}
                  onClick={() => setRange(r.key)}
                  className={`text-xs px-2.5 py-1 rounded border ${
                    range === r.key ? "bg-indigo-600 text-white border-indigo-600" : "border-slate-300 text-slate-600 hover:border-slate-400"
                  }`}
                >
                  {r.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {last && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500 mb-2 shrink-0">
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
            <span>
              <span className="inline-block w-2 h-2 rounded-full bg-violet-600 mr-1" />
              RSI14 {fmtNum(last.rsi14, 1)}
            </span>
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
            <span className="ml-auto text-slate-400">{tf === "w" ? "week of" : tf === "m" ? "month of" : "bar"} {last.date}</span>
          </div>
        )}

        {pickIdx != null && (
          <div className="text-xs px-3 py-1.5 mb-2 rounded border border-indigo-300 bg-indigo-50 text-indigo-700 shrink-0">
            Click a bar on the chart to anchor VWAP {pickIdx + 1} there — <button onClick={() => setPickIdx(null)} className="underline">cancel</button> (or press Esc)
          </div>
        )}
        {loading && <div className="text-sm text-slate-400 text-center py-16 shrink-0">Loading {symbol}…</div>}
        {!loading && error && <div className="text-sm text-red-600 text-center py-16 border border-red-200 rounded-lg bg-red-50 shrink-0">{error}</div>}
        {!loading && !error && bars.length === 0 && <div className="text-sm text-slate-500 text-center py-16 border border-slate-200 rounded-lg shrink-0">No chart data for {symbol}.</div>}
        {!loading && !error && bars.length > 0 && (
          <div className="flex-1 min-h-0 border border-slate-700 rounded-lg p-2" style={{ background: "#14171f" }}>
            <CandlestickChart
              bars={bars}
              lines={lineVisibility}
              levels={data?.levels}
              anchors={anchors}
              drawKey={symbol}
              ind={ind}
              tf={tf}
              pickMode={pickIdx != null}
              onPick={(d) => {
                if (pickIdx == null) return;
                updateAnchor(pickIdx, { date: d, enabled: true });
                setPickIdx(null);
              }}
            />
          </div>
        )}

        {/* 2026-09-27 ("expand the chart to full screen to utilize free
            space") — collapsed into the same MethodologyNote pattern
            every other screener page uses, instead of an always-visible
            paragraph competing with the chart for vertical space. */}
        <div className="shrink-0 mt-2">
          <MethodologyNote>
            Weekly bars, ported line-for-line from this account's own "EMAs+Buy+Sell+SmartMoney" Pine Script — 3 systems, not generic
            indicators. <b>EMA1/EMA2/Slow EMA</b> (12W/21W/33W on OHLC4) are myLongTermInvestingStrategy's own ribbon — 🔽 aqua "RSI&gt;66"
            marker when close is above all three AND weekly RSI &gt; 66 (fresh cross only), ✕ orange when close crosses below the slow EMA.
            {" "}
            <b>QB Upper/QB Trail</b> are quantBollinger's 55W-SMA+3.7σ band and 34W EMA trail — 🔼 lime "QB" marker on a weekly close breaking
            above the band, 🔽 red "QB" on a weekly close breaking below the trail. <b>SM Entry/SM Sell/SM Close</b> are SmartMoney (Vivek
            Equity Tool) — an EMA(10)/EMA(20) vs SMA(40) trend inside a Wilder-ATR(40)×0.618 neutral channel, driving a state machine carried
            bar-to-bar. There's no separate RSI sub-panel — the RSI&gt;66 marker above already surfaces it; RSI14's own current value is
            still in the legend. Fetched fresh from Yahoo Finance on each visit — not cached.
          </MethodologyNote>
        </div>
      </div>
    </div>
  );
}
