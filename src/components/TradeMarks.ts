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
const FONT = "11px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";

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
        if (m.side === "AVG") {
          const y = m.price != null ? series.priceToCoordinate(m.price) : null;
          if (y == null) continue;
          ctx.strokeStyle = AVG;
          ctx.fillStyle = "#131722";
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(x, y - 6);
          ctx.lineTo(x + 6, y);
          ctx.lineTo(x, y + 6);
          ctx.lineTo(x - 6, y);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = AVG;
          ctx.textAlign = "center";
          ctx.fillText(m.label, x, y - 14);
          continue;
        }
        const yHigh = series.priceToCoordinate(m.high);
        const yLow = series.priceToCoordinate(m.low);
        if (yHigh == null || yLow == null) continue;
        const buy = m.side === "B";
        const color = buy ? BUY : SELL;
        const tipY = buy ? yLow + 5 : yHigh - 5; // the triangle's point touches just outside the candle
        ctx.fillStyle = color;
        ctx.beginPath();
        if (buy) {
          ctx.moveTo(x, tipY);
          ctx.lineTo(x + 6, tipY + 10);
          ctx.lineTo(x - 6, tipY + 10);
        } else {
          ctx.moveTo(x, tipY);
          ctx.lineTo(x + 6, tipY - 10);
          ctx.lineTo(x - 6, tipY - 10);
        }
        ctx.closePath();
        ctx.fill();
        ctx.textAlign = "center";
        ctx.fillText(m.label, x, buy ? tipY + 20 : tipY - 20);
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
