import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useData, useScreeners } from "../App";
import RunButton from "../components/RunButton";
import { Col, fmtNum, GenericTable, PriceLink, ScreenerLoading } from "../components/ScreenerTable";
import { useWatchlist } from "../lib/useWatchlist";

// Buy Trigger -> SM entry zone: every NSE-750 stock within reach of its SmartMoney entry line on the WEEKLY chart. The scan (screener "smZone") runs the chart's own
// SmartMoney code on the stored NSE weekly bars, so a stock listed as "Entry this week" has the SM Entry marker on its weekly chart. This page only filters. Run by hand, no schedule.
const day = (d: string) => new Date(d + "T00:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const pill = (on: boolean) => `px-2.5 py-0.5 rounded-full border ${on ? "bg-indigo-600 text-white border-indigo-600" : "border-slate-300 text-slate-600 hover:border-slate-400"}`;
type Kind = "all" | "entry" | "fresh" | "not";
const KINDS: [Kind, string][] = [["all", "All"], ["entry", "Entry this week"], ["fresh", "Entered ≤ 4 weeks ago"], ["not", "Not in yet"]];

const COLS: Col[] = [
  { key: "symbol", label: "Symbol", align: "left", width: 12 },
  { key: "sector", label: "Sector", align: "left", width: 11 },
  { key: "list", label: "List", align: "left", width: 8, render: (r) => <span className="text-slate-500">{r.list}</span> },
  { key: "price", label: "Price", width: 8, render: (r) => <PriceLink symbol={r.symbol} value={r.price} /> },
  { key: "ch_top", label: "Entry line", width: 9, title: "Top of SmartMoney's neutral channel on the weekly chart: 40-week average + 0.618 × 40-week ATR", render: (r) => fmtNum(r.ch_top, 2) },
  { key: "dist_pct", label: "From line", width: 8, title: "Price against the entry line: + above it, − below it", render: (r) => <span className={r.dist_pct >= 0 ? "text-emerald-600" : "text-slate-600"}>{r.dist_pct > 0 ? "+" : ""}{fmtNum(r.dist_pct, 1)}%</span> },
  {
    key: "status", label: "SM status", align: "left", width: 15,
    title: "Entry this week = the SM Entry marker is on the latest weekly candle. Long = entered earlier and not exited. Flat / SM Sell = not in a long yet.",
    render: (r) =>
      r.status === "entry_now" ? <span className="text-[11px] font-medium px-2 py-0.5 rounded-full border bg-emerald-50 text-emerald-700 border-emerald-300 whitespace-nowrap">Entry this week</span>
      : r.status === "long" ? <span className="text-emerald-700 whitespace-nowrap">Long, {r.weeks_since}w</span>
      : r.status === "sell" ? <span className="text-red-500 whitespace-nowrap">SM Sell state</span>
      : <span className="text-slate-500 whitespace-nowrap">Flat</span>,
  },
  { key: "entry_date", label: "Entered", width: 9, title: "Week the current SM Entry fired", render: (r) => (r.entry_date ? <span className="whitespace-nowrap text-slate-500">{day(r.entry_date)}</span> : <span className="text-slate-300">—</span>) },
  { key: "ema_ok", label: "EMA10 > 20", width: 7, title: "Weekly EMA 10 above EMA 20: the momentum half of the entry condition", render: (r) => (r.ema_ok ? <span className="text-emerald-600">✓</span> : <span className="text-slate-400">✗</span>) },
  { key: "rs_3m", label: "RS 3M", width: 6, title: "RS 3M percentile from the Technical page (NSE 750)", render: (r) => (r.rs_3m == null ? <span className="text-slate-300">—</span> : r.rs_3m) },
  { key: "trigger", label: "RS trigger", width: 7, title: "Triggered = beats the Nifty 500 over 16, 33 and 52 weeks (the Relative strength tab)", render: (r) => (r.trigger ? <span className="text-[11px] font-medium px-2 py-0.5 rounded-full border bg-emerald-50 text-emerald-700 border-emerald-300 whitespace-nowrap">Triggered</span> : <span className="text-[11px] text-slate-400">NA</span>) },
];

export default function BuyTriggerSm() {
  const { bundle } = useData();
  const navigate = useNavigate();
  const watchlist = useWatchlist();
  const { ready } = useScreeners(["smZone", "chartistRs", "portfolioAllocation"]);
  const [within, setWithin] = useState(5);
  const [kind, setKind] = useState<Kind>("all");
  const [who, setWho] = useState<"all" | "held" | "watch">("all");
  if (!ready) return <ScreenerLoading label="SM entry zone" />;

  const scan: any = (bundle.momentum_screeners as any).smZone ?? {};
  const tech = new Map<string, any>((((bundle.momentum_screeners as any).chartistRs?.rows ?? []) as any[]).map((r) => [r.symbol, r]));
  const holdings = new Set(((bundle.momentum_screeners.portfolioAllocation?.rows ?? []) as any[]).filter((r) => !r.is_fund).map((r) => r.symbol as string));
  // held / watching as of now, not as of the scan
  const all: any[] = ((scan.rows ?? []) as any[]).map((r) => {
    const t = tech.get(r.symbol);
    const held = holdings.has(r.symbol);
    const watching = watchlist.set.has(r.symbol);
    return { ...r, held, watching, list: [held && "Held", watching && "Watch"].filter(Boolean).join(" · ") || "—", rs_3m: t?.rs_3m ?? null, trigger: !!t && [t.rs_16w, t.rs_33w, t.rs_52w].every((x) => x != null && x > 0) };
  });
  const isKind = (r: any, k: Kind) => k === "all" || (k === "entry" ? r.status === "entry_now" : k === "fresh" ? r.status === "entry_now" || (r.status === "long" && r.weeks_since <= 4) : r.status === "waiting" || r.status === "sell");
  const keep = (w: number, k: Kind, o: typeof who) => all.filter((r) => Math.abs(r.dist_pct) <= w && isKind(r, k) && (o === "all" || (o === "held" ? r.held : r.watching)));
  const rows = keep(within, kind, who);
  const ran = scan.ran_at ? new Date(scan.ran_at * 1000).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : null;

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 mb-1">
        <RunButton screener="smZone" />
        <span className="text-xs text-slate-500">
          {ran ? `Scanned ${ran}: ${scan.scanned} stocks to ${day(scan.as_of)}. ${scan.entry_now} with the SM Entry this week, ${scan.long_now} in a long state.` : "Not scanned yet. Press Run now (under a minute)."}
        </span>
      </div>
      <p className="text-xs text-slate-500 mb-3">
        SmartMoney (the indicator on your weekly chart): the entry line is the top of its neutral channel. An entry fires on a week that opens and closes above the line with the 10-week EMA over the 20-week EMA.
        This lists NSE 750 stocks close to that line, just above (entered) or just below (about to). It counts the week still in progress, as the chart does, so a signal can appear or vanish before Friday's close.
        Run it again for newer prices; it does not run by itself. Not a buy signal. Educational — not advice.
      </p>
      <div className="flex flex-wrap items-center gap-1.5 mb-2 text-xs">
        {[3, 5, 10, 20].map((w) => (
          <button key={w} onClick={() => setWithin(w)} className={pill(within === w)}>
            Within {w}% of the line ({keep(w, kind, who).length})
          </button>
        ))}
        <span className="mx-1 text-slate-300">|</span>
        {KINDS.map(([k, l]) => (
          <button key={k} onClick={() => setKind(k)} className={pill(kind === k)}>
            {l} ({keep(within, k, who).length})
          </button>
        ))}
        <span className="mx-1 text-slate-300">|</span>
        {([["all", "All"], ["held", "Holdings"], ["watch", "Watchlist"]] as const).map(([k, l]) => (
          <button key={k} onClick={() => setWho(k)} className={pill(who === k)}>
            {l}
          </button>
        ))}
      </div>
      <GenericTable rows={rows} cols={COLS} navigate={navigate} minWidth={1100} fullHeight watchlist={watchlist} emptyMessage={ran ? "No stock matches these filters." : "Nothing scanned yet."} />
    </div>
  );
}
