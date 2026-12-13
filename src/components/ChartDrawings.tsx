import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { IChartApi, ISeriesApi } from "lightweight-charts";
import { api, ChartBar } from "../lib/api";
import { CloseIcon, CopyIcon, EyeIcon, PinIcon, TrashIcon, UndoIcon } from "./icons";

// 2026-12-06 ("can charts page be added with drawing tools as its on trading
// view") — a TradingView-style drawing layer over the candlestick chart.
// An SVG sits on top of the chart; every drawing is stored as (unix time,
// price) points, converted to pixels through the chart's own time and price
// scales on every frame, so drawings follow pan / zoom / log scale and
// survive switching between D / W / M (a point is a moment, not a bar).
// Saved per stock in the database (api/watchlist.py "chart_draw").

export const TOOLBAR_W = 44; // the left banner

export interface ChartHandle {
  chart: IChartApi;
  series: ISeriesApi<"Candlestick">;
  container: HTMLDivElement;
}

type Pt = { t: number; p: number };
type Kind =
  | "trend" | "info" | "ext" | "angle" | "ray" | "arrow" | "hray" | "hline" | "vline" | "cross"
  | "channel" | "regress" | "fork"
  | "fib" | "fibext" | "fibtime"
  | "rect" | "ellipse" | "triangle" | "brush"
  | "text" | "label" | "arrowUp" | "arrowDown" | "flag"
  | "pRange" | "dRange" | "pos";
type Tool = "cursor" | Kind | "measure" | "long" | "short";
interface Item {
  id: string;
  type: Kind;
  pts: Pt[];
  color: string;
  width: number;
  text?: string;
  dash?: number; // 0 solid, 1 dashed, 2 dotted
}

const COLORS = ["#d9a23a", "#4a78d9", "#3f9a8f", "#c9505c", "#c8ccd4", "#9566a8", "#4aa3b0", "#8a8f99"];
const WIDTHS = [1, 2, 3, 4];
const LINE_OPACITY = 0.36; // drawn lines sit quietly over the candles; the one you have selected is shown at full strength
const FIB = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
const FIB_EXT = [0, 0.382, 0.618, 1, 1.272, 1.618, 2.618];
const FIB_TIME = [0, 1, 2, 3, 5, 8, 13, 21, 34, 55];

// how many points a tool takes: 1 = one click, 2 = drag or click twice, 3 = three clicks, 0 = freehand
const NEED: Record<Tool, number> = {
  cursor: 0, measure: 2, long: 2, short: 2,
  trend: 2, info: 2, ext: 2, angle: 2, ray: 2, arrow: 2, hray: 1, hline: 1, vline: 1, cross: 1,
  channel: 3, regress: 2, fork: 3, fib: 2, fibext: 3, fibtime: 2,
  rect: 2, ellipse: 2, triangle: 3, brush: 0,
  text: 1, label: 1, arrowUp: 1, arrowDown: 1, flag: 1, pRange: 2, dRange: 2, pos: 2,
};
const NO_HANDLES: Kind[] = ["hline", "vline", "cross", "hray", "text", "label", "arrowUp", "arrowDown", "flag", "brush"];
const kindOf = (t: Tool): Kind => (t === "long" || t === "short" ? "pos" : (t as Kind));

const ic = (d: string, fill = false) => <path d={d} stroke="currentColor" fill={fill ? "currentColor" : "none"} strokeWidth="1.5" strokeLinejoin="round" />;
interface ToolDef {
  id: Tool;
  name: string;
  icon: JSX.Element;
}
const GROUPS: { id: string; title: string; tools: ToolDef[] }[] = [
  {
    id: "lines",
    title: "Lines",
    tools: [
      { id: "trend", name: "Trend line", icon: ic("M3 16L17 4M3 16m-1.5 0a1.5 1.5 0 103 0 1.5 1.5 0 10-3 0M17 4m-1.5 0a1.5 1.5 0 103 0 1.5 1.5 0 10-3 0") },
      { id: "info", name: "Info line (Δ price, %, bars)", icon: ic("M3 16L17 6M8 5h9v4H8z") },
      { id: "ext", name: "Extended line", icon: ic("M1 18L19 2M10 10m-1.5 0a1.5 1.5 0 103 0 1.5 1.5 0 10-3 0") },
      { id: "angle", name: "Trend angle", icon: ic("M3 16L17 5M3 16H17M7 16a5 5 0 00-1-3") },
      { id: "ray", name: "Ray", icon: ic("M3 15L18 4M3 15m-1.5 0a1.5 1.5 0 103 0 1.5 1.5 0 10-3 0") },
      { id: "arrow", name: "Arrow", icon: ic("M3 16L16 5M16 5l-6 0M16 5l0 6") },
      { id: "hray", name: "Horizontal ray", icon: ic("M4 10H18M4 10m-1.5 0a1.5 1.5 0 103 0 1.5 1.5 0 10-3 0") },
      { id: "hline", name: "Horizontal line", icon: ic("M2 10H18M10 10m-1.5 0a1.5 1.5 0 103 0 1.5 1.5 0 10-3 0") },
      { id: "vline", name: "Vertical line", icon: ic("M10 2V18M10 10m-1.5 0a1.5 1.5 0 103 0 1.5 1.5 0 10-3 0") },
      { id: "cross", name: "Cross line", icon: ic("M2 10H18M10 2V18") },
    ],
  },
  {
    id: "channels",
    title: "Channels & forks",
    tools: [
      { id: "channel", name: "Parallel channel", icon: ic("M3 13L17 6M3 18L17 11") },
      { id: "regress", name: "Regression trend", icon: ic("M3 15L17 5M3 11L17 1M3 19L17 9") },
      { id: "fork", name: "Pitchfork", icon: ic("M3 10H17M5 5L17 5M5 15L17 15M3 10l2-5M3 10l2 5") },
    ],
  },
  {
    id: "fib",
    title: "Fibonacci",
    tools: [
      { id: "fib", name: "Fib retracement", icon: ic("M3 4H17M3 8H17M3 12H17M3 16H17M5 16L15 4") },
      { id: "fibext", name: "Trend-based fib extension", icon: ic("M3 17L8 6L12 12M10 3H18M10 7H18M10 15H18") },
      { id: "fibtime", name: "Fib time zones", icon: ic("M3 3V17M6 3V17M9 3V17M14 3V17") },
    ],
  },
  {
    id: "shapes",
    title: "Shapes",
    tools: [
      { id: "rect", name: "Rectangle", icon: <rect x="4" y="6" width="12" height="8" stroke="currentColor" fill="none" strokeWidth="1.5" /> },
      { id: "ellipse", name: "Ellipse / circle", icon: <ellipse cx="10" cy="10" rx="7" ry="5" stroke="currentColor" fill="none" strokeWidth="1.5" /> },
      { id: "triangle", name: "Triangle", icon: ic("M10 4L17 16H3z") },
      { id: "brush", name: "Brush (freehand)", icon: ic("M3 15C6 5 8 17 11 9S15 7 17 5") },
    ],
  },
  {
    id: "notes",
    title: "Notes & markers",
    tools: [
      { id: "text", name: "Text note", icon: ic("M5 5H15M10 5V16") },
      { id: "label", name: "Price label", icon: ic("M6 6H17V14H6L2 10z") },
      { id: "arrowUp", name: "Arrow up marker", icon: ic("M10 3L16 10H12V17H8V10H4z", true) },
      { id: "arrowDown", name: "Arrow down marker", icon: ic("M10 17L16 10H12V3H8V10H4z", true) },
      { id: "flag", name: "Flag", icon: ic("M5 3V17M5 4H16L13 8L16 12H5") },
    ],
  },
  {
    id: "measure",
    title: "Measure & positions",
    tools: [
      { id: "measure", name: "Measure (temporary)", icon: ic("M3 10H17M3 6V14M17 6V14M6 8l-3 2 3 2M14 8l3 2-3 2") },
      { id: "pRange", name: "Price range", icon: ic("M4 5H16M4 15H16M10 5V15M8 7l2-2 2 2M8 13l2 2 2-2") },
      { id: "dRange", name: "Date range", icon: ic("M5 4V16M15 4V16M5 10H15M7 8l-2 2 2 2M13 8l2 2-2 2") },
      { id: "long", name: "Long position (risk / reward)", icon: ic("M3 4H17V10H3zM3 10H17V16H3z") },
      { id: "short", name: "Short position (risk / reward)", icon: ic("M3 4H17V10H3zM3 10H17V16H3z") },
    ],
  },
];

const ALL_TOOLS: ToolDef[] = GROUPS.flatMap((g) => g.tools);
const lsGet = <T,>(k: string, d: T): T => {
  try {
    return JSON.parse(localStorage.getItem(k) || "null") ?? d;
  } catch {
    return d;
  }
};
const lsSet = (k: string, v: unknown) => {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch {
    // best-effort
  }
};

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
  const [width, setWidth] = useState(1);
  const hlineSaved = useRef<{ color: string; width: number } | null>(null);
  const [magnet, setMagnet] = useState(false);
  const [sel, setSel] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ pts: Pt[] } | null>(null);
  const [measure, setMeasure] = useState<{ pts: Pt[] } | null>(null);
  const [hover, setHover] = useState<{ x: number; y: number } | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [colorOpen, setColorOpen] = useState(false);
  const [dash, setDash] = useState(0);
  const [stay, setStay] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [fly, setFly] = useState<{ id: string; top: number; left: number } | null>(null);
  const [lastIn, setLastIn] = useState<Record<string, Tool>>({});
  // starred tools, and a count of every tool picked: the quick row on the toolbar shows the stars first, then the most used
  const [favs, setFavs] = useState<Tool[]>(() => lsGet("chartDrawFav", []));
  const [uses, setUses] = useState<Record<string, number>>(() => lsGet("chartDrawUse", {}));
  const quick: ToolDef[] = [
    ...favs.map((id) => ALL_TOOLS.find((t) => t.id === id)).filter(Boolean),
    ...Object.entries(uses)
      .sort((a, b) => b[1] - a[1])
      .map(([id]) => ALL_TOOLS.find((t) => t.id === id))
      .filter((t): t is ToolDef => !!t && !favs.includes(t.id)),
  ].slice(0, 6) as ToolDef[];
  function toggleFav(id: Tool) {
    const next = favs.includes(id) ? favs.filter((f) => f !== id) : [...favs, id];
    setFavs(next);
    lsSet("chartDrawFav", next);
  }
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
  const drawnRef = useRef(false);
  drawnRef.current = items.length > 0 || !!draft || !!measure || !!editing;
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
        if (drawnRef.current) setTick((x) => x + 1); // nothing drawn = nothing to move: don't re-render React on every zoom frame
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
      setFly(null);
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
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "d" && sel) {
        e.preventDefault();
        clone();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        undo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sel]);

  function clone() {
    const it = itemsRef.current.find((i) => i.id === sel);
    if (!it) return;
    const copy: Item = { ...it, id: newId(), pts: it.pts.map((q) => ({ t: tm.toT(tm.toL(q.t) + 4), p: q.p })) };
    setAll([...itemsRef.current, copy], true);
    setSel(copy.id);
  }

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
    const x = xOf(tm.toL(pt.t));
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
    const it: Item = { id: newId(), type, pts, color, width, ...(dash ? { dash } : {}), ...(text != null ? { text } : {}) };
    setAll([...itemsRef.current, it], true);
    return it;
  }
  const afterDraw = () => {
    if (!stay) setTool("cursor");
  };
  function finish(pts: Pt[]) {
    const n = NEED[tool];
    draftRef.current = null;
    setDraft(null);
    if (n === 0) {
      if (pts.length < 3) return;
    } else if (n >= 2) {
      const a = toPx(pts[0]);
      const b = toPx(pts[1]);
      if (!a || !b || Math.hypot(a.x - b.x, a.y - b.y) < 4) return;
    }
    if (tool === "measure") {
      setMeasure({ pts });
      setTool("cursor");
      return;
    }
    let out = pts;
    if (tool === "long" || tool === "short") out = [pts[0], pts[1], { t: pts[1].t, p: pts[0].p - (pts[1].p - pts[0].p) / 2 }]; // stop mirrors half the target distance (2 : 1)
    setSel(addItem(kindOf(tool), out).id);
    afterDraw();
  }
  // fixes the floating point where it is: finishes the drawing, or starts the next point
  function fixPoint(d: { pts: Pt[] }, pt: Pt) {
    const n = NEED[tool];
    if (d.pts.length >= n) {
      finish([...d.pts.slice(0, -1), pt]);
    } else {
      const nd = { pts: [...d.pts.slice(0, -1), pt, pt] };
      draftRef.current = nd;
      setDraft(nd);
    }
  }
  function onCapDown(e: React.PointerEvent) {
    if (e.button !== 0) return;
    const pos = local(e);
    const pt = fromPx(pos.x, pos.y, true);
    if (!pt) return;
    const n = NEED[tool];
    if (n === 1) {
      if (tool === "text") {
        const it = addItem("text", [pt], "");
        setEditing(it.id);
        setSel(it.id);
        setTool("cursor");
        return;
      }
      setSel(addItem(kindOf(tool), [pt]).id);
      afterDraw();
      return;
    }
    if (draftRef.current) {
      fixPoint(draftRef.current, pt); // a click-click drawing
      return;
    }
    setMeasure(null);
    const d = { pts: n === 0 ? [pt] : [pt, pt] };
    draftRef.current = d;
    setDraft(d);
    downPx.current = pos;
    moved.current = false;
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
  }
  // the capture layer sits over the chart, so the chart never sees the mouse: move its crosshair (and the OHLC legend) for it
  function moveCrosshair(x: number, y: number) {
    if (!handle || !bars.length) return;
    const l = handle.chart.timeScale().coordinateToLogical(x);
    const p = handle.series.coordinateToPrice(y);
    if (l == null || p == null) return;
    const i = Math.max(0, Math.min(bars.length - 1, Math.round(l as number)));
    try {
      handle.chart.setCrosshairPosition(p as number, tm.toT(i) as any, handle.series);
    } catch {
      // best-effort
    }
  }
  function clearCrosshair() {
    try {
      handle?.chart.clearCrosshairPosition();
    } catch {
      // best-effort
    }
  }

  function onCapMove(e: React.PointerEvent) {
    const pos = local(e);
    setHover(pos);
    moveCrosshair(pos.x, pos.y);
    const d = draftRef.current;
    if (!d) return;
    const pt = fromPx(pos.x, pos.y, true);
    if (!pt) return;
    if (downPx.current && Math.hypot(pos.x - downPx.current.x, pos.y - downPx.current.y) > 5) moved.current = true;
    if (NEED[tool] === 0) {
      if (!moved.current && d.pts.length === 1 && e.buttons === 0) return;
      if (e.buttons === 0) return;
      const last = toPx(d.pts[d.pts.length - 1]);
      if (last && Math.hypot(last.x - pos.x, last.y - pos.y) < 3) return;
      if (d.pts.length >= 190) return;
      const nd = { pts: [...d.pts, pt] };
      draftRef.current = nd;
      setDraft(nd);
      return;
    }
    const nd = { pts: [...d.pts.slice(0, -1), pt] };
    draftRef.current = nd;
    setDraft(nd);
  }
  function onCapUp() {
    const d = draftRef.current;
    if (!d) return;
    if (NEED[tool] === 0) {
      finish(d.pts); // brush: release ends the stroke
      return;
    }
    if (moved.current) {
      moved.current = false;
      fixPoint(d, d.pts[d.pts.length - 1]); // press-drag-release fixes this point
    }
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
    if (t !== "cursor") {
      const next = { ...uses, [t]: (uses[t] ?? 0) + 1 };
      setUses(next);
      lsSet("chartDrawUse", next);
    }
    // the horizontal line starts blue and as thin as it gets; the style you had comes back for the next tool
    if (t === "hline") {
      if (!hlineSaved.current) hlineSaved.current = { color, width };
      setColor(COLORS[1]);
      setWidth(1);
    } else if (hlineSaved.current) {
      setColor(hlineSaved.current.color);
      setWidth(hlineSaved.current.width);
      hlineSaved.current = null;
    }
    setTool(t);
    setFly(null);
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
  function pickDash() {
    const d = (dash + 1) % 3;
    setDash(d);
    if (sel) setAll(itemsRef.current.map((i) => (i.id === sel ? { ...i, dash: d } : i)), true);
  }
  function pickWidth() {
    const w = WIDTHS[(WIDTHS.indexOf(width) + 1) % WIDTHS.length];
    setWidth(w);
    if (sel) setAll(itemsRef.current.map((i) => (i.id === sel ? { ...i, width: w } : i)), true);
  }

  // ---- rendering shapes ------------------------------------------------------
  const plotW = handle ? handle.chart.timeScale().width() : 0;
  const plotH = handle ? Math.max(0, handle.chart.panes()[0]?.getHeight?.() ?? handle.container.clientHeight - handle.chart.timeScale().height()) : 0; // the price pane only (the RSI pane below is not drawn on)
  const armed = tool !== "cursor";

  type XY = { x: number; y: number };
  // A point drawn on one timeframe can fall between two bars of another (a day inside a week): it sits on the bar that contains it, as in TradingView.
  // The library answers 0 (the chart's left edge) for anything but a whole bar number, which stretched rays and lines across the whole chart.
  function xOf(l: number) {
    return handle!.chart.timeScale().logicalToCoordinate(Math.floor(l + 1e-6) as never);
  }
  const yOf = (p: number) => handle!.series.priceToCoordinate(p);
  const statLine = (p0: Pt, p1: Pt, withBars = true) => {
    const dp = p1.p - p0.p;
    const pct = (dp / p0.p) * 100;
    const bs = Math.round(tm.toL(p1.t) - tm.toL(p0.t));
    const days = Math.round((p1.t - p0.t) / 86400);
    const sg = dp >= 0 ? "+" : "−";
    return `${sg}${money(Math.abs(dp))} (${sg}${Math.abs(pct).toFixed(2)}%)${withBars ? `  ·  ${Math.abs(bs)} bars, ${Math.abs(days)} d` : ""}`;
  };
  const chip = (x: number, y: number, t: string, col: string, key?: string) => {
    const w = t.length * 6.3 + 12;
    return (
      <g key={key} pointerEvents="none">
        <rect x={x - w / 2} y={y - 10} width={w} height={20} rx={3} fill={col} />
        <text x={x} y={y + 4} fill="#fff" fontSize={11} textAnchor="middle">
          {t}
        </text>
      </g>
    );
  };
  const arrowHead = (from: XY, to: XY, col: string, size = 9) => {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;
    const bx = to.x - ux * size;
    const by = to.y - uy * size;
    return <polygon points={`${to.x},${to.y} ${bx - uy * size * 0.5},${by + ux * size * 0.5} ${bx + uy * size * 0.5},${by - ux * size * 0.5}`} fill={col} pointerEvents="none" />;
  };

  function renderShape(it: Item, ghost = false) {
    const P = it.pts.map(toPx);
    if (P.some((q) => !q)) return null;
    const Q = P as XY[];
    const a = Q[0];
    const b = Q[1] ?? Q[0];
    const c = Q[2] ?? b;
    const dashArr = it.dash === 1 ? "7 5" : it.dash === 2 ? "2 4" : undefined;
    const common = { stroke: it.color, strokeWidth: it.width, strokeOpacity: it.id === sel ? 1 : LINE_OPACITY, fill: "none", strokeDasharray: dashArr } as const;
    const hit = (props: Record<string, unknown>): any => ({ ...props, stroke: "transparent", strokeWidth: 12, fill: "none", pointerEvents: ghost || armed ? "none" : "stroke", style: { cursor: "move" } });
    const K = plotW + plotH + 400;
    const dirOf = (p: XY, q: XY) => {
      const dx = q.x - p.x;
      const dy = q.y - p.y;
      const len = Math.hypot(dx, dy) || 1;
      return { ux: dx / len, uy: dy / len };
    };
    const seg = (x1: number, y1: number, x2: number, y2: number, k?: string, w?: number) => (
      <g key={k}>
        <line x1={x1} y1={y1} x2={x2} y2={y2} {...common} {...(w ? { strokeWidth: w } : {})} />
        <line x1={x1} y1={y1} x2={x2} y2={y2} {...hit({})} />
      </g>
    );
    const fillPoly = (pts: XY[], op = 0.1) => <polygon points={pts.map((q) => `${q.x},${q.y}`).join(" ")} fill={it.color} fillOpacity={op} pointerEvents="none" />;
    const T = it.type;
    let body: JSX.Element | null = null;
    let label: JSX.Element | null = null;
    if (T === "trend") body = seg(a.x, a.y, b.x, b.y);
    else if (T === "info") {
      body = seg(a.x, a.y, b.x, b.y);
      label = chip((a.x + b.x) / 2, Math.min(a.y, b.y) - 16, statLine(it.pts[0], it.pts[1] ?? it.pts[0]), it.color);
    } else if (T === "ext") {
      const { ux, uy } = dirOf(a, b);
      body = seg(a.x - ux * K, a.y - uy * K, a.x + ux * K, a.y + uy * K);
    } else if (T === "ray") {
      const { ux, uy } = dirOf(a, b);
      body = seg(a.x, a.y, a.x + ux * K, a.y + uy * K);
    } else if (T === "angle") {
      const deg = (Math.atan2(a.y - b.y, b.x - a.x) * 180) / Math.PI;
      body = (
        <>
          {seg(a.x, a.y, b.x, b.y)}
          <line x1={a.x} y1={a.y} x2={b.x} y2={a.y} stroke={it.color} strokeWidth={1} strokeDasharray="3 4" pointerEvents="none" />
        </>
      );
      label = chip(b.x + (b.x >= a.x ? 28 : -28), a.y, `${deg.toFixed(1)}°`, it.color);
    } else if (T === "arrow") {
      body = (
        <>
          {seg(a.x, a.y, b.x, b.y)}
          {arrowHead(a, b, it.color, 8 + it.width * 2)}
        </>
      );
    } else if (T === "hray") {
      body = seg(a.x, a.y, plotW, a.y);
      label = (
        <text x={plotW - 6} y={a.y - 4} fill={it.color} fontSize={11} textAnchor="end" style={{ pointerEvents: "none" }}>
          {money(it.pts[0].p)}
        </text>
      );
    } else if (T === "hline") {
      body = seg(0, a.y, plotW, a.y);
      label = (
        <text x={plotW - 6} y={a.y - 4} fill={it.color} fontSize={11} textAnchor="end" style={{ pointerEvents: "none" }}>
          {money(it.pts[0].p)}
        </text>
      );
    } else if (T === "vline") {
      body = seg(a.x, 0, a.x, plotH);
      label = (
        <text x={a.x + 4} y={12} fill={it.color} fontSize={11} style={{ pointerEvents: "none" }}>
          {new Date(it.pts[0].t * 1000).toISOString().slice(0, 10)}
        </text>
      );
    } else if (T === "cross") {
      body = (
        <>
          {seg(0, a.y, plotW, a.y, "h")}
          {seg(a.x, 0, a.x, plotH, "v")}
        </>
      );
    } else if (T === "channel") {
      const k = (c.x - a.x) / (b.x - a.x || 1e-6);
      const dy = c.y - (a.y + (b.y - a.y) * k);
      body = (
        <>
          {fillPoly([a, b, { x: b.x, y: b.y + dy }, { x: a.x, y: a.y + dy }], 0.08)}
          {seg(a.x, a.y, b.x, b.y, "1")}
          {seg(a.x, a.y + dy, b.x, b.y + dy, "2")}
          <line x1={a.x} y1={a.y + dy / 2} x2={b.x} y2={b.y + dy / 2} stroke={it.color} strokeWidth={1} strokeDasharray="4 4" pointerEvents="none" />
        </>
      );
    } else if (T === "regress") {
      const t0 = Math.min(it.pts[0].t, (it.pts[1] ?? it.pts[0]).t);
      const t1 = Math.max(it.pts[0].t, (it.pts[1] ?? it.pts[0]).t);
      const l0 = Math.max(0, Math.round(tm.toL(t0)));
      const l1 = Math.min(bars.length - 1, Math.round(tm.toL(t1)));
      const m = l1 - l0 + 1;
      if (m < 3) body = seg(a.x, a.y, b.x, b.y);
      else {
        let sx = 0;
        let sy = 0;
        let sxy = 0;
        let sxx = 0;
        for (let i = 0; i < m; i++) {
          const y = bars[l0 + i].close;
          sx += i;
          sy += y;
          sxy += i * y;
          sxx += i * i;
        }
        const slope = (m * sxy - sx * sy) / (m * sxx - sx * sx || 1);
        const icpt = (sy - slope * sx) / m;
        let ss = 0;
        for (let i = 0; i < m; i++) ss += (bars[l0 + i].close - (icpt + slope * i)) ** 2;
        const sd = Math.sqrt(ss / m);
        const X0 = xOf(l0);
        const X1 = xOf(l1);
        const pr = (i: number, k: number) => yOf(icpt + slope * i + k * sd);
        const pts = [pr(0, 2), pr(m - 1, 2), pr(m - 1, -2), pr(0, -2)];
        if (X0 == null || X1 == null || pts.some((v) => v == null)) body = null;
        else {
          body = (
            <>
              {fillPoly([{ x: X0, y: pts[0]! }, { x: X1, y: pts[1]! }, { x: X1, y: pts[2]! }, { x: X0, y: pts[3]! }], 0.07)}
              {seg(X0, pr(0, 0)!, X1, pr(m - 1, 0)!, "c")}
              {seg(X0, pts[0]!, X1, pts[1]!, "u", Math.max(1, it.width - 1))}
              {seg(X0, pts[3]!, X1, pts[2]!, "l", Math.max(1, it.width - 1))}
            </>
          );
        }
      }
    } else if (T === "fork") {
      const mid = { x: (b.x + c.x) / 2, y: (b.y + c.y) / 2 };
      const { ux, uy } = dirOf(a, mid);
      const far = (p: XY) => ({ x: p.x + ux * K, y: p.y + uy * K });
      body = (
        <>
          {fillPoly([b, far(b), far(c), c], 0.07)}
          {seg(a.x, a.y, far(a).x, far(a).y, "m")}
          {seg(b.x, b.y, far(b).x, far(b).y, "b")}
          {seg(c.x, c.y, far(c).x, far(c).y, "c")}
          <line x1={b.x} y1={b.y} x2={c.x} y2={c.y} stroke={it.color} strokeWidth={1} strokeDasharray="3 4" pointerEvents="none" />
        </>
      );
    } else if (T === "fib") {
      const x1 = Math.min(a.x, b.x);
      const x2 = Math.max(a.x, b.x);
      const lv = FIB.map((L) => {
        const price = it.pts[1].p + (it.pts[0].p - it.pts[1].p) * L;
        return { L, price, y: yOf(price) };
      }).filter((q) => q.y != null) as { L: number; price: number; y: number }[];
      body = (
        <>
          {lv.slice(0, -1).map((q, i) => (
            <rect key={"f" + i} x={x1} y={Math.min(q.y, lv[i + 1].y)} width={x2 - x1} height={Math.abs(lv[i + 1].y - q.y)} fill={it.color} fillOpacity={i % 2 ? 0.05 : 0.1} pointerEvents="none" />
          ))}
          {lv.map((q) => (
            <g key={q.L}>
              {seg(x1, q.y, x2, q.y, undefined, Math.max(1, it.width - 1))}
              <text x={x1 + 4} y={q.y - 3} fill={it.color} fontSize={10.5} style={{ pointerEvents: "none" }}>
                {q.L} ({money(q.price)})
              </text>
            </g>
          ))}
          <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke={it.color} strokeWidth={1} strokeDasharray="4 4" pointerEvents="none" />
        </>
      );
    } else if (T === "fibext") {
      const [pa, pb, pc] = [it.pts[0], it.pts[1] ?? it.pts[0], it.pts[2] ?? it.pts[1] ?? it.pts[0]];
      const x1 = Math.min(a.x, b.x, c.x);
      const x2 = Math.max(a.x, b.x, c.x) + 90;
      const lv = FIB_EXT.map((L) => {
        const price = pc.p + (pb.p - pa.p) * L;
        return { L, price, y: yOf(price) };
      }).filter((q) => q.y != null) as { L: number; price: number; y: number }[];
      body = (
        <>
          {lv.map((q) => (
            <g key={q.L}>
              {seg(x1, q.y, x2, q.y, undefined, Math.max(1, it.width - 1))}
              <text x={x1 + 4} y={q.y - 3} fill={it.color} fontSize={10.5} style={{ pointerEvents: "none" }}>
                {q.L} ({money(q.price)})
              </text>
            </g>
          ))}
          <polyline points={`${a.x},${a.y} ${b.x},${b.y} ${c.x},${c.y}`} fill="none" stroke={it.color} strokeWidth={1} strokeDasharray="4 4" pointerEvents="none" />
        </>
      );
    } else if (T === "fibtime") {
      const l0 = tm.toL(it.pts[0].t);
      const dl = tm.toL((it.pts[1] ?? it.pts[0]).t) - l0;
      body = (
        <>
          {FIB_TIME.map((f) => {
            const x = xOf(l0 + dl * f);
            if (x == null || x < -5 || x > plotW + 5) return null;
            return (
              <g key={f}>
                {seg(x, 0, x, plotH, undefined, Math.max(1, it.width - 1))}
                <text x={x + 3} y={12} fill={it.color} fontSize={10.5} style={{ pointerEvents: "none" }}>
                  {f}
                </text>
              </g>
            );
          })}
        </>
      );
    } else if (T === "rect") {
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
    } else if (T === "ellipse") {
      const cx = (a.x + b.x) / 2;
      const cy = (a.y + b.y) / 2;
      const rx = Math.abs(a.x - b.x) / 2;
      const ry = Math.abs(a.y - b.y) / 2;
      body = (
        <>
          <ellipse cx={cx} cy={cy} rx={rx} ry={ry} {...common} fill={it.color} fillOpacity={0.12} pointerEvents="none" />
          <ellipse cx={cx} cy={cy} rx={rx} ry={ry} {...hit({})} />
        </>
      );
    } else if (T === "triangle") {
      const pts = `${a.x},${a.y} ${b.x},${b.y} ${c.x},${c.y}`;
      body = (
        <>
          <polygon points={pts} {...common} fill={it.color} fillOpacity={0.12} pointerEvents="none" />
          <polygon points={pts} {...hit({})} />
        </>
      );
    } else if (T === "brush") {
      const pts = Q.map((q) => `${q.x},${q.y}`).join(" ");
      body = (
        <>
          <polyline points={pts} {...common} strokeLinecap="round" strokeLinejoin="round" />
          <polyline points={pts} {...hit({})} />
        </>
      );
    } else if (T === "text") {
      const t = it.text || "";
      body = t ? (
        <g onDoubleClick={() => setEditing(it.id)}>
          <rect x={a.x - 4} y={a.y - 15} width={Math.max(14, t.length * 7 + 8)} height={20} rx={3} fill="rgba(20,23,31,0.85)" stroke={it.color} strokeWidth={1} pointerEvents={ghost || armed ? "none" : "all"} style={{ cursor: "move" }} />
          <text x={a.x} y={a.y} fill={it.color} fontSize={12.5} style={{ pointerEvents: "none" }}>
            {t}
          </text>
        </g>
      ) : null;
    } else if (T === "label") {
      const t = money(it.pts[0].p);
      const w = t.length * 6.6 + 12;
      body = (
        <g>
          <polygon points={`${a.x},${a.y} ${a.x + 8},${a.y - 10} ${a.x + 8 + w},${a.y - 10} ${a.x + 8 + w},${a.y + 10} ${a.x + 8},${a.y + 10}`} fill={it.color} pointerEvents={ghost || armed ? "none" : "all"} style={{ cursor: "move" }} />
          <text x={a.x + 14} y={a.y + 4} fill="#14171f" fontSize={11.5} fontWeight={600} style={{ pointerEvents: "none" }}>
            {t}
          </text>
        </g>
      );
    } else if (T === "arrowUp" || T === "arrowDown") {
      const s = T === "arrowUp" ? 1 : -1;
      const pts = [[0, 0], [-9, 11 * s], [-4, 11 * s], [-4, 24 * s], [4, 24 * s], [4, 11 * s], [9, 11 * s]].map(([dx, dy]) => `${a.x + dx},${a.y + dy}`).join(" ");
      body = <polygon points={pts} fill={it.color} stroke="#14171f" strokeWidth={0.8} pointerEvents={ghost || armed ? "none" : "all"} style={{ cursor: "move" }} />;
    } else if (T === "flag") {
      body = (
        <g pointerEvents={ghost || armed ? "none" : "all"} style={{ cursor: "move" }}>
          <rect x={a.x - 4} y={a.y - 30} width={26} height={34} fill="transparent" />
          <line x1={a.x} y1={a.y} x2={a.x} y2={a.y - 28} stroke={it.color} strokeWidth={2} />
          <polygon points={`${a.x},${a.y - 28} ${a.x + 20},${a.y - 22} ${a.x},${a.y - 15}`} fill={it.color} />
        </g>
      );
    } else if (T === "pRange" || T === "dRange") {
      const x = Math.min(a.x, b.x);
      const y = Math.min(a.y, b.y);
      const w = Math.abs(a.x - b.x);
      const h = Math.abs(a.y - b.y);
      const p0 = it.pts[0];
      const p1 = it.pts[1] ?? it.pts[0];
      const up = p1.p >= p0.p;
      const col = T === "pRange" ? (up ? "#26a69a" : "#f23645") : it.color;
      const cx = x + w / 2;
      const cy = y + h / 2;
      body = (
        <>
          <rect x={x} y={y} width={w} height={h} fill={col} fillOpacity={0.14} stroke={col} strokeWidth={1} pointerEvents="none" />
          <rect x={x} y={y} width={w} height={h} {...hit({})} />
          {T === "pRange" ? (
            <>
              <line x1={cx} y1={a.y} x2={cx} y2={b.y} stroke={col} strokeWidth={1.5} pointerEvents="none" />
              {arrowHead({ x: cx, y: a.y }, { x: cx, y: b.y }, col)}
            </>
          ) : (
            <>
              <line x1={a.x} y1={cy} x2={b.x} y2={cy} stroke={col} strokeWidth={1.5} pointerEvents="none" />
              {arrowHead({ x: a.x, y: cy }, { x: b.x, y: cy }, col)}
            </>
          )}
        </>
      );
      label = chip(cx, up || T === "dRange" ? y - 16 : y + h + 16, T === "pRange" ? statLine(p0, p1, false) : `${Math.abs(Math.round(tm.toL(p1.t) - tm.toL(p0.t)))} bars, ${Math.abs(Math.round((p1.t - p0.t) / 86400))} days`, col);
    } else if (T === "pos") {
      const ep = it.pts[0].p;
      const tp = (it.pts[1] ?? it.pts[0]).p;
      const sp = it.pts[2]?.p ?? ep - (tp - ep) / 2;
      const ty = yOf(tp);
      const sy = yOf(sp);
      const x = Math.min(a.x, b.x);
      const w = Math.max(40, Math.abs(b.x - a.x));
      if (ty == null || sy == null) body = null;
      else {
        const tPct = ((tp - ep) / ep) * 100;
        const sPct = ((sp - ep) / ep) * 100;
        const rr = Math.abs(tp - ep) / (Math.abs(ep - sp) || 1e-9);
        body = (
          <>
            <rect x={x} y={Math.min(a.y, ty)} width={w} height={Math.abs(ty - a.y)} fill="#26a69a" fillOpacity={0.2} pointerEvents="none" />
            <rect x={x} y={Math.min(a.y, sy)} width={w} height={Math.abs(sy - a.y)} fill="#f23645" fillOpacity={0.2} pointerEvents="none" />
            <rect x={x} y={Math.min(a.y, ty)} width={w} height={Math.abs(ty - a.y)} {...hit({})} />
            <rect x={x} y={Math.min(a.y, sy)} width={w} height={Math.abs(sy - a.y)} {...hit({})} />
            {seg(x, a.y, x + w, a.y, "e", 1.5)}
          </>
        );
        label = (
          <>
            {chip(x + w / 2, ty + (ty < a.y ? -14 : 14), `Target ${money(tp)} (${tPct >= 0 ? "+" : "−"}${Math.abs(tPct).toFixed(2)}%)`, "#26a69a", "t")}
            {chip(x + w / 2, sy + (sy < a.y ? -14 : 14), `Stop ${money(sp)} (${sPct >= 0 ? "+" : "−"}${Math.abs(sPct).toFixed(2)}%)`, "#f23645", "s")}
            {chip(x + w / 2, a.y, `${tp >= ep ? "Long" : "Short"}  ·  R:R ${rr.toFixed(2)}`, "#434651", "r")}
          </>
        );
      }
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
        {selected && !NO_HANDLES.includes(it.type)
          ? (T === "pos" && it.pts[2] ? [Q[0], Q[1], { x: Q[1].x, y: Q[2].y }] : Q).map((q, i) => (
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
            ))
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
  const btn = "w-9 h-9 shrink-0 flex items-center justify-center rounded text-[#b2b5be] hover:bg-[#2a2e39] hover:text-white";
  const slot = typeof document !== "undefined" ? document.getElementById("chart-draw-slot") : null;
  const showStyleBar = !!sel || armed;
  const strip = (
    <>
      {quick.length === 0 && <span className="text-[11px] text-[#5d606b] px-2 whitespace-nowrap">☆ star a drawing tool to pin it here</span>}
      {quick.map((t) => (
        <button
          key={"s" + t.id}
          title={`${t.name}${favs.includes(t.id) ? " ★" : " — most used"}`}
          onClick={() => pickTool(t.id)}
          className={"w-8 h-8 shrink-0 flex items-center justify-center rounded text-[#b2b5be] hover:bg-[#2a2e39] hover:text-white " + (tool === t.id ? "!bg-[#2962ff] !text-white" : "")}
        >
          <svg width="20" height="20" viewBox="0 0 20 20">
            {t.icon}
          </svg>
        </button>
      ))}
    </>
  );
  return (
    <>
      <svg ref={svgRef} className="absolute top-0 z-10" style={{ left: TOOLBAR_W, overflow: "hidden", pointerEvents: "none" }} width={plotW} height={plotH}>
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
            onPointerLeave={() => {
              setHover(null);
              clearCrosshair();
            }}
            onContextMenu={(e) => {
              // right-click puts the tool down, like Esc (and drops a half-drawn shape)
              e.preventDefault();
              setDraft(null);
              draftRef.current = null;
              setMeasure(null);
              setTool("cursor");
              setSel(null);
              setEditing(null);
            }}
          />
        )}
        {!hidden && items.map((it) => renderShape(it))}
        {draft && tool !== "measure" && renderShape({ id: "draft", type: kindOf(tool), pts: draft.pts, color, width, dash }, true)}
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
          style={{ left: editPx.x - 4 + TOOLBAR_W, top: editPx.y - 17, background: "#14171f", color: editItem.color, border: `1px solid ${editItem.color}`, minWidth: 120 }}
          defaultValue={editItem.text || ""}
          placeholder="Type a note, Enter to save"
          onKeyDown={(e) => {
            if (e.key === "Enter") commitText((e.target as HTMLInputElement).value);
            if (e.key === "Escape") commitText(editItem.text || "");
          }}
          onBlur={(e) => commitText(e.target.value)}
        />
      )}

      {/* TradingView's left banner: one column, full height */}
      <div className="absolute z-20 left-0 top-0 bottom-0 flex flex-col items-center gap-0.5 py-1.5 overflow-y-auto bg-[#131722] border-r border-[#2a2e39]" style={{ width: TOOLBAR_W, scrollbarWidth: "none" }}>
        <button title="Cursor — select, move and resize drawings (Esc)" onClick={() => pickTool("cursor")} className={btn + (tool === "cursor" ? " !bg-[#2962ff] !text-white" : "")}>
          <svg width="20" height="20" viewBox="0 0 20 20">
            <path d="M5 3l10 6-4.5 1.2L9 15z" fill="currentColor" />
          </svg>
        </button>
        <div className="w-6 h-px bg-[#2a2e39] my-1" />
        {GROUPS.map((g) => {
          const cur = g.tools.find((t) => t.id === tool);
          const shown = cur ?? g.tools.find((t) => t.id === lastIn[g.id]) ?? g.tools[0];
          return (
            <button
              key={g.id}
              title={`${g.title} — ${shown.name}`}
              onClick={(e) => {
                const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                setFly(fly?.id === g.id ? null : { id: g.id, top: r.top, left: r.right + 6 });
              }}
              className={btn + " relative" + (cur ? " !bg-[#2962ff] !text-white" : "")}
            >
              <svg width="22" height="22" viewBox="0 0 20 20">
                {shown.icon}
              </svg>
              <span className="absolute right-1 bottom-1 w-0 h-0 border-l-[3px] border-l-transparent border-b-[3px] border-b-current opacity-60" />
            </button>
          );
        })}
        <div className="w-6 h-px bg-[#2a2e39] my-1" />
        <button title={magnet ? "Magnet on — points snap to the bar's open/high/low/close" : "Magnet off — click to snap points to OHLC"} onClick={() => setMagnet((m) => !m)} className={btn + (magnet ? " !bg-[#2962ff] !text-white" : "")}>
          <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6">
            <path d="M5 4v7a5 5 0 0010 0V4M5 7h3M12 7h3" />
          </svg>
        </button>
        <button title={stay ? "Stay in drawing mode: on" : "Stay in drawing mode: off — click to keep the tool armed after each drawing"} onClick={() => setStay((v) => !v)} className={btn + (stay ? " !bg-[#2962ff] !text-white" : "")}>
          <PinIcon />
        </button>
        <button title={hidden ? "Show all drawings" : "Hide all drawings"} onClick={() => setHidden((v) => !v)} className={btn + (hidden ? " !bg-[#2962ff] !text-white" : "")}>
          <EyeIcon off={hidden} />
        </button>
        <div className="flex-1" />
        <button title="Undo (Ctrl/⌘+Z)" onClick={undo} className={btn}>
          <UndoIcon />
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
          <TrashIcon />
        </button>
        {saveErr && (
          <div className="text-[9px] text-[#f23645] text-center leading-tight" title="The last save failed — the drawing is still here but not stored yet">
            not saved
          </div>
        )}
      </div>

      {/* floating style bar, like TradingView's: colour / thickness / line style / duplicate / delete */}
      {showStyleBar && (
        <div className="absolute z-30 top-2 left-1/2 -translate-x-1/2 flex items-center gap-0.5 px-1 py-0.5 rounded bg-[#1c2030] border border-[#2a2e39] shadow-lg">
          <div className="relative">
            <button title="Colour (also recolours the selected drawing)" onClick={() => setColorOpen((o) => !o)} className="w-8 h-8 flex items-center justify-center rounded hover:bg-[#2a2e39]">
              <span className="w-4 h-4 rounded-full border border-[#555]" style={{ background: color }} />
            </button>
            {colorOpen && (
              <div className="absolute left-0 top-9 flex gap-1 p-1.5 rounded bg-[#1c2030] border border-[#2a2e39] shadow-lg">
                {COLORS.map((c) => (
                  <button key={c} onClick={() => pickColor(c)} className="w-5 h-5 rounded-full border" style={{ background: c, borderColor: c === color ? "#fff" : "#444" }} />
                ))}
              </div>
            )}
          </div>
          <button title="Line thickness (also changes the selected drawing)" onClick={pickWidth} className="w-8 h-8 flex items-center justify-center rounded text-[#b2b5be] hover:bg-[#2a2e39]">
            <svg width="20" height="20" viewBox="0 0 20 20">
              <rect x="3" y={10 - width / 2} width="14" height={width} fill="currentColor" />
            </svg>
          </button>
          <button title="Line style: solid / dashed / dotted (also changes the selected drawing)" onClick={pickDash} className="w-8 h-8 flex items-center justify-center rounded text-[#b2b5be] hover:bg-[#2a2e39]">
            <svg width="20" height="20" viewBox="0 0 20 20">
              <line x1="3" y1="10" x2="17" y2="10" stroke="currentColor" strokeWidth="2" strokeDasharray={dash === 0 ? undefined : dash === 1 ? "4 3" : "1 3"} />
            </svg>
          </button>
          {sel && (
            <>
              <div className="w-px h-5 bg-[#2a2e39] mx-0.5" />
              <button title="Duplicate (Ctrl/⌘+D)" onClick={clone} className="w-8 h-8 flex items-center justify-center rounded text-[#b2b5be] hover:bg-[#2a2e39]">
                <CopyIcon />
              </button>
              <button
                title="Delete (Delete key)"
                onClick={() => {
                  setAll(itemsRef.current.filter((i) => i.id !== sel), true);
                  setSel(null);
                }}
                className="w-8 h-8 flex items-center justify-center rounded text-[#b2b5be] hover:bg-[#2a2e39]"
              >
                <TrashIcon />
              </button>
            </>
          )}
        </div>
      )}

      {slot && createPortal(strip, slot)}

      {fly && (
        <div className="fixed z-50 min-w-[230px] py-1 rounded bg-[#1c2030] border border-[#2a2e39] shadow-lg" style={{ top: Math.min(fly.top, window.innerHeight - 270), left: fly.left }}>
          <div className="px-3 py-1 text-[10px] uppercase tracking-wide text-[#787b86]">{GROUPS.find((g) => g.id === fly.id)?.title}</div>
          {GROUPS.find((g) => g.id === fly.id)?.tools.map((t) => (
            <button
              key={t.id}
              onClick={() => {
                setLastIn((m) => ({ ...m, [fly.id]: t.id }));
                pickTool(t.id);
              }}
              className={"w-full flex items-center gap-2.5 px-3 py-1.5 text-left text-[12.5px] hover:bg-[#2a2e39] " + (tool === t.id ? "text-white" : "text-[#d1d4dc]")}
            >
              <svg width="18" height="18" viewBox="0 0 20 20" className="shrink-0 text-[#b2b5be]">
                {t.icon}
              </svg>
              <span className="flex-1">{t.name}</span>
              {uses[t.id] ? <span className="text-[10px] text-[#787b86] tabular-nums">{uses[t.id]}×</span> : null}
              <span
                role="button"
                title={favs.includes(t.id) ? "Remove from favourites" : "Add to favourites (pinned in the top bar)"}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleFav(t.id);
                }}
                className={"text-[15px] leading-none " + (favs.includes(t.id) ? "text-[#d9a23a]" : "text-[#4c5060] hover:text-[#d9a23a]")}
              >
                {favs.includes(t.id) ? "★" : "☆"}
              </span>
            </button>
          ))}
        </div>
      )}
    </>
  );
}
