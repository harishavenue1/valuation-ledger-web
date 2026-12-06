import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useData, useScreeners } from "../App";
import { rsTone } from "../lib/rsRating";
import { Col, fmtNum, GenericTable, PriceLink, ScreenerLoading, Signed } from "../components/ScreenerTable";
import { useWatchlist } from "../lib/useWatchlist";

// 2026-12-06 — "add one page for buyTrigger with RS relative strength over CNX500, if periods 16, 33, 52 all above 0".
// bharatTrader's Relative Strength indicator, (stock / stock[L]) / (Nifty 500 / Nifty 500[L]) - 1, at L = 16, 33 and 52 weeks. The Technical page's
// scan computes it for every stock (chartistRs rows: rs_16w / rs_33w / rs_52w, in %); a stock is a buy trigger when all three are above zero,
// i.e. it has beaten the Nifty 500 over the short, medium and long look-back at once. Nothing is computed in the browser.
const tv = (s: string) => `https://www.tradingview.com/chart/?symbol=NSE%3A${encodeURIComponent(s)}&interval=W`;
const rsCell = (v: number | null | undefined) => (v == null ? <span className="text-slate-300">—</span> : <span className={v > 0 ? "text-emerald-600 font-semibold" : "text-red-500"}>{v > 0 ? "+" : ""}{fmtNum(v, 1)}</span>);

const COLS: Col[] = (() => {
  const W: (Col & { w: number })[] = [
    { w: 8, key: "symbol", label: "Symbol", align: "left", render: (r) => (
      <a href={tv(r.symbol)} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} className="font-medium text-indigo-700 hover:underline" title={`Open ${r.symbol} on TradingView`}>{r.symbol} ↗{r.mine ? <span className="ml-1 text-emerald-600" title="You hold it">●</span> : null}</a>) },
    { w: 2.6, key: "chart", label: "Chart", title: "Open this stock in the Charts page (its two Relative Strength panes show the same numbers)", render: (r) => <Link to={`/portfolio-charts/${encodeURIComponent(r.symbol)}?list=technical`} onClick={(e) => e.stopPropagation()} className="text-indigo-600 hover:underline">📈</Link> },
    { w: 12, key: "name", label: "Name", align: "left" },
    { w: 9, key: "sector", label: "Sector", align: "left" },
    { w: 5.5, key: "price", label: "Price", title: "Last close; click to open the chart on TradingView", render: (r) => <PriceLink symbol={r.symbol} value={r.price} /> },
    { w: 6, key: "market_cap_cr", label: "Mcap (Cr)", render: (r) => (r.market_cap_cr == null ? "—" : fmtNum(r.market_cap_cr, 0)) },
    { w: 5.2, key: "rs_16w", label: "RS 16W %", title: "Relative Strength vs the Nifty 500 over 16 weeks: how much more (or less) the stock gained than the index", render: (r) => rsCell(r.rs_16w) },
    { w: 5.2, key: "rs_33w", label: "RS 33W %", title: "Relative Strength vs the Nifty 500 over 33 weeks", render: (r) => rsCell(r.rs_33w) },
    { w: 5.2, key: "rs_52w", label: "RS 52W %", title: "Relative Strength vs the Nifty 500 over 52 weeks", render: (r) => rsCell(r.rs_52w) },
    { w: 5.2, key: "rs_min", label: "Weakest %", title: "The lowest of the three: how far above zero the stock is on its weakest look-back", render: (r) => (r.rs_min == null ? <span className="text-slate-300">—</span> : <span className="font-semibold">{fmtNum(r.rs_min, 1)}</span>) },
    { w: 4.4, key: "rs_3m", label: "RS 3M", title: "Technical page: percentile (1-99) of the 3-month return among the NSE 750", render: (r) => (r.rs_3m == null ? "—" : <span className={`font-semibold ${rsTone(r.rs_3m)}`}>{r.rs_3m}</span>) },
    { w: 4.2, key: "change_pct", label: "Day %", render: (r) => <Signed v={r.change_pct} digits={1} /> },
    { w: 4.2, key: "pct_3m", label: "3M %", render: (r) => <Signed v={r.pct_3m} digits={1} /> },
    { w: 4.6, key: "pct_from_ath", label: "vs ATH %", title: "Distance from the all-time high", render: (r) => <Signed v={r.pct_from_ath} digits={1} /> },
    { w: 6.2, key: "status", label: "Setup", align: "left", title: "Technical page setup: Breakout, Ready, In base, Extended or No base", render: (r) => (r.status ? <span className="text-[11px] whitespace-nowrap">{r.status}</span> : <span className="text-slate-300">—</span>) },
  ];
  const total = W.reduce((t, c) => t + c.w, 0);
  return W.map(({ w, ...c }) => ({ ...c, width: (w / total) * 100 }));
})();

type Chip = "trigger" | "two" | "all" | "mine";
const CHIPS: [Chip, string][] = [["trigger", "All three above 0"], ["two", "Two of three"], ["all", "All 750"], ["mine", "My stocks"]];

export default function BuyTrigger() {
  const { bundle } = useData();
  const navigate = useNavigate();
  const watchlist = useWatchlist();
  const { ready } = useScreeners(["chartistRs", "portfolioAllocation"]);
  const [chip, setChip] = useState<Chip>("trigger");
  const tech: any = bundle.momentum_screeners.chartistRs;
  const owned = useMemo(() => new Set(((bundle.momentum_screeners.portfolioAllocation?.rows ?? []) as any[]).filter((r) => !r.is_fund).map((r) => r.symbol as string)), [bundle.momentum_screeners.portfolioAllocation]);
  // the same stock list as the Technical page's "All 750" (the NSE 750); a stock without 52 weeks of stored history has no RS figure yet and shows dashes
  const all = useMemo(
    () =>
      ((tech?.rows ?? []) as any[])
        .filter((r) => r.in750 !== false)
        .map((r) => {
          const rs = [r.rs_16w, r.rs_33w, r.rs_52w] as (number | null | undefined)[];
          const full = rs.every((x) => x != null);
          return { ...r, rs_min: full ? Math.min(...(rs as number[])) : null, n_pos: rs.filter((x) => x != null && x > 0).length, full, mine: owned.has(r.symbol) };
        })
        .sort((a, b) => (b.rs_min ?? -1e9) - (a.rs_min ?? -1e9) || (b.rs_3m ?? 0) - (a.rs_3m ?? 0)),
    [tech, owned],
  );
  const pick = (c: Chip) => all.filter((r) => (c === "trigger" ? r.full && r.n_pos === 3 : c === "two" ? r.full && r.n_pos === 2 : c === "mine" ? r.mine : true));
  const rows = useMemo(() => pick(chip), [all, chip]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!ready) return <ScreenerLoading label="Buy Trigger" />;
  const b = tech?.bench ?? {};
  return (
    <div>
      <div className="flex flex-wrap items-baseline gap-2 mb-1">
        <h1 className="text-xl font-semibold">🔔 Buy Trigger</h1>
        <span className="text-slate-500 text-sm">stocks that beat the Nifty 500 over 16, 33 and 52 weeks, all at once</span>
      </div>
      <p className="text-xs text-slate-500 mb-3">
        Relative Strength is bharatTrader's indicator: (stock ÷ stock L weeks ago) ÷ (Nifty 500 ÷ Nifty 500 L weeks ago) − 1, shown here in %. A positive number means the stock gained more than the index over that look-back.
        A buy trigger is all three (16W, 33W, 52W) above zero. {all.length ? `${pick("trigger").length} of ${all.length} stocks on the Technical page's list pass (prices to ${tech?.as_of}).` : ""}
        {b["16w"] != null ? ` Nifty 500 over the same windows: ${b["16w"]}% (16W), ${b["33w"]}% (33W), ${b["52w"]}% (52W).` : ""} Click a heading to sort. Educational — not advice.
      </p>
      {!all.some((r) => r.full) ? (
        <div className="text-sm text-slate-500 border border-slate-200 rounded p-6 text-center">The Technical page's latest refresh does not carry the 16/33/52-week numbers yet. Refresh it from its own page (the daily technicals run), then come back.</div>
      ) : (
        <>
          <div className="flex flex-wrap gap-1.5 mb-2 text-xs">
            {CHIPS.map(([k, l]) => (
              <button key={k} onClick={() => setChip(k)} className={`px-2.5 py-0.5 rounded-full border ${chip === k ? "bg-indigo-600 text-white border-indigo-600" : "border-slate-300 text-slate-600 hover:border-slate-400"}`}>
                {l} ({pick(k).length})
              </button>
            ))}
          </div>
          <GenericTable rows={rows} cols={COLS} navigate={navigate} minWidth={1200} fullHeight watchlist={watchlist} emptyMessage="No stock matches this filter right now." />
        </>
      )}
    </div>
  );
}
