// "EMAs+Buy+Sell+SmartMoney" — the user's own Pine indicator — as an object with the
// three tabs TradingView gives it: Inputs (every number), Style (every plot's colour,
// shape and position) and Visibility (which timeframes it shows on). Saved in the browser.

export interface IndInputs {
  bbLen: number; // quantBollinger basis length (weeks)
  bbSd: number; // upper band std-dev multiplier
  trailLen: number; // trailing-stop EMA length
  d1: number; d2: number; d3: number; // EMA ribbon, daily chart
  w1: number; w2: number; w3: number; // weekly chart
  m1: number; m2: number; m3: number; // monthly chart
  rsiLen: number;
  rsiThr: number;
  extPct: number; // slow-EMA extension threshold, %
  rsiLow: number; // the RSI pane's lower dashed level
  rsiUp: number; // the RSI pane's three guide lines (the levels of the user's TradingView pane)
  rsiMid: number;
  rsiLo: number;
  sm1: number; sm2: number; smSma: number; smMult: number; // SmartMoney
  smAny: boolean; // show SmartMoney shapes on any timeframe
  rsA: number; // Relative Strength vs Nifty 500: look-back in bars of whatever timeframe the chart is on (the Pine script's plain numeric Period)
  rsB: number;
}

export const DEFAULT_INPUTS: IndInputs = {
  bbLen: 55, bbSd: 3.7, trailLen: 34,
  d1: 21, d2: 51, d3: 222, w1: 12, w2: 21, w3: 33, m1: 12, m2: 24, m3: 36,
  rsiLen: 14, rsiThr: 66, extPct: 50, rsiLow: 42.5, rsiUp: 66, rsiMid: 55, rsiLo: 44,
  sm1: 10, sm2: 20, smSma: 40, smMult: 0.618, smAny: false,
  rsA: 16, rsB: 52,
};

export type Shape = "triUp" | "triDown" | "cross" | "circle" | "diamond";
export const SHAPES: { id: Shape; label: string }[] = [
  { id: "triUp", label: "▲ Triangle up" },
  { id: "triDown", label: "▼ Triangle down" },
  { id: "cross", label: "✕ Cross" },
  { id: "circle", label: "● Circle" },
  { id: "diamond", label: "◆ Diamond" },
];

export interface MarkerStyle {
  on: boolean;
  color: string;
  shape: Shape;
  pos: "above" | "below";
}
export interface TagStyle {
  on: boolean;
  color: string;
}
export interface IndStyle {
  ema1: string; // line colours (on/off is the Chart Settings line toggle)
  ema2: string;
  ema3: string;
  smTrend0: string; // SmartMoney trend line: in the range zone
  smTrend1: string; // trending up
  smTrend2: string; // trending down
  smChannel: string; // channel fill / edge colour
  qbBuy: MarkerStyle;
  mltisBuy: MarkerStyle;
  qbSell: MarkerStyle;
  mltisSell: MarkerStyle;
  smEntry: TagStyle;
  smSell: TagStyle;
  smClose: TagStyle;
  ext: TagStyle;
}

export const DEFAULT_STYLE: IndStyle = {
  ema1: "#8f7a14",
  ema2: "#6d7684",
  ema3: "#35573f",
  smTrend0: "#a8761a",
  smTrend1: "#1f6f68",
  smTrend2: "#6b2a2a",
  smChannel: "#808080",
  qbBuy: { on: true, color: "#57905b", shape: "triUp", pos: "below" },
  mltisBuy: { on: true, color: "#2f7584", shape: "triUp", pos: "above" },
  qbSell: { on: true, color: "#9c3b3b", shape: "triDown", pos: "above" },
  mltisSell: { on: true, color: "#7a5c34", shape: "cross", pos: "above" },
  smEntry: { on: true, color: "#2a6a66" },
  smSell: { on: true, color: "#5a4830" },
  smClose: { on: true, color: "#b0622a" },
  ext: { on: true, color: "#5b3b9a" },
};

export interface IndSettings {
  inputs: IndInputs;
  style: IndStyle;
  vis: { d: boolean; w: boolean; m: boolean };
  hidden: boolean; // the eye icon: hide everything the indicator draws
}

export const DEFAULT_IND: IndSettings = { inputs: DEFAULT_INPUTS, style: DEFAULT_STYLE, vis: { d: true, w: true, m: true }, hidden: false };

const KEY = "chartIndicator2"; // v2: the colours were toned down, so older saved palettes are not carried over

export function loadInd(): IndSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "null");
    if (!raw) return DEFAULT_IND;
    const style: any = { ...DEFAULT_STYLE, ...(raw.style ?? {}) };
    for (const k of ["qbBuy", "mltisBuy", "qbSell", "mltisSell", "smEntry", "smSell", "smClose", "ext"] as const) style[k] = { ...DEFAULT_STYLE[k], ...(raw.style?.[k] ?? {}) };
    // 70 / 50 / 30 were this app's first guesses, saved by anyone who applied the settings: move those to the TradingView levels
    const saved = { ...(raw.inputs ?? {}) };
    if (saved.rsiUp === 70 && saved.rsiMid === 50 && saved.rsiLo === 30) { delete saved.rsiUp; delete saved.rsiMid; delete saved.rsiLo; }
    return { inputs: { ...DEFAULT_INPUTS, ...saved }, style, vis: { ...DEFAULT_IND.vis, ...(raw.vis ?? {}) }, hidden: !!raw.hidden };
  } catch {
    return DEFAULT_IND;
  }
}
export function saveInd(v: IndSettings) {
  try {
    localStorage.setItem(KEY, JSON.stringify(v));
  } catch {
    // best-effort
  }
}

// the inputs the server computes with (extPct is drawn in the browser); null when they are all the defaults
export function serverInputs(i: IndInputs): Record<string, number> | null {
  const out: Record<string, number> = {};
  for (const k of Object.keys(DEFAULT_INPUTS) as (keyof IndInputs)[]) {
    if (k === "extPct" || k === "rsiLow" || k === "rsiUp" || k === "rsiMid" || k === "rsiLo") continue;
    const v = Number(i[k]);
    if (v !== Number(DEFAULT_INPUTS[k])) out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

export const ribbonLens = (i: IndInputs, tf: "d" | "w" | "m"): [number, number, number] => [i[`${tf}1` as keyof IndInputs], i[`${tf}2` as keyof IndInputs], i[`${tf}3` as keyof IndInputs]] as [number, number, number];

export function hexA(hex: string, a: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}
