import { Fragment, useEffect, useState } from "react";
import { api } from "../lib/api";

// Ratios → Checklist: eight questions for holding a sector 3 years or more, one row per index. Numbers from api/_checklist.py; questions 5 and 8 are the user's own notes.
type Pass = boolean | null | undefined;
interface Own { now: number; med: number; pctile: number; since: string }
interface Quarter { q: string; sales: number | null; profit: number | null; opm: number | null; opm_chg: number | null; n: number }
interface Row {
  key: string; name: string; index: string; group: "sector" | "broad"; tv: string | null; members: number; passed: number; known: number;
  cycle: { ret3y: number | null; ret2y: number | null; vs_n500_3y: number | null; weak: boolean; flat: boolean; pass: Pass };
  valuation: { by: "P/E" | "P/B"; pe: Own | null; pb: Own | null; pass: Pass };
  business: { quarters: Quarter[]; covered: number; members: number; opm_chg: number | null; pass: Pass } | null;
  disconnect: { profit: number; price_1y: number; pass: Pass } | null;
  confirmation: { stage: number; lows_stopped: boolean; rs_13w: number | null; above200: number | null; pass: Pass } | null;
  etf: { symbol: string; turnover_cr: number | null }[];
  etf_count: number;
}
export interface Checklist { rows: Row[]; weak_cut: number | null; results_as_of: string | null; as_of: string | null; error?: string }
type Note = { cause: string; review: string; updated: string };

const pct = (v: number | null | undefined, digits = 0) => (v == null ? "—" : `${v > 0 ? "+" : ""}${v.toFixed(digits)}%`);
const signTone = (v: number | null | undefined) => (v == null ? "text-slate-400" : v > 0 ? "text-emerald-600" : v < 0 ? "text-red-600" : "");
const Mark = ({ pass }: { pass: Pass }) =>
  pass == null ? <span className="text-slate-300" title="Not enough data">–</span> : pass ? <span className="text-emerald-600 font-bold" title="Yes">✓</span> : <span className="text-red-500" title="No">✗</span>;

const QUESTIONS: [string, string, string][] = [
  ["1 · Cycle", "Is the 3-year return in the weakest third, or flat for 2 years or more?", "✓ if the 3-year return is in the bottom third of these indices, or the 2-year return is 10% or less."],
  ["2 · Valuation", "Is P/E or P/B low against its own history?", "✓ if today's reading is in the lowest third. P/B for banks and finance, P/E (since April 2021) for the rest."],
  ["3 · Business", "Are sales and profit growing, and is the margin holding?", "✓ if the typical (median) company's sales and net profit rose year on year in both of the last two quarters, and its operating margin is down no more than 1 point."],
  ["4 · Disconnect", "Is the business growing while the price is not?", "✓ if profit growth averaged over 5% in the last two quarters while the index rose less than 5% in a year. A question to answer, not a signal."],
  ["5 · Cause", "Why is the market pessimistic, and why could it pass?", "Your own words."],
  ["6 · Confirmation", "Have new lows stopped, and is relative strength flat or rising?", "✓ if no 52-week closing low in 13 weeks, strength against the Nifty 500 down no more than 1% over that time, and not in Stage 4."],
  ["7 · Instrument", "Which fund, and is it liquid?", "The most traded ETF on the index, with its typical daily traded value. Check expense ratio and tracking difference in the fund's documents."],
  ["8 · Review", "Horizon and exit conditions", "Your own words. Re-check 3 to 5 after every results season."],
];

function Detail({ r, note, onSave }: { r: Row; note?: Note; onSave: (cause: string, review: string) => Promise<void> }) {
  const [cause, setCause] = useState(note?.cause ?? "");
  const [review, setReview] = useState(note?.review ?? "");
  const [state, setState] = useState<"" | "saving" | "saved" | "failed">("");
  useEffect(() => {
    setCause(note?.cause ?? "");
    setReview(note?.review ?? "");
  }, [note?.cause, note?.review]);
  const dirty = cause !== (note?.cause ?? "") || review !== (note?.review ?? "");
  const box = "w-full border border-slate-300 rounded px-2 py-1 text-xs bg-transparent min-h-[70px]";
  const own = (label: string, o: Own | null) =>
    o ? (
      <div>
        {label} <b>{o.now}</b>, median {o.med} since {o.since}; {o.pctile}% of weeks were lower
      </div>
    ) : (
      <div className="text-slate-400">{label}: not enough history</div>
    );
  return (
    <div className="sticky left-3 max-w-[calc(100vw-4rem)] grid grid-cols-1 lg:grid-cols-3 gap-4 text-xs text-slate-600 py-1">
      <div>
        <div className="font-semibold text-slate-700 mb-1">Median company, by quarter</div>
        {r.business ? (
          <>
            <table className="w-full tabular-nums">
              <thead className="text-slate-400">
                <tr>
                  <th className="text-left font-normal">Quarter</th>
                  <th className="text-right font-normal">Sales YoY</th>
                  <th className="text-right font-normal">Profit YoY</th>
                  <th className="text-right font-normal">OPM</th>
                  <th className="text-right font-normal">vs yr ago</th>
                </tr>
              </thead>
              <tbody>
                {r.business.quarters.map((q) => (
                  <tr key={q.q}>
                    <td>{q.q}</td>
                    <td className={`text-right ${signTone(q.sales)}`}>{pct(q.sales, 1)}</td>
                    <td className={`text-right ${signTone(q.profit)}`}>{pct(q.profit, 1)}</td>
                    <td className="text-right">{q.opm == null ? "—" : `${q.opm}%`}</td>
                    <td className={`text-right ${signTone(q.opm_chg)}`}>{q.opm_chg == null ? "—" : `${q.opm_chg > 0 ? "+" : ""}${q.opm_chg}`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="text-slate-400 mt-1">
              Results for {r.business.covered} of {r.business.members} members.
            </div>
          </>
        ) : (
          <div className="text-slate-400">Not enough member results.</div>
        )}
      </div>
      <div className="space-y-1">
        <div className="font-semibold text-slate-700">Valuation and price</div>
        {own("P/E", r.valuation.pe)}
        {own("P/B", r.valuation.pb)}
        <div>
          3 years {pct(r.cycle.ret3y)} ({pct(r.cycle.vs_n500_3y)} against the Nifty 500), 2 years {pct(r.cycle.ret2y)}
        </div>
        <div>
          ETFs: {r.etf.length ? r.etf.map((e) => `${e.symbol} (₹${e.turnover_cr ?? "?"} Cr/day)`).join(", ") : "none listed on this index"}
          {r.etf_count > r.etf.length ? ` and ${r.etf_count - r.etf.length} more` : ""}
        </div>
      </div>
      <div className="space-y-2">
        <label className="block">
          <span className="font-semibold text-slate-700">5 · Why is the market pessimistic, and why could it pass?</span>
          <textarea className={box} value={cause} maxLength={2000} onChange={(e) => setCause(e.target.value)} placeholder="Cycle or structural?" />
        </label>
        <label className="block">
          <span className="font-semibold text-slate-700">8 · Horizon and exit conditions</span>
          <textarea className={box} value={review} maxLength={2000} onChange={(e) => setReview(e.target.value)} placeholder="How long, and what would make you leave" />
        </label>
        <div className="flex items-center gap-2">
          <button
            disabled={!dirty || state === "saving"}
            onClick={() => {
              setState("saving");
              onSave(cause, review).then(() => setState("saved"), () => setState("failed"));
            }}
            className="px-3 py-1 rounded bg-indigo-600 text-white disabled:opacity-40"
          >
            Save
          </button>
          <span className={state === "failed" ? "text-red-600" : "text-slate-400"}>
            {state === "failed" ? "Could not save." : state === "saving" ? "Saving…" : !dirty && note ? `Saved ${note.updated}` : ""}
          </span>
        </div>
      </div>
    </div>
  );
}

export default function SectorChecklist({ data }: { data: Checklist | undefined }) {
  const [group, setGroup] = useState<"sector" | "broad" | "all">("all");
  const [sort, setSort] = useState<"score" | "name" | "ret3y" | "val">("score");
  const [open, setOpen] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, Note>>({});
  useEffect(() => {
    api.getSectorNotes().then((r) => setNotes(r.notes ?? {}), () => {});
  }, []);
  if (!data?.rows?.length) return <div className="text-sm text-slate-500 py-10 text-center">No checklist yet. Click Run now.</div>;

  const valPct = (r: Row) => r.valuation[r.valuation.by === "P/B" ? "pb" : "pe"]?.pctile ?? 999;
  const order = {
    score: (a: Row, b: Row) => b.passed - a.passed || valPct(a) - valPct(b),
    name: (a: Row, b: Row) => a.name.localeCompare(b.name),
    ret3y: (a: Row, b: Row) => (a.cycle.ret3y ?? 1e9) - (b.cycle.ret3y ?? 1e9),
    val: (a: Row, b: Row) => valPct(a) - valPct(b),
  }[sort];
  const rows = data.rows.filter((r) => group === "all" || r.group === group).sort(order);
  const chip = (on: boolean) => `px-2.5 py-0.5 rounded-full border text-xs ${on ? "bg-indigo-600 text-white border-indigo-600" : "border-slate-300 text-slate-600 hover:border-slate-400"}`;
  const td = "px-2 py-2 align-top tabular-nums";
  const sub = "text-[11px] text-slate-500";
  const th = "bg-slate-50 px-2 py-2 text-left font-semibold align-bottom sticky top-0 z-20";
  const clip = "text-[11px] text-slate-600 line-clamp-3 whitespace-pre-line";

  return (
    <section>
      <h2 className="text-sm font-semibold text-slate-700">Sector checklist: 8 questions for 3 years or more</h2>
      <p className="text-xs text-slate-500 mb-2">
        From WealthLab's take-home checklist; the pass rules are ours (hover a column heading). The score counts ✓ out of the five questions numbers can answer: 1, 2, 3, 4 and 6.
        Click a row for the detail and to write your answers to 5 and 8. Index data to {data.as_of ?? "—"}, company results as fetched on {data.results_as_of ?? "—"}. Education, not advice.
      </p>
      <div className="flex flex-wrap items-center gap-1.5 mb-2 text-xs text-slate-500">
        {(["all", "sector", "broad"] as const).map((g) => (
          <button key={g} className={chip(group === g)} onClick={() => setGroup(g)}>
            {g === "all" ? "All" : g === "sector" ? "Sectors" : "Broad market"}
          </button>
        ))}
        <span className="ml-3">Sort:</span>
        {([["score", "Score"], ["val", "Cheapest vs own history"], ["ret3y", "Weakest 3 years"], ["name", "Name"]] as const).map(([k, l]) => (
          <button key={k} className={chip(sort === k)} onClick={() => setSort(k)}>
            {l}
          </button>
        ))}
      </div>
      <div className="overflow-auto max-h-[80vh] rounded-lg border border-slate-200 bg-white">
        <table className="w-full table-fixed text-xs min-w-[1150px]">
          <colgroup>
            {[12, 11, 11, 12, 11, 12, 12, 9, 10].map((w, i) => (
              <col key={i} style={{ width: `${w}%` }} />
            ))}
          </colgroup>
          <thead className="text-slate-500">
            <tr>
              <th className={`${th} left-0 !z-30`}>Index · score</th>
              {QUESTIONS.map(([short, q, rule]) => (
                <th key={short} className={th} title={`${q}\n${rule}`}>
                  {short}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const v = r.valuation[r.valuation.by === "P/B" ? "pb" : "pe"];
              const last = r.business?.quarters[r.business.quarters.length - 1];
              const c = r.confirmation;
              const etf = r.etf[0];
              const note = notes[r.key];
              const isOpen = open === r.key;
              return (
                <Fragment key={r.key}>
                  <tr onClick={() => setOpen(isOpen ? null : r.key)} className={`group border-t border-slate-100 cursor-pointer hover:bg-slate-50 ${isOpen ? "bg-slate-50" : ""}`}>
                    <td className={`${td} sticky left-0 z-10 ${isOpen ? "bg-slate-50" : "bg-white group-hover:bg-slate-50"}`}>
                      <button aria-expanded={isOpen} className="font-semibold text-indigo-700 text-left">
                        {isOpen ? "▾" : "▸"} {r.name}
                      </button>
                      <div className="mt-0.5">
                        <span className={`font-semibold ${r.passed >= 4 ? "text-emerald-600" : r.passed === 3 ? "text-amber-600" : "text-slate-500"}`}>{r.passed}/5</span>
                        {r.known < 5 && <span className={sub}> · {5 - r.known} no data</span>}
                      </div>
                    </td>
                    <td className={td}>
                      <Mark pass={r.cycle.pass} /> 3Y <span className={signTone(r.cycle.ret3y)}>{pct(r.cycle.ret3y)}</span>
                      <div className={sub}>2Y {pct(r.cycle.ret2y)}</div>
                    </td>
                    <td className={td}>
                      <Mark pass={r.valuation.pass} /> {r.valuation.by} {v ? v.now : "—"}
                      <div className={sub}>{v ? `above ${v.pctile}% of history` : "short history"}</div>
                    </td>
                    <td className={td}>
                      <Mark pass={r.business?.pass} /> {last ? <>Sales <span className={signTone(last.sales)}>{pct(last.sales)}</span></> : "—"}
                      {last && (
                        <div className={sub}>
                          Profit <span className={signTone(last.profit)}>{pct(last.profit)}</span>
                          {r.business?.opm_chg != null && ` · OPM ${r.business.opm_chg > 0 ? "+" : ""}${r.business.opm_chg}`}
                        </div>
                      )}
                    </td>
                    <td className={td}>
                      <Mark pass={r.disconnect?.pass} /> {r.disconnect ? <>Profit {pct(r.disconnect.profit)}</> : "—"}
                      {r.disconnect && <div className={sub}>Price 1Y {pct(r.disconnect.price_1y)}</div>}
                    </td>
                    <td className={td}>{note?.cause ? <div className={clip}>{note.cause}</div> : <span className="text-slate-400">+ your view</span>}</td>
                    <td className={td}>
                      <Mark pass={c?.pass} /> {c ? `Stage ${c.stage}` : "—"}
                      {c && (
                        <div className={sub}>
                          {c.lows_stopped ? "no new low in 13w" : "52w low within 13w"}
                          {c.rs_13w != null && ` · RS ${pct(c.rs_13w, 1)}`}
                          {c.above200 != null && <div>{c.above200}% above 200D</div>}
                        </div>
                      )}
                    </td>
                    <td className={td}>
                      {etf ? (
                        <>
                          {etf.symbol}
                          <div className={(etf.turnover_cr ?? 0) < 1 ? "text-[11px] text-amber-600" : sub}>
                            ₹{etf.turnover_cr ?? "?"} Cr/day{(etf.turnover_cr ?? 0) < 1 ? " · thin" : ""}
                          </div>
                        </>
                      ) : (
                        <span className="text-slate-400">no ETF</span>
                      )}
                    </td>
                    <td className={td}>{note?.review ? <div className={clip}>{note.review}</div> : <span className="text-slate-400">+ add</span>}</td>
                  </tr>
                  {isOpen && (
                    <tr className="border-t border-slate-100">
                      <td colSpan={9} className="px-3 py-2">
                        <Detail r={r} note={note} onSave={(cause, review) => api.saveSectorNote(r.key, cause, review).then((x) => setNotes(x.notes))} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
