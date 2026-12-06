import { useEffect, useMemo, useRef, useState } from "react";
import type { IChartApi, ISeriesApi } from "lightweight-charts";
import { api, ChartBar } from "../lib/api";

// 2026-12-06 ("can charts page be added with drawing tools as its on trading
// view") — a TradingView-style drawing layer over the candlestick chart.
// An SVG sits on top of the chart; every drawing is stored as (unix time,
// price) points, converted to pixels through the chart's own time and price
// scales on every frame, so drawings follow pan / zoom / log scale and
// survive switching between D / W / M (a point is a moment, not a bar).
// Saved per stock in the database (api/watchlist.py "chart_draw").

export interface ChartHandle {
  chart: IChartApi;
  series: ISeriesApi<"Candlestick">;
  container: HTMLDivElement;
}

type Pt = { t: number; p: number };
type Kind = "trend" | "ray" | "hline" | "vline" | "rect" | "fib" | "text";
type Tool = "cursor" | Kind | "measure";
interface Item {
  id: string;
  type: Kind;
  pts: Pt[];
  color: string;
  width: number;
  text?: string;
}

const COLORS = ["#ffb300", "#2962ff", "#26a69a", "#f23645", "#ffffff", "#ab47bc"];
const WIDTHS = [1, 2, 3, 4];
const FIB = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
const TWO_POINT: Tool[] = ["trend", "ray", "rect", "fib", "measure"];

const TOOLS: { id: Tool; title: string; icon: JSX.Element }[] = [
  { id: "cursor", title: "Cursor — select, move and resize drawings", icon: <path d="M5 3l10 6-4.5 1.2L9 15z" fill="currentColor" /> },
  { id: "trend", title: "Trend line — drag, or click twice", icon: <path d="M4 16L16 4M4 16m-1.5 0a1.5 1.5 0 103 0 1.5 1.5 0 10-3 0M16 4m-1.5 0a1.5 1.5 0 103 0 1.5 1.5 0 10-3 0" stroke="currentColor" fill="none" /> },
  { id: "ray", title: "Ray — a line that runs on to the right", icon: <path d="M4 15L17 5M4 15m-1.5 0a1.5 1.5 0 103 0 1.5 1.5 0 10-3 0" stroke="currentColor" fill="none" /> },
  { id: "hline", title: "Horizontal line — click a price", icon: <path d="M2 10H18M10 10m-1.5 0a1.5 1.5 0 103 0 1.5 1.5 0 10-3 0" stroke="currentColor" fill="none" /> },
  { id: "vline", title: "Vertical line — click a date", icon: <path d="M10 2V18M10 10m-1.5 0a1.5 1.5 0 103 0 1.5 1.5 0 10-3 0" stroke="currentColor" fill="none" /> },
  { id: "rect", title: "Rectangle — drag a box", icon: <rect x="4" y="6" width="12" height="8" stroke="currentColor" fill="none" /> },
  { id: "fib", title: "Fib retracement — drag from the start to the end of a move", icon: <path d="M3 4H17M3 8H17M3 12H17M3 16H17M5 16L15 4" stroke="currentColor" fill="none" /> },
  { id: "text", title: "Text note — click, then type", icon: <path d="M5 5H15M10 5V16" stroke="currentColor" fill="none" strokeWidth="1.8" /> },
  { id: "measure", title: "Measure — price, % and bars between two points", icon: <path d="M3 10H17M3 6V14M17 6V14M6 8l-3 2 3 2M14 8l3 2-3 2" stroke="currentColor" fill="none" /> },
];

function newId() {
  return Math.random().toString(36).slice(2, 10);
}

function timeMap(bars: ChartBar[]) {
  const ts = bars.map((b) => Date.parse(b.date + "T00:00:00Z") / 1000);
  const n = ts.length;
  const k = Math.max(1, Math.min(20, n - 1));
  const stepEnd = n > 1 ? (ts[n - 1] - ts[n - 1 - k]) / k : 86400;
  const stepStart = n > 1 ? (ts[k] - ts[0]) / k : 86400;
  return {
    ts,
    toL(t: number) {
      if (n === 0) return 0;
      if (t <= ts[0]) return (t - ts[0]) / stepStart;
      if (t >= ts[n - 1]) return n - 1 + (t - ts[n - 1]) / stepEnd;
      let lo = 0;
      let hi = n - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (ts[mid] <= t) lo = mid;
        else hi = mid;
      }
      return lo + (t - ts[lo]) / (ts[lo + 1] - ts[lo]);
    },
    toT(l: number) {
      if (n === 0) return 0;
      if (l <= 0) return ts[0] + l * stepStart;
      if (l >= n - 1) return ts[n - 1] + (l - (n - 1)) * stepEnd;
      const i = Math.floor(l);
      return ts[i] + (l - i) * (ts[i + 1] - ts[i]);
    },
  };
}

const money = (n: number) => n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// drawings are fetched once per stock and kept: reopening a stock (or switching D/W/M, which rebuilds the chart) is instant, and every edit updates the copy
const drawCache = new Map<string, Promise<{ items: Item[] }>>();
function loadDrawings(key: string) {
  let p = drawCache.get(key);
  if (!p) {
    p = api.getChartDrawings(key) as Promise<{ items: Item[] }>;
    p.catch(() => drawCache.delete(key));
    drawCache.set(key, p);
  }
  return p;
}
export function prefetchDrawings(key: string) {
  loadDrawings(key).catch(() => {});
}

export default function ChartDrawings({ handle, drawKey, bars }: { handle: ChartHandle | null; drawKey: string; bars: ChartBar[] }) {
  const [items, setItems] = useState<Item[]>([]);
  const [tool, setTool] = useState<Tool>("cursor");
  const [color, setColor] = useState(COLORS[0]);
  const [width, setWidth] = useState(2);
  const [magnet, setMagnet] = useState(false);
  const [sel, setSel] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ pts: Pt[] } | null>(null);
  const [measure, setMeasure] = useState<{ pts: Pt[] } | null>(null);
  const [hover, setHover] = useState<{ x: number; y: number } | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [colorOpen, setColorOpen] = useState(false);
  const [saveErr, setSaveErr] = useState(false);
  const [, setTick] = useState(0);

  const itemsRef = useRef<Item[]>([]);
  const keyRef = useRef(drawKey);
  const dirty = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const hist = useRef<Item[][]>([]);
  const draftRef = useRef<{ pts: Pt[] } | null>(null);
  const downPx = useRef<{ x: number; y: number } | null>(null);
  const moved = useRef(false);
  const dragRef = useRef<{ kind: "move" | "handle"; id: string; idx: number; sx: number; sy: number; orig: Pt[] } | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const tm = useMemo(() => timeMap(bars), [bars]);

  // ---- persistence -------------------------------------------------------
  function flush() {
    window.clearTimeout(timer.current);
    if (!dirty.current) return;
    dirty.current = false;
    drawCache.set(keyRef.current, Promise.resolve({ items: itemsRef.current }));
    api
      .saveChartDrawings(keyRef.current, itemsRef.current)
      .then(() => setSaveErr(false))
      .catch(() => setSaveErr(true));
  }
  function setAll(next: Item[], pushHistory: boolean) {
    if (pushHistory) hist.current = [...hist.current.slice(-49), itemsRef.current];
    itemsRef.current = next;
    setItems(next);
    drawCache.set(keyRef.current, Promise.resolve({ items: next }));
    dirty.current = true;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(flush, 700);
  }
  useEffect(() => {
    keyRef.current = drawKey;
    itemsRef.current = [];
    setItems([]);
    setSel(null);
    setDraft(null);
    draftRef.current = null;
    setMeasure(null);
    setEditing(null);
    hist.current = [];
    let live = true;
    loadDrawings(drawKey)
      .then((r) => {
        if (!live) return;
        itemsRef.current = r.items || [];
        setItems(r.items || []);
      })
      .catch(() => {});
    return () => {
      live = false;
      flush(); // the old stock's drawings are saved before the next stock loads
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawKey]);

  // ---- redraw whenever the chart pans, zooms or rescales ------------------
  useEffect(() => {
    if (!handle || bars.length === 0) return;
    let raf = 0;
    let last = "";
    const ref = bars[bars.length - 1].close;
    const loop = () => {
      const ts = handle.chart.timeScale();
      const vr = ts.getVisibleLogicalRange();
      const sig = `${vr?.from}|${vr?.to}|${handle.series.priceToCoordinate(ref)}|${handle.series.priceToCoordinate(ref * 2)}|${ts.width()}|${handle.container.clientHeight}`;
      if (sig !== last) {
        last = sig;
        setTick((x) => x + 1);
      }
      raf = requestAnimationFrame(loop);
    };
    loop();
    return () => cancelAnimationFrame(raf);
  }, [handle, bars]);

  // a click on the chart itself (not on a drawing) clears the selection
  useEffect(() => {
    if (!handle) return;
    const el = handle.container;
    const down = () => {
      setSel(null);
      setMeasure(null);
      setColorOpen(false);
    };
    el.addEventListener("pointerdown", down);
    return () => el.removeEventListener("pointerdown", down);
  }, [handle]);

  // while a drawing tool is armed the SVG catches the mouse, so the wheel is handed on to the chart's zoom
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg || !handle) return;
    const fwd = (e: WheelEvent) => {
      e.preventDefault();
      handle.container.dispatchEvent(new WheelEvent("wheel", { deltaX: e.deltaX, deltaY: e.deltaY, ctrlKey: e.ctrlKey, bubbles: true, cancelable: true }));
    };
    svg.addEventListener("wheel", fwd, { passive: false });
    return () => svg.removeEventListener("wheel", fwd);
  }, [handle, tool]);

  // ---- keyboard ------------------------------------------------------------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tg = e.target as HTMLElement | null;
      if (tg && (tg.tagName === "INPUT" || tg.tagName === "TEXTAREA" || tg.tagName === "SELECT")) return;
      if (e.key === "Escape") {
        setDraft(null);
        draftRef.current = null;
        setMeasure(null);
        setTool("cursor");
        setSel(null);
        setEditing(null);
      } else if ((e.key === "Delete" || e.key === "Backspace") && sel) {
        e.preventDefault();
        setAll(itemsRef.current.filter((i) => i.id !== sel), true);
        setSel(null);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        undo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sel]);

  function undo() {
    const prev = hist.current.pop();
    if (!prev) return;
    itemsRef.current = prev;
    setItems(prev);
    dirty.current = true;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(flush, 700);
    setSel(null);
  }

  // ---- coordinate helpers --------------------------------------------------
  function toPx(pt: Pt): { x: number; y: number } | null {
    if (!handle) return null;
    const x = handle.chart.timeScale().logicalToCoordinate(tm.toL(pt.t) as never);
    const y = handle.series.priceToCoordinate(pt.p);
    return x == null || y == null ? null : { x, y };
  }
  function fromPx(x: number, y: number, snap: boolean): Pt | null {
    if (!handle) return null;
    const ts = handle.chart.timeScale();
    let l = ts.coordinateToLogical(x);
    let p = handle.series.coordinateToPrice(y);
    if (l == null || p == null) return null;
    let price = p as number;
    let lo = l as number;
    if (snap && magnet && bars.length) {
      const i = Math.max(0, Math.min(bars.length - 1, Math.round(lo)));
      lo = i;
      const b = bars[i];
      let best = Infinity;
      for (const v of [b.open, b.high, b.low, b.close]) {
        const py = handle.series.priceToCoordinate(v);
        if (py != null && Math.abs(py - y) < best) {
          best = Math.abs(py - y);
          if (best < 28) price = v;
        }
      }
    }
    return { t: tm.toT(lo), p: price };
  }
  function local(e: { clientX: number; clientY: number }) {
    const r = svgRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  // ---- creating ------------------------------------------------------------
  function addItem(type: Kind, pts: Pt[], text?: string) {
    const it: Item = { id: newId(), type, pts, color, width, ...(text != null ? { text } : {}) };
    setAll([...itemsRef.current, it], true);
    return it;
  }
  function finish(pts: Pt[]) {
    const a = toPx(pts[0]);
    const b = toPx(pts[1]);
    draftRef.current = null;
    setDraft(null);
    if (!a || !b || Math.hypot(a.x - b.x, a.y - b.y) < 4) return;
    if (tool === "measure") {
      setMeasure({ pts });
    } else {
      const it = addItem(tool as Kind, pts);
      setSel(it.id);
    }
    setTool("cursor");
  }
  function onCapDown(e: React.PointerEvent) {
    if (e.button !== 0) return;
    const pos = local(e);
    const pt = fromPx(pos.x, pos.y, true);
    if (!pt) return;
    if (tool === "hline" || tool === "vline") {
      setSel(addItem(tool, [pt]).id);
      setTool("cursor");
      return;
    }
    if (tool === "text") {
      const it = addItem("text", [pt], "");
      setEditing(it.id);
      setSel(it.id);
      setTool("cursor");
      return;
    }
    if (draftRef.current) {
      finish([draftRef.current.pts[0], pt]); // second click of a click-click drawing
      return;
    }
    setMeasure(null);
    const d = { pts: [pt, pt] };
    draftRef.current = d;
    setDraft(d);
    downPx.current = pos;
    moved.current = false;
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
  }
  function onCapMove(e: React.PointerEvent) {
    const pos = local(e);
    setHover(pos);
    const d = draftRef.current;
    if (!d) return;
    const pt = fromPx(pos.x, pos.y, true);
    if (!pt) return;
    if (downPx.current && Math.hypot(pos.x - downPx.current.x, pos.y - downPx.current.y) > 5) moved.current = true;
    const nd = { pts: [d.pts[0], pt] };
    draftRef.current = nd;
    setDraft(nd);
  }
  function onCapUp() {
    const d = draftRef.current;
    if (d && moved.current) finish(d.pts); // press-drag-release
  }

  // ---- selecting / moving / resizing ----------------------------------------
  function startDrag(e: React.PointerEvent, it: Item, kind: "move" | "handle", idx = 0) {
    if (e.button !== 0) return;
    e.stopPropagation();
    setSel(it.id);
    setMeasure(null);
    hist.current = [...hist.current.slice(-49), itemsRef.current];
    const pos = local(e);
    dragRef.current = { kind, id: it.id, idx, sx: pos.x, sy: pos.y, orig: it.pts.map((q) => ({ ...q })) };
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
  }
  function onDragMove(e: React.PointerEvent) {
    const d = dragRef.current;
    if (!d) return;
    const pos = local(e);
    let pts: Pt[] | null = null;
    if (d.kind === "handle") {
      const pt = fromPx(pos.x, pos.y, true);
      if (pt) pts = d.orig.map((q, i) => (i === d.idx ? pt : q));
    } else {
      const dx = pos.x - d.sx;
      const dy = pos.y - d.sy;
      const out: Pt[] = [];
      for (const q of d.orig) {
        const px = toPx(q);
        const np = px ? fromPx(px.x + dx, px.y + dy, false) : null;
        if (!np) return;
        out.push(np);
      }
      pts = out;
    }
    if (!pts) return;
    const next = itemsRef.current.map((i) => (i.id === d.id ? { ...i, pts: pts! } : i));
    itemsRef.current = next;
    setItems(next);
    dirty.current = true;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(flush, 700);
  }
  function endDrag() {
    dragRef.current = null;
  }

  function pickTool(t: Tool) {
    setTool(t);
    setDraft(null);
    draftRef.current = null;
    setMeasure(null);
    setEditing(null);
    if (t !== "cursor") setSel(null);
  }
  function pickColor(c: string) {
    setColor(c);
    setColorOpen(false);
    if (sel) setAll(itemsRef.current.map((i) => (i.id === sel ? { ...i, color: c } : i)), true);
  }
  function pickWidth() {
    const w = WIDTHS[(WIDTHS.indexOf(width) + 1) % WIDTHS.length];
    setWidth(w);
    if (sel) setAll(itemsRef.current.map((i) => (i.id === sel ? { ...i, width: w } : i)), true);
  }

  // ---- rendering shapes ------------------------------------------------------
  const plotW = handle ? handle.chart.timeScale().width() : 0;
  const plotH = handle ? Math.max(0, handle.container.clientHeight - handle.chart.timeScale().height()) : 0;
  const armed = tool !== "cursor";

  function renderShape(it: Item, ghost = false) {
    const px = it.pts.map(toPx);
    if (px.some((q) => !q)) return null;
    const [a, b] = px as { x: number; y: number }[];
    const common = { stroke: it.color, strokeWidth: it.width, fill: "none" } as const;
    const hit = (props: Record<string, unknown>): any => ({ ...props, stroke: "transparent", strokeWidth: 12, fill: "none", pointerEvents: ghost || armed ? "none" : "stroke", style: { cursor: "move" } });
    let body: JSX.Element | null = null;
    let label: JSX.Element | null = null;
    if (it.type === "trend" && b) {
      body = (
        <>
          <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} {...common} />
          <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} {...hit({})} />
        </>
      );
    } else if (it.type === "ray" && b) {
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy) || 1;
      const k = (plotW + plotH + 200) / len;
      const x2 = a.x + dx * k;
      const y2 = a.y + dy * k;
      body = (
        <>
          <line x1={a.x} y1={a.y} x2={x2} y2={y2} {...common} />
          <line x1={a.x} y1={a.y} x2={x2} y2={y2} {...hit({})} />
        </>
      );
    } else if (it.type === "hline") {
      body = (
        <>
          <line x1={0} y1={a.y} x2={plotW} y2={a.y} {...common} />
          <line x1={0} y1={a.y} x2={plotW} y2={a.y} {...hit({})} />
        </>
      );
      label = (
        <text x={plotW - 6} y={a.y - 4} fill={it.color} fontSize={11} textAnchor="end" style={{ pointerEvents: "none" }}>
          {money(it.pts[0].p)}
        </text>
      );
    } else if (it.type === "vline") {
      body = (
        <>
          <line x1={a.x} y1={0} x2={a.x} y2={plotH} {...common} />
          <line x1={a.x} y1={0} x2={a.x} y2={plotH} {...hit({})} />
        </>
      );
      label = (
        <text x={a.x + 4} y={12} fill={it.color} fontSize={11} style={{ pointerEvents: "none" }}>
          {new Date(it.pts[0].t * 1000).toISOString().slice(0, 10)}
        </text>
      );
    } else if (it.type === "rect" && b) {
      const x = Math.min(a.x, b.x);
      const y = Math.min(a.y, b.y);
      const w = Math.abs(a.x - b.x);
      const h = Math.abs(a.y - b.y);
      body = (
        <>
          <rect x={x} y={y} width={w} height={h} {...common} fill={it.color} fillOpacity={0.12} pointerEvents="none" />
          <rect x={x} y={y} width={w} height={h} {...hit({})} />
        </>
      );
    } else if (it.type === "fib" && b) {
      const x1 = Math.min(a.x, b.x);
      const x2 = Math.max(a.x, b.x);
      const lv = FIB.map((L) => {
        const price = it.pts[1].p + (it.pts[0].p - it.pts[1].p) * L;
        const y = handle!.series.priceToCoordinate(price);
        return { L, price, y };
      }).filter((q) => q.y != null) as { L: number; price: number; y: number }[];
      body = (
        <>
          {lv.slice(0, -1).map((q, i) => (
            <rect key={"f" + i} x={x1} y={Math.min(q.y, lv[i + 1].y)} width={x2 - x1} height={Math.abs(lv[i + 1].y - q.y)} fill={it.color} fillOpacity={i % 2 ? 0.05 : 0.1} pointerEvents="none" />
          ))}
          {lv.map((q) => (
            <g key={q.L}>
              <line x1={x1} y1={q.y} x2={x2} y2={q.y} {...common} strokeWidth={Math.max(1, it.width - 1)} />
              <line x1={x1} y1={q.y} x2={x2} y2={q.y} {...hit({})} />
              <text x={x1 + 4} y={q.y - 3} fill={it.color} fontSize={10.5} style={{ pointerEvents: "none" }}>
                {q.L} ({money(q.price)})
              </text>
            </g>
          ))}
          <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke={it.color} strokeWidth={1} strokeDasharray="4 4" pointerEvents="none" />
        </>
      );
    } else if (it.type === "text") {
      const t = it.text || "";
      body = t ? (
        <g onDoubleClick={() => setEditing(it.id)}>
          <rect x={a.x - 4} y={a.y - 15} width={Math.max(14, t.length * 7 + 8)} height={20} rx={3} fill="rgba(20,23,31,0.85)" stroke={it.color} strokeWidth={1} pointerEvents={ghost || armed ? "none" : "all"} style={{ cursor: "move" }} />
          <text x={a.x} y={a.y} fill={it.color} fontSize={12.5} style={{ pointerEvents: "none" }}>
            {t}
          </text>
        </g>
      ) : null;
    }
    if (!body) return null;
    const selected = sel === it.id && !ghost;
    return (
      <g
        key={it.id}
        onPointerDown={ghost || armed ? undefined : (e) => startDrag(e, it, "move")}
        onPointerMove={ghost ? undefined : onDragMove}
        onPointerUp={ghost ? undefined : endDrag}
      >
        {body}
        {label}
        {selected && it.type !== "hline" && it.type !== "vline" && it.type !== "text"
          ? px.map((q, i) =>
              q ? (
                <circle
                  key={i}
                  cx={q.x}
                  cy={q.y}
                  r={5}
                  fill="#14171f"
                  stroke={it.color}
                  strokeWidth={2}
                  style={{ cursor: "grab", pointerEvents: "all" }}
                  onPointerDown={(e) => startDrag(e, it, "handle", i)}
                  onPointerMove={onDragMove}
                  onPointerUp={endDrag}
                />
              ) : null,
            )
          : null}
      </g>
    );
  }

  function renderMeasure(m: { pts: Pt[] }) {
    const a = toPx(m.pts[0]);
    const b = toPx(m.pts[1]);
    if (!a || !b) return null;
    const dp = m.pts[1].p - m.pts[0].p;
    const pct = (dp / m.pts[0].p) * 100;
    const bs = Math.round(tm.toL(m.pts[1].t) - tm.toL(m.pts[0].t));
    const days = Math.round((m.pts[1].t - m.pts[0].t) / 86400);
    const up = dp >= 0;
    const col = up ? "#26a69a" : "#f23645";
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    const w = Math.abs(a.x - b.x);
    const h = Math.abs(a.y - b.y);
    const txt = `${up ? "+" : "−"}${money(Math.abs(dp))} (${up ? "+" : "−"}${Math.abs(pct).toFixed(2)}%)  ·  ${Math.abs(bs)} bars, ${Math.abs(days)} days`;
    const tw = txt.length * 6.3 + 14;
    const cx = x + w / 2;
    const ty = up ? y - 28 : y + h + 8;
    return (
      <g pointerEvents="none">
        <rect x={x} y={y} width={w} height={h} fill={col} fillOpacity={0.15} stroke={col} strokeWidth={1} strokeDasharray="4 3" />
        <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke={col} strokeWidth={1.5} />
        <rect x={cx - tw / 2} y={ty} width={tw} height={20} rx={3} fill={col} />
        <text x={cx} y={ty + 14} fill="#fff" fontSize={11.5} textAnchor="middle">
          {txt}
        </text>
      </g>
    );
  }

  const editItem = editing ? items.find((i) => i.id === editing) : null;
  const editPx = editItem ? toPx(editItem.pts[0]) : null;
  function commitText(v: string) {
    if (!editing) return;
    const t = v.trim();
    const next = t ? itemsRef.current.map((i) => (i.id === editing ? { ...i, text: t } : i)) : itemsRef.current.filter((i) => i.id !== editing);
    setAll(next, false);
    setEditing(null);
  }

  if (!handle) return null;
  const btn = "w-7 h-7 shrink-0 flex items-center justify-center rounded text-[#b2b5be] hover:bg-[#2a2e39] hover:text-white";
  return (
    <>
      <svg ref={svgRef} className="absolute top-0 left-0 z-10" width={plotW} height={plotH} style={{ overflow: "hidden", pointerEvents: "none" }}>
        {armed && (
          <rect
            x={0}
            y={0}
            width={plotW}
            height={plotH}
            fill="transparent"
            style={{ pointerEvents: "all", cursor: "crosshair" }}
            onPointerDown={onCapDown}
            onPointerMove={onCapMove}
            onPointerUp={onCapUp}
            onPointerLeave={() => setHover(null)}
          />
        )}
        {items.map((it) => renderShape(it))}
        {draft && tool !== "measure" && renderShape({ id: "draft", type: tool as Kind, pts: draft.pts, color, width }, true)}
        {draft && tool === "measure" && renderMeasure(draft)}
        {measure && renderMeasure(measure)}
        {armed && hover && <circle cx={hover.x} cy={hover.y} r={3} fill={color} opacity={0.8} pointerEvents="none" />}
      </svg>
      {editItem && editPx && (
        <input
          ref={(el) => {
            if (el && !el.dataset.f) {
              el.dataset.f = "1";
              window.setTimeout(() => el.focus(), 60); // after the mouse-down that placed it has finished moving focus
            }
          }}
          className="absolute z-20 px-1.5 py-0.5 text-[12.5px] rounded outline-none"
          style={{ left: editPx.x - 4, top: editPx.y - 17, background: "#14171f", color: editItem.color, border: `1px solid ${editItem.color}`, minWidth: 120 }}
          defaultValue={editItem.text || ""}
          placeholder="Type a note, Enter to save"
          onKeyDown={(e) => {
            if (e.key === "Enter") commitText((e.target as HTMLInputElement).value);
            if (e.key === "Escape") commitText(editItem.text || "");
          }}
          onBlur={(e) => commitText(e.target.value)}
        />
      )}
      <div className="absolute z-20 left-1 top-8 bottom-8 overflow-y-auto grid grid-cols-2 content-start gap-0.5 p-0.5 rounded bg-[#1c2030] border border-[#2a2e39]" style={{ scrollbarWidth: "none" }}>
        {TOOLS.map((t) => (
          <button key={t.id} title={t.title} onClick={() => pickTool(t.id)} className={btn + (tool === t.id ? " !bg-[#2962ff] !text-white" : "")}>
            <svg width="20" height="20" viewBox="0 0 20 20">
              {t.icon}
            </svg>
          </button>
        ))}
        <div className="h-px bg-[#2a2e39] my-0.5 col-span-2" />
        <button title={magnet ? "Magnet on — points snap to the bar's open/high/low/close" : "Magnet off — click to snap points to OHLC"} onClick={() => setMagnet((m) => !m)} className={btn + (magnet ? " !bg-[#2962ff] !text-white" : "")}>
          <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8">
            <path d="M5 4v7a5 5 0 0010 0V4M5 7h3M12 7h3" />
          </svg>
        </button>
        <div className="relative">
          <button title="Colour (also recolours the selected drawing)" onClick={() => setColorOpen((o) => !o)} className={btn}>
            <span className="w-4 h-4 rounded-full border border-[#555]" style={{ background: color }} />
          </button>
          {colorOpen && (
            <div className="fixed ml-8 -mt-6 flex gap-1 p-1.5 rounded bg-[#1c2030] border border-[#2a2e39]">
              {COLORS.map((c) => (
                <button key={c} onClick={() => pickColor(c)} className="w-5 h-5 rounded-full border" style={{ background: c, borderColor: c === color ? "#fff" : "#444" }} />
              ))}
            </div>
          )}
        </div>
        <button title="Line thickness (also changes the selected drawing)" onClick={pickWidth} className={btn}>
          <svg width="20" height="20" viewBox="0 0 20 20">
            <rect x="3" y={10 - width / 2} width="14" height={width} fill="currentColor" />
          </svg>
        </button>
        <div className="h-px bg-[#2a2e39] my-0.5 col-span-2" />
        <button title="Undo (Ctrl/⌘+Z)" onClick={undo} className={btn}>
          ↶
        </button>
        <button
          title="Delete the selected drawing (Delete key)"
          disabled={!sel}
          onClick={() => {
            if (!sel) return;
            setAll(itemsRef.current.filter((i) => i.id !== sel), true);
            setSel(null);
          }}
          className={btn + (sel ? "" : " opacity-30")}
        >
          🗑
        </button>
        <button
          title="Remove every drawing on this stock"
          disabled={items.length === 0}
          onClick={() => {
            if (items.length && window.confirm(`Remove all ${items.length} drawings on ${drawKey}?`)) {
              setAll([], true);
              setSel(null);
            }
          }}
          className={btn + (items.length ? "" : " opacity-30")}
        >
          ✕
        </button>
        {saveErr && <div className="col-span-2 text-[9px] text-[#f23645] text-center leading-tight" title="The last save failed — the drawing is still here but not stored yet">not saved</div>}
      </div>
    </>
  );
}
