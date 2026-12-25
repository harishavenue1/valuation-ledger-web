import { useState } from "react";
import { DEFAULT_IND, IndInputs, IndSettings, MarkerStyle, SHAPES, Shape } from "../lib/indicator";
import { LineVisibility } from "./CandlestickChart";

// TradingView's settings dialog for the user's own "EMAs+Buy+Sell+SmartMoney" Pine indicator:
// Inputs / Style / Visibility tabs. Edits are held until OK (Cancel throws them away).

type Tab = "inputs" | "style" | "vis";

const num = "w-24 px-2 py-1 rounded bg-[#1c2030] border border-[#363a45] text-[#d1d4dc] text-sm text-right tabular-nums outline-none focus:border-[#2962ff]";

function NumRow({ label, v, set, step = 1 }: { label: string; v: number; set: (n: number) => void; step?: number }) {
  return (
    <div className="flex items-center justify-between py-1.5">
      <span className="text-[13px] text-[#d1d4dc]">{label}</span>
      <input type="number" step={step} value={v} onChange={(e) => e.target.value !== "" && set(Number(e.target.value))} className={num} />
    </div>
  );
}
function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="mb-3">
      <div className="text-[11px] uppercase tracking-wide text-[#787b86] border-b border-[#2a2e39] pb-1 mb-1">{title}</div>
      {children}
    </div>
  );
}
function Check({ on, set, label, dim }: { on: boolean; set: (b: boolean) => void; label: string; dim?: boolean }) {
  return (
    <label className={"flex items-center gap-2.5 text-[13px] cursor-pointer " + (dim ? "text-[#787b86]" : "text-[#d1d4dc]")}>
      <input type="checkbox" checked={on} onChange={(e) => set(e.target.checked)} className="accent-[#2962ff] w-4 h-4" />
      {label}
    </label>
  );
}
function Swatch({ v, set }: { v: string; set: (c: string) => void }) {
  return <input type="color" value={v.length === 7 ? v : "#888888"} onChange={(e) => set(e.target.value)} className="w-8 h-6 p-0 bg-transparent border border-[#363a45] rounded cursor-pointer shrink-0" />;
}

export default function IndicatorSettings({
  ind,
  lines,
  onApply,
  onClose,
}: {
  ind: IndSettings;
  lines: LineVisibility;
  onApply: (ind: IndSettings, lines: LineVisibility) => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<Tab>("inputs");
  const [d, setD] = useState<IndSettings>(ind);
  const [ln, setLn] = useState<LineVisibility>(lines);
  const inp = (k: keyof IndInputs, v: number | boolean) => setD((x) => ({ ...x, inputs: { ...x.inputs, [k]: v } }));
  const sty = (patch: Partial<IndSettings["style"]>) => setD((x) => ({ ...x, style: { ...x.style, ...patch } }));
  const mk = (k: "qbBuy" | "mltisBuy" | "qbSell" | "mltisSell", patch: Partial<MarkerStyle>) => sty({ [k]: { ...d.style[k], ...patch } } as never);
  const tag = (k: "smEntry" | "smSell" | "smClose" | "ext", patch: Partial<{ on: boolean; color: string }>) => sty({ [k]: { ...d.style[k], ...patch } } as never);
  const I = d.inputs;

  const lineRow = (key: "ema1" | "ema2" | "slowEma", colorKey: "ema1" | "ema2" | "ema3", label: string) => (
    <div className="flex items-center justify-between py-1.5">
      <Check on={ln[key]} set={(b) => setLn((x) => ({ ...x, [key]: b }))} label={label} />
      <Swatch v={d.style[colorKey]} set={(c) => sty({ [colorKey]: c })} />
    </div>
  );
  const markerRow = (k: "qbBuy" | "mltisBuy" | "qbSell" | "mltisSell", label: string) => {
    const m = d.style[k];
    return (
      <div className="flex items-center gap-2 py-1.5">
        <div className="flex-1 min-w-0">
          <Check on={m.on} set={(b) => mk(k, { on: b })} label={label} />
        </div>
        <Swatch v={m.color} set={(c) => mk(k, { color: c })} />
        <select value={m.shape} onChange={(e) => mk(k, { shape: e.target.value as Shape })} className="bg-[#1c2030] border border-[#363a45] rounded text-[12px] text-[#d1d4dc] px-1 py-1">
          {SHAPES.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </select>
        <select value={m.pos} onChange={(e) => mk(k, { pos: e.target.value as "above" | "below" })} className="bg-[#1c2030] border border-[#363a45] rounded text-[12px] text-[#d1d4dc] px-1 py-1">
          <option value="above">Above bar</option>
          <option value="below">Below bar</option>
        </select>
      </div>
    );
  };
  const tagRow = (k: "smEntry" | "smSell" | "smClose" | "ext", label: string) => (
    <div className="flex items-center justify-between py-1.5">
      <Check on={d.style[k].on} set={(b) => tag(k, { on: b })} label={label} />
      <Swatch v={d.style[k].color} set={(c) => tag(k, { color: c })} />
    </div>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-start bg-black/40" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="mt-24 ml-16 w-[460px] max-h-[78vh] flex flex-col rounded-lg bg-[#131722] border border-[#2a2e39] shadow-2xl text-[#d1d4dc]">
        <div className="flex items-center justify-between px-5 pt-4 pb-2">
          <h2 className="text-lg font-semibold">EMAs+Buy+Sell+SmartMoney</h2>
          <button onClick={onClose} className="text-xl text-[#787b86] hover:text-white" title="Close without applying">
            ✕
          </button>
        </div>
        <div className="flex gap-5 px-5 border-b border-[#2a2e39]">
          {(
            [
              ["inputs", "Inputs"],
              ["style", "Style"],
              ["vis", "Visibility"],
            ] as [Tab, string][]
          ).map(([k, l]) => (
            <button key={k} onClick={() => setTab(k)} className={"pb-2 text-sm font-medium border-b-2 " + (tab === k ? "border-white text-white" : "border-transparent text-[#787b86] hover:text-[#d1d4dc]")}>
              {l}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-3">
          {tab === "inputs" && (
            <>
              <Group title="quantBollinger">
                <NumRow label="Bollinger basis length (weeks)" v={I.bbLen} set={(n) => inp("bbLen", n)} />
                <NumRow label="Upper band std-dev multiplier" v={I.bbSd} set={(n) => inp("bbSd", n)} step={0.1} />
                <NumRow label="Trailing-stop EMA length (weeks)" v={I.trailLen} set={(n) => inp("trailLen", n)} />
              </Group>
              <Group title="EMA ribbon — daily">
                <NumRow label="Daily EMA 1" v={I.d1} set={(n) => inp("d1", n)} />
                <NumRow label="Daily EMA 2" v={I.d2} set={(n) => inp("d2", n)} />
                <NumRow label="Daily EMA 3 (slow / exit)" v={I.d3} set={(n) => inp("d3", n)} />
              </Group>
              <Group title="EMA ribbon — weekly">
                <NumRow label="Weekly EMA 1" v={I.w1} set={(n) => inp("w1", n)} />
                <NumRow label="Weekly EMA 2" v={I.w2} set={(n) => inp("w2", n)} />
                <NumRow label="Weekly EMA 3 (slow / exit)" v={I.w3} set={(n) => inp("w3", n)} />
              </Group>
              <Group title="EMA ribbon — monthly">
                <NumRow label="Monthly EMA 1" v={I.m1} set={(n) => inp("m1", n)} />
                <NumRow label="Monthly EMA 2" v={I.m2} set={(n) => inp("m2", n)} />
                <NumRow label="Monthly EMA 3 (slow / exit)" v={I.m3} set={(n) => inp("m3", n)} />
              </Group>
              <Group title="RSI (pane, divergence and the RSI>66 signal)">
                <NumRow label="RSI length (periods)" v={I.rsiLen} set={(n) => inp("rsiLen", n)} />
                <NumRow label="Green at or above (also the strategy's RSI threshold)" v={I.rsiThr} set={(n) => inp("rsiThr", n)} />
                <NumRow label="Upper guide" v={I.rsiUp} set={(n) => inp("rsiUp", n)} />
                <NumRow label="Middle guide" v={I.rsiMid} set={(n) => inp("rsiMid", n)} />
                <NumRow label="Lower guide (red at or below)" v={I.rsiLo} set={(n) => inp("rsiLo", n)} />
              </Group>
              <Group title="Relative Strength vs Nifty 500 (two panes)">
                <NumRow label="RS period 1 (bars)" v={I.rsA} set={(n) => inp("rsA", n)} />
                <NumRow label="RS period 2 (bars)" v={I.rsB} set={(n) => inp("rsB", n)} />
              </Group>
              <Group title="Extension alert">
                <NumRow label="Slow EMA extension threshold (%)" v={I.extPct} set={(n) => inp("extPct", n)} />
              </Group>
              <Group title="SmartMoney (Vivek)">
                <NumRow label="EMA fast 1" v={I.sm1} set={(n) => inp("sm1", n)} />
                <NumRow label="EMA fast 2" v={I.sm2} set={(n) => inp("sm2", n)} />
                <NumRow label="SMA trend length" v={I.smSma} set={(n) => inp("smSma", n)} />
                <NumRow label="Range multiplier (× ATR)" v={I.smMult} set={(n) => inp("smMult", n)} step={0.001} />
                <div className="py-1.5">
                  <Check on={I.smAny} set={(b) => inp("smAny", b)} label="Show on any timeframe (Vivek's original behaviour)" />
                </div>
              </Group>
            </>
          )}

          {tab === "style" && (
            <>
              <Group title="EMA ribbon">
                {lineRow("ema1", "ema1", `EMA 1 (${I.d1}D / ${I.w1}W / ${I.m1}M)`)}
                {lineRow("ema2", "ema2", `EMA 2 (${I.d2}D / ${I.w2}W / ${I.m2}M)`)}
                {lineRow("slowEma", "ema3", `EMA 3 (${I.d3}D / ${I.w3}W / ${I.m3}M)`)}
              </Group>
              <Group title="quantBollinger lines">
                <div className="py-1.5">
                  <Check on={ln.qbUpper} set={(b) => setLn((x) => ({ ...x, qbUpper: b }))} label="Upper band" />
                </div>
                <div className="py-1.5">
                  <Check on={ln.qbTrail} set={(b) => setLn((x) => ({ ...x, qbTrail: b }))} label="Trailing stop" />
                </div>
              </Group>
              <Group title="SmartMoney">
                <div className="py-1.5">
                  <Check on={ln.smLines} set={(b) => setLn((x) => ({ ...x, smLines: b }))} label={`SmartMoney SMA(${I.smSma}) trend`} />
                </div>
                <div className="flex items-center justify-between py-1.5 pl-6">
                  <span className="text-[13px] text-[#787b86]">Colour 0 · range zone</span>
                  <Swatch v={d.style.smTrend0} set={(c) => sty({ smTrend0: c })} />
                </div>
                <div className="flex items-center justify-between py-1.5 pl-6">
                  <span className="text-[13px] text-[#787b86]">Colour 1 · trending up</span>
                  <Swatch v={d.style.smTrend1} set={(c) => sty({ smTrend1: c })} />
                </div>
                <div className="flex items-center justify-between py-1.5 pl-6">
                  <span className="text-[13px] text-[#787b86]">Colour 2 · trending down</span>
                  <Swatch v={d.style.smTrend2} set={(c) => sty({ smTrend2: c })} />
                </div>
                <div className="flex items-center justify-between py-1.5">
                  <Check on={ln.smChannel} set={(b) => setLn((x) => ({ ...x, smChannel: b }))} label="SmartMoney channel (top / bottom)" />
                  <Swatch v={d.style.smChannel} set={(c) => sty({ smChannel: c })} />
                </div>
              </Group>
              <Group title="Signals">
                {markerRow("qbBuy", "QuantBollinger BUY")}
                {markerRow("mltisBuy", `MyLTIS BUY (RSI>${I.rsiThr} + ribbon)`)}
                {markerRow("qbSell", `QuantBollinger SELL — ${I.trailLen}W EMA trail`)}
                {markerRow("mltisSell", "MyLTIS SELL (close < slow EMA)")}
                {tagRow("smEntry", "SmartMoney Entry")}
                {tagRow("smSell", "SmartMoney Exit (Sell)")}
                {tagRow("smClose", "SmartMoney Exit (Close warning)")}
                {tagRow("ext", `Slow EMA extension (±${I.extPct}%)`)}
              </Group>
            </>
          )}

          {tab === "vis" && (
            <Group title="Timeframes">
              <div className="space-y-2.5 py-1">
                <Check on={d.vis.d} set={(b) => setD((x) => ({ ...x, vis: { ...x.vis, d: b } }))} label="Daily" />
                <Check on={d.vis.w} set={(b) => setD((x) => ({ ...x, vis: { ...x.vis, w: b } }))} label="Weekly" />
                <Check on={d.vis.m} set={(b) => setD((x) => ({ ...x, vis: { ...x.vis, m: b } }))} label="Monthly" />
                <p className="text-[12px] text-[#787b86] leading-snug pt-2">
                  As in the Pine script, the buy/sell signals are drawn on the weekly chart only (SmartMoney can be set to any timeframe in Inputs); the EMA lines follow the chart's own timeframe.
                </p>
              </div>
            </Group>
          )}
        </div>

        <div className="flex items-center justify-between px-5 py-3 border-t border-[#2a2e39]">
          <button
            onClick={() => {
              setD(DEFAULT_IND);
              setLn((x) => ({ ...x, ema1: true, ema2: true, slowEma: true, qbUpper: true, qbTrail: true, smLines: false, smChannel: false }));
            }}
            className="text-sm px-3 py-1.5 rounded border border-[#363a45] text-[#d1d4dc] hover:bg-[#2a2e39]"
          >
            Defaults
          </button>
          <div className="flex gap-2">
            <button onClick={onClose} className="text-sm px-4 py-1.5 rounded border border-[#363a45] text-[#d1d4dc] hover:bg-[#2a2e39]">
              Cancel
            </button>
            <button
              onClick={() => {
                onApply(d, ln);
                onClose();
              }}
              className="text-sm px-5 py-1.5 rounded bg-white text-[#131722] font-medium hover:bg-[#d1d4dc]"
            >
              Ok
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
