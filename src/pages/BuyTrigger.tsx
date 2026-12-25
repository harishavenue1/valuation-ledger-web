import { useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useData, useScreeners } from "../App";
import { Col, fmtNum, GenericTable, ScreenerLoading } from "../components/ScreenerTable";
import { COLS as TECH_COLS } from "./ChartistScanner";
import { useWatchlist } from "../lib/useWatchlist";
import BuyTriggerSm from "./BuyTriggerSm";
import BuyTriggerZones from "./BuyTriggerZones";

// 2026-12-06 — "add one page for buyTrigger with RS relative strength over CNX500, if periods 16, 33, 52 all above 0".
// bharatTrader's Relative Strength indicator, (stock / stock[L]) / (Nifty 500 / Nifty 500[L]) - 1, at L = 16, 33 and 52 weeks. The Technical page's
// scan computes it for every stock (chartistRs rows: rs_16w / rs_33w / rs_52w, in %); a stock is a buy trigger when all three are above zero,
// i.e. it has beaten the Nifty 500 over the short, medium and long look-back at once. Nothing is computed in the browser.
const rsCell = (v: number | null | undefined) => (v == null ? <span className="text-slate-300">—</span> : <span className={v > 0 ? "text-emerald-600 font-semibold" : "text-red-500"}>{v > 0 ? "+" : ""}{fmtNum(v / 100, 2)}</span>);

// the Technical page's own columns (same definitions, same order), with the three Relative Strength columns and the verdict slotted in after RS 3M / RS Δ4W
const KEEP = ["symbol", "sector", "price", "rs_3m", "rs_chg_4w", "w_pct_1m", "pct_3m", "pct_from_ath", "pct_from_52w_high", "status"];
const COLS: Col[] = (() => {
  const base = KEEP.map((k) => TECH_COLS.find((c) => c.key === k)!).filter(Boolean);
  const rs = (key: string, label: string, weeks: string): Col => ({
    key, label, width: 4.6, title: `Relative Strength vs the Nifty 500 over ${weeks} weeks, as the indicator prints it: (stock ÷ stock ${weeks}W ago) ÷ (index ÷ index ${weeks}W ago) − 1, so 1.04 means 104% ahead of the index`, render: (r) => rsCell(r[key]),
  });
  const d1w = (key: string, label: string, weeks: string): Col => ({
    key, label, width: 4.6,
    title: `Change in RS ${weeks}W over the last week: today's RS ${weeks}W minus the same figure computed at last week's close. Positive = the stock gained on the Nifty 500 this week`,
    render: (r) => (r[key] == null ? <span className="text-slate-300">—</span> : <span className={r[key] > 0 ? "text-emerald-600" : r[key] < 0 ? "text-red-500" : "text-slate-500"}>{r[key] > 0 ? "+" : ""}{fmtNum(r[key] / 100, 2)}</span>),
  });
  const verdict: Col = {
    key: "verdict", label: "Verdict", align: "left", width: 5.6,
    title: "Triggered = Relative Strength vs the Nifty 500 is above zero on all three look-backs (16, 33 and 52 weeks). NA = it is not, or the stock has no 52 weeks of stored history yet.",
    render: (r) => (r.verdict === "Triggered" ? <span className="text-[11px] font-medium px-2 py-0.5 rounded-full border bg-emerald-50 text-emerald-700 border-emerald-300 whitespace-nowrap">Triggered</span> : <span className="text-[11px] text-slate-400">NA</span>),
  };
  const mom: Col = {
    key: "mom_rank", label: "Mom #", width: 4.4,
    title: "Rank on the Sharpe Momentum page (12-month return ÷ volatility, Nifty 500 stocks that pass its filters); a dash means the stock is not ranked there",
    render: (r) => (r.mom_rank == null ? <span className="text-slate-300">—</span> : <span className="font-semibold">{r.mom_rank}</span>),
  };
  const at = (k: string) => base.findIndex((c) => c.key === k) + 1;
  const cols = [...base];
  cols.splice(at("rs_chg_4w"), 0, rs("rs_16w", "RS 16W", "16"), rs("rs_33w", "RS 33W", "33"), rs("rs_52w", "RS 52W", "52"), d1w("rs_16w_d1w", "RS16 Δ1W", "16"), d1w("rs_33w_d1w", "RS33 Δ1W", "33"), d1w("rs_52w_d1w", "RS52 Δ1W", "52"), verdict, mom);
  // the text columns (symbol, name, sector) get a wider, equal share; every numeric column below shares one equal width
  const TEXT = new Set(["symbol", "sector"]);
  const wt = (c: Col) => (TEXT.has(c.key) ? 2.4 : 1);
  const total = cols.reduce((t, c) => t + wt(c), 0);
  return cols.map((c) => ({ ...c, width: +((wt(c) / total) * 100).toFixed(3) }));
})();

type Chip = "trigger" | "all" | "mine";
const CHIPS: [Chip, string][] = [["trigger", "Triggered"], ["all", "All 750"], ["mine", "My stocks"]];

export default function BuyTrigger() {
  const [params, setParams] = useSearchParams();
  const which = params.get("tab");
  const tab = (on: boolean) => `px-3 py-1.5 -mb-px border-b-2 ${on ? "border-indigo-600 text-indigo-600 font-medium" : "border-transparent text-slate-500 hover:text-slate-700"}`;
  return (
    <div>
      <div className="flex gap-1 mb-3 border-b border-slate-200 text-sm">
        <button className={tab(which !== "zones" && which !== "sm")} onClick={() => setParams({}, { replace: true })}>Relative strength</button>
        <button className={tab(which === "zones")} onClick={() => setParams({ tab: "zones" }, { replace: true })}>Demand / supply zones</button>
        <button className={tab(which === "sm")} onClick={() => setParams({ tab: "sm" }, { replace: true })}>SM entry zone</button>
      </div>
      {which === "zones" ? <BuyTriggerZones /> : which === "sm" ? <BuyTriggerSm /> : <RelativeStrength />}
    </div>
  );
}

function RelativeStrength() {
  const { bundle } = useData();
  const navigate = useNavigate();
  const watchlist = useWatchlist();
  const { ready } = useScreeners(["chartistRs", "portfolioAllocation", "sharpeMomentum"]);
  const [chip, setChip] = useState<Chip>("trigger");
  const tech: any = bundle.momentum_screeners.chartistRs;
  const owned = useMemo(() => new Set(((bundle.momentum_screeners.portfolioAllocation?.rows ?? []) as any[]).filter((r) => !r.is_fund).map((r) => r.symbol as string)), [bundle.momentum_screeners.portfolioAllocation]);
  // the same stock list as the Technical page's "All 750" (the NSE 750); a stock without 52 weeks of stored history has no RS figure yet and shows dashes
  const momRank = useMemo(() => new Map<string, number>((((bundle.momentum_screeners.sharpeMomentum as any)?.rows ?? []) as any[]).map((m) => [m.symbol as string, m.rank as number])), [bundle.momentum_screeners.sharpeMomentum]);
  const all = useMemo(
    () =>
      ((tech?.rows ?? []) as any[])
        .filter((r) => r.in750 !== false)
        .map((r) => {
          const rs = [r.rs_16w, r.rs_33w, r.rs_52w] as (number | null | undefined)[];
          const full = rs.every((x) => x != null);
          return { ...r, rs_min: full ? Math.min(...(rs as number[])) : null, full, verdict: full && (rs as number[]).every((x) => x > 0) ? "Triggered" : "NA", mine: owned.has(r.symbol), mom_rank: momRank.get(r.symbol) ?? null };
        })
        .sort((a, b) => (b.rs_min ?? -1e9) - (a.rs_min ?? -1e9) || (b.rs_3m ?? 0) - (a.rs_3m ?? 0)),
    [tech, owned, momRank],
  );
  const pick = (c: Chip) => all.filter((r) => (c === "trigger" ? r.verdict === "Triggered" : c === "mine" ? r.mine : true));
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
        Relative Strength is bharatTrader's indicator: (stock ÷ stock L weeks ago) ÷ (Nifty 500 ÷ Nifty 500 L weeks ago) − 1, shown as a plain number like TradingView's indicator (1.04 = +104%). A positive number means the stock gained more than the index over that look-back.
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
