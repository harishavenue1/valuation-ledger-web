import type { IChartApi, IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive, SeriesAttachedParameter, SeriesType, Time } from "lightweight-charts";

// Your own buys and sells from the Trade Journal, pinned to the bar they happened on, plus the quantity-weighted average buy date of what you still hold.
// Drawn on the pane's canvas like the indicator's signals (ChartMarkers.ts), so they follow pan/zoom.
export interface TradeMark {
  time: Time; // the bar the trade falls on
  side: "B" | "S" | "AVG";
  high: number; // that bar's high / low, to sit the marker clear of the candle
  low: number;
  label: string;
  price?: number; // AVG only: where on the price axis the diamond sits
}

const BUY = "#3fa37a";
const SELL = "#c9505c";
const AVG = "#4a8ff0";
const FONT = "bold 10px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";

class Renderer implements IPrimitivePaneRenderer {
  constructor(private owner: TradeMarksPrimitive) {}
  draw(target: Parameters<IPrimitivePaneRenderer["draw"]>[0]): void {
    const { chart, series, marks } = this.owner;
    if (!chart || !series) return;
    const ts = chart.timeScale();
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      ctx.font = FONT;
      ctx.textBaseline = "middle";
      for (const m of marks) {
        const x = ts.timeToCoordinate(m.time);
        if (x == null || x < -40 || x > mediaSize.width + 40) continue;
        // one small round badge with a single letter: B buy, S sell, A average buy date
        const badge = (cx: number, cy: number, color: string, letter: string, hollow = false) => {
          ctx.beginPath();
          ctx.arc(cx, cy, 7.5, 0, Math.PI * 2);
          ctx.fillStyle = hollow ? "#131722" : color;
          ctx.fill();
          ctx.lineWidth = 1.2;
          ctx.strokeStyle = color;
          ctx.stroke();
          ctx.fillStyle = hollow ? color : "#0e1117";
          ctx.textAlign = "center";
          ctx.fillText(letter, cx, cy + 0.5);
        };
        if (m.side === "AVG") {
          const y = m.price != null ? series.priceToCoordinate(m.price) : null;
          if (y == null) continue;
          badge(x, y, AVG, "A", true);
          continue;
        }
        const yHigh = series.priceToCoordinate(m.high);
        const yLow = series.priceToCoordinate(m.low);
        if (yHigh == null || yLow == null) continue;
        if (m.side === "B") badge(x, yLow + 14, BUY, "B");
        else badge(x, yHigh - 14, SELL, "S");
      }
    });
  }
}

export class TradeMarksPrimitive implements ISeriesPrimitive<Time> {
  chart: IChartApi | null = null;
  series: ISeriesApi<SeriesType> | null = null;
  private view: IPrimitivePaneView;
  constructor(public marks: TradeMark[]) {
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
