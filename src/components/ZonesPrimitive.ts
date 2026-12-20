import type { IChartApi, IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive, SeriesAttachedParameter, SeriesType, Time } from "lightweight-charts";
import type { Zone } from "../lib/api";

// Demand / supply zones as boxes from the base candle to the right edge, drawn behind the candles.
const RGB = { demand: "56, 157, 139", supply: "209, 84, 96" };
const FONT = "10px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
export const TF_NAME: Record<Zone["tf"], string> = { d: "D", w: "W", m: "M", q: "Q", h: "HY", y: "Y" };

class Renderer implements IPrimitivePaneRenderer {
  constructor(private owner: ZonesPrimitive) {}
  draw(target: Parameters<IPrimitivePaneRenderer["draw"]>[0]): void {
    const { chart, series, zones, bars } = this.owner;
    if (!chart || !series) return;
    const ts = chart.timeScale();
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      ctx.font = FONT;
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      const labels: { x: number; y: number }[] = []; // labels already written, so stacked zones stay readable
      for (const z of zones) {
        const y1 = series.priceToCoordinate(z.proximal);
        const y2 = series.priceToCoordinate(z.distal);
        if (y1 == null || y2 == null) continue;
        const start = z.from <= bars[0]?.date ? null : bars.find((b) => b.date >= z.from);
        const x = Math.max(0, start ? (ts.timeToCoordinate(start.time) ?? 0) : 0);
        const rgb = RGB[z.type];
        const top = Math.min(y1, y2);
        const height = Math.max(1, Math.abs(y2 - y1));
        ctx.fillStyle = `rgba(${rgb}, ${z.tests ? 0.08 : 0.15})`;
        ctx.fillRect(x, top, mediaSize.width - x, height);
        ctx.strokeStyle = `rgba(${rgb}, 0.8)`;
        ctx.lineWidth = 1;
        for (const [y, dash] of [[y1, []], [y2, [4, 3]]] as [number, number[]][]) {
          ctx.setLineDash(dash);
          ctx.beginPath();
          ctx.moveTo(x, y);
          ctx.lineTo(mediaSize.width, y);
          ctx.stroke();
        }
        ctx.setLineDash([]);
        let ly = top + height / 2;
        if (ly < 0 || ly > mediaSize.height) continue;
        let lx = mediaSize.width - 4;
        const text = `${TF_NAME[z.tf]} ${z.type} · ${z.tests ? `tested ${z.tests}×` : "fresh"}`;
        // a label that would sit on another moves left while it stays inside its own box, otherwise down a line
        while (labels.some((u) => Math.abs(u.y - ly) < 11 && Math.abs(u.x - lx) < 112)) {
          if (lx - 224 > x) lx -= 112;
          else ly += 11;
        }
        labels.push({ x: lx, y: ly });
        ctx.fillStyle = `rgba(${rgb}, 1)`;
        ctx.fillText(text, lx, ly);
      }
    });
  }
}

export class ZonesPrimitive implements ISeriesPrimitive<Time> {
  chart: IChartApi | null = null;
  series: ISeriesApi<SeriesType> | null = null;
  private view: IPrimitivePaneView;
  constructor(public zones: Zone[], public bars: { date: string; time: Time }[]) {
    const renderer = new Renderer(this);
    this.view = { zOrder: () => "bottom", renderer: () => renderer };
  }
  attached(p: SeriesAttachedParameter<Time>) {
    this.chart = p.chart as IChartApi;
    this.series = p.series as ISeriesApi<SeriesType>;
    p.requestUpdate();
  }
  detached() {
    this.chart = null;
    this.series = null;
  }
  paneViews() {
    return [this.view];
  }
}
