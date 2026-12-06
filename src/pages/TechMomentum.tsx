import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useData, useScreeners } from "../App";
import { rsTone } from "../lib/rsRating";
import { Col, fmtNum, GenericTable, PriceLink, ScreenerLoading, Signed } from "../components/ScreenerTable";

// 2026-12-06 — "we have ready technicals with RS value and Momentum with Ranks, lets have one more page with Mix of Tech+Mom, list all the Mom stocks with RS
// value from Tech page". Every stock the Sharpe Momentum ranking passes (key sharpeMomentum) joined, by symbol, to its row on the Technical page (key chartistRs,
// the NSE-750 table with the 3-month RS). Nothing is computed from prices here; the only new number is the Mix rank, our own blend described in its header.
const tv = (s: string) => `https://www.tradingview.com/chart/?symbol=NSE%3A${encodeURIComponent(s)}&interval=W`;
const ZONE: Record<string, string> = { "Top 30": "text-emerald-600 border-emerald-600", "Hold zone": "text-amber-600 border-amber-600" };

const COLS: Col[] = (() => {
  const W: (Col & { w: number })[] = [
    { w: 7.5, key: "symbol", label: "Symbol", align: "left", render: (r) => (
      <a href={tv(r.symbol)} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} className="font-medium text-indigo-700 hover:underline" title={`Open ${r.symbol} on TradingView`}>{r.symbol} ↗{r.mine ? <span className="ml-1 text-emerald-600" title="You hold it">●</span> : null}</a>) },
    { w: 11, key: "name", label: "Name", align: "left" },
    { w: 8, key: "sector", label: "Sector", align: "left" },
    { w: 5, key: "price", label: "Price", title: "Last close (the date of the momentum ranking); click to open the chart on TradingView", render: (r) => <PriceLink symbol={r.symbol} value={r.price} /> },
    { w: 6.5, key: "zone", label: "Zone", align: "left", title: "Momentum zone: Top 30 = the strategy buys it; Hold zone (31-75) = kept if already held", render: (r) => <span className={`text-[11px] px-1.5 py-0.5 rounded-full border whitespace-nowrap ${ZONE[r.zone] ?? ""}`}>{r.zone}</span> },
    { w: 4.4, key: "mom_rank", label: "Mom #", title: "Rank on the Sharpe Momentum page (12-month return / volatility)", render: (r) => <span className="font-semibold">{r.mom_rank}</span> },
    { w: 4.6, key: "sharpe", label: "Sharpe", title: "12-month return divided by volatility (the Momentum page's score)", render: (r) => fmtNum(r.sharpe, 2) },
    { w: 4.8, key: "ret_1y", label: "12M %", title: "12-month return", render: (r) => <Signed v={r.ret_1y} digits={0} /> },
    { w: 4.4, key: "vol", label: "Vol %", title: "Annualised volatility of daily returns over 12 months", render: (r) => fmtNum(r.vol, 0) },
    { w: 4.4, key: "rs_3m", label: "RS 3M", title: "Technical page: percentile (1-99) of the 3-month return among the NSE 750", render: (r) => (r.rs_3m == null ? "—" : <span className={`font-semibold ${rsTone(r.rs_3m)}`}>{r.rs_3m}</span>) },
    { w: 4.6, key: "rs_chg_4w", label: "RS Δ4W", title: "Technical page: change in the 3M RS over four weeks", render: (r) => <Signed v={r.rs_chg_4w} digits={0} /> },
    { w: 4.6, key: "rs_rating", label: "RS Rating", title: "Technical page: composite RS Rating (All Technicals)", render: (r) => (r.rs_rating == null ? "—" : <span className={rsTone(r.rs_rating)}>{r.rs_rating}</span>) },
    { w: 4.6, key: "rs_rank", label: "RS #", title: "Rank of the 3M RS inside this list (1 = strongest), ties share their average", render: (r) => r.rs_rank },
    { w: 4.8, key: "mix_rank", label: "Mix #", title: "Our own blend, nothing external: the average of Mom # and RS # inside this list, ranked (lowest average = 1). Ties go to the better Mom #.", render: (r) => <span className="font-semibold text-indigo-700">{r.mix_rank}</span> },
    { w: 4.2, key: "w_pct_1w", label: "1W %", render: (r) => <Signed v={r.w_pct_1w} digits={1} /> },
    { w: 4.2, key: "w_pct_1m", label: "1M %", render: (r) => <Signed v={r.w_pct_1m} digits={1} /> },
    { w: 4.2, key: "pct_3m", label: "3M %", render: (r) => <Signed v={r.pct_3m} digits={1} /> },
    { w: 4.6, key: "pct_from_ath", label: "vs ATH %", title: "Distance from the all-time high", render: (r) => <Signed v={r.pct_from_ath} digits={1} /> },
    { w: 6.2, key: "status", label: "Setup", align: "left", title: "Technical page setup: Breakout, Ready, In base, Extended or No base", render: (r) => (r.status ? <span className="text-[11px] whitespace-nowrap">{r.status}</span> : <span className="text-slate-300">—</span>) },
    { w: 4.6, key: "phase", label: "Leg", align: "left", title: "Move since the 3M RS last crossed 80: Early / Mid / Late", render: (r) => (r.phase ? <span className={r.phase === "Late" ? "text-orange-600" : "text-emerald-700"}>{r.phase}</span> : "—") },
  ];
  const total = W.reduce((t, c) => t + c.w, 0);
  return W.map(({ w, ...c }) => ({ ...c, width: (w / total) * 100 }));
})();

type Chip = "all" | "top30" | "hold" | "rs80" | "both" | "mine";
const CHIPS: [Chip, string][] = [["all", "All"], ["top30", "Top 30"], ["hold", "Hold zone"], ["rs80", "RS 3M 80+"], ["both", "Top 30 and RS 80+"], ["mine", "My stocks"]];

export default function TechMomentum() {
  const { bundle } = useData();
  const navigate = useNavigate();
  const { ready } = useScreeners(["sharpeMomentum", "chartistRs", "portfolioAllocation"]);
  const [chip, setChip] = useState<Chip>("all");
  const mom: any = bundle.momentum_screeners.sharpeMomentum;
  const tech: any = bundle.momentum_screeners.chartistRs;
  const owned = useMemo(() => new Set(((bundle.momentum_screeners.portfolioAllocation?.rows ?? []) as any[]).filter((r) => !r.is_fund).map((r) => r.symbol as string)), [bundle.momentum_screeners.portfolioAllocation]);
  const all = useMemo(() => {
    const t = new Map<string, any>(((tech?.rows ?? []) as any[]).map((r) => [r.symbol, r]));
    const rows = ((mom?.rows ?? []) as any[]).map((m) => {
      const x = t.get(m.symbol) ?? {};
      return { ...x, ...m, name: m.name || x.name, sector: x.sector || m.industry, mom_rank: m.rank, zone: m.rank <= (mom.target ?? 30) ? "Top 30" : m.rank <= (mom.worst_rank ?? 75) ? "Hold zone" : "Below 75", mine: owned.has(m.symbol), has_tech: !!t.get(m.symbol) };
    });
    // RS # inside this list: the 3M RS high to low, ties sharing their average place; a stock with no RS goes last
    const sorted = [...rows].sort((a, b) => (b.rs_3m ?? -1) - (a.rs_3m ?? -1));
    sorted.forEach((r, i) => {
      if (r.rs_3m == null) { r.rs_rank = sorted.length; return; }
      const same = sorted.filter((o) => o.rs_3m === r.rs_3m);
      r.rs_rank = Math.round((same.reduce((t, o) => t + sorted.indexOf(o) + 1, 0) / same.length) * 10) / 10;
      void i;
    });
    [...rows].sort((a, b) => a.mom_rank + a.rs_rank - (b.mom_rank + b.rs_rank) || a.mom_rank - b.mom_rank).forEach((r, i) => { r.mix_rank = i + 1; });
    return rows.sort((a, b) => a.mom_rank - b.mom_rank);
  }, [mom, tech, owned]);
  const rows = useMemo(() => all.filter((r) => (chip === "top30" ? r.zone === "Top 30" : chip === "hold" ? r.zone === "Hold zone" : chip === "rs80" ? (r.rs_3m ?? 0) >= 80 : chip === "both" ? r.zone === "Top 30" && (r.rs_3m ?? 0) >= 80 : chip === "mine" ? r.mine : true)), [all, chip]);
  if (!ready) return <ScreenerLoading label="Tech + Momentum" />;
  const missing = all.filter((r) => !r.has_tech).length;
  return (
    <div>
      <div className="flex flex-wrap items-baseline gap-2 mb-1">
        <h1 className="text-xl font-semibold">🧩 Tech + Momentum</h1>
        <span className="text-slate-500 text-sm">every stock the Sharpe Momentum ranking passes, with its relative strength and setup from the Technical page</span>
      </div>
      <p className="text-xs text-slate-500 mb-3">
        {all.length} momentum stocks (prices to {mom?.as_of}); technicals from the scan of {tech?.as_of}. Join by symbol; nothing is recomputed here. Click a heading to sort.
        <b> Mix #</b> is our own blend: the average of the momentum rank and the RS rank inside this list.{missing ? ` ${missing} stock${missing === 1 ? "" : "s"} not on the Technical page show a dash.` : ""}
        {" "}Refresh either source from its own page; this page only reads them. Educational — not advice.
      </p>
      <div className="flex flex-wrap gap-1.5 mb-2 text-xs">
        {CHIPS.map(([k, l]) => (
          <button key={k} onClick={() => setChip(k)} className={`px-2.5 py-0.5 rounded-full border ${chip === k ? "bg-indigo-600 text-white border-indigo-600" : "border-slate-300 text-slate-600 hover:border-slate-400"}`}>
            {l} ({all.filter((r) => (k === "top30" ? r.zone === "Top 30" : k === "hold" ? r.zone === "Hold zone" : k === "rs80" ? (r.rs_3m ?? 0) >= 80 : k === "both" ? r.zone === "Top 30" && (r.rs_3m ?? 0) >= 80 : k === "mine" ? r.mine : true)).length})
          </button>
        ))}
      </div>
      <GenericTable rows={rows} cols={COLS} navigate={navigate} minWidth={1200} fullHeight emptyMessage="No momentum stocks yet: run the ranking on the Momentum page first." />
    </div>
  );
}
