import { ChartLink } from "../components/ScreenerTable";
import { useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";
import ledger from "../data/sharpeLedger.json";

// 2026-12-05 — "Rebalance log use format as on Trade log" (Momo India Screener, public backtest #1). Two sources, one layout:
//   From Momo's holdings = on each of Momo's dates, our rules applied to the stocks Momo really held (src/data/sharpeCheck.json, same script), side by side with what they did
//   Own path   = every trade our reading of the rules would have made since Nov 2022, each month starting from its own holdings (src/data/sharpeLedger.json, same script)
//   Momo's log = their own 1,790 trades, read from their public page (src/data/momoTrades.json, scripts/fetch_momo_trades.py)
// Both are saved files refreshed by hand on a weekend; nothing is scheduled.
// A trade row: [date, symbol, type, reason category, reason text, qty, raw price, adj. price, gross, charges, net, P&L, P&L %, rank?]
type Row = [string, string, string, string, string, number, number, number, number, number, number, number | null, number | null, (number | null)?, ("match" | "ours" | "momo")?];
type CheckDate = { decision: string | null; monthly: boolean; unscorable: string[]; momo_sells: number; momo_buys: number; ours_sells: number; ours_buys: number; match_sells: number; match_buys: number };
type Act = { bought: string; sold: string; note: string; at?: string };
type DateInfo = { decision: string };
type Lg = { symbol: string; rank: number | null; why?: string };

const REASONS: [string, string, string][] = [
  ["rank-exit", "Rank exit", "bg-slate-500/15 text-slate-600"], ["demerger", "Demerger", "bg-violet-500/15 text-violet-600"], ["new-entry", "New entry", "bg-emerald-500/15 text-emerald-600"],
  ["replacement", "Replacement", "bg-blue-500/15 text-blue-600"], ["filter-exit", "Filter exit", "bg-red-500/15 text-red-600"], ["assumed-delisting", "Assumed delisting", "bg-amber-500/15 text-amber-600"],
];
const REASON_CLASS = Object.fromEntries(REASONS.map(([k, , c]) => [k, c])) as Record<string, string>;
const REASON_TEXT = Object.fromEntries(REASONS.map(([k, l]) => [k, l])) as Record<string, string>;
const PAGE = 100;

const day = (d: string) => new Date(d + "T00:00:00").toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
const dayLong = (d: string) => new Date(d + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
const short = (v: number) => (v >= 1e7 ? `₹${(v / 1e7).toFixed(2)} Cr` : v >= 1e5 ? `₹${(v / 1e5).toFixed(2)} L` : `₹${Math.round(v).toLocaleString("en-IN")}`);
const money = (v: number) => `${v < 0 ? "-" : ""}₹${Math.abs(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const tv = (sym: string) => `https://www.tradingview.com/chart/?symbol=NSE%3A${encodeURIComponent(sym)}`;
const Sym = ({ s, rank }: { s: string; rank?: number | null }) => (
  <span className="inline-block mr-2 whitespace-nowrap"><a href={tv(s)} target="_blank" rel="noreferrer" className="text-indigo-700 hover:underline">{s}{rank ? <span className="text-slate-400"> #{rank}</span> : null}</a><ChartLink symbol={s} /></span>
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

const Chip = ({ on, onClick, children, cls = "" }: { on: boolean; onClick: () => void; children: React.ReactNode; cls?: string }) => (
  <button onClick={onClick} className={`px-2 py-0.5 rounded-full text-xs border ${on ? "border-indigo-600 ring-1 ring-indigo-600 font-semibold" : "border-transparent"} ${cls || "bg-slate-500/10 text-slate-600"}`}>{children}</button>
);

function TradeLog({ rows, dates, actual, setActual, label, check }: { rows: Row[]; dates?: Record<string, DateInfo>; actual?: Record<string, Act>; setActual?: (d: Record<string, Act>) => void; label: string; check?: Record<string, CheckDate> }) {
  const [type, setType] = useState<"all" | "buy" | "sell">("all");
  const [reason, setReason] = useState<string | null>(null);
  const [year, setYear] = useState<string | null>(null);
  const [tag, setTag] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [newest, setNewest] = useState(true);
  const [loaded, setLoaded] = useState(PAGE);
  const [open, setOpen] = useState<Set<string> | null>(null); // null: only the first group open
  const reset = <T,>(set: (v: T) => void) => (v: T) => { set(v); setLoaded(PAGE); };
  const total = rows.length, buys = rows.filter((r) => r[2] === "buy").length;
  const reasonCount = useMemo(() => { const m: Record<string, number> = {}; rows.forEach((r) => { m[r[3]] = (m[r[3]] ?? 0) + 1; }); return m; }, [rows]);
  const years = useMemo(() => [...new Set(rows.map((r) => r[0].slice(0, 4)))].sort().reverse(), [rows]);
  const matching = useMemo(() => {
    const qq = q.trim().toUpperCase();
    const list = rows.filter((r) => (type === "all" || r[2] === type) && (!reason || r[3] === reason) && (!tag || r[14] === tag) && (!year || r[0].startsWith(year)) && (!qq || r[1].includes(qq)));
    return [...list].sort((a, b) => (a[0] === b[0] ? 0 : (a[0] < b[0] ? 1 : -1) * (newest ? 1 : -1)));
  }, [rows, type, reason, tag, year, q, newest]);
  const byDate = useMemo(() => { const m = new Map<string, Row[]>(); matching.forEach((r) => m.set(r[0], [...(m.get(r[0]) ?? []), r])); return m; }, [matching]);
  const shown = useMemo(() => { const m = new Map<string, Row[]>(); matching.slice(0, loaded).forEach((r) => m.set(r[0], [...(m.get(r[0]) ?? []), r])); return [...m.entries()]; }, [matching, loaded]);
  const isOpen = (d: string) => (open ? open.has(d) : shown[0]?.[0] === d);
  const toggle = (d: string) => setOpen((o) => { const s = new Set(o ?? (shown[0] ? [shown[0][0]] : [])); if (s.has(d)) s.delete(d); else s.add(d); return s; });
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-3">
      <div className="flex flex-wrap items-baseline gap-2 mb-2">
        <span className="text-[11px] tracking-wide text-slate-500">TRADE LOG</span><span className="text-xs text-slate-500">{total.toLocaleString("en-IN")} transactions · {label}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2 mb-2">
        <div className="inline-flex rounded border border-slate-300 overflow-hidden text-xs">
          {([["all", `All (${total})`], ["buy", `Buys (${buys})`], ["sell", `Sells (${total - buys})`]] as const).map(([k, l]) => (
            <button key={k} onClick={() => reset(setType)(k)} className={`px-3 py-1 ${type === k ? "bg-indigo-600 text-white" : "text-slate-600"}`}>{l}</button>))}
        </div>
        <input value={q} onChange={(e) => reset(setQ)(e.target.value)} placeholder="Search symbol…" aria-label="Search symbol" className="text-xs border border-slate-300 rounded px-2 py-1 bg-white w-40" />
      </div>
      <div className="flex flex-wrap gap-1 mb-2">
        {REASONS.filter(([k]) => reasonCount[k]).map(([k, l, c]) => <Chip key={k} on={reason === k} cls={c} onClick={() => reset(setReason)(reason === k ? null : k)}>{l} ({reasonCount[k]})</Chip>)}
      </div>
      {check && (
        <div className="flex flex-wrap gap-1 mb-2 text-xs items-center"><span className="text-slate-500 mr-1">Against Momo</span>
          {([["match", "Same as Momo", "bg-emerald-500/15 text-emerald-600"], ["ours", "Ours only", "bg-amber-500/15 text-amber-600"], ["momo", "Momo only", "bg-violet-500/15 text-violet-600"]] as const).map(([k, l, c]) => (
            <Chip key={k} on={tag === k} cls={c} onClick={() => reset(setTag)(tag === k ? null : k)}>{l} ({rows.filter((r) => r[14] === k).length})</Chip>))}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 text-xs mb-2">
        <button onClick={() => reset(setNewest)(!newest)} className="text-indigo-600 hover:underline">{newest ? "Newest first" : "Oldest first"}</button>
        <span className="text-slate-300">·</span>
        <button onClick={() => setOpen(new Set(shown.map(([d]) => d)))} className="text-indigo-600 hover:underline">Expand loaded</button>
        <span className="text-slate-300">·</span>
        <button onClick={() => setOpen(new Set())} className="text-indigo-600 hover:underline">Collapse all</button>
      </div>
      <div className="flex flex-wrap items-center gap-1 text-xs mb-2">
        <span className="text-slate-500 mr-1">Year</span>
        <Chip on={year === null} onClick={() => reset(setYear)(null)}>All years</Chip>
        {years.map((y) => <Chip key={y} on={year === y} onClick={() => reset(setYear)(year === y ? null : y)}>{y}</Chip>)}
      </div>
      <p className="text-xs text-slate-500 mb-2">Loaded {Math.min(loaded, matching.length).toLocaleString("en-IN")} of {matching.length.toLocaleString("en-IN")} matching trades.</p>
      {shown.map(([d, part]) => {
        const all = byDate.get(d) ?? part;
        const mine = check ? all.filter((r) => r[14] !== "momo") : all; // the header counts the trades of the rules; Momo-only rows are listed but not counted
        const nb = mine.filter((r) => r[2] === "buy").length, ns = mine.length - nb;
        const bought = mine.filter((r) => r[2] === "buy").reduce((t, r) => t + r[8], 0), sold = mine.filter((r) => r[2] === "sell").reduce((t, r) => t + r[8], 0);
        const fees = mine.reduce((t, r) => t + r[9], 0);
        const ck = check?.[d];
        const info = dates?.[d];
        const o = isOpen(d);
        return (
          <div key={d} className="border border-slate-200 rounded-lg mb-2 overflow-hidden">
            <button onClick={() => toggle(d)} aria-expanded={o} className="w-full flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-left bg-slate-50">
              <span className="text-sm font-semibold text-slate-800">{day(d)}</span>
              {nb > 0 && <span className="px-2 rounded-full text-xs bg-emerald-500/15 text-emerald-600">{nb} {nb === 1 ? "buy" : "buys"}</span>}
              {ns > 0 && <span className="px-2 rounded-full text-xs bg-red-500/15 text-red-600">{ns} {ns === 1 ? "sell" : "sells"}</span>}
              {part.length < all.length && <span className="text-[11px] text-slate-400">{part.length} loaded</span>}
              {info && actual?.[info.decision] && <span className="text-[11px] text-indigo-600">your trades saved</span>}
              {ck && <span className="text-[11px] text-slate-500">Momo: {ck.momo_buys} buys, {ck.momo_sells} sells · same: {ck.match_buys}/{ck.momo_buys} buys, {ck.match_sells}/{ck.momo_sells} sells{!ck.monthly ? " · not a monthly decision day" : ""}</span>}
              <span className="ml-auto text-xs text-slate-500">{nb > 0 && <>↑ {short(bought)} bought · </>}{ns > 0 && <>↓ {short(sold)} sold · </>}{short(fees)} fees <span className="ml-1">{o ? "▲" : "▼"}</span></span>
            </button>
            {o && (
              <div className="overflow-x-auto">
                <table className="w-full table-fixed text-xs min-w-[76rem]">
                  {/* fixed widths, so the columns line up from one date's table to the next */}
                  <colgroup>
                    {["9rem", "6rem", "", "5rem", "6.5rem", "6.5rem", "8rem", "6rem", "8rem", "7.5rem"].map((w, i) => <col key={i} style={w ? { width: w } : undefined} />)}
                  </colgroup>
                  <thead className="text-slate-500"><tr>
                    <th className="text-left font-semibold p-2">Symbol</th><th className="text-left font-semibold p-2">Type</th><th className="text-left font-semibold p-2">Reason</th>
                    {["Qty", "Raw Price", "Adj. Price", "Gross", "Charges", "Net", "P&L"].map((h) => <th key={h} className="text-right font-semibold p-2">{h}</th>)}
                  </tr></thead>
                  <tbody>{part.map((r, i) => (
                    <tr key={r[1] + i} className={`border-t border-slate-100 align-top ${r[14] === "momo" ? "opacity-60" : ""}`}>
                      <td className="p-2 font-medium"><Sym s={r[1]} rank={r[13]} /></td>
                      <td className="p-2 whitespace-nowrap"><span className={`px-2 rounded-full ${r[2] === "buy" ? "bg-emerald-500/15 text-emerald-600" : "bg-red-500/15 text-red-600"}`}>{r[2]}</span>{r[14] && <div className={`text-[10px] mt-0.5 ${r[14] === "match" ? "text-emerald-600" : r[14] === "ours" ? "text-amber-600" : "text-violet-600"}`}>{r[14] === "match" ? "= Momo" : r[14] === "ours" ? "ours only" : "Momo only"}</div>}</td>
                      <td className="p-2"><span className={`px-2 rounded-full mr-1 whitespace-nowrap ${REASON_CLASS[r[3]] ?? ""}`}>{REASON_TEXT[r[3]] ?? r[3]}</span><span className="text-slate-500">{r[4] !== REASON_TEXT[r[3]] ? r[4] : ""}</span></td>
                      <td className="p-2 text-right tabular-nums">{r[5].toLocaleString("en-IN")}</td>
                      <td className="p-2 text-right tabular-nums">{money(r[6])}</td><td className="p-2 text-right tabular-nums text-slate-500">{money(r[7])}</td>
                      <td className="p-2 text-right tabular-nums">{money(r[8])}</td><td className="p-2 text-right tabular-nums text-slate-500">{money(r[9])}</td><td className="p-2 text-right tabular-nums">{money(r[10])}</td>
                      <td className={`p-2 text-right tabular-nums ${r[11] == null ? "text-slate-400" : r[11] >= 0 ? "text-emerald-600" : "text-red-600"}`}>
                        {r[11] == null ? "—" : <>{money(r[11])}<div className="text-[11px]">{r[12]! >= 0 ? "+" : ""}{r[12]!.toFixed(2)}%</div></>}
                      </td>
                    </tr>))}
                  </tbody>
                </table>
                {ck && ck.unscorable.length > 0 && <p className="px-2 py-1 text-[11px] text-slate-500 border-t border-slate-100">Held by Momo but not scorable from the stored prices, so left alone: {ck.unscorable.join(", ")}.</p>}
                {info && actual && setActual && (
                  <div className="p-2 border-t border-slate-100 max-w-xl">
                    <div className="text-xs font-semibold text-slate-700 mb-1">What actually happened (decision day {day(info.decision)})</div>
                    <ActualCell date={info.decision} saved={actual[info.decision]} onSaved={setActual} />
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
      {loaded < matching.length && <button onClick={() => setLoaded((n) => n + PAGE)} className="w-full text-xs border border-slate-300 rounded py-1.5 text-slate-600 hover:bg-slate-50">Load more trades</button>}
    </div>
  );
}

export default function RebalanceLog() {
  const [source, setSource] = useState<"check" | "ours" | "momo">("check");
  const [actual, setActual] = useState<Record<string, Act>>({});
  const [err, setErr] = useState(false);
  const [momo, setMomo] = useState<{ rows: Row[]; read: string; source: string } | null>(null);
  const [check, setCheck] = useState<{ built: string; totals: Record<string, number>; dates: Record<string, CheckDate>; trades: Row[] } | null>(null);
  useEffect(() => { api.getSharpeActual().then((r) => setActual(r.days ?? {})).catch(() => setErr(true)); }, []);
  useEffect(() => { if (source === "momo" && !momo) import("../data/momoTrades.json").then((m) => setMomo(m.default as any)); }, [source, momo]);
  useEffect(() => { if (source === "check" && !check) import("../data/sharpeCheck.json").then((m) => setCheck(m.default as any)); }, [source, check]);
  const dec = ledger.december_2026 as any;
  const dates = ledger.dates as unknown as Record<string, DateInfo>;
  const ours = ledger.trades as unknown as Row[];
  const block = (title: string, d: any) => (
    <div className="rounded border border-slate-200 p-2 min-w-0">
      <div className="text-xs font-semibold text-slate-800 mb-1">{title}: {dayLong(d.as_of)} <span className="font-normal text-slate-500">({d.eligible} stocks qualify)</span></div>
      <div className="text-xs text-slate-600 space-y-1">
        <div><b className="text-slate-700">Keep</b> {d.keep} of the 30 held</div>
        <div><b className="text-slate-700">Sell</b> {d.sell.length ? d.sell.map((x: Lg) => <span key={x.symbol}><Sym s={x.symbol} rank={x.rank} /><span className="text-slate-400 mr-2">({x.why})</span></span>) : <span className="text-slate-400">none</span>}</div>
        <div><b className="text-slate-700">Buy into {d.sell.length} empty {d.sell.length === 1 ? "slot" : "slots"}</b> {d.buy.length ? d.buy.map((x: Lg) => <Sym key={x.symbol} s={x.symbol} rank={x.rank} />) : <span className="text-slate-400">none</span>}</div>
        <div><b className="text-slate-700">Next in line</b> {d.top30_not_held.map((x: Lg) => <Sym key={x.symbol} s={x.symbol} rank={x.rank} />)}</div>
        <div><b className="text-slate-700">Held, outside the top 30</b> {d.held_outside_top30.map((x: Lg) => <Sym key={x.symbol} s={x.symbol} rank={x.rank} />)}</div>
      </div>
    </div>
  );
  const first = Object.keys(dates).sort()[0];
  return (
    <div>
      <p className="text-xs text-slate-500 mb-3">
        Every trade on each monthly decision day (the first trading day of the month; the trade is filled at the next trading day's close), laid out like Momo's Trade log.
        Saved files, built {dayLong(ledger.built)}: <code>scripts/build_sharpe_ledger.py</code> for our rules and <code>scripts/fetch_momo_trades.py</code> for Momo's; run them on a weekend. Nothing is scheduled.
      </p>
      <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 mb-3 text-xs text-slate-700 space-y-1">
        <div className="text-sm font-semibold text-slate-800">Assumptions for "Our rules, own path"</div>
        <p>It starts with {short(ledger.start_cash)} on {first ? dayLong(first) : ""}, the earliest date with a full year of stored prices. Each buy gets the cash on hand divided by the empty slots; the charges are the ones Momo uses. Raw Price is the NSE close that day, Adj. Price the split and bonus adjusted one (quantity is on the adjusted basis, as in Momo's log).</p>
        <p>The list is today's Nifty 500 for every past date, so stocks that have since dropped out are missing, and the money figures are flattered by it: they are not a return estimate. Each month starts from the holdings this log reached the month before (its own path), so it will not match Momo's trades. A holding is sold when it ranks below {ledger.worst_rank} or fails a filter; the best-ranked stocks not held fill the empty slots up to {ledger.target}. Before Sept 2024 an all-time high set before July 2021 can be missed, which lets a few extra stocks qualify.</p>
      </div>
      <div className="rounded-lg border border-indigo-300 bg-white p-3 mb-3">
        <div className="text-sm font-semibold text-slate-800 mb-1">December 2026: decision {dayLong(dec.decision)}, fill {dayLong(dec.fill)}, against Momo's 30 holdings</div>
        <p className="text-xs text-slate-500 mb-2">Momo's log has no trade after 3 Nov 2026, so the December decision changed nothing there. The log below follows its own path; this box starts from Momo's real 30 stocks. JB Chemicals is not in today's Nifty 500 list and the store has no recent prices for it, so it cannot be scored.</p>
        <div className="grid gap-2 lg:grid-cols-2">{block("On the decision day", dec.on_decision_day)}{block("On the latest day", dec.on_3_dec)}</div>
      </div>
      <div className="inline-flex rounded border border-slate-300 overflow-hidden text-xs mb-3">
        {([["check", "Our rules from Momo's holdings"], ["ours", "Our rules, own path"], ["momo", "Momo's own log"]] as const).map(([k, l]) => <button key={k} onClick={() => setSource(k)} className={`px-3 py-1 ${source === k ? "bg-indigo-600 text-white" : "text-slate-600"}`}>{l}</button>)}
      </div>
      {err && <p className="text-xs text-red-600 mb-2">The saved trades could not be loaded.</p>}
      {source === "check" && (check ? (
        <>
          <div className="rounded-lg border border-slate-200 bg-white p-3 mb-3 text-xs text-slate-600 space-y-1">
            <div className="text-sm font-semibold text-slate-800">How close our rules come to Momo's trades</div>
            <p>On Momo's own decision dates, each month starts from the stocks Momo really held, and our rules say what to sell and buy. Across {Object.values(check.dates).filter((d) => d.monthly).length} monthly decisions Momo made {check.totals.momo_sells} sells and {check.totals.momo_buys} buys.
              Our rules reproduce <b className="text-slate-800">{check.totals.match_sells} of the {check.totals.momo_sells} sells ({Math.round((check.totals.match_sells / check.totals.momo_sells) * 100)}%)</b> and <b className="text-slate-800">{check.totals.match_buys} of the {check.totals.momo_buys} buys ({Math.round((check.totals.match_buys / check.totals.momo_buys) * 100)}%)</b>.</p>
            <p>The exits follow from clear rules (below the 200-day average, too far from the high, rank over 75), so they agree. The buys agree less. Most of the buys we missed are stocks that rank high for us but that we skipped in favour of others, and the likeliest reason is the list: Momo draws from the Nifty 500 as it stood on each date, while we only have today's list, so stocks that joined the index later can rank high for us when they were not available to Momo. I have not been able to confirm this, as past index lists are not in the stored data. Stocks with under a year of prices (new listings) are also ranked by Momo but not by us. Off-cycle dates (demerger exits, delistings) show only Momo's trades.</p>
          </div>
          <TradeLog rows={check.trades} check={check.dates} label="our rules applied to Momo's holdings, against Momo's trades" />
        </>
      ) : <p className="text-xs text-slate-500">Loading…</p>)}
      {source === "ours" && <TradeLog rows={ours} dates={dates} actual={actual} setActual={setActual} label="our rules, own path" />}
      {source === "momo" && (momo
        ? <TradeLog rows={momo.rows} label={`Momo India Screener, read ${dayLong(momo.read)}`} />
        : <p className="text-xs text-slate-500">Loading Momo's trade log…</p>)}
    </div>
  );
}
