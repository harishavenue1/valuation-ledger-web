import type { IChartApi, IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive, SeriesAttachedParameter, SeriesType, Time } from "lightweight-charts";
import { DEFAULT_STYLE, IndStyle, MarkerStyle, Shape } from "../lib/indicator";

// 2026-10-03 ("match it" — the user's own TradingView chart): the Pine script draws SMALL
// shapes, a dot and two label styles, not the big built-in arrows of lightweight-charts'
// marker API. Everything is drawn here on the pane's canvas. A series primitive repaints on
// every pan/zoom, so positions are derived at draw time.
// 2026-12-06 — shape, colour, position and on/off per signal now come from the indicator's
// Style tab (lib/indicator.ts), like TradingView's own settings dialog.
export type MarkerKind = "qbBuy" | "mltisBuy" | "qbSell" | "mltisSell" | "smEntry" | "smSell" | "smClose" | "extUp" | "extDown";
export interface MarkerEvent {
  time: Time;
  kind: MarkerKind;
  high: number;
  low: number;
  close: number;
}

const TEXT = "#d1d4dc";
const SHAPE_KINDS = ["qbBuy", "mltisBuy", "qbSell", "mltisSell"] as const;

class Renderer implements IPrimitivePaneRenderer {
  constructor(private owner: MarkersPrimitive) {}
  draw(target: Parameters<IPrimitivePaneRenderer["draw"]>[0]): void {
    const { chart, series, events, style } = this.owner;
    if (!chart || !series) return;
    const ts = chart.timeScale();
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      ctx.font = "11px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      const stack = new Map<string, number>(); // two shapes on the same side of one bar are stacked, not overdrawn
      for (const e of events) {
        const x = ts.timeToCoordinate(e.time);
        if (x == null || x < -20 || x > mediaSize.width + 20) continue;
        const yHigh = series.priceToCoordinate(e.high);
        const yLow = series.priceToCoordinate(e.low);
        const yClose = series.priceToCoordinate(e.close);
        if (yHigh == null || yLow == null) continue;
        if ((SHAPE_KINDS as readonly string[]).includes(e.kind)) {
          const st = style[e.kind as (typeof SHAPE_KINDS)[number]] as MarkerStyle;
          if (!st.on) continue;
          const sk = `${String(e.time)}|${st.pos}`;
          const n = stack.get(sk) ?? 0;
          stack.set(sk, n + 1);
          const y = st.pos === "above" ? yHigh - 9 - n * 11 : yLow + 9 + n * 11;
          drawShape(ctx, st.shape, x, y, st.color);
          continue;
        }
        switch (e.kind) {
          case "smEntry":
            if (!style.smEntry.on) break;
            ctx.fillStyle = style.smEntry.color;
            ctx.beginPath();
            ctx.arc(x, yLow + 11, 3.2, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = TEXT;
            ctx.fillText("SM Entry", x, yLow + 26);
            break;
          case "smSell": {
            if (!style.smSell.on) break;
            const w = ctx.measureText("SM Sell").width + 12;
            const cy = yHigh - 26;
            ctx.fillStyle = style.smSell.color;
            roundRect(ctx, x - w / 2, cy - 9, w, 18, 4);
            ctx.fill();
            ctx.fillStyle = "#e6dcc8";
            ctx.fillText("SM Sell", x, cy + 0.5);
            break;
          }
          case "smClose":
            if (!style.smClose.on || yClose == null) break;
            ctx.fillStyle = style.smClose.color;
            ctx.beginPath();
            ctx.arc(x, yClose, 3, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = TEXT;
            ctx.fillText("SM Close", x, yClose + 15);
            break;
          case "extUp": // Pine's "Slow EMA Extension Alert": close stretched past the threshold above the slow EMA
          case "extDown": {
            if (!style.ext.on) break;
            const up = e.kind === "extUp";
            const label = up ? "Ext ▲" : "Ext ▼";
            const w = ctx.measureText(label).width + 10;
            const cy = up ? yHigh - 44 : yLow + 44;
            ctx.fillStyle = style.ext.color;
            roundRect(ctx, x - w / 2, cy - 8, w, 16, 4);
            ctx.fill();
            ctx.fillStyle = "#f3e8ff";
            ctx.fillText(label, x, cy + 0.5);
            break;
          }
        }
      }
    });
  }
}

function drawShape(ctx: CanvasRenderingContext2D, shape: Shape, x: number, cy: number, color: string) {
  ctx.fillStyle = color;
  ctx.strokeStyle = color;
  if (shape === "triUp") tri(ctx, x, cy, 5, 4, "up");
  else if (shape === "triDown") tri(ctx, x, cy, 5, 4, "down");
  else if (shape === "circle") {
    ctx.beginPath();
    ctx.arc(x, cy, 3.6, 0, Math.PI * 2);
    ctx.fill();
  } else if (shape === "diamond") {
    ctx.beginPath();
    ctx.moveTo(x, cy - 5);
    ctx.lineTo(x + 4, cy);
    ctx.lineTo(x, cy + 5);
    ctx.lineTo(x - 4, cy);
    ctx.closePath();
    ctx.fill();
  } else {
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x - 3.5, cy - 3.5);
    ctx.lineTo(x + 3.5, cy + 3.5);
    ctx.moveTo(x + 3.5, cy - 3.5);
    ctx.lineTo(x - 3.5, cy + 3.5);
    ctx.stroke();
    ctx.lineWidth = 1;
  }
}

function tri(ctx: CanvasRenderingContext2D, x: number, cy: number, halfW: number, halfH: number, dir: "up" | "down") {
  ctx.beginPath();
  if (dir === "up") {
    ctx.moveTo(x, cy - halfH);
    ctx.lineTo(x + halfW, cy + halfH);
    ctx.lineTo(x - halfW, cy + halfH);
  } else {
    ctx.moveTo(x, cy + halfH);
    ctx.lineTo(x + halfW, cy - halfH);
    ctx.lineTo(x - halfW, cy - halfH);
  }
  ctx.closePath();
  ctx.fill();
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

export class MarkersPrimitive implements ISeriesPrimitive<Time> {
  chart: IChartApi | null = null;
  series: ISeriesApi<SeriesType> | null = null;
  private view: IPrimitivePaneView;
  constructor(public events: MarkerEvent[], public style: IndStyle = DEFAULT_STYLE) {
    const renderer = new Renderer(this);
    this.view = { zOrder: () => "top", renderer: () => renderer };
  }
  attached(p: SeriesAttachedParameter<Time>) {
    this.chart = p.chart as IChartApi;
    this.series = p.series as ISeriesApi<SeriesType>;
  }
  detached() {
    this.chart = null;
    this.series = null;
  }
  paneViews() {
    return [this.view];
  }
}
