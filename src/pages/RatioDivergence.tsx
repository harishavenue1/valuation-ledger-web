import { useState } from "react";

// Ratios → Divergence: RSI(14) divergence of each sector index ÷ Nifty 50, daily and weekly. Computed by api/_ratios.py with the data for the other tabs.
type Point = [string, number, number]; // date, ratio, RSI
interface Signal { type: "bear" | "bull" | null; rsi: number; gap?: number; forming?: boolean; from?: Point; to?: Point }
export interface Divergence { rows: { symbol: string; sector: string; tv: string; d: Signal | null; w: Signal | null }[]; as_of: string | null; days: number }

const day = (d: string) => new Date(d + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short" });
const ratio = (v: number) => (v >= 10 ? v.toFixed(2) : v >= 1 ? v.toFixed(3) : v.toFixed(4));

function Cell({ s }: { s: Signal | null }) {
  if (!s) return <span className="text-slate-300">not enough history</span>;
  if (!s.type || !s.from || !s.to) return <span className="text-slate-400">No divergence</span>;
  const bear = s.type === "bear";
  return (
    <div title={bear ? "The ratio made a higher high while RSI made a lower high: the sector's lead is losing momentum" : "The ratio made a lower low while RSI made a higher low: the sector's lag is losing momentum"}>
      <span className={`font-semibold ${bear ? "text-red-600" : "text-emerald-600"}`}>{bear ? "▼ Bearish" : "▲ Bullish"}</span>
      <span className="text-slate-500">
        {" "}
        · {(s.gap ?? 0) >= 5 ? "clear" : "slight"}
        {s.forming ? " · unconfirmed" : ""}
      </span>
      <div className="text-[11px] text-slate-500 mt-0.5">
        {day(s.from[0])} {ratio(s.from[1])} (RSI {Math.round(s.from[2])}) → {day(s.to[0])} {ratio(s.to[1])} (RSI {Math.round(s.to[2])})
      </div>
    </div>
  );
}

export default function RatioDivergence({ data }: { data: Divergence | undefined }) {
  const [only, setOnly] = useState(false);
  if (!data?.rows?.length) return <div className="text-sm text-slate-500 py-10 text-center">No divergence data yet. Click Run now.</div>;
  const has = (r: Divergence["rows"][number]) => !!(r.d?.type || r.w?.type);
  // daily signals first, then weekly-only, then none; each group by name
  const rank = (r: Divergence["rows"][number]) => (r.d?.type ? 0 : r.w?.type ? 1 : 2);
  const rows = [...data.rows].sort((a, b) => rank(a) - rank(b) || a.sector.localeCompare(b.sector)).filter((r) => !only || has(r));
  const count = (tf: "d" | "w", type: string) => data.rows.filter((r) => r[tf]?.type === type).length;
  const th = "px-2 py-2 text-center font-semibold";
  const td = "px-2 py-2 text-center tabular-nums align-middle";
  return (
    <section>
      <h2 className="text-sm font-semibold text-slate-700">RSI divergence: each sector ÷ Nifty 50</h2>
      <p className="text-xs text-slate-500 mb-2">
        RSI(14) on the ratio itself. <b>Bearish</b>: the ratio made a higher swing high than the one before, but RSI made a lower one. <b>Bullish</b>: a lower swing low with a
        higher RSI. The newer swing is within the last 2 weeks (daily) or 4 weeks (weekly). "Clear" means RSI differs by 5 points or more (under 2 is ignored); "unconfirmed" means that swing is still forming. Daily data to {data.as_of ? day(data.as_of) : "—"}.
      </p>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mb-2 text-xs text-slate-500">
        <span>
          Daily: <b className="text-red-600">{count("d", "bear")} bearish</b>, <b className="text-emerald-600">{count("d", "bull")} bullish</b>
        </span>
        <span>
          Weekly: <b className="text-red-600">{count("w", "bear")} bearish</b>, <b className="text-emerald-600">{count("w", "bull")} bullish</b>
        </span>
        <label className="text-slate-600">
          <input type="checkbox" checked={only} onChange={(e) => setOnly(e.target.checked)} className="mr-1 align-middle" />
          Only sectors with a divergence
        </label>
      </div>
      <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
        <table className="w-full table-fixed text-xs min-w-[760px]">
          <colgroup>
            <col style={{ width: "18%" }} />
            <col style={{ width: "31%" }} />
            <col style={{ width: "10%" }} />
            <col style={{ width: "31%" }} />
            <col style={{ width: "10%" }} />
          </colgroup>
          <thead className="text-slate-500 bg-slate-50">
            <tr>
              <th className="px-3 py-2 text-left font-semibold">Sector ÷ Nifty 50</th>
              <th className={th}>Daily</th>
              <th className={th} title="RSI(14) of the ratio today, daily bars">Daily RSI</th>
              <th className={th}>Weekly</th>
              <th className={th} title="RSI(14) of the ratio this week, weekly bars">Weekly RSI</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.symbol} className="border-t border-slate-100 hover:bg-slate-50">
                <td className="px-3 py-2 align-middle">
                  <a href={`https://www.tradingview.com/chart/?symbol=${encodeURIComponent(r.tv)}`} target="_blank" rel="noreferrer" className="font-semibold text-indigo-700 hover:underline" title={`Open ${r.tv} on TradingView`}>
                    {r.sector} ↗
                  </a>
                </td>
                <td className={td}><Cell s={r.d} /></td>
                <td className={td}>{r.d ? Math.round(r.d.rsi) : "—"}</td>
                <td className={td}><Cell s={r.w} /></td>
                <td className={td}>{r.w ? Math.round(r.w.rsi) : "—"}</td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={5} className="py-6 text-center text-slate-500">No sector has a divergence right now.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
