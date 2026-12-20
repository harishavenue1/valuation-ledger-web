import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useData, useScreeners } from "../App";
import RunButton from "../components/RunButton";
import { Col, fmtNum, GenericTable, PriceLink, ScreenerLoading } from "../components/ScreenerTable";
import { useWatchlist } from "../lib/useWatchlist";

// Buy Trigger -> Demand zones: holdings and watchlist stocks near a fresh (untested) weekly demand zone. The server scan (screener "zoneWatch") reads the
// same prices and rules as the chart's Zones button; this page only filters by distance. Run by hand, no schedule.
const day = (d: string) => new Date(d + "T00:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const num = (v: number) => fmtNum(v, 2);
const pill = (on: boolean) => `px-2.5 py-0.5 rounded-full border ${on ? "bg-indigo-600 text-white border-indigo-600" : "border-slate-300 text-slate-600 hover:border-slate-400"}`;

const COLS: Col[] = [
  { key: "symbol", label: "Symbol", align: "left", width: 12 },
  { key: "sector", label: "Sector", align: "left", width: 11 },
  { key: "list", label: "List", align: "left", width: 8, render: (r) => <span className="text-slate-500">{r.list}</span> },
  { key: "price", label: "Price", width: 7, render: (r) => <PriceLink symbol={r.symbol} value={r.price} /> },
  { key: "proximal", label: "Demand zone", width: 12, title: "Weekly demand zone: far line (stop side) to near line (price meets it first)", render: (r) => <span className="whitespace-nowrap">{num(r.distal)} – {num(r.proximal)}</span> },
  { key: "dist_pct", label: "Above zone", width: 8, title: "How far the price is above the zone's near line", render: (r) => (r.inside ? <span className="text-emerald-600 font-semibold whitespace-nowrap">In zone</span> : <>{fmtNum(r.dist_pct, 1)}%</>) },
  { key: "stop_pct", label: "To far line", width: 8, title: "Fall from today's price to the zone's far line: beyond it the zone is gone", render: (r) => <span className="text-red-500">−{fmtNum(r.stop_pct, 1)}%</span> },
  { key: "score", label: "Score", width: 6, title: "GTF trade score out of 7: freshness, strength of the move away, number of base candles", render: (r) => <span className={r.score >= 6 ? "font-semibold" : "text-slate-500"}>{r.score}/7</span> },
  { key: "vol", label: "Vol", width: 6, title: "Biggest volume on the move away, against the 20 weeks before (not part of GTF's score)", render: (r) => (r.vol == null ? <span className="text-slate-300">—</span> : <span className={r.vol >= 1.5 ? "font-semibold" : "text-slate-500"}>{r.vol}×</span>) },
  { key: "from", label: "Formed", width: 8, title: "First week of the zone", render: (r) => <span className="whitespace-nowrap text-slate-500">{day(r.from)}{r.left ? "" : " *"}</span> },
  { key: "rs_3m", label: "RS 3M", width: 6, title: "RS 3M percentile from the Technical page (NSE 750)", render: (r) => (r.rs_3m == null ? <span className="text-slate-300">—</span> : r.rs_3m) },
  { key: "trigger", label: "RS trigger", width: 8, title: "Triggered = beats the Nifty 500 over 16, 33 and 52 weeks (the other tab)", render: (r) => (r.trigger ? <span className="text-[11px] font-medium px-2 py-0.5 rounded-full border bg-emerald-50 text-emerald-700 border-emerald-300 whitespace-nowrap">Triggered</span> : <span className="text-[11px] text-slate-400">NA</span>) },
];

export default function BuyTriggerZones() {
  const { bundle } = useData();
  const navigate = useNavigate();
  const watchlist = useWatchlist();
  const { ready } = useScreeners(["zoneWatch", "chartistRs", "portfolioAllocation"]);
  const [within, setWithin] = useState(5);
  const [who, setWho] = useState<"all" | "held" | "watch">("all");
  const [strong, setStrong] = useState(false);
  if (!ready) return <ScreenerLoading label="Demand zones" />;

  const scan: any = (bundle.momentum_screeners as any).zoneWatch ?? {};
  const tech = new Map<string, any>((((bundle.momentum_screeners as any).chartistRs?.rows ?? []) as any[]).map((r) => [r.symbol, r]));
  const holdings = new Set(((bundle.momentum_screeners.portfolioAllocation?.rows ?? []) as any[]).filter((r) => !r.is_fund).map((r) => r.symbol as string));
  // held / watching as of now, not as of the scan
  const all: any[] = ((scan.rows ?? []) as any[]).map((r) => {
    const t = tech.get(r.symbol);
    const held = holdings.has(r.symbol);
    const watching = watchlist.set.has(r.symbol);
    return { ...r, held, watching, list: [held && "Held", watching && "Watch"].filter(Boolean).join(" · ") || "—", rs_3m: t?.rs_3m ?? null, trigger: !!t && [t.rs_16w, t.rs_33w, t.rs_52w].every((x) => x != null && x > 0) };
  }).filter((r) => r.held || r.watching);
  const keep = (w: number, o: typeof who) => all.filter((r) => r.dist_pct <= w && (o === "all" || (o === "held" ? r.held : r.watching)) && (!strong || r.score >= 6));
  const rows = keep(within, who);
  const scanned = new Set<string>(scan.symbols ?? []);
  const added = scan.symbols ? [...new Set([...holdings, ...watchlist.set])].filter((s) => !scanned.has(s)) : [];
  const ran = scan.ran_at ? new Date(scan.ran_at * 1000).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : null;

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 mb-1">
        <RunButton screener="zoneWatch" />
        <span className="text-xs text-slate-500">
          {ran ? `Scanned ${ran}: ${scanned.size - (scan.failed?.length ?? 0)} stocks, ${scan.rows?.length ?? 0} with a fresh weekly demand zone.` : "Not scanned yet. Press Run now (about a minute or two)."}
        </span>
      </div>
      <p className="text-xs text-slate-500 mb-3">
        Fresh = price has not come back to the zone and left again. Zones follow GTF's rules, the same as the Zones button on Charts (tick only Weekly there to see these). * = price has not yet moved clear of the zone since it formed.
        Run it again for newer prices; it does not run by itself. Not a buy signal. Educational — not advice.
      </p>
      {added.length > 0 && <p className="text-xs text-amber-700 mb-2">Added since this scan, so not checked yet: {added.join(", ")}.</p>}
      {scan.failed?.length > 0 && <p className="text-xs text-amber-700 mb-2">No price data read for: {scan.failed.join(", ")}.</p>}
      <div className="flex flex-wrap items-center gap-1.5 mb-2 text-xs">
        {[3, 5, 10, Infinity].map((w) => (
          <button key={w} onClick={() => setWithin(w)} className={pill(within === w)}>
            {w === Infinity ? "Any distance" : `Within ${w}%`} ({keep(w, who).length})
          </button>
        ))}
        <span className="mx-1 text-slate-300">|</span>
        {([["all", "All"], ["held", "Holdings"], ["watch", "Watchlist"]] as const).map(([k, l]) => (
          <button key={k} onClick={() => setWho(k)} className={pill(who === k)}>
            {l}
          </button>
        ))}
        <label className="flex items-center gap-1.5 ml-1 cursor-pointer text-slate-600">
          <input type="checkbox" checked={strong} onChange={(e) => setStrong(e.target.checked)} />
          Score 6+ only
        </label>
      </div>
      <GenericTable rows={rows} cols={COLS} navigate={navigate} minWidth={1100} fullHeight watchlist={watchlist} emptyMessage={ran ? "No stock is this close to a fresh weekly demand zone." : "Nothing scanned yet."} />
    </div>
  );
}
