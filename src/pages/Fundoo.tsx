import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useData } from "../App";
import { api } from "../lib/api";
import { MethodologyNote } from "../components/ScreenerTable";
import { useWatchlist } from "../lib/useWatchlist";
import type { Stock } from "../lib/model";

// 2026-11-29 — "create a new page fundoo with valuation concept ... formula = dividend + growth / PE" (Prof. Sanjay Bakshi, the "Fundoo Professor",
// on Konversation with Kushal #411, youtube W0mb6VLYi2o). John Neff's ratio: (dividend yield % + earnings growth %) / P/E; his modified bar is 1.5.
const BAR = 1.5;
const GROWTH_CAP = 25; // "I never project a growth rate of more than 25%"

const nef = (pe: number, yld: number, g: number) => (yld + Math.min(g, GROWTH_CAP)) / pe;
const needGrowth = (pe: number, yld: number) => BAR * pe - yld;
// Price at which the ratio reaches BAR, holding EPS, dividend per share and growth fixed (the yield rises as the price falls):
// (100·D/P + g) / (P/E) = BAR  =>  BAR·P² − g·E·P − 100·D·E = 0
function buyPrice(price: number, pe: number, yld: number, g: number): number | null {
  const E = price / pe, D = (yld * price) / 100, gg = Math.min(g, GROWTH_CAP);
  const p = (gg * E + Math.sqrt((gg * E) ** 2 + 400 * BAR * D * E)) / (2 * BAR);
  return Number.isFinite(p) && p > 0 ? p : null;
}

// Past EPS growth, per year, over (up to) the last five full years; null when either end is a loss (no honest %)
function pastEpsCagr(st: Stock): { g: number; years: number; from: string } | null {
  const yrs = st.years ?? [];
  const full = yrs.map((y, i) => ({ y, i, n: Number(y.slice(-4)) })).filter((x) => /^[A-Z][a-z]{2} \d{4}$/.test(x.y));
  if (full.length < 2) return null;
  const last = full[full.length - 1];
  const base = full.find((x) => x.n === last.n - 5) ?? full.find((x) => x.n === last.n - 3);
  if (!base) return null;
  const a = st.eps?.[base.i], b = st.eps?.[last.i];
  if (a == null || b == null || a <= 0 || b <= 0) return null;
  const years = last.n - base.n;
  return { g: (Math.pow(b / a, 1 / years) - 1) * 100, years, from: base.y };
}

const num = (v: number | null | undefined, d = 1) => (v == null || !Number.isFinite(v) ? "—" : v.toLocaleString("en-IN", { maximumFractionDigits: d, minimumFractionDigits: d }));

interface Row {
  symbol: string; name: string; price: number | null; pe: number | null; yld: number | null;
  past: ReturnType<typeof pastEpsCagr>; mine: number | null; g: number | null;
  nef: number | null; need: number | null; buy: number | null; vsBuy: number | null;
  roe: number | null; roce: number | null; payout: number | null; held: boolean;
}
type SortKey = "name" | "pe" | "yld" | "g" | "nef" | "need" | "vsBuy" | "roe" | "roce" | "payout";

function GrowthInput({ row, onSave }: { row: Row; onSave: (v: number | null) => void }) {
  const [v, setV] = useState(row.mine == null ? "" : String(row.mine));
  useEffect(() => setV(row.mine == null ? "" : String(row.mine)), [row.mine]);
  const commit = () => {
    const t = v.trim();
    const n = t === "" ? null : Number(t);
    if (n !== null && (!Number.isFinite(n) || n < -100 || n > 500)) { setV(row.mine == null ? "" : String(row.mine)); return; }
    if (n !== row.mine) onSave(n);
  };
  return (
    <input
      value={v} onChange={(e) => setV(e.target.value)} onBlur={commit} inputMode="decimal"
      onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
      placeholder={row.past ? `${row.past.g.toFixed(0)} past` : "enter"}
      aria-label={`Your expected yearly earnings growth for ${row.symbol}, percent`}
      className={`w-20 text-center border rounded px-1 py-0.5 text-xs bg-white ${row.mine != null ? "border-indigo-400 font-semibold text-slate-900" : "border-slate-300 text-slate-700"}`}
    />
  );
}

function Calculator() {
  const [pe, setPe] = useState("10"), [y, setY] = useState("3"), [g, setG] = useState("12");
  const p = Number(pe), yy = Number(y) || 0, gg = Number(g) || 0;
  const ok = p > 0;
  const r = ok ? nef(p, yy, gg) : null;
  const inp = "w-20 border border-slate-300 rounded px-1.5 py-0.5 text-sm bg-white";
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-3 mb-3 text-sm flex flex-wrap items-end gap-x-5 gap-y-2">
      <span className="font-medium text-slate-700">Quick check</span>
      <label className="text-xs text-slate-500">P/E<input className={`${inp} block`} value={pe} onChange={(e) => setPe(e.target.value)} inputMode="decimal" /></label>
      <label className="text-xs text-slate-500">Dividend yield %<input className={`${inp} block`} value={y} onChange={(e) => setY(e.target.value)} inputMode="decimal" /></label>
      <label className="text-xs text-slate-500">Earnings growth % / yr<input className={`${inp} block`} value={g} onChange={(e) => setG(e.target.value)} inputMode="decimal" /></label>
      <span>Ratio <b className={`text-base ${r != null && r >= BAR ? "text-emerald-600" : "text-red-600"}`}>{num(r, 2)}</b> <span className="text-xs text-slate-500">(bar {BAR}){gg > GROWTH_CAP ? ` · growth capped at ${GROWTH_CAP}%` : ""}</span></span>
      {ok && <span className="text-xs text-slate-500">Growth needed at this P/E: <b className="text-slate-700">{num(needGrowth(p, yy))}%</b> · highest P/E that still passes: <b className="text-slate-700">{num(nef(1, yy, gg) / BAR)}x</b> (yield held)</span>}
    </div>
  );
}

export default function Fundoo() {
  const { bundle } = useData();
  const watchlist = useWatchlist();
  const [mine, setMine] = useState<Record<string, { g: number; at: string }>>({});
  const [loaded, setLoaded] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [scope, setScope] = useState<"held" | "all">("held");
  const [passOnly, setPassOnly] = useState(false);
  const [mineOnly, setMineOnly] = useState(false);
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<{ k: SortKey; dir: 1 | -1 }>({ k: "nef", dir: -1 });
  const [orderVer, setOrderVer] = useState(0); // rows are re-ordered on a header click, not while you type an estimate

  useEffect(() => {
    api.getFundoo().then((d) => { setMine(d.growth ?? {}); setLoaded(true); setOrderVer((v) => v + 1); }).catch((e) => { setErr(String(e?.message ?? e)); setLoaded(true); });
  }, []);

  const save = (symbol: string, v: number | null) => {
    setMine((m) => { const n = { ...m }; if (v == null) delete n[symbol]; else n[symbol] = { g: v, at: new Date().toISOString().slice(0, 10) }; return n; });
    api.saveFundoo({ [symbol]: v }).then(() => setErr(null)).catch((e) => setErr(`Not saved (${symbol}): ${e?.message ?? e}`));
  };

  const rows: Row[] = useMemo(() => Object.entries(bundle.stocks).map(([symbol, st]) => {
    const price = st.current_price ?? null;
    const pe = st.pe_ratio != null && st.pe_ratio > 0 ? st.pe_ratio : null;
    // today's yield = dividend per share (yield x the price it was quoted at) / today's price
    const yld = st.dividend_yield_pct != null && st.dividend_yield_price && price ? (st.dividend_yield_pct * st.dividend_yield_price) / price : null;
    const past = pastEpsCagr(st);
    const own = mine[symbol]?.g ?? null;
    const g = own ?? past?.g ?? null;
    const have = pe != null && g != null;
    const buy = have && price ? buyPrice(price, pe!, yld ?? 0, g!) : null;
    return {
      symbol, name: st.name, price, pe, yld, past, mine: own, g,
      nef: have ? nef(pe!, yld ?? 0, g!) : null,
      need: pe != null ? needGrowth(pe, yld ?? 0) : null,
      buy, vsBuy: buy && price ? (price / buy - 1) * 100 : null,
      roe: st.roe_pct ?? null, roce: st.roce_pct ?? null, payout: st.dividend_payout_pct ?? null,
      held: watchlist.held?.size ? watchlist.held.has(symbol) : !!st.owned,
    };
  }), [bundle.stocks, mine, watchlist.held]);

  // the order is frozen until a header or filter changes, so a row does not jump away while its estimate is being typed
  const order = useMemo(() => {
    const val = (r: Row) => (sort.k === "name" ? r.name.toLowerCase() : (r[sort.k] as number | null));
    return [...rows].sort((a, b) => {
      const x = val(a), y = val(b);
      if (x == null && y == null) return 0;
      if (x == null) return 1;
      if (y == null) return -1;
      return (x < y ? -1 : x > y ? 1 : 0) * sort.dir;
    }).map((r) => r.symbol);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sort, orderVer, rows.length, watchlist.held]);

  const bySym = new Map(rows.map((r) => [r.symbol, r]));
  const t = q.trim().toLowerCase();
  const shown = order.map((s) => bySym.get(s)).filter((r): r is Row => !!r)
    .filter((r) => (scope === "all" || r.held) && (!passOnly || (r.nef != null && r.nef >= BAR)) && (!mineOnly || r.mine != null) && (!t || r.symbol.toLowerCase().includes(t) || r.name.toLowerCase().includes(t)));
  const scoped = rows.filter((r) => scope === "all" || r.held);
  const passMine = scoped.filter((r) => r.mine != null && r.nef != null && r.nef >= BAR).length;
  const passPast = scoped.filter((r) => r.mine == null && r.nef != null && r.nef >= BAR).length;
  const mineCount = scoped.filter((r) => r.mine != null).length;

  const chip = (on: boolean) => `px-2 py-0.5 rounded-full border text-xs ${on ? "bg-indigo-600 text-white border-indigo-600" : "border-slate-300 text-slate-600 hover:border-slate-400"}`;
  const Th = ({ k, label, title }: { k?: SortKey; label: string; title?: string }) => (
    <th className="px-2 py-2 text-center font-semibold leading-tight" title={title}>
      {k ? <button onClick={() => { setSort((s) => (s.k === k ? { k, dir: (-s.dir) as 1 | -1 } : { k, dir: k === "pe" || k === "need" || k === "vsBuy" || k === "name" ? 1 : -1 })); setOrderVer((v) => v + 1); }} className="hover:text-slate-800">
        {label}{sort.k === k ? (sort.dir === 1 ? " ▲" : " ▼") : ""}</button> : label}
    </th>
  );

  return (
    <div>
      <div className="flex items-baseline gap-2 mb-2 flex-wrap">
        <h1 className="text-xl font-semibold">🎓 Fundoo</h1>
        <span className="text-slate-500 text-sm">(dividend yield + earnings growth) ÷ P/E · buy bar {BAR}</span>
      </div>
      <MethodologyNote>
        <b>The idea</b> (Prof. Sanjay Bakshi, the "Fundoo Professor", on{" "}
        <a className="underline" href="https://www.youtube.com/watch?v=W0mb6VLYi2o" target="_blank" rel="noreferrer">Konversation with Kushal #411</a>): P/E alone ignores dividends and growth, and PEG ignores dividends.
        John Neff's ratio counts both: <b>what you get</b> (dividend yield % + yearly earnings growth %) over <b>what you pay</b> (P/E). He wants to get at least 50% more than he pays: <b>{BAR}</b> or higher.
        <br /><br />
        <b>His gates, in order.</b> 1) <b>Quality</b> of business and management comes first: a low price does not make up for poor quality, and if quality breaks, ignore the ratio. 2) <b>Valuation</b>: the ratio at {BAR} or more.
        3) <b>Catalyst</b>, mainly earnings growth (or a corporate action), so a cheap stock is not a value trap. Be honest when wrong: he would exit a broken thesis even at a 30 to 50% loss. 4) <b>Diversification</b>: about 14 to 15 names.
        This page only computes gate 2. ROE, ROCE and payout are shown as hints for gate 1; they do not judge quality.
        <br /><br />
        <b>Growth is the one number that is yours.</b> It means yearly earnings growth you are confident of over about five years, and he never uses more than {GROWTH_CAP}% (so with no dividend, the most he would pay is a P/E of {num(GROWTH_CAP / BAR)}).
        Until you type your own, the box shows <b>past</b> EPS growth (up to five years). Past growth is only a starting point: it can be inflated by a low base or a cyclical peak. He bases estimates on the long record and on whether management did what it said.
        <b> Growth needed</b> works the formula backwards: the growth required for {BAR} at today's P/E and yield. <b>Buy price</b> is the price where the ratio reaches {BAR} with your growth, keeping earnings and dividend per share unchanged.
        <br /><br />
        P/E is the trailing reported figure (not owner earnings; one-off profits distort it). Dividend yield is from Screener at the last company refresh, re-priced to today. Not a recommendation.
      </MethodologyNote>
      <Calculator />
      <div className="flex flex-wrap items-center gap-2 mb-2 text-xs">
        <button className={chip(scope === "held")} onClick={() => setScope("held")}>My holdings</button>
        <button className={chip(scope === "all")} onClick={() => setScope("all")}>All tracked</button>
        <span className="text-slate-300">|</span>
        <button className={chip(passOnly)} onClick={() => setPassOnly((v) => !v)}>Ratio ≥ {BAR}</button>
        <button className={chip(mineOnly)} onClick={() => setMineOnly((v) => !v)}>With my estimate</button>
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name or symbol" className="border border-slate-300 rounded px-2 py-0.5 bg-white w-48" />
        <span className="text-slate-500 ml-1">{shown.length} shown · my estimates {mineCount}/{scoped.length} · passing on my estimate <b className="text-emerald-600">{passMine}</b> · passing only on past growth {passPast}</span>
      </div>
      {err && <div className="text-xs text-red-600 mb-2">{err}</div>}
      {!loaded ? <div className="text-sm text-slate-400 py-10 text-center">Loading your estimates…</div> : (
        <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
          <table className="w-full text-[13px] min-w-[72rem]">
            <thead className="text-xs text-slate-500 bg-slate-50">
              <tr>
                <Th k="name" label="Company" /><Th label="Price" /><Th k="pe" label="P/E" /><Th k="yld" label="Div yield" /><Th k="g" label="Growth % / yr" title="Your estimate; empty = past EPS growth" />
                <Th k="nef" label="Fundoo ratio" /><Th k="need" label="Growth needed" title={`Growth required for ${BAR} at today's P/E and yield`} />
                <Th label="Buy price" /><Th k="vsBuy" label="Price vs buy" title="How far today's price is above (+) or below (−) the buy price" />
                <Th k="roe" label="ROE" /><Th k="roce" label="ROCE" /><Th k="payout" label="Payout" />
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => {
                const pass = r.nef != null && r.nef >= BAR;
                return (
                  <tr key={r.symbol} className="border-t border-slate-100 hover:bg-slate-50 h-9">
                    <td className="px-2 text-left whitespace-nowrap max-w-[16rem] truncate"><Link to={`/company/${r.symbol}`} className="font-medium text-indigo-700 hover:underline" title={r.name}>{r.name}</Link></td>
                    <td className="px-2 text-center tabular-nums whitespace-nowrap"><a href={`https://www.tradingview.com/chart/?symbol=NSE%3A${encodeURIComponent(r.symbol)}`} target="_blank" rel="noreferrer" className="hover:underline">₹{num(r.price, 0)} ↗</a></td>
                    <td className="px-2 text-center tabular-nums">{r.pe == null ? <span className="text-slate-400" title="No positive trailing earnings">n/a</span> : `${num(r.pe)}x`}</td>
                    <td className="px-2 text-center tabular-nums">{r.yld == null ? <span className="text-slate-400" title="Not read from Screener yet: counted as 0">—</span> : `${num(r.yld, 2)}%`}</td>
                    <td className="px-2 text-center whitespace-nowrap">
                      <GrowthInput row={r} onSave={(v) => save(r.symbol, v)} />
                      {r.g != null && r.g > GROWTH_CAP && <span className="ml-1 text-[10px] text-amber-600" title={`Counted as ${GROWTH_CAP}%`}>cap</span>}
                    </td>
                    <td className="px-2 text-center tabular-nums whitespace-nowrap" title={r.mine != null ? "Using your growth estimate" : r.past ? `Using PAST EPS growth ${num(r.past.g)}% a year over ${r.past.years} years from ${r.past.from}, not your estimate` : undefined}>
                      {r.nef == null ? <span className="text-slate-400" title={r.pe == null ? "No P/E" : "Enter a growth estimate: past EPS growth cannot be computed (a loss year, or too short a record)"}>n/a</span>
                        : <span className={`${pass ? "text-emerald-600" : "text-red-600"} ${r.mine != null ? "font-bold" : "opacity-70"}`}>{num(r.nef, 2)}{r.mine == null && <span className="text-[10px] text-slate-500"> past</span>}</span>}
                    </td>
                    <td className="px-2 text-center tabular-nums">{r.need == null ? "—" : <span className={r.need > GROWTH_CAP ? "text-red-600" : ""} title={r.need > GROWTH_CAP ? `Above the ${GROWTH_CAP}% cap: fails at this P/E whatever the estimate` : undefined}>{num(Math.max(r.need, 0))}%{r.need > GROWTH_CAP ? " ✕" : ""}</span>}</td>
                    <td className="px-2 text-center tabular-nums">{r.buy == null ? "—" : `₹${num(r.buy, 0)}`}</td>
                    <td className="px-2 text-center tabular-nums">{r.vsBuy == null ? "—" : <span className={r.vsBuy <= 0 ? "text-emerald-600" : "text-red-600"}>{r.vsBuy > 0 ? "+" : ""}{num(r.vsBuy, 0)}%</span>}</td>
                    <td className="px-2 text-center tabular-nums">{r.roe == null ? "—" : `${num(r.roe, 0)}%`}</td>
                    <td className="px-2 text-center tabular-nums">{r.roce == null ? "—" : `${num(r.roce, 0)}%`}</td>
                    <td className="px-2 text-center tabular-nums">{r.payout == null ? "—" : `${num(r.payout, 0)}%`}</td>
                  </tr>
                );
              })}
              {!shown.length && <tr><td colSpan={12} className="px-3 py-6 text-center text-slate-500 text-sm">Nothing matches these filters.</td></tr>}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
