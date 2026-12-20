import { useEffect, useMemo, useRef, useState } from "react";
import { api, Zone } from "../lib/api";
import { TF_NAME } from "./ZonesPrimitive";

// The chart's "Zones" button: automatic demand / supply zones. On by default, showing the chart's own timeframe (daily chart: daily zones, and so
// on); higher ones can be ticked, separately for each chart timeframe. Settings kept in the browser.
export interface ZoneCfg {
  on: boolean;
  tfsBy: Record<"d" | "w" | "m", Zone["tf"][]>; // the zone timeframes ticked on the daily / weekly / monthly chart
  freshOnly: boolean;
  volOnly: boolean;
  broken: boolean; // also draw, faintly, the zones price has since gone through
  minScore: number;
  perSide: number;
}
const KEY = "chartZones";
const ORDER: Zone["tf"][] = ["d", "w", "m", "q", "h", "y"];
const LONG: Record<Zone["tf"], string> = { d: "Daily", w: "Weekly", m: "Monthly", q: "Quarterly", h: "Half-yearly", y: "Yearly" };
const DEFAULT: ZoneCfg = { on: true, tfsBy: { d: ["d"], w: ["w"], m: ["m"] }, freshOnly: false, volOnly: false, broken: false, minScore: 0, perSide: 3 };
export const VOL_BACKED = 1.5; // × normal volume on the move away
const KEEP = 8; // nearest zones per side and timeframe, before the menu's own filters

// The past date the chart's right edge is on; null while the latest candle is in view.
export interface ZoneView {
  date: string; // that candle's date
  end: string; // the last day it covers
  price: number; // its close
}
export const zoneDay = (d: string) => new Date(d + "T00:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

// GTF's trade score: freshness 3 / 1.5, strength of the move away 2 / 1, base candles 2 (up to 3) / 1
function score(z: Zone, end: string | null) {
  const strong = z.gap || (z.strong_at != null && (!end || z.strong_at <= end));
  return (z.tests === 0 ? 3 : 1.5) + (strong ? 2 : 1) + (z.bases <= 3 ? 2 : 1);
}

// the zones standing at that date (today when view is null), with their test count and score as they were then
function standing(zones: Zone[], view: ZoneView | null): Zone[] {
  const then = view
    ? zones.filter((z) => z.known <= view.end && (!z.until || z.until > view.end)).map((z) => ({ ...z, tests: z.touched.filter((d) => d <= view.end).length }))
    : zones.filter((z) => !z.until);
  return then.map((z) => ({ ...z, score: score(z, view?.end ?? null) }));
}

// drop a zone lying mostly inside a higher-scoring / newer one of the same side
function distinct(zones: Zone[]): Zone[] {
  const kept: Zone[] = [];
  for (const z of [...zones].sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.from.localeCompare(a.from))) {
    const lo = Math.min(z.proximal, z.distal);
    const hi = Math.max(z.proximal, z.distal);
    const covered = kept.some((k) => {
      const klo = Math.min(k.proximal, k.distal);
      const khi = Math.max(k.proximal, k.distal);
      return Math.min(hi, khi) - Math.max(lo, klo) > 0.5 * Math.min(hi - lo, khi - klo);
    });
    if (!covered) kept.push(z);
  }
  return kept;
}

// Zones that are gone (broken, or used up by a second visit), as formed. Zones of one side in the same prices that formed within a month
// of each other are one area: only the widest is kept. "Fresh only" and "Nearest" do not apply to these.
function removed(zones: Zone[], view: ZoneView | null): Zone[] {
  const gone = zones.filter((z) => z.until && (!view || z.until <= view.end));
  const height = (z: Zone) => Math.abs(z.proximal - z.distal);
  const kept: Zone[] = [];
  for (const z of gone.map((z) => ({ ...z, score: score({ ...z, tests: 0 }, view?.end ?? null) })).sort((a, b) => height(b) - height(a))) {
    const lo = Math.min(z.proximal, z.distal);
    const hi = Math.max(z.proximal, z.distal);
    const covered = kept.some((k) => Math.abs(Date.parse(z.from) - Date.parse(k.from)) <= 30 * 86400_000 && Math.min(hi, Math.max(k.proximal, k.distal)) - Math.max(lo, Math.min(k.proximal, k.distal)) > 0.5 * (hi - lo));
    if (!covered) kept.push(z);
  }
  return kept;
}

function load(): ZoneCfg {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || "{}");
    if (saved.tfsBy) return { ...DEFAULT, ...saved, tfsBy: { ...DEFAULT.tfsBy, ...saved.tfsBy } };
    // saved before these defaults: take the new ones for on / timeframes / nearest, keep the filters
    const { on: _on, tfs: _tfs, perSide: _perSide, ...filters } = saved;
    return { ...DEFAULT, ...filters };
  } catch {
    return DEFAULT;
  }
}

// the zones to draw for this symbol on this chart timeframe, plus everything the menu needs
export function useZones(symbol: string, chartTf: "d" | "w" | "m", view: ZoneView | null) {
  const [cfg, setCfg] = useState<ZoneCfg>(load);
  const [got, setGot] = useState<{ key: string; zones: Zone[]; price: number | null; error?: string }>({ key: "", zones: [], price: null });
  const allowed = ORDER.slice(ORDER.indexOf(chartTf)); // a chart shows its own timeframe and higher
  const tfs = allowed.filter((t) => cfg.tfsBy[chartTf].includes(t));
  const toggleTf = (t: Zone["tf"]) => update({ tfsBy: { ...cfg.tfsBy, [chartTf]: tfs.includes(t) ? tfs.filter((x) => x !== t) : [...tfs, t] } });
  const key = cfg.on && symbol && tfs.length ? `${symbol}|${tfs.join("")}` : "";
  useEffect(() => {
    if (!key) return;
    let cancelled = false;
    const [sy, t] = key.split("|");
    api.getZones(sy, t).then(
      (r) => !cancelled && setGot({ key, zones: r.zones, price: r.price }),
      (e) => !cancelled && setGot({ key, zones: [], price: null, error: String(e?.message ?? e) }),
    );
    return () => {
      cancelled = true;
    };
  }, [key]);
  const ready = key !== "" && got.key === key;
  const price = view ? view.price : got.price;
  const zones = useMemo(() => {
    if (!ready) return [];
    const now = price ?? 0;
    const near = (a: Zone, b: Zone) => Math.abs(now - a.proximal) - Math.abs(now - b.proximal);
    const out: Zone[] = [];
    for (const tf of ORDER)
      for (const type of ["demand", "supply"] as const) {
        const side = distinct(standing(got.zones.filter((z) => z.tf === tf && z.type === type), view)).sort(near).slice(0, KEEP);
        out.push(...side.filter((z) => (!cfg.freshOnly || z.tests === 0) && (!cfg.volOnly || (z.vol ?? 0) >= VOL_BACKED) && (z.score ?? 0) >= cfg.minScore).slice(0, cfg.perSide));
      }
    return out;
  }, [ready, got, price, view?.end, cfg.freshOnly, cfg.volOnly, cfg.minScore, cfg.perSide]); // eslint-disable-line react-hooks/exhaustive-deps
  const broken = useMemo(() => {
    if (!ready || !cfg.broken) return [];
    const out: Zone[] = [];
    for (const tf of ORDER) for (const type of ["demand", "supply"] as const) out.push(...removed(got.zones.filter((z) => z.tf === tf && z.type === type), view));
    return out.filter((z) => (!cfg.volOnly || (z.vol ?? 0) >= VOL_BACKED) && (z.score ?? 0) >= cfg.minScore);
  }, [ready, got, view?.end, cfg.broken, cfg.volOnly, cfg.minScore]); // eslint-disable-line react-hooks/exhaustive-deps
  function update(patch: Partial<ZoneCfg>) {
    const next = { ...cfg, ...patch };
    setCfg(next);
    try {
      localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      // best-effort
    }
  }
  return { cfg, update, tfs, toggleTf, zones, broken, allowed, price, asOf: cfg.on && view ? view.date : null, loading: key !== "" && !ready, error: ready ? got.error : undefined };
}

export default function ZonesMenu({ z }: { z: ReturnType<typeof useZones> }) {
  const [open, setOpen] = useState(false);
  const { cfg, update, zones, allowed, price } = z;
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", away, true);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", away, true);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  const listed = [...zones].sort((a, b) => b.proximal - a.proximal);
  const away = (x: Zone) => {
    if (price == null) return "";
    const lo = Math.min(x.proximal, x.distal);
    const hi = Math.max(x.proximal, x.distal);
    if (price >= lo && price <= hi) return "price is inside";
    const d = (x.proximal / price - 1) * 100;
    return `${d > 0 ? "+" : ""}${d.toFixed(1)}%`;
  };
  const num = (v: number) => v.toLocaleString("en-IN", { maximumFractionDigits: 2 });
  return (
    <div ref={root} className="relative shrink-0">
      <button onClick={() => setOpen((v) => !v)} aria-expanded={open} className={`h-8 px-2.5 rounded hover:bg-[#2a2e39] flex items-center gap-1.5 text-[13px] ${cfg.on ? "text-[#5b8def]" : "text-[#d1d4dc]"}`} title="Automatic demand and supply zones" aria-label="Demand and supply zones">
        <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5">
          <path d="M3 4h14v4H3zM3 13h14v4H3z" />
        </svg>
        <span className="hidden 2xl:inline">Zones</span>
      </button>
      {open && (
        <div className="fixed mt-1 z-50 w-[23rem] max-h-[70vh] overflow-y-auto p-3 border border-[#2a2e39] rounded-lg bg-[#1c2030] text-[#d1d4dc] shadow-lg text-xs">
          <label className="flex items-center gap-2 font-semibold cursor-pointer">
            <input type="checkbox" checked={cfg.on} onChange={(e) => update({ on: e.target.checked })} />
            Show demand and supply zones
          </label>
          <div className={cfg.on ? "" : "opacity-40 pointer-events-none"}>
            <div className="mt-2 flex flex-wrap gap-1">
              {allowed.map((t) => (
                <button key={t} aria-pressed={z.tfs.includes(t)} onClick={() => z.toggleTf(t)} className={`px-2 py-0.5 rounded-full border ${z.tfs.includes(t) ? "bg-[#2962ff] border-[#2962ff] text-white" : "border-[#363a45] text-[#b2b5be]"}`}>
                  {LONG[t]}
                </button>
              ))}
            </div>
            <div className="mt-1 text-[11px] text-[#787b86]">The daily, weekly and monthly charts each keep their own ticks.</div>
            <div className="mt-2 flex flex-wrap items-center justify-between gap-y-1.5">
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={cfg.freshOnly} onChange={(e) => update({ freshOnly: e.target.checked })} />
                Fresh only
              </label>
              <label className="flex items-center gap-2 cursor-pointer" title={`Only zones where price left on at least ${VOL_BACKED}× normal volume`}>
                <input type="checkbox" checked={cfg.volOnly} onChange={(e) => update({ volOnly: e.target.checked })} />
                High volume only
              </label>
              <label className="flex items-center gap-2 cursor-pointer" title="Zones price has since gone through, or used up by a second visit, drawn faintly from where they formed to where they ended. The Score and High volume filters apply to them.">
                <input type="checkbox" checked={cfg.broken} onChange={(e) => update({ broken: e.target.checked })} />
                Show broken zones
              </label>
              <label className="flex items-center gap-1" title="GTF trade score: freshness, strength of the move away, number of base candles">
                Score
                <select value={cfg.minScore} onChange={(e) => update({ minScore: Number(e.target.value) })} className="border border-[#363a45] bg-[#131722] rounded px-1 py-0.5">
                  {[[0, "any"], [5, "5+"], [6, "6+"], [7, "7 only"]].map(([v, l]) => (
                    <option key={v} value={v}>
                      {l}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex items-center gap-1">
                Nearest
                <select value={cfg.perSide} onChange={(e) => update({ perSide: Number(e.target.value) })} className="border border-[#363a45] bg-[#131722] rounded px-1 py-0.5">
                  {[1, 2, 3, 5].map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
                each side
              </label>
            </div>
            <div className="mt-2 pt-2 border-t border-[#2a2e39] tabular-nums">
              {z.loading && <div className="text-[#787b86]">Finding zones…</div>}
              {z.error && <div className="text-[#d9894a]">{z.error}</div>}
              {z.asOf && <div className="mb-1 text-[#d9b44a]">As they stood on {zoneDay(z.asOf)}, the right edge of your view. Scroll to the latest candle for today's.</div>}
              {cfg.on && !z.loading && !z.error && listed.length === 0 && <div className="text-[#787b86]">No zone found for these timeframes.</div>}
              {cfg.broken && !z.loading && !z.error && <div className="mb-1 text-[#787b86]">Broken and used-up zones are drawn faintly (not listed here).</div>}
              {listed.map((x) => (
                <div key={`${x.tf}${x.type}${x.from}${x.proximal}`} className="flex items-center gap-2 py-0.5" title={`${x.pattern}, ${x.bases ? `${x.bases} base candle(s) from ${x.from}` : `no base candle, from ${x.from}`}. ${x.tests ? "Tested once" : "Fresh"}. ${x.gap ? "Left with a gap. " : ""}${x.closing ? "Closed beyond the leg-in" : "Did not close beyond the leg-in"}. Volume: ${x.vol == null ? "not enough history" : `${x.vol}× normal on the move away`}${x.base_vol == null ? "" : `, ${x.base_vol}× in the base`}`}>
                  <span className="w-6 font-semibold" style={{ color: x.type === "demand" ? "#389d8b" : "#d15460" }}>{TF_NAME[x.tf]}</span>
                  <span className="w-28">
                    {num(Math.min(x.proximal, x.distal))} – {num(Math.max(x.proximal, x.distal))}
                  </span>
                  <span className={`w-9 ${(x.score ?? 0) >= 6 ? "text-[#d1d4dc] font-semibold" : "text-[#787b86]"}`}>{x.score}/7</span>
                  <span className="w-11 text-[#787b86]">{x.tests ? "tested" : "fresh"}</span>
                  <span className={`w-14 ${(x.vol ?? 0) >= VOL_BACKED ? "text-[#d1d4dc] font-semibold" : "text-[#787b86]"}`}>{x.vol == null ? "—" : `vol ${x.vol}×`}</span>
                  <span className="ml-auto text-[#b2b5be]">{away(x)}</span>
                </div>
              ))}
            </div>
          </div>
          <p className="mt-2 pt-2 border-t border-[#2a2e39] text-[11px] text-[#787b86] leading-snug">
            GTF's rules: a strong candle, up to 5 small ones (or none, on a sharp turn), then a strong candle away. Green = demand, red = supply. Solid line: price meets it first; dashed: any move past it removes the zone, as does a second test. Score is GTF's out of 7: freshness, move away, base count. Vol (not part of their score) = biggest volume on the move away against the 20 candles before; {VOL_BACKED}× or more is bold. Scroll back and the zones change to what stood then. Not a buy or sell signal.
          </p>
        </div>
      )}
    </div>
  );
}
