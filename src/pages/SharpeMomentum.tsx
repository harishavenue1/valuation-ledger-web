import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useData, useScreeners } from "../App";
import RunButton from "../components/RunButton";
import { ScreenerLoading } from "../components/ScreenerTable";
import { BLUE, Chart, Legend, ORANGE, Stat, ts } from "./Ratios";
import backtest from "../data/sharpeMomentumBacktest.json";
import ledger from "../data/sharpeLedger.json";
import { api } from "../lib/api";

// 2026-12-05 — "can we build this backtest strategy with details in our app" (Momo India Screener, public backtest #1, "Sharpe 12 Month Top 500
// Universe"). Today's ranking is computed here from the stored NSE files by the strategy's rules (api/_sharpe_momentum.py, updated by Run now only);
// the published results are Momo's own numbers, saved in src/data/sharpeMomentumBacktest.json (read 5 Dec 2026).

interface Ranked { symbol: string; name: string; industry: string; rank: number; price: number; sharpe: number; ret_1y: number; vol: number; vs_ema200: number; from_ath: number; median_cr: number; circuits: number }
interface Other { symbol: string; name: string; fails: string[]; sharpe: number | null; ret_1y: number | null }
type Zone = "buy" | "hold" | "out";

const TARGET = 30, WORST = 75;
const zoneOf = (rank: number): Zone => (rank <= TARGET ? "buy" : rank <= WORST ? "hold" : "out");
const ZONE_TEXT: Record<Zone, string> = { buy: "Top 30", hold: "Hold zone", out: "Below 75" };
const ZONE_CLASS: Record<Zone, string> = { buy: "text-emerald-600 border-emerald-600", hold: "text-amber-600 border-amber-600", out: "text-slate-500 border-slate-400" };
const TABS: [string, string][] = [["ranking", "Today's ranking"], ["rules", "Rules"], ["results", "Published results"], ["log", "Rebalance log"]];
const pctText = (v: number, d = 1) => `${v > 0 ? "+" : ""}${v.toFixed(d)}%`;
const day = (d: string) => new Date(d.slice(0, 10) + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
const inr = (v: number) => (v >= 1e7 ? `₹${(v / 1e7).toFixed(2)} Cr` : `₹${(v / 1e5).toFixed(2)} L`);
const num = (v: number, d = 2) => v.toLocaleString("en-IN", { maximumFractionDigits: d, minimumFractionDigits: d });

const theirs = new Map(backtest.open_positions.map((p) => [p.symbol, p]));

export default function SharpeMomentum() {
  const { bundle } = useData();
  const { ready } = useScreeners(["sharpeMomentum", "portfolioAllocation"]);
  const [params, setParams] = useSearchParams();
  const tab = TABS.find(([k]) => k === params.get("tab"))?.[0] ?? "ranking";
  const entry: any = bundle.momentum_screeners.sharpeMomentum;
  const owned = useMemo(() => new Set(((bundle.momentum_screeners.portfolioAllocation?.rows ?? []) as any[]).filter((r) => !r.is_fund).map((r) => r.symbol as string)), [bundle.momentum_screeners.portfolioAllocation]);
  if (!ready) return <ScreenerLoading label="Momentum" />;
  return (
    <div>
      <div className="flex flex-wrap items-baseline gap-2 mb-1">
        <h1 className="text-xl font-semibold">🚀 Sharpe Momentum</h1>
        <span className="text-slate-500 text-sm">Momo India's 12-month Sharpe strategy: today's picks from your data, its rules and its published backtest</span>
      </div>
      <div role="tablist" aria-label="Momentum sections" className="flex gap-1 overflow-x-auto overflow-y-hidden whitespace-nowrap border-b border-slate-200 mb-3">
        {TABS.map(([k, l]) => (
          <button key={k} role="tab" aria-selected={tab === k} onClick={() => setParams({ tab: k }, { replace: true })}
            className={`px-3 py-1.5 text-sm -mb-px border-b-2 ${tab === k ? "border-indigo-600 text-indigo-600 font-semibold" : "border-transparent text-slate-500 hover:text-slate-700"}`}>{l}</button>
        ))}
      </div>
      {tab === "ranking" && <Ranking entry={entry} owned={owned} />}
      {tab === "rules" && <Rules entry={entry} />}
      {tab === "results" && <Results />}
      {tab === "log" && <RebalanceLog />}
    </div>
  );
}

function Ranking({ entry, owned }: { entry: any; owned: Set<string> }) {
  const [filter, setFilter] = useState<"all" | "buy" | "hold" | "mine" | "theirs">("all");
  const [find, setFind] = useState("");
  const rows: Ranked[] = entry?.rows ?? [];
  const others: Other[] = entry?.others ?? [];
  const rankOf = useMemo(() => new Map(rows.map((r) => [r.symbol, r.rank])), [rows]);
  const chip = (on: boolean) => `px-2 py-0.5 rounded-full border text-xs ${on ? "bg-indigo-600 text-white border-indigo-600" : "border-slate-300 text-slate-600 hover:border-slate-400"}`;
  if (!rows.length) {
    return (
      <div className="text-sm text-slate-500 py-8">
        <div className="mb-2">No ranking yet.</div>
        <RunButton screener="sharpeMomentum" />
      </div>
    );
  }
  const t = find.trim().toLowerCase();
  const shown = rows.filter((r) =>
    (filter === "all" || (filter === "buy" && r.rank <= TARGET) || (filter === "hold" && r.rank > TARGET && r.rank <= WORST) || (filter === "mine" && owned.has(r.symbol)) || (filter === "theirs" && theirs.has(r.symbol)))
    && (!t || r.symbol.toLowerCase().includes(t) || r.name.toLowerCase().includes(t) || r.industry.toLowerCase().includes(t)));
  const lookup = t.length >= 2 ? others.filter((o) => o.symbol.toLowerCase().includes(t) || o.name.toLowerCase().includes(t)).slice(0, 6) : [];
  const mine = [...owned].filter((s) => rankOf.has(s) || others.some((o) => o.symbol === s));
  const mineIn = mine.filter((s) => rankOf.has(s));
  const mineOut = others.filter((o) => owned.has(o.symbol));
  const first = entry.funnel?.[0]?.left ?? 500;
  // how the backtest's own 30 holdings (3 Dec) sit in today's ranking: a check that these rules were read correctly
  const theirRanks = backtest.open_positions.map((p) => rankOf.get(p.symbol) ?? null);
  const inTop = theirRanks.filter((r) => r != null && r <= TARGET).length, inHold = theirRanks.filter((r) => r != null && r > TARGET && r <= WORST).length;
  const maxCr = Math.max(...rows.map((r) => r.median_cr));

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 mb-1 text-xs text-slate-500">
        <span>Prices to <b className="text-slate-700">{day(entry.as_of)}</b>; universe: {entry.universe} stocks of the Nifty 500 ({entry.universe_source}).</span>
        <RunButton screener="sharpeMomentum" />
        <span>Updates only when you press it.</span>
      </div>
      <p className="text-xs text-slate-500 mb-3">
        Stocks are ranked by <b>12-month return ÷ volatility</b> after the strategy's filters. It buys the <b>top {TARGET}</b> in equal parts once a month and sells a holding only when it drops <b>below rank {WORST}</b> or fails a filter.
        This is today's list under those rules, not an instruction. See the Rules tab for what is the strategy's own and what is read from it.
      </p>
      <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] mb-3">
        <div className="rounded-lg border border-slate-200 bg-white p-3">
          <div className="text-xs font-semibold text-slate-700 mb-1.5">How the {first} stocks narrow down</div>
          {entry.funnel.map((f: { step: string; left: number }) => (
            <div key={f.step} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)_36px] items-center gap-2 text-xs py-0.5">
              <span className="text-slate-600 truncate" title={f.step}>{f.step}</span>
              <span className="block h-2.5 rounded-sm" style={{ width: `${Math.max(1, (f.left / first) * 100)}%`, background: BLUE }} />
              <span className="text-right tabular-nums text-slate-700">{f.left}</span>
            </div>
          ))}
        </div>
        <div className="rounded-lg border border-slate-200 bg-white p-3 text-xs text-slate-600 space-y-1.5">
          <div className="text-xs font-semibold text-slate-700">Against your holdings and the backtest's</div>
          <p><b className="text-slate-800">{mineIn.length}</b> of your {owned.size} stocks pass the rules today
            ({mineIn.filter((s) => (rankOf.get(s) ?? 999) <= TARGET).length} in the top {TARGET}, {mineIn.filter((s) => (rankOf.get(s) ?? 0) > TARGET && (rankOf.get(s) ?? 999) <= WORST).length} in the hold zone).
            {mineOut.length > 0 && <> {mineOut.length} more are in the Nifty 500 but fail a rule.</>} The rest are outside the Nifty 500.</p>
          <p>Cross-check: of the <b className="text-slate-800">{backtest.open_positions.length}</b> stocks the published backtest holds (to {day(backtest.source.data_through)}),
            <b className="text-slate-800"> {inTop}</b> are in this top {TARGET} and <b className="text-slate-800">{inHold}</b> more in the hold zone. Small differences are expected: their run uses the index membership of each date and their own price data.</p>
          {mineOut.length > 0 && (
            <details>
              <summary className="cursor-pointer text-slate-500">Your Nifty 500 stocks that fail a rule</summary>
              <ul className="mt-1 space-y-0.5">
                {mineOut.map((o) => <li key={o.symbol}><b className="text-slate-700">{o.symbol}</b>: {o.fails.join("; ")}</li>)}
              </ul>
            </details>
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 mb-2 text-xs">
        <button className={chip(filter === "all")} onClick={() => setFilter("all")}>All {rows.length}</button>
        <button className={chip(filter === "buy")} onClick={() => setFilter("buy")}>Top {TARGET}</button>
        <button className={chip(filter === "hold")} onClick={() => setFilter("hold")}>Ranks {TARGET + 1} to {WORST}</button>
        <button className={chip(filter === "mine")} onClick={() => setFilter("mine")}>Stocks I own</button>
        <button className={chip(filter === "theirs")} onClick={() => setFilter("theirs")} title="The 30 stocks the published backtest held on its last day">Backtest holds</button>
        <input value={find} onChange={(e) => setFind(e.target.value)} placeholder="Search name, symbol or industry" className="border border-slate-300 rounded px-2 py-0.5 bg-white w-56" />
        <span className="text-slate-500">{shown.length} shown</span>
      </div>
      {lookup.length > 0 && (
        <div className="rounded-lg border border-amber-600/50 bg-white p-2 mb-2 text-xs text-slate-600">
          <b className="text-slate-700">Not in the list:</b>
          <ul className="mt-0.5 space-y-0.5">{lookup.map((o) => <li key={o.symbol}><b className="text-slate-700">{o.symbol}</b> ({o.name}): {o.fails.join("; ")}{o.sharpe != null ? ` · Sharpe return ${o.sharpe}, 12-month return ${o.ret_1y}%` : ""}</li>)}</ul>
        </div>
      )}
      <div className="overflow-auto max-h-[max(24rem,calc(100vh-24rem))] rounded-lg border border-slate-200 bg-white">
        <table className="w-full text-[13px] min-w-[62rem]">
          <thead className="sticky top-0 z-10 bg-slate-50 text-xs text-slate-500">
            <tr>
              {["#", "Stock", "Industry", "Price", "Sharpe return", "12M return", "Volatility", "vs 200 EMA", "From ATH", "Traded ₹ Cr/day", "Circuits", "Zone", "You", "Backtest"].map((h, i) => (
                <th key={h} className={`px-2 py-2 font-semibold whitespace-nowrap ${i === 1 || i === 2 ? "text-left" : "text-center"}`}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => {
              const z = zoneOf(r.rank), edge = r.rank === TARGET + 1 || r.rank === WORST + 1;
              return (
                <tr key={r.symbol} className={`hover:bg-slate-50 h-9 ${edge ? "border-t-2 border-slate-400" : "border-t border-slate-100"}`}>
                  <td className="px-2 text-center tabular-nums text-slate-500">{r.rank}</td>
                  <td className="px-2 text-left whitespace-nowrap">
                    <a href={`https://www.tradingview.com/chart/?symbol=NSE%3A${encodeURIComponent(r.symbol)}`} target="_blank" rel="noreferrer" className="font-medium text-indigo-700 hover:underline" title={r.name}>{r.symbol} ↗</a>
                    <span className="ml-1.5 text-[11px] text-slate-400 hidden xl:inline">{r.name.length > 26 ? r.name.slice(0, 25) + "…" : r.name}</span>
                  </td>
                  <td className="px-2 text-left text-xs text-slate-500 whitespace-nowrap max-w-[11rem] truncate" title={r.industry}>{r.industry}</td>
                  <td className="px-2 text-center tabular-nums">₹{num(r.price, r.price >= 1000 ? 0 : 2)}</td>
                  <td className="px-2 text-center tabular-nums font-semibold">{r.sharpe.toFixed(2)}</td>
                  <td className="px-2 text-center tabular-nums text-emerald-600">{pctText(r.ret_1y, 0)}</td>
                  <td className="px-2 text-center tabular-nums">{r.vol.toFixed(0)}%</td>
                  <td className="px-2 text-center tabular-nums">{pctText(r.vs_ema200, 0)}</td>
                  <td className="px-2 text-center tabular-nums" title="Distance below the highest price ever recorded, split-adjusted">{r.from_ath >= -0.5 ? "at high" : `${r.from_ath.toFixed(0)}%`}</td>
                  <td className="px-2 text-center tabular-nums">
                    <span className="inline-block h-1.5 rounded-sm align-middle mr-1" style={{ width: `${Math.max(2, (Math.log10(r.median_cr + 1) / Math.log10(maxCr + 1)) * 36)}px`, background: BLUE }} />{r.median_cr.toLocaleString("en-IN", { maximumFractionDigits: 0 })}
                  </td>
                  <td className="px-2 text-center tabular-nums text-slate-500">{r.circuits}</td>
                  <td className="px-2 text-center"><span className={`rounded border px-1.5 text-[11px] font-semibold ${ZONE_CLASS[z]}`}>{ZONE_TEXT[z]}</span></td>
                  <td className="px-2 text-center text-xs">{owned.has(r.symbol) ? <b className="text-emerald-600">own</b> : <span className="text-slate-300">—</span>}</td>
                  <td className="px-2 text-center text-xs" title={theirs.has(r.symbol) ? `Held by the published backtest since ${day(theirs.get(r.symbol)!.entry_date!)}` : undefined}>{theirs.has(r.symbol) ? <b className="text-indigo-600">held</b> : <span className="text-slate-300">—</span>}</td>
                </tr>
              );
            })}
            {!shown.length && <tr><td colSpan={14} className="px-3 py-6 text-sm text-slate-500">Nothing matches.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Rules({ entry }: { entry: any }) {
  const s = backtest.settings as Record<string, any>;
  const rebalance = `${s.rebalance_frequency === "monthly" ? "Once a month" : s.rebalance_frequency}, on day ${s.rebalance_day} of the month`;
  const Block = ({ title, items }: { title: string; items: [string, string, ("theirs" | "ours")?][] }) => (
    <div className="rounded-lg border border-slate-200 bg-white p-3">
      <div className="text-sm font-semibold text-slate-800 mb-1.5">{title}</div>
      <dl className="grid grid-cols-[minmax(0,10rem)_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
        {items.map(([k, v, who]) => (
          <div key={k} className="contents">
            <dt className="text-slate-500">{k}</dt>
            <dd className="text-slate-700">{v}{who === "ours" && <span className="ml-1 text-[10px] text-amber-600" title="Their page does not spell this out; this is how this page reads it">our reading</span>}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
  return (
    <div>
      <p className="text-xs text-slate-500 mb-3">
        From <a className="underline" href={backtest.source.url} target="_blank" rel="noreferrer">{backtest.source.name}</a> and its <a className="underline" href={backtest.source.method_url} target="_blank" rel="noreferrer">methodology</a>, read on {day(backtest.source.retrieved)}.
        Where their page leaves something open, the line is marked <span className="text-amber-600">our reading</span>.
      </p>
      <div className="grid gap-3 lg:grid-cols-2">
        <Block title="What is ranked" items={[
          ["Universe", "Nifty 500 (their run uses the members of each past date; this page uses today's list)"],
          ["Ranking", "12-month return divided by the volatility of daily returns, highest first", "ours"],
          ["Volatility", "Standard deviation of daily returns over the same 12 months, scaled to a year. The scaling cannot change the order.", "ours"],
          ["Prices", "Adjusted for splits, bonuses and demergers (the app's own adjustments here)"],
        ]} />
        <Block title="What is left out first" items={[
          ["Trend", `Adjusted close above its ${s.above_ema_200 ? "200-day" : ""} exponential average`],
          ["12-month return", `More than ${Number(s.minimum_return_one_year).toFixed(0)}%`],
          ["All-time high", `Close less than ${s.away_from_high_all_time}% below it (strictly inside)`],
          ["Liquidity", `Median daily traded value over the year at least ${inr(s.median_volume_one_year)}`],
          ["Circuits", `At most ${s.circuits_one_year} sessions in the year with a move of exactly 4.99, 5, 9.99, 10, 19.99 or 20%`],
          ["Series", "Both EQ and BE series allowed"],
          ["Not used", "Beta, P/E, market-cap, price limits, positive-days and the extra moving-average filters are all switched off"],
        ]} />
        <Block title="The portfolio" items={[
          ["Size", `Up to ${s.max_stocks_to_hold} stocks, equal weight (no trimming of winners between decisions)`],
          ["Decision", rebalance],
          ["Entry", `The best-ranked stocks that pass fill any open slot`],
          ["Exit", `A holding is sold only when it falls below rank ${s.worst_rank_held} or fails a filter`],
          ["Open slots", `With fewer than ${s.max_stocks_to_hold} qualifying stocks the empty slots stay in cash, earning ${Number(s.cash_return_rate).toFixed(0)}% a year`],
          ["No stop-loss, no market filter", "No stop-loss, and no move to cash when the market falls"],
        ]} />
        <Block title="How trades are assumed to happen" items={[
          ["Fill", s.execute_next_trading_day ? "At the next trading day's adjusted close, after the decision" : "At the decision day's close"],
          ["Circuit-limit days", s.skip_circuit_trades ? "A trade is skipped on a circuit day" : "Trades are made anyway"],
          ["Demergers", s.exit_before_demerger ? "Sold one session before the ex-date" : "Held through"],
          ["Charges", `STT ${s.stt_rate}%, exchange ${s.transaction_charges_rate}%, SEBI ${s.sebi_charges_rate}%, GST ${s.gst_rate}%, stamp duty ${s.stamp_charges_rate}% on buys, no brokerage`],
          ["Start", `${inr(Number(s.initial_capital))} on ${day(s.start_date)}`],
        ]} />
      </div>
      <div className="rounded-lg border border-slate-200 bg-white p-3 mt-3 text-xs text-slate-600 space-y-1.5">
        <div className="text-sm font-semibold text-slate-800">What this page does, and does not</div>
        <p>It applies these rules to today's prices from this app's own stored NSE files. It does <b>not</b> re-run the {day(s.start_date)} to {day(backtest.metrics.end_date)} backtest: the app's price store starts in mid-2021, and it has no record of which stocks were in the Nifty 500 on each past date.</p>
        <p>The published results on the next tab are Momo India's own and could not be checked here: their daily value line and trade list are download-only for the account that ran the test.</p>
        {entry?.as_of && <p>This ranking uses {entry.universe} Nifty 500 stocks with prices to {day(entry.as_of)}. A stock with under a year of prices cannot be ranked yet.</p>}
      </div>
    </div>
  );
}

function Results() {
  const m = backtest.metrics, b = backtest.benchmark, c = backtest.closed as Record<string, number>;
  const initial = Number((backtest.settings as any).initial_capital);
  const final = Number(m.final_value);
  const cagr = m.cagr * 100, edge = cagr - b.cagr * 100;
  const roll = backtest.rolling as Record<string, any>;
  const card = (k: string, v: string, sub?: string) => (
    <div className="rounded-lg border border-slate-200 bg-white p-3">
      <div className="text-[11px] text-slate-500">{k}</div>
      <div className="text-lg font-semibold tabular-nums text-slate-800">{v}</div>
      {sub && <div className="text-[11px] text-slate-500">{sub}</div>}
    </div>
  );
  const series = (key: string) => {
    const r = roll[key];
    return [
      { label: "Strategy", color: BLUE, points: (r.strategy as [string, number][]).map(([d, v]) => ({ t: ts(d), v })) },
      { label: b.name, color: ORANGE, width: 1.5, points: (r.benchmark as [string, number][]).map(([d, v]) => ({ t: ts(d), v })) },
    ];
  };
  const trades = (list: any[], title: string) => (
    <div className="rounded-lg border border-slate-200 bg-white p-3 min-w-0">
      <div className="text-sm font-semibold text-slate-800 mb-1">{title}</div>
      <table className="w-full text-xs">
        <thead className="text-slate-500"><tr><th className="text-left font-semibold">Stock</th><th className="font-semibold">In</th><th className="font-semibold">Out</th><th className="font-semibold">Days</th><th className="text-right font-semibold">Return</th><th className="text-right font-semibold">Net P&amp;L</th></tr></thead>
        <tbody>{list.map((t) => (
          <tr key={t.symbol + t.entry_date} className="border-t border-slate-100 h-7">
            <td className="font-medium text-slate-700">{t.symbol}</td><td className="text-center text-slate-500">{t.entry_date?.slice(0, 7)}</td><td className="text-center text-slate-500">{t.exit_date ? t.exit_date.slice(0, 7) : "open"}</td>
            <td className="text-center tabular-nums text-slate-500">{t.holding_days}</td>
            <td className={`text-right tabular-nums ${t.pnl_pct >= 0 ? "text-emerald-600" : "text-red-600"}`}>{pctText(t.pnl_pct, 0)}</td>
            <td className={`text-right tabular-nums ${t.net_pnl >= 0 ? "text-emerald-600" : "text-red-600"}`}>{inr(Math.abs(t.net_pnl))}{t.net_pnl < 0 ? " loss" : ""}</td>
          </tr>))}
        </tbody>
      </table>
    </div>
  );
  return (
    <div>
      <p className="text-xs text-slate-500 mb-3">
        Momo India's own results, {day(m.start_date)} to {day(m.end_date)}, read from <a className="underline" href={backtest.source.url} target="_blank" rel="noreferrer">their public page</a> on {day(backtest.source.retrieved)}.
        A back-test is a rule run on past data: it says what would have happened, with hindsight in how the rules were chosen. Compared here with the {b.name} index, the benchmark in the link you shared.
      </p>
      <div className="grid gap-2 grid-cols-2 md:grid-cols-4 xl:grid-cols-6 mb-3">
        {card("CAGR", `${cagr.toFixed(1)}%`, `${b.name}: ${(b.cagr * 100).toFixed(1)}%`)}
        {card("Growth", `${(final / initial).toFixed(1)}×`, `${inr(initial)} to ${inr(final)}; index ${b.final_multiple.toFixed(1)}×`)}
        {card("Worst fall", `${(Number(m.max_drawdown) * 100).toFixed(1)}%`, `${day(m.max_drawdown_start_date)} to ${day(m.max_drawdown_end_date)}; index ${(b.max_drawdown * 100).toFixed(1)}%`)}
        {card("Sharpe / Sortino", `${Number(m.sharpe_ratio).toFixed(2)} / ${Number(m.sortino_ratio).toFixed(2)}`, "after a 6% cash rate")}
        {card("Winning trades", `${Number(m.winners_percentage).toFixed(1)}%`, `${m.total_trades} trades; profit factor ${m.profit_factor}`)}
        {card("Charges paid", inr(Number(m.total_charges_paid)), `${((Number(m.total_charges_paid) / initial) * 100).toFixed(0)}% of the starting capital`)}
      </div>
      <div className="rounded-lg border border-slate-200 bg-white p-3 mb-3 text-xs text-slate-600 space-y-1">
        <div className="text-sm font-semibold text-slate-800">Against its benchmark</div>
        <p>The strategy grew <b className="text-slate-800">{cagr.toFixed(1)}%</b> a year against <b className="text-slate-800">{(b.cagr * 100).toFixed(1)}%</b> for the {b.name}: <b className="text-slate-800">{edge >= 0 ? "+" : ""}{edge.toFixed(1)} points</b> a year over {((new Date(m.end_date).getTime() - new Date(m.start_date).getTime()) / 3.156e10).toFixed(1)} years.
          The worst fall was {Math.abs(Number(m.max_drawdown) * 100).toFixed(1)}% for the strategy ({day(m.max_drawdown_start_date)} to {day(m.max_drawdown_end_date)}) and {Math.abs(b.max_drawdown * 100).toFixed(1)}% for the index ({day(b.dd_start)} to {day(b.dd_end)}).</p>
        <p>Rolling returns, strategy against index: median {roll.one_year.strategy_stats.median}% against {roll.one_year.benchmark_stats.median}% over one year, {roll.three_year.strategy_stats.median}% against {roll.three_year.benchmark_stats.median}% over three, {roll.five_year.strategy_stats.median}% against {roll.five_year.benchmark_stats.median}% over five.
          The strategy was ahead of the index in {roll.one_year.beat_benchmark_pct}%, {roll.three_year.beat_benchmark_pct}% and {roll.five_year.beat_benchmark_pct}% of those windows.</p>
      </div>
      <div className="grid gap-3 lg:grid-cols-3 mb-3">
        {[["one_year", "1 year"], ["three_year", "3 years"], ["five_year", "5 years"]].map(([k, l]) => (
          <div key={k} className="rounded-lg border border-slate-200 bg-white p-3 min-w-0">
            <div className="flex flex-wrap gap-1 mb-1 items-baseline">
              <span className="text-sm font-semibold text-slate-800 mr-1">Rolling {l}, a year</span>
              <Stat k="lowest" v={`${roll[k].strategy_stats.lowest}%`} title={`Index: ${roll[k].benchmark_stats.lowest}%`} />
              <Stat k="median" v={`${roll[k].strategy_stats.median}%`} title={`Index: ${roll[k].benchmark_stats.median}%`} />
              <Stat k="highest" v={`${roll[k].strategy_stats.highest}%`} title={`Index: ${roll[k].benchmark_stats.highest}%`} />
              <Stat k="above 0" v={`${roll[k].strategy_stats.above_zero_pct}%`} title={`Index: ${roll[k].benchmark_stats.above_zero_pct}%`} />
            </div>
            <Chart label={`Rolling ${l} annualised return, strategy against ${b.name}`} lines={series(k)} from={0} height={190} />
            <Legend items={[{ label: "Strategy", color: BLUE }, { label: b.name, color: ORANGE }]} />
          </div>
        ))}
      </div>
      <div className="rounded-lg border border-slate-200 bg-white p-3 mb-3 text-xs text-slate-600">
        <div className="text-sm font-semibold text-slate-800 mb-1">The {c.count} closed trades</div>
        <p>{c.winners} won and {c.losers} lost ({c.winners_percentage}% winners). An average win was {inr(c.average_win)} and an average loss {inr(Math.abs(c.average_loss))}; positions were held {Math.round(c.average_holding_days)} days on average.
          Profit {inr(c.total_profit)}, loss {inr(c.total_loss)}, profit factor {c.profit_factor}. A win was on average {(c.average_win / Math.abs(c.average_loss)).toFixed(1)} times the size of a loss.</p>
      </div>
      <div className="grid gap-3 lg:grid-cols-2 mb-3">
        {trades(backtest.top_winners, "Biggest winners (net profit)")}
        {trades(backtest.top_losers, "Biggest losers (net loss)")}
      </div>
      <HeldOnDay />
    </div>
  );
}

// The backtest's 30 open positions in one table: click a heading to sort (buy date, days held, cost, now, return, weight).
type HeldKey = "symbol" | "entry_date" | "holding_days" | "buy_value" | "unrealized_value" | "pnl_pct" | "weight_pct";
const HELD_COLS: [HeldKey, string][] = [["symbol", "Stock"], ["entry_date", "Bought"], ["holding_days", "Days held"], ["buy_value", "Cost"], ["unrealized_value", "Now"], ["pnl_pct", "Return"], ["weight_pct", "Weight"]];

function HeldOnDay() {
  const [key, setKey] = useState<HeldKey>("entry_date");
  const [dir, setDir] = useState<1 | -1>(-1);
  const pos = backtest.open_positions;
  const rows = useMemo(() => [...pos].sort((a, b) => {
    const x: any = (a as any)[key], y: any = (b as any)[key];
    const c = typeof x === "string" ? x.localeCompare(y) : x - y;
    return (c || b.weight_pct - a.weight_pct) * (c ? dir : 1);
  }), [pos, key, dir]);
  const totalCost = pos.reduce((t, r) => t + r.buy_value, 0), totalNow = pos.reduce((t, r) => t + r.unrealized_value, 0);
  const click = (k: HeldKey) => { if (k === key) setDir((d) => (d === 1 ? -1 : 1)); else { setKey(k); setDir(k === "symbol" ? 1 : -1); } };
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-3">
      <div className="flex flex-wrap items-baseline gap-2 mb-1">
        <div className="text-sm font-semibold text-slate-800">What the backtest held on {day(backtest.source.data_through)}</div>
        <span className="text-[11px] text-slate-500">{pos.length} stocks, cost {inr(totalCost)}, now {inr(totalNow)} ({pctText((totalNow / totalCost - 1) * 100, 0)})</span>
      </div>
      <p className="text-[11px] text-slate-500 mb-2">Click a heading to sort. Each buy happens on a monthly decision day. A stock bought earlier carries a larger weight when it has risen, because nothing is trimmed. Cost is the amount paid; the page does not carry share counts or prices from their trade list.</p>
      <div className="overflow-x-auto">
        <table className="w-full table-fixed text-xs min-w-[40rem]">
          <thead className="text-slate-500">
            <tr>{HELD_COLS.map(([k, l]) => (
              <th key={k} aria-sort={key === k ? (dir === 1 ? "ascending" : "descending") : "none"} className="font-semibold text-center p-0">
                <button onClick={() => click(k)} className={`w-full py-1 hover:text-slate-800 ${key === k ? "text-indigo-600" : ""}`}>{l}{key === k && <span className="ml-0.5">{dir === -1 ? "▼" : "▲"}</span>}</button>
              </th>))}
            </tr>
          </thead>
          <tbody>{rows.map((p) => (
            <tr key={p.symbol} className="border-t border-slate-100 h-7 text-center">
              <td className="font-medium"><a href={`https://www.tradingview.com/chart/?symbol=NSE%3A${encodeURIComponent(p.symbol)}`} target="_blank" rel="noreferrer" className="text-indigo-700 hover:underline" title={`${p.name}: open the chart on TradingView`}>{p.symbol} ↗</a></td><td className="text-slate-500">{day(p.entry_date!)}</td><td className="tabular-nums text-slate-500">{p.holding_days}</td>
              <td className="tabular-nums text-slate-500">{inr(p.buy_value)}</td><td className="tabular-nums text-slate-500">{inr(p.unrealized_value)}</td>
              <td className={`tabular-nums ${p.pnl_pct >= 0 ? "text-emerald-600" : "text-red-600"}`}>{pctText(p.pnl_pct, 0)}</td><td className="tabular-nums">{p.weight_pct.toFixed(1)}%</td>
            </tr>))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ── Rebalance log ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
// What our reading of the rules would have bought and sold on each monthly decision day (src/data/sharpeLedger.json, built by scripts/build_sharpe_ledger.py
// on a weekend, never scheduled), next to Momo's real buys that day (only the stocks they still hold are known) and a place for the trades that really
// happened, saved in the database so the December 2026 row (and every later one) can be filled in when the data is there.
type Act = { bought: string; sold: string; note: string; at?: string };
type Lg = { symbol: string; rank: number | null; why?: string; sharpe?: number; ret_1y?: number };
const tv = (sym: string) => `https://www.tradingview.com/chart/?symbol=NSE%3A${encodeURIComponent(sym)}`;
const Sym = ({ s, rank, mark }: { s: string; rank?: number | null; mark?: boolean }) => (
  <a href={tv(s)} target="_blank" rel="noreferrer" className={`inline-block mr-2 hover:underline ${mark ? "text-emerald-700 font-semibold" : "text-indigo-700"}`} title={mark ? "Momo bought it too that day" : undefined}>{s}{rank ? <span className="text-slate-400"> #{rank}</span> : null}{mark ? " ✓" : ""}</a>
);

function ActualCell({ date, saved, onSaved }: { date: string; saved?: Act; onSaved: (d: Record<string, Act>) => void }) {
  const [v, setV] = useState<Act>({ bought: saved?.bought ?? "", sold: saved?.sold ?? "", note: saved?.note ?? "" });
  const [state, setState] = useState<"" | "saving" | "saved" | "error">("");
  useEffect(() => setV({ bought: saved?.bought ?? "", sold: saved?.sold ?? "", note: saved?.note ?? "" }), [saved?.bought, saved?.sold, saved?.note]);
  const save = () => {
    if (v.bought === (saved?.bought ?? "") && v.sold === (saved?.sold ?? "") && v.note === (saved?.note ?? "")) return;
    setState("saving");
    api.saveSharpeActual(date, v).then((r) => { onSaved(r.days); setState("saved"); }).catch(() => setState("error"));
  };
  const f = (k: "bought" | "sold" | "note", ph: string) => (
    <input value={v[k]} onChange={(e) => setV({ ...v, [k]: e.target.value })} onBlur={save} placeholder={ph} aria-label={`${ph} on ${date}`} maxLength={600}
      className="w-full text-xs border border-slate-200 rounded px-1 py-0.5 mb-0.5 bg-white" />
  );
  return (
    <div>
      {f("bought", "Bought")}{f("sold", "Sold")}{f("note", "Note")}
      <div className="text-[10px] h-3 text-slate-400">{state === "saving" ? "saving…" : state === "saved" ? "saved" : state === "error" ? <span className="text-red-600">not saved</span> : saved?.at ? `saved ${saved.at}` : ""}</div>
    </div>
  );
}

function RebalanceLog() {
  const [actual, setActual] = useState<Record<string, Act>>({});
  const [err, setErr] = useState(false);
  useEffect(() => { api.getSharpeActual().then((r) => setActual(r.days ?? {})).catch(() => setErr(true)); }, []);
  const rows = useMemo(() => [...ledger.rows].reverse() as any[], []);
  const dec = ledger.december_2026 as any;
  const symList = (l: Lg[], bt: string[] = [], showWhy = false) => l.length ? l.map((x) => (
    <span key={x.symbol}><Sym s={x.symbol} rank={x.rank} mark={bt.includes(x.symbol)} />{showWhy && x.why && !/^rank/.test(x.why) ? <span className="text-slate-400 mr-2">({x.why})</span> : null}</span>
  )) : <span className="text-slate-400">none</span>;
  const block = (title: string, d: any) => (
    <div className="rounded border border-slate-200 p-2 min-w-0">
      <div className="text-xs font-semibold text-slate-800 mb-1">{title}: {day(d.as_of)} <span className="font-normal text-slate-500">({d.eligible} stocks qualify)</span></div>
      <div className="text-xs text-slate-600 space-y-1">
        <div><b className="text-slate-700">Keep</b> {d.keep} of the 30 held</div>
        <div><b className="text-slate-700">Sell</b> {d.sell.length ? d.sell.map((x: Lg) => <span key={x.symbol}><Sym s={x.symbol} rank={x.rank} /><span className="text-slate-400 mr-2">({x.why})</span></span>) : <span className="text-slate-400">none</span>}</div>
        <div><b className="text-slate-700">Buy into {d.sell.length} empty {d.sell.length === 1 ? "slot" : "slots"}</b> {d.buy.length ? d.buy.map((x: Lg) => <Sym key={x.symbol} s={x.symbol} rank={x.rank} />) : <span className="text-slate-400">none</span>}</div>
        <div><b className="text-slate-700">Next in line</b> {d.top30_not_held.map((x: Lg) => <Sym key={x.symbol} s={x.symbol} rank={x.rank} />)}</div>
        <div><b className="text-slate-700">Held, outside the top 30</b> {d.held_outside_top30.map((x: Lg) => <Sym key={x.symbol} s={x.symbol} rank={x.rank} />)}</div>
      </div>
    </div>
  );
  return (
    <div>
      <p className="text-xs text-slate-500 mb-3">
        What the rules would have done on each monthly decision day (the first trading day of the month; the buy is filled the next trading day), from your own stored prices, and a place to record what really happened.
        Built {day(ledger.built)}; update it on a weekend with <code>scripts/build_sharpe_ledger.py</code>. Nothing here is scheduled.
      </p>
      <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 mb-3 text-xs text-slate-700 space-y-1">
        <div className="text-sm font-semibold text-slate-800">Assumptions</div>
        <p>The list is today's Nifty 500 for every past date, so stocks that have since dropped out are missing. Each month starts from the holdings this log reached the month before (its own path), not Momo's, so a past row will not match Momo's trades; the stocks Momo still holds and bought that day are marked ✓.</p>
        <p>A holding is sold when it ranks below {ledger.worst_rank} or fails a filter; the best-ranked stocks not held fill the empty slots up to {ledger.target}. The first row, {day(ledger.rows[0].decision)}, is the earliest date with a full year of stored prices. Before Sept 2024 an all-time high set before July 2021 can be missed for some stocks, which lets a few extra stocks qualify. Your stored prices are adjusted for splits and bonuses, so prices are left out.</p>
      </div>
      <div className="rounded-lg border border-indigo-300 bg-white p-3 mb-3">
        <div className="text-sm font-semibold text-slate-800 mb-1">December 2026: decision {day(dec.decision)}, fill {day(dec.fill)}, against Momo's 30 holdings</div>
        <p className="text-xs text-slate-500 mb-2">Momo's holdings on 3 Dec show no December buys. The log below starts from its own path; this box starts from Momo's real 30 stocks. JB Chemicals is not in today's Nifty 500 list and the store has no recent prices for it, so it cannot be scored.</p>
        <div className="grid gap-2 lg:grid-cols-2 mb-2">{block("On the decision day", dec.on_decision_day)}{block("On the latest day", dec.on_3_dec)}</div>
        <div className="max-w-xl"><div className="text-xs font-semibold text-slate-700 mb-1">What actually happened in December (fill in)</div>
          <ActualCell date={dec.decision} saved={actual[dec.decision]} onSaved={setActual} /></div>
      </div>
      {err && <p className="text-xs text-red-600 mb-2">The saved trades could not be loaded.</p>}
      <div className="overflow-x-auto">
        <table className="w-full table-fixed text-xs min-w-[56rem] bg-white rounded-lg border border-slate-200">
          <thead className="text-slate-500"><tr>{["Decision day", "Qualifying stocks", "Our rules bought", "Our rules sold", "Momo bought (still held)", "What actually happened"].map((h) => <th key={h} className="font-semibold text-left p-2">{h}</th>)}</tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.decision} className="border-t border-slate-100 align-top">
              <td className="p-2"><div className="font-medium text-slate-800">{day(r.decision)}</div><div className="text-slate-400">fill {r.fill ? day(r.fill) : "next trading day"}</div></td>
              <td className="p-2 tabular-nums text-slate-600">{r.eligible}{r.cash_slots ? <div className="text-slate-400">{r.cash_slots} slots in cash</div> : null}<div className="text-slate-400">{r.kept} kept</div></td>
              <td className="p-2">{symList(r.buys, r.backtest_buys)}</td>
              <td className="p-2">{symList(r.sells, [], true)}</td>
              <td className="p-2">{r.backtest_buys.length ? r.backtest_buys.map((s: string) => <Sym key={s} s={s} />) : <span className="text-slate-400">none known</span>}</td>
              <td className="p-2"><ActualCell date={r.decision} saved={actual[r.decision]} onSaved={setActual} /></td>
            </tr>))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
