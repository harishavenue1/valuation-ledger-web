import { api } from "./api";

// Chart responses kept for the session: the same stock/range/timeframe opens instantly and its neighbours are fetched ahead.
// A request already on its way is shared, so main.tsx can start a chart page's request before the app itself has loaded.
type Res = Awaited<ReturnType<typeof api.getChartData>>;
export const chartCache = new Map<string, { at: number; res: Res }>();
export const chartKey = (sy: string, range: string, tf: string, inputsSig = "") => `${sy}|${range}|${tf}|${inputsSig}`;
const pending = new Map<string, Promise<Res>>();

export function loadChart(sy: string, range: "6mo" | "1y" | "2y" | "5y", tf: "d" | "w" | "m", inputs: Record<string, number> | null = null): Promise<Res> {
  const key = chartKey(sy, range, tf, inputs ? JSON.stringify(inputs) : "");
  let p = pending.get(key);
  if (!p) {
    p = api
      .getChartData(sy, range, tf, inputs)
      .then((res) => {
        if (chartCache.size > 80) chartCache.delete(chartCache.keys().next().value as string);
        chartCache.set(key, { at: Date.now(), res });
        return res;
      })
      .finally(() => pending.delete(key));
    pending.set(key, p);
  }
  return p;
}
