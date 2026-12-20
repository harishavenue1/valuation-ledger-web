import { useEffect, useMemo, useRef, useState } from "react";
import { api, Zone } from "../lib/api";
import { TF_NAME } from "./ZonesPrimitive";

// The chart's "Zones" button: automatic demand / supply zones for the chart's timeframe and the higher ones. Off until switched on; settings kept in the browser.
export interface ZoneCfg {
  on: boolean;
  tfs: Zone["tf"][];
  freshOnly: boolean;
  volOnly: boolean;
  perSide: number;
}
const KEY = "chartZones";
const ORDER: Zone["tf"][] = ["d", "w", "m", "q", "h", "y"];
const LONG: Record<Zone["tf"], string> = { d: "Daily", w: "Weekly", m: "Monthly", q: "Quarterly", h: "Half-yearly", y: "Yearly" };
const DEFAULT: ZoneCfg = { on: false, tfs: ["w", "m"], freshOnly: false, volOnly: false, perSide: 2 };
export const VOL_BACKED = 1.5; // × normal volume on the move away

function load(): ZoneCfg {
  try {
    return { ...DEFAULT, ...JSON.parse(localStorage.getItem(KEY) || "{}") };
  } catch {
    return DEFAULT;
  }
}

// the zones to draw for this symbol on this chart timeframe, plus everything the menu needs
export function useZones(symbol: string, chartTf: "d" | "w" | "m") {
  const [cfg, setCfg] = useState<ZoneCfg>(load);
  const [got, setGot] = useState<{ key: string; zones: Zone[]; price: number | null; error?: string }>({ key: "", zones: [], price: null });
  const allowed = ORDER.slice(ORDER.indexOf(chartTf)); // a chart shows its own timeframe and higher
  const tfs = allowed.filter((t) => cfg.tfs.includes(t));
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
  const zones = useMemo(() => {
    if (!ready) return [];
    const price = got.price ?? 0;
    const pool = got.zones.filter((z) => (!cfg.freshOnly || z.tests === 0) && (!cfg.volOnly || (z.vol ?? 0) >= VOL_BACKED));
    const out: Zone[] = [];
    for (const tf of ORDER)
      for (const type of ["demand", "supply"] as const)
        out.push(...pool.filter((z) => z.tf === tf && z.type === type).sort((a, b) => Math.abs(price - a.proximal) - Math.abs(price - b.proximal)).slice(0, cfg.perSide));
    return out;
  }, [ready, got, cfg.freshOnly, cfg.volOnly, cfg.perSide]);
  function update(patch: Partial<ZoneCfg>) {
    const next = { ...cfg, ...patch };
    setCfg(next);
    try {
      localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      // best-effort
    }
  }
  return { cfg, update, zones, allowed, price: got.price, loading: key !== "" && !ready, error: ready ? got.error : undefined };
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
                <button key={t} aria-pressed={cfg.tfs.includes(t)} onClick={() => update({ tfs: cfg.tfs.includes(t) ? cfg.tfs.filter((x) => x !== t) : [...cfg.tfs, t] })} className={`px-2 py-0.5 rounded-full border ${cfg.tfs.includes(t) ? "bg-[#2962ff] border-[#2962ff] text-white" : "border-[#363a45] text-[#b2b5be]"}`}>
                  {LONG[t]}
                </button>
              ))}
            </div>
            <div className="mt-2 flex flex-wrap items-center justify-between gap-y-1.5">
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={cfg.freshOnly} onChange={(e) => update({ freshOnly: e.target.checked })} />
                Fresh only
              </label>
              <label className="flex items-center gap-2 cursor-pointer" title={`Only zones where price left on at least ${VOL_BACKED}× normal volume`}>
                <input type="checkbox" checked={cfg.volOnly} onChange={(e) => update({ volOnly: e.target.checked })} />
                High volume only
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
              {cfg.on && !z.loading && !z.error && listed.length === 0 && <div className="text-[#787b86]">No zone found for these timeframes.</div>}
              {listed.map((x) => (
                <div key={`${x.tf}${x.type}${x.from}${x.proximal}`} className="flex items-center gap-2 py-0.5" title={`${x.pattern}, base from ${x.from}. ${x.tests ? `Tested ${x.tests} time(s)` : "Fresh"}. Volume: ${x.vol == null ? "not enough history" : `${x.vol}× normal on the move away`}${x.base_vol == null ? "" : `, ${x.base_vol}× in the base`}`}>
                  <span className="w-6 font-semibold" style={{ color: x.type === "demand" ? "#389d8b" : "#d15460" }}>{TF_NAME[x.tf]}</span>
                  <span className="w-28">
                    {num(Math.min(x.proximal, x.distal))} – {num(Math.max(x.proximal, x.distal))}
                  </span>
                  <span className="w-12 text-[#787b86]">{x.tests ? `×${x.tests}` : "fresh"}</span>
                  <span className={`w-14 ${(x.vol ?? 0) >= VOL_BACKED ? "text-[#d1d4dc] font-semibold" : "text-[#787b86]"}`}>{x.vol == null ? "—" : `vol ${x.vol}×`}</span>
                  <span className="ml-auto text-[#b2b5be]">{away(x)}</span>
                </div>
              ))}
            </div>
          </div>
          <p className="mt-2 pt-2 border-t border-[#2a2e39] text-[11px] text-[#787b86] leading-snug">
            A zone is a strong candle, 1 to 6 small ones, then a strong candle away that travels at least twice the zone's height. Green = demand, red = supply. Solid line: price meets it first; dashed: a close beyond it removes the zone. Vol = the biggest volume on the move away against the 20 candles before it; {VOL_BACKED}× or more is bold. Not a buy or sell signal.
          </p>
        </div>
      )}
    </div>
  );
}
