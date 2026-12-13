import { useEffect, useMemo, useRef, useState } from "react";

// The stock name on the chart's top bar, editable like TradingView's symbol box: click it (or press "/"), type a symbol or company name,
// pick with ↑↓ + Enter or the mouse. Stocks outside the app's own lists are searched on NSE and BSE (`search`); any symbol can also be opened as typed.
export interface SymbolOption {
  symbol: string;
  name: string;
  exchange?: "NSE" | "BSE"; // set on search results only (not one of the app's own stocks)
}

const MAX = 12;

export default function SymbolPicker({ symbol, options, search, onPick }: { symbol: string; options: SymbolOption[]; search?: (q: string) => Promise<SymbolOption[]>; onPick: (sym: string) => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [at, setAt] = useState(0);
  const [remote, setRemote] = useState<{ q: string; rows: SymbolOption[] }>({ q: "", rows: [] });
  const box = useRef<HTMLDivElement>(null);

  const typed = text.trim().toUpperCase();
  // NSE / BSE search, a moment after the typing stops; an answer for older text is ignored
  useEffect(() => {
    if (!open || !search || typed.length < 2) return;
    let live = true;
    const t = window.setTimeout(() => {
      search(typed).then(
        (rows) => live && setRemote({ q: typed, rows }),
        () => live && setRemote({ q: typed, rows: [] }),
      );
    }, 300);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [open, typed]); // eslint-disable-line react-hooks/exhaustive-deps
  const searching = !!search && typed.length >= 2 && remote.q !== typed;

  const matches = useMemo(() => {
    if (!typed) return [] as SymbolOption[];
    // best first: the exact symbol, symbols starting with the text, symbols containing it, then company names
    const score = (o: SymbolOption) => (o.symbol === typed ? 0 : o.symbol.startsWith(typed) ? 1 : o.symbol.includes(typed) ? 2 : o.name.toUpperCase().includes(typed) ? 3 : 9);
    const found = options
      .map((o) => [score(o), o] as const)
      .filter(([s]) => s < 9)
      .sort((a, b) => a[0] - b[0] || a[1].symbol.localeCompare(b[1].symbol))
      .slice(0, MAX)
      .map(([, o]) => o);
    if (remote.q === typed) {
      const known = new Set(options.map((o) => o.symbol));
      found.push(...remote.rows.filter((o) => !known.has(o.symbol)).slice(0, 8));
    }
    if (!found.some((o) => o.symbol === typed) && /^[A-Z0-9&_-]{2,20}$/.test(typed)) found.push({ symbol: typed, name: "open as typed" });
    return found;
  }, [options, typed, remote]);

  function start() {
    setText("");
    setAt(0);
    setOpen(true);
  }
  function choose(sym: string) {
    setOpen(false);
    if (sym !== symbol) onPick(sym);
  }

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("mousedown", away);
    return () => window.removeEventListener("mousedown", away);
  }, [open]);

  useEffect(() => {
    const slash = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (e.key !== "/" || e.metaKey || e.ctrlKey || tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      e.preventDefault();
      start();
    };
    window.addEventListener("keydown", slash);
    return () => window.removeEventListener("keydown", slash);
  }, []);

  if (!open)
    return (
      <button onClick={start} title="Change the stock (or press /)" className="h-8 px-2 rounded hover:bg-[#2a2e39] flex items-center gap-1.5 font-semibold text-white tracking-wide shrink-0">
        {symbol}
        <span className="text-[#787b86] text-[11px] font-normal">✎</span>
      </button>
    );

  return (
    <div ref={box} className="relative shrink-0">
      <input
        autoFocus
        value={text}
        placeholder={symbol}
        spellCheck={false}
        aria-label="Stock symbol or company name"
        onChange={(e) => {
          setText(e.target.value);
          setAt(0);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            setOpen(false);
          } else if (e.key === "ArrowDown") {
            e.preventDefault();
            setAt((i) => Math.min(i + 1, matches.length - 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setAt((i) => Math.max(i - 1, 0));
          } else if (e.key === "Enter" && matches[at]) {
            e.preventDefault();
            choose(matches[at].symbol);
          }
        }}
        className="h-8 w-52 rounded bg-[#1e222d] border border-[#4a8ff0] px-2 font-semibold uppercase text-white outline-none placeholder:text-[#787b86]"
      />
      {typed && (
        <ul className="absolute left-0 top-9 w-80 max-h-80 overflow-auto rounded border border-[#2a2e39] bg-[#1e222d] shadow-xl z-40">
          {matches.map((o, i) => (
            <li key={o.symbol + i}>
              <button
                onMouseEnter={() => setAt(i)}
                onClick={() => choose(o.symbol)}
                className={`w-full flex items-baseline gap-2 px-2.5 py-1.5 text-left ${i === at ? "bg-[#2a2e39]" : ""}`}
              >
                <span className="font-semibold text-white text-xs">{o.symbol}</span>
                <span className="truncate text-[11px] text-[#787b86] flex-1">{o.name}</span>
                {o.exchange && <span className="shrink-0 text-[10px] text-[#787b86] border border-[#2a2e39] rounded px-1">{o.exchange}</span>}
              </button>
            </li>
          ))}
          {searching && <li className="px-2.5 py-1.5 text-xs text-[#787b86]">Searching NSE and BSE…</li>}
          {!searching && matches.length === 0 && <li className="px-2.5 py-1.5 text-xs text-[#787b86]">No match.</li>}
        </ul>
      )}
    </div>
  );
}
