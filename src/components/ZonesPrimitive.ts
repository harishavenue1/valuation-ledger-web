import type { IChartApi, IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive, SeriesAttachedParameter, SeriesType, Time } from "lightweight-charts";
import type { Zone } from "../lib/api";

// Demand / supply zones as boxes from the base candle to the right edge, drawn behind the candles.
const RGB = { demand: "56, 157, 139", supply: "209, 84, 96" };
const FONT = "10px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
export const TF_NAME: Record<Zone["tf"], string> = { d: "D", w: "W", m: "M", q: "Q", h: "HY", y: "Y" };

class Renderer implements IPrimitivePaneRenderer {
  constructor(private owner: ZonesPrimitive) {}
  draw(target: Parameters<IPrimitivePaneRenderer["draw"]>[0]): void {
    const { chart, series, zones, bars, caption, gone } = this.owner;
    if (!chart || !series) return;
    const ts = chart.timeScale();
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      ctx.font = FONT;
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      const tags = [series.priceToCoordinate(Math.max(...bars.map((b) => b.high))), series.priceToCoordinate(Math.min(...bars.map((b) => b.low)))];
      const labels: { x: number; y: number; w: number }[] = []; // labels already written, so stacked zones stay readable
      if (caption) {
        ctx.fillStyle = "#d9b44a";
        ctx.fillText(caption, mediaSize.width - 4, 10);
        labels.push({ x: mediaSize.width - 4, y: 10, w: ctx.measureText(caption).width + 12 });
      }
      // zones that are gone: a faint box from where each formed to the candle that ended it, under the standing ones
      for (const { z, from, to } of gone) {
        const y1 = series.priceToCoordinate(z.proximal);
        const y2 = series.priceToCoordinate(z.distal);
        const x1 = ts.timeToCoordinate(from);
        const x2 = ts.timeToCoordinate(to);
        if (y1 == null || y2 == null || x1 == null || x2 == null || x2 < 0 || x1 > mediaSize.width) continue;
        const top = Math.min(y1, y2);
        const height = Math.max(1, Math.abs(y2 - y1));
        const width = Math.max(2, x2 - x1);
        const rgb = RGB[z.type];
        ctx.fillStyle = `rgba(${rgb}, 0.07)`;
        ctx.fillRect(x1, top, width, height);
        ctx.strokeStyle = `rgba(${rgb}, 0.4)`;
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 3]);
        ctx.strokeRect(x1, top, width, height);
        ctx.setLineDash([]);
        const used = z.touched.length > 1 && z.touched[z.touched.length - 1] === z.until;
        const text = `${TF_NAME[z.tf]} ${used ? "used up" : "broken"}`;
        const w = ctx.measureText(text).width;
        const ly = top + height / 2;
        const lx = Math.min(x1 + width, mediaSize.width) - 3;
        if (width < w + 6 || height < 9 || ly < 0 || ly > mediaSize.height || labels.some((u) => Math.abs(u.y - ly) < 11 && lx > u.x - u.w && lx - w < u.x)) continue;
        labels.push({ x: lx, y: ly, w: w + 6 });
        ctx.fillStyle = `rgba(${rgb}, 0.65)`;
        ctx.fillText(text, lx, ly);
      }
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
        const text = `${TF_NAME[z.tf]} ${z.score}/7${z.tests ? " tested" : ""}${z.vol == null ? "" : ` · vol ${z.vol}×`}`; // green / red already says demand / supply
        const w = ctx.measureText(text).width + 12;
        // the chart's own "High" / "Low" tags sit at the right edge: step left of them
        if (tags.some((t) => t != null && Math.abs(t - ly) < 11)) lx -= 44;
        // a label that would sit on another moves left while it stays inside its own box, otherwise down a line
        const clash = () => labels.find((u) => Math.abs(u.y - ly) < 11 && lx > u.x - u.w && lx - w < u.x); // labels are right-aligned: they span x - w to x
        for (let hit = clash(); hit; hit = clash()) {
          if (hit.x - hit.w - w > x) lx = hit.x - hit.w;
          else ly += 11;
        }
        labels.push({ x: lx, y: ly, w });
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
  gone: { z: Zone; from: Time; to: Time }[] = [];
  constructor(public zones: Zone[], public bars: { date: string; time: Time; high: number; low: number }[], public caption = "", broken: Zone[] = []) {
    for (const z of broken) {
      // worked out once: the first candle of the zone and the last one up to the day it ended
      if (!bars.length || !z.until || z.until < bars[0].date) continue;
      const from = bars.find((b) => b.date >= z.from);
      let i = bars.length - 1;
      while (i > 0 && bars[i].date > z.until) i--;
      if (from) this.gone.push({ z, from: from.time, to: bars[i].time });
    }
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
