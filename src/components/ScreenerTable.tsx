import { useEffect, useMemo, useState } from "react";

// Shared by MomentumScreeners.tsx and Watchlist.tsx — the Watchlist
// page reuses NSE_SCREENER_COLS verbatim (2026-08-23, "a stocks
// watchlist with same columns as in the NSE Screener") so both pages
// render nseScreener rows identically instead of drifting apart.

export function fmtNum(v: any, digits = 2): string {
  if (v === null || v === undefined || v === "") return "—";
  const n = typeof v === "number" ? v : parseFloat(v);
  return Number.isNaN(n) ? String(v) : n.toLocaleString("en-IN", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}
export function fmtSigned(v: any, digits = 2): string {
  if (v === null || v === undefined || v === "") return "—";
  const n = typeof v === "number" ? v : parseFloat(v);
  if (Number.isNaN(n)) return String(v);
  return (n >= 0 ? "+" : "") + n.toLocaleString("en-IN", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}
export function Signed({ v, digits = 2 }: { v: any; digits?: number }) {
  const n = typeof v === "number" ? v : parseFloat(v);
  if (v === null || v === undefined || v === "" || Number.isNaN(n)) return <span className="text-slate-300">—</span>;
  return <span className={n >= 0 ? "text-emerald-600" : "text-red-600"}>{fmtSigned(n, digits)}</span>;
}

// Collapsed-by-default methodology blurb — shared by every screener
// page (2026-08-23... er, 2026-08-30, "add a note on how the
// calculation for score is calculated or the logic behind this
// screener" for every screener tab). <details>/<summary> rather than
// a state-driven toggle: no click handler to wire up, and it degrades
// fine with JS disabled. Collapsed by default so it doesn't compete
// with the actual data table for space on every page load.
export function MethodologyNote({ children }: { children: React.ReactNode }) {
  return (
    <details className="mb-3 text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
      <summary className="cursor-pointer font-medium text-slate-700 select-none">ℹ️ How is this calculated?</summary>
      <div className="mt-2 leading-relaxed max-w-3xl">{children}</div>
    </details>
  );
}

// Shown while a page's useScreeners() call is still fetching its data
// on demand (see App.tsx) — replaces what used to be an instant render
// off the always-fully-loaded bundle.
export function ScreenerLoading({ label }: { label?: string }) {
  return <div className="text-sm text-slate-400 text-center py-16">Loading{label ? ` ${label}` : ""}…</div>;
}

// Price column -> TradingView weekly chart for that symbol, new tab.
// stopPropagation keeps a click here from also triggering the row's
// Symbol nav link.
export function PriceLink({ symbol, value }: { symbol: string; value: any }) {
  return (
    <a
      href={`https://www.tradingview.com/chart/?symbol=NSE:${encodeURIComponent(symbol)}&interval=W`}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => e.stopPropagation()}
      className="hover:underline hover:text-indigo-600"
      title={`Open ${symbol} chart on TradingView`}
    >
      {fmtNum(value)}
    </a>
  );
}

// 📈 next to a stock's name -> our own Charts page, new tab (so the table keeps its sort and scroll). TradingView stays on the price.
// Index codes (F&O rows) and placeholder rows have no stock chart, so they get none.
const NO_CHART = new Set(["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "NIFTYNXT50"]);
export function ChartLink({ symbol }: { symbol: string }) {
  if (!symbol || symbol === "—" || /\s/.test(symbol) || NO_CHART.has(symbol)) return null;
  return (
    <a
      href={`/portfolio-charts/${encodeURIComponent(symbol)}`}
      target="_blank"
      rel="noopener"
      onClick={(e) => e.stopPropagation()}
      className="ml-1 text-[11px] no-underline opacity-60 hover:opacity-100"
      title={`Open ${symbol} on our Charts page`}
      aria-label={`${symbol} chart`}
    >
      📈
    </a>
  );
}

// Symbol column -> Screener.in company page, new tab. Same pattern as
// PriceLink's TradingView link (2026-09-05, "on the price we have
// anyway trading view link, now can we put screener.in link to
// symbol") — a small separate icon rather than repointing the Symbol
// button itself, so this app's own /company/:symbol page (fundamentals,
// watchlist, Run buttons) stays one click away too, not replaced.
export function ScreenerInLink({ symbol }: { symbol: string }) {
  return (
    <a
      href={`https://www.screener.in/company/${encodeURIComponent(symbol)}/consolidated/`}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => e.stopPropagation()}
      className="ml-1 text-slate-300 hover:text-indigo-600 no-underline"
      title={`Open ${symbol} on Screener.in`}
    >
      ⧉
    </a>
  );
}

export interface Col {
  key: string;
  label: string;
  title?: string; // hover text for the header, so a short label can still carry the full name
  render?: (row: Record<string, any>) => React.ReactNode;
  align?: "left" | "right" | "center";
  // Optional width as a PERCENTAGE of the table (0-100, all columns'
  // widths should sum to ~100) — set on EVERY column to make two
  // separate GenericTable instances with the same column list line up
  // (e.g. Portfolio Allocation's Stocks / Funds & ETFs tables, added
  // 2026-09-06: "the table column widths are not matching"). A FIXED
  // PIXEL sum was tried first and reverted the same day ("wasted a lot
  // of space... make equidistant columns") — table-layout: fixed with
  // an explicit pixel width pins the table to that width regardless of
  // how wide its container actually is, leaving a growing empty gutter
  // on any screen wider than the pixel sum (same "wide empty gutter"
  // problem Summary.tsx's own COL_WIDTHS comment already describes
  // hitting once, there fixed by widening those columns rather than
  // switching to percentages — done differently here since Portfolio
  // Allocation's two tables need to match EACH OTHER's widths, not
  // just fill their own container, and percentages guarantee that at
  // any viewport size without hand-tuning pixel sums). Omit on every
  // column (the default everywhere else) to get an EQUAL split across
  // all columns instead (2026-09-20, "columns must be equidistant" —
  // GenericTable's own content-based auto-fit was what made a Name
  // column balloon while Price/Signal stayed narrow on plain screener
  // tabs like Smart Money) — only switches to THIS explicit-percentage
  // mode when ALL columns specify their own width, not applied partially.
  width?: number;
  // 2026-09-23 ("add column line grid and segment whole table") — marks
  // the first column of a logical group (e.g. Portfolio Allocation's
  // Price/Avg Price/P&L% cluster); GenericTable draws a stronger
  // divider before it than the plain `gridLines` borders between other
  // columns. Only meaningful when `gridLines` is also passed — ignored
  // (no visual change) on every other page's table, which doesn't opt in.
  groupStart?: boolean;
}

export const NSE_SCREENER_COLS: Col[] = [
  { key: "symbol", label: "Symbol", align: "left" },
  { key: "name", label: "Name", align: "left" },
  { key: "sector", label: "Sector", align: "left" },
  { key: "price", label: "Price", render: (r) => <PriceLink symbol={r.symbol} value={r.price} /> },
  { key: "change_pct", label: "Change %", render: (r) => <Signed v={r.change_pct} digits={1} /> },
  { key: "weekly_pct", label: "Weekly %", render: (r) => <Signed v={r.weekly_pct} digits={1} /> },
  { key: "monthly_pct", label: "Monthly %", render: (r) => <Signed v={r.monthly_pct} digits={1} /> },
  { key: "three_month_pct", label: "3Month %", render: (r) => <Signed v={r.three_month_pct} digits={1} /> },
  { key: "yearly_pct", label: "Yearly %", render: (r) => <Signed v={r.yearly_pct} digits={1} /> },
  { key: "rsi_d", label: "RSI(D)", render: (r) => fmtNum(r.rsi_d, 1) },
  { key: "rsi_w", label: "RSI(W)", render: (r) => fmtNum(r.rsi_w, 1) },
  { key: "rsi_m", label: "RSI(M)", render: (r) => fmtNum(r.rsi_m, 1) },
  { key: "three_week_green", label: "3W Green", render: (r) => (r.three_week_green ? <span className="text-emerald-600 font-semibold">Y</span> : "") },
];

// Generic cross-type comparator for click-to-sort — rows are
// Record<string, any> (each screener has its own row shape), so this
// has to handle numbers, strings, booleans (true-first when
// descending, since a checkmark-style column like "3W Green" reads
// naturally that way), and null/undefined (always sorts last,
// regardless of direction — an unknown value isn't "lowest").
function compareVals(a: any, b: any): number {
  const aNil = a === null || a === undefined || a === "";
  const bNil = b === null || b === undefined || b === "";
  if (aNil && bNil) return 0;
  if (aNil) return 1;
  if (bNil) return -1;
  if (typeof a === "boolean" || typeof b === "boolean") return (a ? 1 : 0) - (b ? 1 : 0);
  const an = typeof a === "number" ? a : parseFloat(a);
  const bn = typeof b === "number" ? b : parseFloat(b);
  if (!Number.isNaN(an) && !Number.isNaN(bn)) return an - bn;
  return String(a).localeCompare(String(b));
}

// Star toggle rendered inline in the Symbol cell — tap to add, tap
// again to remove (2026-08-23, "instead of checkbox... put a button
// next [to] company name under symbol col with a tap/untap"). Not a
// Watchlist-only control: renders wherever `watchlist` is passed to
// GenericTable, i.e. every screener page.
export function WatchlistStar({ active, onToggle, symbol, held }: { active: boolean; onToggle: (symbol: string) => void; symbol: string; held?: boolean }) {
  // 2026-11-01 ("yellow if still in holdings, else green"): yellow = in your holdings (whether or not it is also on the watchlist);
  // green = on the watchlist but NOT in your holdings (not bought yet, or sold); grey outline = neither. Clicking still toggles the watchlist only.
  const state = held ? (active ? "held and on your watchlist" : "in your holdings") : active ? "on your watchlist, not in your holdings" : "";
  const title = state ? `${symbol} — ${state}. Click to ${active ? "remove from" : "add to"} the watchlist.` : `Add ${symbol} to watchlist`;
  const color = held ? "text-yellow-400" : active ? "text-emerald-500" : "text-slate-300 hover:text-amber-400";
  return (
    <button
      onClick={(e) => {
        e.stopPropagation();
        onToggle(symbol);
      }}
      title={title}
      className={`mr-1 leading-none align-middle ${color}`}
    >
      {held || active ? "★" : "☆"}
    </button>
  );
}

// See GenericTable's `gridLines` prop and Col's `groupStart` field —
// no line before the first column ever; a strong divider before a
// `groupStart` column; a thin one before every other column, but only
// when the table opted into `gridLines` at all.
function gridLineClass(gridLines: boolean, c: Col, i: number): string {
  if (i === 0) return "";
  if (c.groupStart) return "border-l-2 border-slate-300";
  return gridLines ? "border-l border-slate-200" : "";
}

export interface WatchlistControl {
  set: Set<string>;
  toggle: (symbol: string) => void;
  held?: Set<string>; // symbols currently in the portfolio (latest PF snapshot) — drives the star colour
}

const PAGE_ROWS = 150;

export function GenericTable({
  rows,
  cols,
  navigate,
  watchlist,
  emptyMessage = "No data yet for this screener — run its script to push results.",
  // 2026-09-23 ("add column line grid and segment whole table") — opt-in
  // per page (Portfolio Allocation passes this; no other screener does),
  // so this never changes any other table's look. Draws a thin divider
  // between every column, and a stronger one before any column marked
  // `groupStart` on its Col.
  gridLines = false,
  // 2026-09-26 (Sector Directory, deep-linked from FII Trend) — seeds
  // the sector filter's initial value instead of always starting at
  // "All". Read once at mount only (a plain useState initializer, not
  // a controlled prop) — a caller that wants to change it after the
  // fact remounts this component with a new `key`, the same pattern
  // already used to reset internal state elsewhere in this app, rather
  // than this component taking on a fully controlled sector prop.
  initialSector,
  // Reports the rows exactly as shown (after the name/sector filters and the
  // header sort) — callers keep it in a ref, so no re-render is triggered.
  onSortedRows,
  // optional per-row class (e.g. a background tint); callers that pass nothing look exactly as before
  rowClassName,
  // no inner vertical scroll box: the table grows to its full height and the PAGE scrolls (all rows rendered)
  fullHeight = false,
  // hides the name/sector filter bar (a page that shows several tables under one shared search, e.g. Watchlist's group sections)
  hideFilters = false,
  // opt-in floor for the table's width in px: below it the table scrolls sideways instead of squeezing columns narrower than their headers (Blockbuster Results, 2026-11-04, "columns overlapping")
  minWidth,
  noChart,
}: {
  rows: Record<string, any>[];
  cols: Col[];
  navigate: (t: string) => void;
  watchlist?: WatchlistControl;
  emptyMessage?: string;
  gridLines?: boolean;
  initialSector?: string;
  onSortedRows?: (rows: Record<string, any>[]) => void;
  rowClassName?: (row: Record<string, any>) => string;
  fullHeight?: boolean;
  hideFilters?: boolean;
  minWidth?: number;
  noChart?: boolean; // no 📈 in the symbol cell (US tickers, or a page with its own chart column)
}) {
  const [q, setQ] = useState("");
  const [sector, setSector] = useState(initialSector ?? "All");
  const [sortKey, setSortKey] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  // Progressive rendering (2026-10-04, "look more into performance"): All
  // Technicals has ~3,400 rows x ~12 columns = 84K DOM nodes, and ticking one
  // filter re-rendered all of it (tens of seconds, tab frozen). Only the first
  // PAGE_ROWS are in the DOM; more are added as the table is scrolled near its
  // bottom, and a new filter/sort starts from the top again. Small tables
  // (under PAGE_ROWS) behave exactly as before. Sorting, filtering and the
  // "N shown" count still work on the full list.
  const [visibleCount, setVisibleCount] = useState(PAGE_ROWS);

  // Auto-detected — only screeners whose rows carry a sector field
  // (all of them do, as of 2026-08-23) show this filter at all.
  const sectors = useMemo(() => {
    const set = new Set<string>();
    for (const r of rows) if (r.sector) set.add(String(r.sector));
    return Array.from(set).sort();
  }, [rows]);

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return rows.filter((r) => {
      if (sector !== "All" && r.sector !== sector) return false;
      if (needle && !String(r.symbol ?? "").toLowerCase().includes(needle) && !String(r.name ?? "").toLowerCase().includes(needle)) return false;
      return true;
    });
  }, [rows, q, sector]);

  const sorted = useMemo(() => {
    if (!sortKey) return filtered;
    const copy = [...filtered];
    copy.sort((a, b) => {
      // 2026-10-02 ("many values are blank") — blank cells must sort LAST in
      // either direction. compareVals already puts them last ascending, but
      // flipping its result for "desc" floated every blank to the TOP, so a
      // sparse column (Market Cap outside the NSE-750, any detector screener)
      // looked empty on a descending sort.
      const av = a[sortKey];
      const bv = b[sortKey];
      const aNil = av === null || av === undefined || av === "";
      const bNil = bv === null || bv === undefined || bv === "";
      if (aNil || bNil) return aNil && bNil ? 0 : aNil ? 1 : -1;
      const cmp = compareVals(av, bv);
      return sortDir === "desc" ? -cmp : cmp;
    });
    return copy;
  }, [filtered, sortKey, sortDir]);

  useEffect(() => {
    onSortedRows?.(sorted);
  }, [sorted, onSortedRows]);
  useEffect(() => {
    setVisibleCount(PAGE_ROWS);
  }, [sorted]);

  // 2026-09-20 ("also columns must be equidistant") — previously only
  // switched to fixed/equal-width mode when EVERY column explicitly
  // set its own `width` (opted in by a page like Portfolio Allocation,
  // which needs its two tables' columns to line up — see that width
  // comment on Col itself); every other GenericTable consumer (most
  // screener tabs) fell back to the browser's natural content-based
  // auto-fit, which is what made Smart Money's Name column balloon
  // while Price/Signal stayed narrow. Now equal-width is the default
  // whenever a page hasn't opted into its own explicit split, rather
  // than an opt-in-only feature.
  const widthPct = cols.every((c) => c.width !== undefined) ? null : 100 / cols.length;
  const colWidth = (c: Col) => (widthPct !== null ? widthPct : c.width!);

  function clickHeader(key: string) {
    if (key === sortKey) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else {
      setSortKey(key);
      // Symbol/Name/Sector read naturally A-first; every numeric-ish
      // momentum column (returns, RSI, score...) reads naturally
      // biggest-first — matches Summary.tsx's per-column default.
      setSortDir(key === "symbol" || key === "name" || key === "sector" ? "asc" : "desc");
    }
  }

  if (rows.length === 0) {
    return <div className="text-slate-500 text-sm py-10 text-center border border-slate-200 rounded">{emptyMessage}</div>;
  }

  return (
    <>
      {!hideFilters && (
      <div className="flex items-center gap-3 mb-3">
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="🔍 Filter by name/ticker"
          className="border border-slate-300 rounded px-3 py-1.5 text-sm w-56"
        />
        {sectors.length > 0 && (
          <select value={sector} onChange={(e) => setSector(e.target.value)} className="border border-slate-300 rounded px-2 py-1.5 text-sm text-slate-700">
            <option value="All">All sectors</option>
            {sectors.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        )}
        <span className="text-xs text-slate-400">{sorted.length} shown</span>
      </div>
      )}
      {/* max-h + overflow-y-auto + thead sticky top-0 — a plain
          overflow-x-auto wrapper (no height cap) still gets treated by
          the browser as the sticky positioning containing block and
          overlaps the first row instead of sticking to the page
          (verified live 2026-08-23 before landing the original fix). */}
      <div
        className={`overflow-x-auto rounded-lg border border-slate-200 ${fullHeight ? "" : "overflow-y-auto max-h-[75vh]"}`}
        onScroll={(e) => {
          const el = e.currentTarget;
          if (visibleCount < sorted.length && el.scrollTop + el.clientHeight > el.scrollHeight - 600) setVisibleCount((n) => Math.min(sorted.length, n + PAGE_ROWS));
        }}
      >
        <table className="w-full text-sm border-collapse" style={{ tableLayout: "fixed", minWidth }}>
          <thead className="bg-slate-50 text-slate-500 text-xs sticky top-0 z-10">
            <tr>
              {cols.map((c, i) => (
                <th
                  key={c.key}
                  className={`px-2 py-2 whitespace-nowrap ${c.align === "left" ? "text-left" : "text-center"} ${gridLineClass(gridLines, c, i)}`}
                  style={{ width: `${colWidth(c)}%` }}
                >
                  <button onClick={() => clickHeader(c.key)} title={c.title} className={`hover:text-slate-800 ${sortKey === c.key ? "text-slate-800 font-semibold" : ""}`}>
                    {c.label} {sortKey === c.key ? (sortDir === "desc" ? "▼" : "▲") : ""}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {(() => {
              // 2026-09-15 ("whats wrong here" — a screenshot of Portfolio
              // Allocation showing the same handful of rows repeated in a
              // cycle) — a THIRD instance of the same duplicate-React-key
              // reconciliation bug the two comments below already
              // describe, this time from portfolioAllocation: two rows
              // can legitimately share both symbol AND sector (e.g. the
              // same company held as two separate lots across two
              // exchanges/products — confirmed live, ACE as a BSE holding
              // + a same-day NSE position both resolve to the identical
              // "ACE-Capital Goods" key). Rather than adding yet another
              // one-off field check to the fallback chain every time a
              // new screener hits this, this counts each computed key as
              // it's used and appends a disambiguating suffix on any
              // repeat — guarantees uniqueness unconditionally, so no
              // future collision (of any shape) can trigger this class of
              // bug again. Purely a React reconciliation identity, never
              // rendered, so this changes no visible behavior.
              const seenKeys = new Map<string, number>();
              return sorted.slice(0, fullHeight ? sorted.length : visibleCount).map((r, i) => {
              const sym = String(r.symbol ?? i);
              // Symbol alone isn't a safe React key here: sectorStockAlpha
              // (Stocks vs Sector) legitimately pushes the same stock
              // twice — once under its industry, once under a theme it
              // also belongs to (e.g. SONACOMS under both "Automobile and
              // Auto Components" and "Manufacturing") — so two rows can
              // share a symbol. A duplicate React key breaks
              // reconciliation: the header's sort state updates fine, but
              // React can't correctly re-map DOM rows to the new order,
              // so the visible rows silently stop tracking the sort
              // (confirmed live 2026-08-30 sorting Stocks vs Sector by
              // Sector — arrow updated, rows didn't move). r.sector makes
              // the key unique per (symbol, sector) pair for every
              // screener that carries one, without needing an index (an
              // index-based key would be unique but changes every sort/
              // filter, forcing needless remounts of every row).
              //
              // 2026-09-13 ("some problem on switching between tables
              // under strategic page") — Strategic Alpha's own row shape
              // has neither a real per-row symbol nor a sector: every
              // ratio row shares the literal placeholder symbol="—" (a
              // derived ratio isn't a tradable ticker) with no sector
              // field at all, so ALL FOUR ratio rows collapsed onto the
              // exact same key "—" — confirmed live as duplicated/
              // leaking rows across the India/International/Ratios
              // toggle (the same class of duplicate-key reconciliation
              // bug the comment above already describes, just a
              // different screener triggering it). Strategic Alpha rows
              // DO carry their own unique "asset" name (e.g. "Gold (INR,
              // ~MCX GOLD1!)") — checked live, no other screener in this
              // file uses a field called "asset" — so it's checked FIRST
              // as the most specific, always-unique-when-present key.
              const baseKey = r.asset !== undefined ? r.asset : r.sector !== undefined ? `${sym}-${r.sector}` : sym;
              const seenCount = seenKeys.get(baseKey) ?? 0;
              seenKeys.set(baseKey, seenCount + 1);
              const rowKey = seenCount === 0 ? baseKey : `${baseKey}-dup${seenCount}`;
              return (
                <tr key={rowKey} className={`border-t border-slate-100 hover:bg-slate-50 ${rowClassName ? rowClassName(r) : ""}`}>
                  {cols.map((c, i) => (
                    <td
                      key={c.key}
                      className={`px-2 py-2 whitespace-nowrap overflow-hidden text-ellipsis ${c.align === "left" ? "text-left" : "text-center"} ${
                        c.key === "symbol" ? "font-semibold text-indigo-600" : "tabular-nums"
                      } ${gridLineClass(gridLines, c, i)}`}
                      style={{ width: `${colWidth(c)}%` }}
                      title={c.key === "sector" ? String(r[c.key] ?? "") : undefined}
                    >
                      {c.key === "symbol" ? (
                        <>
                          {watchlist && <WatchlistStar active={watchlist.set.has(sym)} onToggle={watchlist.toggle} symbol={sym} held={watchlist.held?.has(sym)} />}
                          <button onClick={() => navigate(String(r.symbol))} className="hover:underline">
                            {r.symbol}
                          </button>
                          {!noChart && <ChartLink symbol={sym} />}
                          <ScreenerInLink symbol={sym} />
                        </>
                      ) : c.render ? (
                        c.render(r)
                      ) : (
                        String(r[c.key] ?? "—")
                      )}
                    </td>
                  ))}
                </tr>
              );
              });
            })()}
          </tbody>
        </table>
        {!fullHeight && visibleCount < sorted.length && (
          <div className="text-center text-xs text-slate-500 py-2 border-t border-slate-100">
            Showing {visibleCount} of {sorted.length} —{" "}
            <button onClick={() => setVisibleCount((n) => Math.min(sorted.length, n + PAGE_ROWS * 4))} className="text-indigo-600 hover:underline">
              show more
            </button>{" "}
            ·{" "}
            <button onClick={() => setVisibleCount(sorted.length)} className="text-indigo-600 hover:underline">
              show all (slow)
            </button>
          </div>
        )}
      </div>
    </>
  );
}
