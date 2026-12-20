import type { Case, CaseState, Guidance, Stock } from "./model";

export type GuidanceTag = "" | "Beat" | "Neutral" | "Miss";
export interface GuidanceTrackerCell {
  note: string;
  tag: GuidanceTag;
}
export interface GuidanceTracker {
  quarters: string[];
  tracked: string[];
  cells: Record<string, Record<string, GuidanceTrackerCell>>;
}

// One row per stock from ~/Downloads/viraj_screen.py's "All Stocks"
// sheet — F1-F3/C1-C3 and most numeric-looking fields arrive as
// already-formatted strings ("✅"/"❌"/"—", "+90%", "5/6") straight
// from the script's own build_rows()/render, not raw numbers; render
// them as-is rather than re-parsing.
export interface VirajRow {
  category: string; // "EQ" | "T2T" | "Sharpe", comma-joined when a symbol appears in more than one screen
  symbol: string;
  name: string;
  marketcap: number | string; // momoindiascreener's raw field — type not guaranteed, coerce defensively
  price: number | string; // same — momoindiascreener's "close"
  sales_g: string;
  ebit_g: string;
  eps_g: string;
  dol: string;
  dfl: string;
  dcl: string;
  F1: string;
  F2: string;
  F3: string;
  C1: string;
  C2: string;
  C3: string;
  score: string; // "5/6"
  verdict: string; // "⭐ ENTRY READY" | "WATCHLIST" | "WATCHLIST — await EMA contraction" | "SKIP" | "SKIP — sales declining" | "NO DATA"
}
export interface VirajScreen {
  as_of: string | null;
  rows: VirajRow[];
}

// One entry per NSE750 momentum screener (myLongTermInvestingStrategy,
// weekendInvesting, quantBollinger, Nifty500RelativeStrength), pushed
// independently by each local skill script — row shape differs per
// screener (own columns), so rows are typed loosely and each tab on
// the MomentumScreeners page renders its own known fields.
export interface MomentumScreenerEntry {
  label: string;
  as_of: string | null;
  rows: Record<string, any>[];
  // optional summary a screener may publish next to its rows (Chartist_RS_Scanner: the filter funnel and the market-health counts)
  funnel?: Record<string, number>;
  health?: Record<string, number>;
  session?: string | null;
  summary?: Record<string, any>; // F&O Flow: market counts, index cards, sector medians
}
export type MomentumScreeners = Record<string, MomentumScreenerEntry>;

// api/momentum_screeners.py's chartData — one WEEKLY bar, ported from
// the user's own "EMAs+Buy+Sell+SmartMoney" Pine Script (combining
// quantBollinger/myLongTermInvestingStrategy/SmartMoney, this
// account's own 3 signal systems, not generic indicators). Indicator
// fields null until their own warmup period has enough bars; signal
// fields (qb_buy, mltis_sell, etc.) are booleans, true only on the bar
// where that system's condition FIRST fires (a fresh cross/state
// transition, not "currently true").
export interface ChartBar {
  date: string; // "YYYY-MM-DD", week-ending
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
  ema1: number | null; // 12W EMA, OHLC4
  ema2: number | null; // 21W EMA, OHLC4
  slow_ema: number | null; // 33W EMA, OHLC4 — myLTIS's own slow/exit line
  rsi14: number | null; // weekly RSI(14) on Close
  rs_a?: number | null; // Relative Strength vs Nifty 500, first period (default 16 weeks)
  rs_b?: number | null; // second period (default 52 weeks)
  qb_upper: number | null; // quantBollinger upper band (55W SMA + 3.7 stdev)
  qb_trail: number | null; // quantBollinger 34W EMA trail-stop
  qb_buy: boolean; // weekly close crossed above qb_upper
  qb_sell: boolean; // weekly close crossed below qb_trail
  mltis_buy: boolean; // ribbon-aligned + weekly RSI>66, fresh cross
  mltis_sell: boolean; // close crossed below slow_ema
  sm_buy: boolean; // SmartMoney Entry
  sm_sell: boolean; // SmartMoney Exit (Sell)
  sm_close: boolean; // SmartMoney Exit (Close warning)
  // Pine's own smShowLines/smShowChannel — both default OFF, only
  // plotted when the user turns them on via the chart's line controls.
  sm_fast1: number | null; // SmartMoney EMA(10) on Close
  sm_fast2: number | null; // SmartMoney EMA(20) on Close
  sm_trend: number | null; // SmartMoney SMA(40) trend line
  sm_ch_top: number | null; // SmartMoney channel top (trend + ATR*0.618)
  sm_ch_bot: number | null; // SmartMoney channel bottom (trend - ATR*0.618)
}
export interface ChartLevel {
  key: string; // h8 | h13 | h26 | h39 | h52 | ath
  label: string;
  price: number;
  date: string; // the bar that made the high
}
export interface Zone {
  tf: "d" | "w" | "m" | "q" | "h" | "y";
  type: "demand" | "supply";
  pattern: "DBR" | "RBR" | "RBD" | "DBD" | "DR" | "RD"; // DR / RD: no base candle
  proximal: number; // the edge price meets first
  distal: number; // any move past this ends the zone
  tests: number; // times price has come back
  known: string; // date the leg-out completed: the zone exists from here
  touched: string[]; // dates price came back
  until: string | null; // date it was broken or tested a second time; null = still standing
  bases: number; // base candles (0-5)
  gap: boolean; // the leg-out gapped away
  strong_at: string | null; // date a second exciting candle completed the move
  closing: boolean; // the move closed beyond the leg-in
  score?: number; // GTF trade score out of 7, worked out in the chart for the date on view
  vol: number | null; // biggest volume on the move away, × normal
  base_vol: number | null; // the base candles' average volume, × normal
  from: string;
}

export interface ChartResponse {
  symbol: string;
  range: string;
  bars: ChartBar[];
  levels?: ChartLevel[];
  exchange?: "BSE"; // set when the prices are BSE's (not on NSE)
}

// "Run now" queue — see api/run_requests.py for why this is a queue a
// local poller drains rather than something Vercel executes itself.
export type RunStatus = "pending" | "running" | "done" | "error";
export interface RunRequestEntry {
  status: RunStatus;
  requested_at: string;
  updated_at: string;
  error: string | null;
}
export type RunRequests = Record<string, RunRequestEntry>;

// Plain persisted ticker list — see api/watchlist.py. Watchlist.tsx
// gets each ticker's actual columns from bundle.momentum_screeners
// .nseScreener, not from a separate fetch.
export interface Watchlist {
  tickers: string[];
  // manual per-ticker group override (api/watchlist.py); absent = automatic bucket
  groups?: Record<string, string>;
  // Directory > Themes: {theme name: [symbols]}; absent until the first edit (src/lib/themes.ts is the starting set)
  themes?: Record<string, string[]>;
}

// Guide page's Multibagger Checklist — see api/_multibagger.py's
// build_checklist() for the exact shape this mirrors. Items' `pass` is
// `null` (not a boolean) when there wasn't enough data to judge that
// specific rule — rendered as a neutral "—", not counted in either
// scored/applicable total.
export interface GuideChecklistItem {
  key: string;
  label: string;
  value: string;
  pass: boolean | null;
}
export interface GuideSection {
  items: GuideChecklistItem[];
  passed: number;
  applicable: number;
}
export interface GuideEntrySetup {
  active: boolean;
  [field: string]: any; // each setup (ma_breakout/value_rsi_turnaround/grandfather_father_son) carries its own detail fields
}
export interface GuidePeriodRow {
  period: string;
  sales_growth_pct: number | null;
  op_growth_pct: number | null;
  opm_pct: number | null;
  eps: number | null;
}
export interface GuideRatios {
  pe: number | null;
  gpm_pct: number | null; // always null — Screener.in has no distinct Gross Profit line; kept as a visible row, not silently dropped
  opm_pct: number | null;
  peg: number | null;
  roe_pct: number | null;
  roce_pct: number | null;
  working_capital_days: number | null; // null for financial companies (no working-capital cycle) — expected, not a fetch failure
}
export interface GuideEmaPoint {
  value: number;
  above: boolean;
}
// FundamentalTrend mirror (added 2026-08-30) — each row's y1/y3/y5 is
// null when that window can't be judged (insufficient history, a
// growth CAGR off a loss/zero base, etc.) — render as "—".
export interface GuideTrendRow {
  label: string;
  y1: number | null;
  y3: number | null;
  y5: number | null;
}
export interface GuideFundamentalTrend {
  growth: GuideTrendRow[];
  ratios: GuideTrendRow[];
  deterioration_flag: {
    scoreable: boolean;
    deteriorating: boolean | null;
    ccc_confirms: boolean;
    inventory_confirms: boolean;
  };
}

// MultibaggerChecklist mirror, numbers-only subset (added 2026-08-30)
// — 11 of the skill's 12 Compounding Engine Checklist points; point 1
// (order-book judgment) and the bull/bear synthesis are intentionally
// not here, see Guide.tsx's own note.
export interface GuideCompoundingCheck {
  n: number;
  name: string;
  pass: boolean | null;
  detail: string;
}
export interface GuideDilution {
  years: string[];
  shares_cr: (number | null)[];
  "1Y": { new_shares_cr: number | null; pct: number | null; note: string | null };
  "3Y": { new_shares_cr: number | null; pct: number | null; note: string | null };
  "5Y": { new_shares_cr: number | null; pct: number | null; note: string | null };
}
export interface GuideQuarterlyConcentration {
  quarters: string[];
  latest_quarter_pct_of_ttm_profit: number | null;
  concentrated: boolean | null;
}
export interface GuideCompoundingChecklist {
  dilution: GuideDilution | null;
  quarterly_concentration: GuideQuarterlyConcentration | null;
  checks: GuideCompoundingCheck[];
  passed: number;
  scored: number;
  pattern_verdict: string;
  matched: string[];
  diverged: string[];
}

// RSBenchmarkCheck mirror (added 2026-08-30) — RS% = stock return minus
// NIFTY 500's return over the same window, a spread not a ratio.
export interface GuideRsBenchmark {
  benchmark: string;
  returns: Record<string, number | null>;
  benchmark_returns: Record<string, number | null>;
  rs: Record<string, number | null>;
  rs_score: number | null;
  rs_new_high: boolean;
}

// StrongStockScreener (SSS) mirrors, added 2026-08-30 — Quant Logic's
// 4-layer pipeline and Viraj Logic's F1-F3/C1-C3 rules, applied to the
// single company Guide is checking.
export interface GuideLogicCheck {
  layer?: string;
  key: string;
  name: string;
  pass: boolean | null;
  detail: string;
}
export interface GuideQuantLogic {
  in_universe: boolean | null;
  mcap: number | null;
  checks: GuideLogicCheck[];
  score: number;
  scored: number;
  momentum: number | null;
}
export interface GuideVirajLogic {
  in_universe: boolean | null;
  checks: GuideLogicCheck[];
  score: number;
  scored: number;
  dol: number | null;
  dfl: number | null;
}

export interface GuideResult {
  ok: boolean;
  ticker: string;
  name: string;
  price: number | null;
  market_cap_cr: number | null;
  pe_ratio: number | null;
  technicals_error: string | null;
  fundamentals: GuideSection;
  technicals: GuideSection;
  entry_setups: {
    ma_breakout: GuideEntrySetup | null;
    value_rsi_turnaround: GuideEntrySetup | null;
    grandfather_father_son: GuideEntrySetup | null;
  };
  score: { passed: number; applicable: number; pct: number; verdict: string };
  quarterly_table: GuidePeriodRow[];
  annual_table: GuidePeriodRow[];
  ratios: GuideRatios;
  rsi: { daily: number | null; weekly: number | null; monthly: number | null };
  prices: { ema12w: GuideEmaPoint; ema21w: GuideEmaPoint; ema33w: GuideEmaPoint } | null;
  fundamental_trend: GuideFundamentalTrend;
  compounding_checklist: GuideCompoundingChecklist;
  rs_benchmark: GuideRsBenchmark | null;
  quant_logic: GuideQuantLogic;
  viraj_logic: GuideVirajLogic;
}

export interface Bundle {
  stocks: Record<string, Stock>;
  scenarios: Record<string, Partial<Record<Case, CaseState>>>;
  guidance: Record<string, Guidance>;
  guidance_tracker: GuidanceTracker;
  viraj_screen: VirajScreen;
  momentum_screeners: MomentumScreeners;
  run_requests: RunRequests;
  watchlist: Watchlist;
  last_refresh: Record<string, any>;
}

class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function req(path: string, opts: RequestInit = {}) {
  const res = await fetch(path, {
    ...opts,
    credentials: "include",
    headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
  });
  if (res.status === 401) throw new ApiError(401, "unauthorized");
  if (!res.ok) {
    let msg = `request failed (${res.status})`;
    try {
      const body = await res.json();
      msg = body.error || msg;
    } catch {}
    throw new ApiError(res.status, msg);
  }
  return res.status === 204 ? null : res.json();
}

export { ApiError };

let bhavCache: { at: number; p: Promise<any> } | null = null;

export const api = {
  login: (password: string) => req("/api/login", { method: "POST", body: JSON.stringify({ password }) }),
  logout: () => req("/api/login", { method: "DELETE" }),

  getAll: (): Promise<Bundle> => req("/api/stocks"),

  // Fetches only the named momentum_screeners entries — see App.tsx's
  // useScreeners hook, which is what every screener page calls instead
  // of assuming bundle.momentum_screeners is already fully populated.
  // 2026-10-02 — all-stocks technicals from the NSE bhavcopy store (see
  // api/_bhav.py). {ok, as_of, rows}; ok=false (or rows empty) means "use the
  // existing Yahoo-based NSE-750 universe" — All Technicals falls back on it.
  // one shared in-flight/recent request: main.tsx starts it before the app has even
  // finished loading its bundle, and the All Technicals page then reuses it
  // Charts page drawing tools: one stock's saved drawings (see components/ChartDrawings.tsx)
  getChartDrawings: (symbol: string): Promise<{ items: any[] }> => req(`/api/watchlist?chart_draw=${encodeURIComponent(symbol)}`),
  saveChartDrawings: (symbol: string, items: any[]): Promise<{ items: any[] }> => req("/api/watchlist", { method: "POST", body: JSON.stringify({ action: "chart_draw", symbol, items }) }),
  // Sharpe Momentum "Rebalance log": the trades the user really made (or Momo's) on each monthly decision day
  getSharpeActual: (): Promise<{ days: Record<string, { bought: string; sold: string; note: string; at: string }> }> => req("/api/watchlist?sharpe_actual=1"),
  saveSharpeActual: (date: string, v: { bought: string; sold: string; note: string }): Promise<{ days: Record<string, { bought: string; sold: string; note: string; at: string }> }> =>
    req("/api/watchlist", { method: "POST", body: JSON.stringify({ action: "sharpe_actual", date, ...v }) }),
  getBhavTechnicals: (): Promise<{ ok: boolean; as_of?: string; reason?: string; rows: any[] }> => {
    const now = Date.now();
    if (!bhavCache || now - bhavCache.at > 60_000) {
      const p: Promise<any> = req("/api/momentum_screeners?bhav_technicals=1");
      bhavCache = { at: now, p };
      p.catch(() => {
        if (bhavCache && bhavCache.p === p) bhavCache = null;
      });
    }
    return bhavCache.p;
  },

  getBusinessRadar: (): Promise<any> => req("/api/momentum_screeners?business_radar=1"),
  getConcallGuidance: (): Promise<{ companies: Record<string, { date: string; url: string; ppt?: string; lines: any[] }[]>; fin?: Record<string, any>; updated?: string }> => req("/api/momentum_screeners?concall_guidance=1"),
  getFintwit: (): Promise<{ tweets: any[]; handles: Record<string, string>; updated?: string }> => req("/api/momentum_screeners?fintwit=1"),
  getBusinessProfile: (symbol: string): Promise<any> => req(`/api/momentum_screeners?business_profile=${encodeURIComponent(symbol)}`),
  getBusinessRadarSymbol: (symbol: string): Promise<{ items: any[] }> => req(`/api/momentum_screeners?business_radar=1&symbol=${encodeURIComponent(symbol)}`),

  getScreeners: (names: string[]): Promise<{ momentum_screeners: MomentumScreeners }> =>
    req(`/api/stocks?screeners=${names.map(encodeURIComponent).join(",")}`),

  // On-demand single-symbol daily OHLCV + MA50/EMA21/RSI14 for the
  // in-app candlestick chart (StockChart.tsx) — see
  // api/momentum_screeners.py's chartData module comment. Not part of
  // the momentum_screeners bundle (no Postgres push, fetched fresh
  // every call), so it's its own request rather than going through
  // useScreeners/getScreeners.
  getChartData: (symbol: string, range: "6mo" | "1y" | "2y" | "5y" = "2y", tf: "d" | "w" | "m" = "w", inputs?: Record<string, number> | null): Promise<ChartResponse> =>
    req(`/api/momentum_screeners?chart_symbol=${encodeURIComponent(symbol)}&range=${range}&tf=${tf}${inputs ? `&ind=${encodeURIComponent(JSON.stringify(inputs))}` : ""}`),

  // Demand / supply zones for the chart (api/_zones.py)
  getZones: (symbol: string, tfs: string): Promise<{ zones: Zone[]; price: number | null; as_of: string | null }> =>
    req(`/api/momentum_screeners?chart_zones=${encodeURIComponent(symbol)}&tfs=${tfs}`),

  // NSE / BSE listings for the chart's symbol box, for stocks outside the app's own lists
  searchSymbols: (q: string): Promise<{ results: { symbol: string; name: string; exchange: "NSE" | "BSE" }[] }> =>
    req(`/api/momentum_screeners?symbol_search=${encodeURIComponent(q)}`),

  fetchCompany: (ticker: string): Promise<{ stock: Stock }> =>
    req("/api/fetch_company", { method: "POST", body: JSON.stringify({ ticker }) }),

  refreshPrice: (ticker: string): Promise<{ stock: Stock }> =>
    req("/api/refresh_price", { method: "POST", body: JSON.stringify({ ticker }) }),

  deleteCompany: (ticker: string) => req("/api/fetch_company", { method: "DELETE", body: JSON.stringify({ ticker }) }),

  saveScenario: (ticker: string, case_: Case, state: CaseState) =>
    req("/api/scenario", { method: "POST", body: JSON.stringify({ ticker, case: case_, state }) }),

  clearScenario: (ticker: string, case_: Case) =>
    req("/api/scenario", { method: "DELETE", body: JSON.stringify({ ticker, case: case_ }) }),

  saveGuidance: (ticker: string, data: Guidance) => req("/api/guidance", { method: "POST", body: JSON.stringify({ ticker, data }) }),

  saveGuidanceTracker: (tracker: GuidanceTracker) => req("/api/guidance_tracker", { method: "POST", body: JSON.stringify(tracker) }),

  toggleOwned: (ticker: string, owned: boolean) =>
    req("/api/fetch_company", { method: "PATCH", body: JSON.stringify({ ticker, owned }) }),

  requestRun: (screener: string) => req("/api/run_requests", { method: "POST", body: JSON.stringify({ action: "request", screener }) }),

  // Runs one of the 4 yfinance-based NSE-750 momentum screeners
  // directly on Vercel (see api/momentum_screeners.py's do_GET) — the
  // same session cookie every other request already uses, no local
  // poller involved. Takes ~60-100s (a full 750-ticker yfinance pull),
  // so the caller should show a "running" state while this awaits
  // rather than treating it as instant.
  //
  // 2026-09-12 ("why viraj screen run failing") — every screener here
  // used to live in api/momentum_screeners.py's SCREENER_RUNNERS, so
  // hardcoding that one path was fine. viraj_screen was added to
  // CLOUD_SCREENERS on 2026-08-30 once it was confirmed to need no
  // stored credentials (see api/viraj_screen.py's own module comment),
  // but it runs as its OWN Vercel function (api/viraj_screen.py, its
  // own do_GET) — not a momentum_screeners.py runner — and this
  // function was never updated to route it there, so every "Run now"
  // click hit /api/momentum_screeners?screener=viraj_screen, which
  // 400s ("?screener= must be one of {...}", viraj_screen isn't in
  // that dict). viraj_screen.py's do_GET also names its count field
  // "fetched" (fundamentals actually fetched, time-budget permitting)
  // rather than "scanned" — both are surfaced below so either shape
  // reads correctly.
  runScreenerCloud: (
    screener: string,
  ): Promise<{ ok: boolean; universe: number; scanned?: number; fetched?: number; skipped: number; pushed: number; elapsed_s: number }> =>
    req(screener === "viraj_screen" ? "/api/viraj_screen" : `/api/momentum_screeners?screener=${encodeURIComponent(screener)}`),

  // Guide page's Multibagger Checklist (added 2026-08-30) — one live,
  // stateless lookup for ANY NSE company by name/symbol, merging
  // Screener.in fundamentals (ROE/ROCE/cash conversion/DOL/growth) with
  // yfinance technicals mirroring 4 already-shipped screeners (weekly
  // RSI>66 + EMA ribbon, MA Breakout, Value RSI Turnaround, Grandfather-
  // Father-Son) — see api/fetch_company.py's `?guide=` branch and
  // api/_multibagger.py. Takes ~2-4s (one Screener.in page + one
  // single-ticker yfinance pull, nothing at NSE-750 scale).
  guideCheck: (query: string): Promise<GuideResult> => req(`/api/fetch_company?guide=${encodeURIComponent(query)}`),

  updateWatchlist: (action: "add" | "remove", tickers: string[]): Promise<Watchlist> =>
    req("/api/watchlist", { method: "POST", body: JSON.stringify({ action, tickers }) }),

  getJournal: (): Promise<{ checklist: any[] | null; entries: any[]; sells?: any[]; inbox?: any[]; portfolio?: { value: number; as_of: string; weights: Record<string, number>; holdings?: Record<string, { qty: number; avg: number | null; ltp: number | null }> } }> => req("/api/watchlist?journal=1"),
  getSectorNotes: (): Promise<{ notes: Record<string, { cause: string; review: string; updated: string }> }> => req("/api/watchlist?sector_notes=1"),
  saveSectorNote: (key: string, cause: string, review: string): Promise<{ notes: Record<string, { cause: string; review: string; updated: string }> }> =>
    req("/api/watchlist", { method: "POST", body: JSON.stringify({ action: "sector_note", key, cause, review }) }),
  getLiveQuotes: (symbols: string[]): Promise<{ quotes: Record<string, { price: number; prev: number; date: string; day: number }> }> => req(`/api/momentum_screeners?live_quotes=${symbols.map(encodeURIComponent).join(",")}`),
  ackJournal: (ids: string[]): Promise<{ ok: boolean }> => req("/api/watchlist", { method: "POST", body: JSON.stringify({ action: "journal_ack", tickers: [], ids }) }),
  setJournal: (journal: { checklist: any[] | null; entries: any[]; sells?: any[] }): Promise<{ ok: boolean }> =>
    req("/api/watchlist", { method: "POST", body: JSON.stringify({ action: "journal", tickers: [], journal }) }),
  setThemes: (themes: Record<string, string[]>): Promise<Watchlist> =>
    req("/api/watchlist", { method: "POST", body: JSON.stringify({ action: "themes", tickers: [], themes }) }),

  setWatchlistGroup: (ticker: string, group: string | null): Promise<Watchlist> =>
    req("/api/watchlist", { method: "POST", body: JSON.stringify({ action: "group", tickers: [ticker], group }) }),

  // On-demand price/RSI/return-% for watchlisted tickers outside NSE
  // 750 (nseScreener has no data for them) — see api/watchlist_detail.py.
  fetchWatchlistDetail: (tickers: string[]): Promise<{ rows: Record<string, Record<string, any>> }> =>
    req("/api/watchlist_detail", { method: "POST", body: JSON.stringify({ tickers }) }),
};
