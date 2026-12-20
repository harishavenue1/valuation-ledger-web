import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useData, useScreeners } from "../App";
import CandlestickChart, { DEFAULT_LINE_VISIBILITY, LineVisibility } from "../components/CandlestickChart";
import { ScreenerLoading, fmtNum } from "../components/ScreenerTable";
import type { ChartResponse } from "../lib/api";
import { chartCache, chartKey, loadChart } from "../lib/chartData";
import { loadInd, serverInputs } from "../lib/indicator";
import { useWatchlist } from "../lib/useWatchlist";

// Tech Summary → Tracker (2026-12-20, "can we update our UI to this format"): sectors, then the chosen sector's stocks, then the chosen stock's chart.
// Everything in the two lists comes from the Technical page's NSE 750 table (chartistRs); the chart is the same one the Charts page draws.
const OTHER = "Not classified";

const PERIODS = [
  ["today", "Today", "change_pct"],
  ["1w", "1W", "w_pct_1w"],
  ["1m", "1M", "w_pct_1m"],
  ["3m", "3M", "pct_3m"],
  ["6m", "6M", "w_pct_6m"],
  ["ytd", "YTD", "ytd_pct"],
  ["1y", "1Y", "w_pct_52w"],
] as const;
type Period = (typeof PERIODS)[number][0];
type Tf = "d" | "w" | "m";
type Range = "6mo" | "1y" | "2y" | "5y";
type Row = Record<string, any>;

interface Group {
  name: string;
  rows: Row[];
  ret: number | null; // equal-weighted average over the chosen period
  up: number;
  down: number;
}

const stored = <T extends string>(key: string, allowed: readonly T[], fallback: T): T => {
  const v = localStorage.getItem(key) as T | null;
  return v && allowed.includes(v) ? v : fallback;
};
const retText = (v: number | null | undefined) => (v == null ? "—" : `${v > 0 ? "+" : ""}${v.toFixed(2)}%`);
const tone = (v: number | null | undefined) => (v == null ? "text-slate-400" : v > 0 ? "text-emerald-600" : v < 0 ? "text-red-600" : "text-slate-500");
const nameOf = (r: Row) => (r.name && r.name !== r.symbol ? String(r.name) : "");

function savedLines(): LineVisibility {
  let lines = DEFAULT_LINE_VISIBILITY;
  try {
    lines = { ...lines, ...JSON.parse(localStorage.getItem("portfolioChartsLines") || "{}") };
  } catch {
    // unreadable setting: the defaults are fine
  }
  return { ...lines, rs: false }; // the two relative-strength panes would squeeze this smaller chart
}

// one chart response, from the session cache when it is recent; a short pause so that arrowing down a list does not request every stock passed
function useChart(symbol: string, range: Range, tf: Tf, inputs: Record<string, number> | null) {
  const sig = inputs ? JSON.stringify(inputs) : "";
  const key = chartKey(symbol, range, tf, sig);
  const [state, setState] = useState<{ key: string; res: ChartResponse | null; error: boolean }>({ key: "", res: null, error: false });
  useEffect(() => {
    if (!symbol) return;
    const hit = chartCache.get(key);
    if (hit && Date.now() - hit.at < 5 * 60 * 1000) {
      setState({ key, res: hit.res, error: false });
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      loadChart(symbol, range, tf, inputs)
        .then((res) => alive && setState({ key, res, error: false }))
        .catch(() => alive && setState({ key, res: null, error: true }));
    }, 200);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const current = state.key === key;
  return { res: current ? state.res : null, error: current && state.error };
}

// the strip under the chart, from a year of daily bars
function dailyStats(bars: ChartResponse["bars"] | undefined) {
  if (!bars?.length) return null;
  const last = bars[bars.length - 1];
  const year = bars.slice(-252);
  const high = Math.max(...year.map((b) => b.high));
  const low = Math.min(...year.map((b) => b.low));
  const prior = bars.slice(-51, -1).map((b) => b.volume ?? 0);
  const avgVol = prior.length ? prior.reduce((a, b) => a + b, 0) / prior.length : 0;
  const vsSma = (n: number) => (bars.length < n ? null : (last.close / (bars.slice(-n).reduce((a, b) => a + b.close, 0) / n) - 1) * 100);
  return { fromHigh: (last.close / high - 1) * 100, high, low, volX: avgVol && last.volume != null ? last.volume / avgVol : null, sma50: vsSma(50), sma200: vsSma(200) };
}

export default function SectorTracker() {
  const { bundle } = useData();
  const navigate = useNavigate();
  const watchlist = useWatchlist();
  const { ready } = useScreeners(["chartistRs"]);
  const data: any = bundle.momentum_screeners.chartistRs;

  const [period, setPeriod] = useState<Period>(() => stored("trackerPeriod", PERIODS.map((p) => p[0]), "1w"));
  const [tf, setTf] = useState<Tf>(() => stored("trackerTf", ["d", "w", "m"], "d"));
  const [range, setRange] = useState<Range>(() => stored("trackerRange", ["6mo", "1y", "2y", "5y"], "1y"));
  const [sectorSort, setSectorSort] = useState<"ret" | "name" | "count">("ret");
  const [stockSort, setStockSort] = useState<"ret" | "rs">("ret");
  const [sector, setSector] = useState<string | null>(null);
  const [symbol, setSymbol] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [focus, setFocus] = useState(false);
  const [copied, setCopied] = useState(false);
  const [lines] = useState(savedLines);
  const [ind] = useState(loadInd);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    localStorage.setItem("trackerPeriod", period);
    localStorage.setItem("trackerTf", tf);
    localStorage.setItem("trackerRange", range);
  }, [period, tf, range]);

  // the trading day of the rows; the entry's own as_of is when it was recomputed (a Sunday run would read as Sunday)
  const session = useMemo(() => ((data?.rows ?? []) as Row[]).reduce((d, r) => (r.as_of > d ? String(r.as_of) : d), ""), [data]);
  const field = PERIODS.find((p) => p[0] === period)![2];
  const periodLabel = PERIODS.find((p) => p[0] === period)![1];

  const groups = useMemo(() => {
    const by = new Map<string, Row[]>();
    for (const r of (data?.rows ?? []) as Row[]) {
      if (r.in750 === false) continue; // your own extra holdings and funds ride along in the table; the sectors are the NSE 750
      const name = r.sector || OTHER;
      by.set(name, [...(by.get(name) ?? []), r]);
    }
    const list: Group[] = [...by].map(([name, rows]) => {
      const vals = rows.map((r) => r[field]).filter((v) => v != null) as number[];
      return { name, rows, ret: vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null, up: vals.filter((v) => v > 0).length, down: vals.filter((v) => v < 0).length };
    });
    const order = {
      ret: (a: Group, b: Group) => (b.ret ?? -1e9) - (a.ret ?? -1e9),
      name: (a: Group, b: Group) => a.name.localeCompare(b.name),
      count: (a: Group, b: Group) => b.rows.length - a.rows.length,
    }[sectorSort];
    return list.sort((a, b) => Number(a.name === OTHER) - Number(b.name === OTHER) || order(a, b));
  }, [data, field, sectorSort]);

  const q = query.trim().toLowerCase();
  const matches = (r: Row) => String(r.symbol).toLowerCase().includes(q) || nameOf(r).toLowerCase().includes(q);
  const shownGroups = q ? groups.filter((g) => g.name.toLowerCase().includes(q) || g.rows.some(matches)) : groups;
  const group = groups.find((g) => g.name === sector) ?? groups[0];
  const stocks = useMemo(() => {
    const key = stockSort === "rs" ? "rs_3m" : field;
    return [...(group?.rows ?? [])].sort((a, b) => (b[key] ?? -1e9) - (a[key] ?? -1e9));
  }, [group, stockSort, field]);
  const row = stocks.find((r) => r.symbol === symbol) ?? stocks[0];
  const sym: string = row?.symbol ?? "";
  const maxAbs = Math.max(0.01, ...groups.map((g) => Math.abs(g.ret ?? 0)));

  const pickSector = (g: Group) => {
    setSector(g.name);
    // while searching, go to the stock that matched rather than the sector's first
    const hit = q && !g.name.toLowerCase().includes(q) ? g.rows.find(matches) : null;
    setSymbol(hit ? hit.symbol : null);
  };
  const jumpToMatch = () => {
    if (!q) return;
    const all = groups.flatMap((g) => g.rows.map((r) => ({ g, r })));
    const hit = all.find((x) => String(x.r.symbol).toLowerCase() === q) ?? all.find((x) => String(x.r.symbol).toLowerCase().startsWith(q)) ?? all.find((x) => matches(x.r));
    if (!hit) return;
    setSector(hit.g.name);
    setSymbol(hit.r.symbol);
  };

  // ↑↓ stock, ←→ sector, Enter opens the full chart
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const i = stocks.findIndex((r) => r.symbol === sym) + (e.key === "ArrowDown" ? 1 : -1);
        if (stocks[i]) setSymbol(stocks[i].symbol);
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        const i = shownGroups.findIndex((g) => g.name === group?.name) + (e.key === "ArrowRight" ? 1 : -1);
        if (shownGroups[i]) pickSector(shownGroups[i]);
      } else if (e.key === "Enter" && el.tagName !== "BUTTON" && el.tagName !== "A" && sym) {
        navigate(`/portfolio-charts/${encodeURIComponent(sym)}`);
        return;
      } else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // keep the selected rows in view while arrowing
  useEffect(() => {
    listRef.current?.querySelectorAll<HTMLElement>("[data-on='1']").forEach((el) => el.scrollIntoView({ block: "nearest" }));
  }, [sym, group?.name, focus]);

  const inputs = serverInputs(ind.inputs);
  const chart = useChart(sym, range, tf, inputs);
  const daily = useChart(sym, "1y", "d", inputs);
  const stats = dailyStats(daily.res?.bars);

  if (!ready) return <ScreenerLoading label="Tracker" />;
  if (!groups.length) return <div className="text-slate-500 text-sm py-10 text-center border border-slate-200 rounded">No data yet. Run the Technical page first.</div>;

  const seg = (on: boolean) => `px-2.5 py-1 rounded text-xs ${on ? "bg-indigo-600 text-white font-semibold" : "text-slate-600 hover:text-indigo-600"}`;
  const head = "bg-slate-50 text-[11px] text-slate-500 border-b border-slate-200";
  const pane = "border border-slate-200 rounded-lg bg-white flex flex-col min-h-0 overflow-hidden";
  const item = (on: boolean) => `w-full grid items-center gap-2 px-2 py-1.5 text-left text-xs border-b border-slate-100 ${on ? "bg-indigo-50 ring-1 ring-inset ring-indigo-400" : "hover:bg-slate-50"}`;
  const sortBtn = (on: boolean) => (on ? "font-semibold text-indigo-600" : "hover:text-slate-700");
  const tv = `NSE:${sym.replace(/[&-]/g, "_")}`;
  const stat = (label: string, value: string, cls = "text-slate-800", title?: string) => (
    <div className="px-3 py-1.5 border-t border-r border-[#2a2e39] min-w-0" title={title}>
      <div className="text-[10px] uppercase tracking-wide text-[#787b86] truncate">{label}</div>
      <div className={`text-sm tabular-nums truncate ${cls}`}>{value}</div>
    </div>
  );
  const above = (v: number | null | undefined) => (v == null ? "—" : `${v >= 0 ? "Above" : "Below"} ${v >= 0 ? "+" : ""}${v.toFixed(1)}%`);
  const aboveTone = (v: number | null | undefined) => (v == null ? "text-[#787b86]" : v >= 0 ? "text-[#26a69a]" : "text-[#ef5350]");

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 mb-2">
        <div role="group" aria-label="Return period" className="flex gap-0.5 rounded border border-slate-200 p-0.5">
          {PERIODS.map(([k, label]) => (
            <button key={k} className={seg(period === k)} aria-pressed={period === k} onClick={() => setPeriod(k)}>
              {label}
            </button>
          ))}
        </div>
        <span className="ml-auto text-[11px] text-slate-400">↑↓ stock · ←→ sector · Enter open · NSE data to {session || "—"}</span>
      </div>

      <div ref={listRef} className={`grid grid-cols-1 gap-2 lg:h-[calc(100vh-182px)] lg:min-h-[520px] ${focus ? "" : "lg:grid-cols-[300px_280px_minmax(0,1fr)]"}`}>
        {/* sectors */}
        <div className={`${pane} max-h-[50vh] lg:max-h-none ${focus ? "hidden" : ""}`}>
          <div className={`${head} px-2 py-1.5`}>
            <div className="mb-1.5">
              <b className="text-slate-700">Sector</b> {groups.length} · equal-weight {periodLabel} return
            </div>
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") jumpToMatch();
                if (e.key === "Escape") setQuery("");
              }}
              placeholder="Find sector or a stock"
              aria-label="Find sector or a stock"
              className="w-full border border-slate-300 rounded px-2 py-1 text-xs bg-transparent"
            />
            <div className="flex gap-3 mt-1.5">
              <button className={sortBtn(sectorSort === "name")} onClick={() => setSectorSort("name")}>Name</button>
              <button className={sortBtn(sectorSort === "count")} onClick={() => setSectorSort("count")}>Stocks</button>
              <button className={`ml-auto ${sortBtn(sectorSort === "ret")}`} onClick={() => setSectorSort("ret")}>{periodLabel} ▼</button>
            </div>
          </div>
          <div className="overflow-y-auto min-h-0">
            {shownGroups.map((g) => (
              <button key={g.name} data-on={g.name === group?.name ? "1" : "0"} onClick={() => pickSector(g)} className={`${item(g.name === group?.name)} grid-cols-[minmax(0,1fr)_46px_4px_52px]`} title={g.name}>
                <span className="truncate text-slate-700">
                  {g.name} <span className="text-slate-400">{g.rows.length}</span>
                </span>
                <span className="text-right tabular-nums text-[11px]" title={`${g.up} up, ${g.down} down`}>
                  <span className="text-emerald-600">{g.up}</span>
                  <span className="text-slate-400"> / </span>
                  <span className="text-red-600">{g.down}</span>
                </span>
                <span className="relative h-4" aria-hidden>
                  <span className={`absolute bottom-0 inset-x-0 rounded-sm ${(g.ret ?? 0) >= 0 ? "bg-emerald-500" : "bg-red-500"}`} style={{ height: `${Math.max(12, (Math.abs(g.ret ?? 0) / maxAbs) * 100)}%` }} />
                </span>
                <span className={`text-right tabular-nums ${tone(g.ret)}`}>{retText(g.ret)}</span>
              </button>
            ))}
            {!shownGroups.length && <div className="text-xs text-slate-500 text-center py-6">Nothing matches.</div>}
          </div>
        </div>

        {/* stocks of the chosen sector */}
        <div className={`${pane} max-h-[50vh] lg:max-h-none ${focus ? "hidden" : ""}`}>
          <div className={`${head} px-2 py-1.5`}>
            <div className="flex items-center gap-2 mb-1.5">
              <b className="text-slate-700 text-xs truncate">{group?.name}</b>
              <span className={`tabular-nums ${tone(group?.ret)}`}>{retText(group?.ret)}</span>
              <span className="ml-auto whitespace-nowrap">{stocks.length} stocks</span>
            </div>
            <button
              className="border border-slate-300 rounded px-2 py-0.5 hover:border-indigo-400"
              title="Copy this sector's symbols in TradingView's watchlist format"
              onClick={() => {
                navigator.clipboard.writeText(stocks.map((r) => `NSE:${String(r.symbol).replace(/[&-]/g, "_")}`).join(",")).then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                });
              }}
            >
              {copied ? "Copied" : "Copy TV"}
            </button>
            <div className="flex gap-3 mt-1.5">
              <span className="mr-auto">Stock</span>
              <button className={sortBtn(stockSort === "rs")} onClick={() => setStockSort("rs")} title="3-month relative strength, 1 to 99">RS{stockSort === "rs" ? " ▼" : ""}</button>
              <button className={`w-14 text-right ${sortBtn(stockSort === "ret")}`} onClick={() => setStockSort("ret")}>{periodLabel}{stockSort === "ret" ? " ▼" : ""}</button>
            </div>
          </div>
          <div className="overflow-y-auto min-h-0">
            {stocks.map((r) => {
              const s = String(r.symbol);
              const held = watchlist.held.has(s);
              const on = s === sym;
              return (
                <div key={s} data-on={on ? "1" : "0"} className={`${item(on)} grid-cols-[14px_minmax(0,1fr)_24px_58px] cursor-pointer`} onClick={() => setSymbol(s)}>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      watchlist.toggle(s);
                    }}
                    title={watchlist.set.has(s) ? `Remove ${s} from the watchlist` : `Add ${s} to the watchlist`}
                    className={held ? "text-yellow-400" : watchlist.set.has(s) ? "text-emerald-500" : "text-slate-300 hover:text-amber-400"}
                  >
                    {held || watchlist.set.has(s) ? "★" : "☆"}
                  </button>
                  <button className="truncate text-left" title={nameOf(r) || s}>
                    <span className="font-semibold text-indigo-600">{s}</span> <span className="text-slate-400">{nameOf(r)}</span>
                  </button>
                  <span className={`text-right tabular-nums ${r.rs_3m >= 80 ? "text-emerald-600" : r.rs_3m != null && r.rs_3m < 40 ? "text-red-600" : "text-slate-600"}`}>{r.rs_3m ?? "—"}</span>
                  <span className={`text-right tabular-nums ${tone(r[field])}`}>{retText(r[field])}</span>
                </div>
              );
            })}
          </div>
        </div>

        {/* chart */}
        <div className="rounded-lg border border-[#2a2e39] bg-[#14171f] flex flex-col min-h-0 overflow-hidden h-[75vh] lg:h-auto">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5 border-b border-[#2a2e39] text-[#d1d4dc]">
            <b className="text-sm">{sym}</b>
            <span className="text-xs text-[#787b86] truncate max-w-[220px]">{row ? nameOf(row) : ""}</span>
            <span className="text-sm tabular-nums">{row?.price != null ? `₹${fmtNum(row.price, 2)}` : ""}</span>
            <span className={`text-xs tabular-nums ${aboveTone(row?.change_pct)}`}>{retText(row?.change_pct)}</span>
            <div className="ml-auto flex items-center gap-0.5 text-xs">
              {(["d", "w", "m"] as const).map((t) => (
                <button key={t} onClick={() => setTf(t)} aria-pressed={tf === t} className={`px-2 py-0.5 rounded ${tf === t ? "text-[#5b8def] bg-[#2a2e39]" : "text-[#b2b5be] hover:bg-[#2a2e39]"}`}>
                  {t.toUpperCase()}
                </button>
              ))}
              <span className="w-px h-4 bg-[#2a2e39] mx-1" />
              {([["6mo", "6M"], ["1y", "1Y"], ["2y", "2Y"], ["5y", "5Y"]] as const).map(([k, l]) => (
                <button key={k} onClick={() => setRange(k)} aria-pressed={range === k} className={`px-2 py-0.5 rounded ${range === k ? "text-[#5b8def] bg-[#2a2e39]" : "text-[#b2b5be] hover:bg-[#2a2e39]"}`}>
                  {l}
                </button>
              ))}
              <span className="w-px h-4 bg-[#2a2e39] mx-1" />
              <a href={`https://www.tradingview.com/chart/?symbol=${encodeURIComponent(tv)}`} target="_blank" rel="noopener noreferrer" className="px-2 py-0.5 rounded text-[#b2b5be] hover:bg-[#2a2e39]" title="Open on TradingView">
                TV ↗
              </a>
              <button onClick={() => navigate(`/portfolio-charts/${encodeURIComponent(sym)}`)} className="px-2 py-0.5 rounded text-[#b2b5be] hover:bg-[#2a2e39]" title="Open on the Charts page">
                Open ↗
              </button>
              <button onClick={() => setFocus(!focus)} aria-pressed={focus} className="hidden lg:block px-2 py-0.5 rounded text-[#b2b5be] hover:bg-[#2a2e39]" title="Hide or show the two lists">
                {focus ? "⤡ Lists" : "⤢ Focus"}
              </button>
            </div>
          </div>
          <div className="flex-1 min-h-0">
            {chart.res?.bars.length ? (
              <CandlestickChart bars={chart.res.bars} lines={lines} levels={chart.res.levels} drawKey={sym} ind={ind} tf={tf} />
            ) : (
              <div className="text-sm text-[#787b86] text-center py-16">{chart.error ? `Could not load the chart for ${sym}.` : chart.res ? `No chart data for ${sym}.` : `Loading ${sym}…`}</div>
            )}
          </div>
          <div className="grid grid-cols-3 xl:grid-cols-6">
            {stat("RS 3M", row?.rs_3m != null ? String(row.rs_3m) : "—", row?.rs_3m >= 80 ? "text-[#26a69a]" : "text-[#d1d4dc]", "3-month return ranked 1 to 99 among the NSE 750")}
            {stat("From 52W high", stats ? `${stats.fromHigh.toFixed(2)}%` : "—", "text-[#d1d4dc]")}
            {stat("52W range", stats ? `${fmtNum(stats.low, 0)} – ${fmtNum(stats.high, 0)}` : "—", "text-[#d1d4dc]")}
            {stat("Vol vs 50D avg", stats?.volX != null ? `${stats.volX.toFixed(1)}×` : "—", stats?.volX != null && stats.volX >= 1.5 ? "text-[#26a69a]" : "text-[#d1d4dc]", "Latest day's volume against the average of the 50 days before it")}
            {stat("vs 50 SMA", above(stats?.sma50), aboveTone(stats?.sma50))}
            {stat("vs 200 SMA", above(stats?.sma200), aboveTone(stats?.sma200))}
          </div>
        </div>
      </div>
    </div>
  );
}
