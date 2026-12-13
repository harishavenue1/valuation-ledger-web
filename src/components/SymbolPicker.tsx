import { useEffect, useMemo, useRef, useState } from "react";

// The chart's "Symbol search", like TradingView's: on the chart page just start typing (or click the stock name, or press "/") and a dialog opens.
// Before typing it lists recent picks and your lists, so a stock can be chosen without typing at all; ↑↓ + Enter or a click picks.
// Stocks outside the app's own lists are searched on NSE and BSE (`search`); any symbol can also be opened as typed.
export interface SymbolOption {
  symbol: string;
  name: string;
  exchange?: "NSE" | "BSE"; // set on search results only (not one of the app's own stocks)
}
export interface SymbolList {
  label: string;
  symbols: string[]; // in the order to show them
}

const MAX = 30;
const RECENT_KEY = "chartRecentSymbols";
const loadRecent = (): string[] => {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(0, 8) : [];
  } catch {
    return [];
  }
};

interface Props {
  symbol: string;
  options: SymbolOption[];
  lists: SymbolList[]; // the tabs beside "All"
  search?: (q: string) => Promise<SymbolOption[]>;
  onPick: (sym: string) => void;
  typeToOpen?: boolean; // off while another dialog of the page is up
}

export default function SymbolPicker({ symbol, options, lists, search, onPick, typeToOpen = true }: Props) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [at, setAt] = useState(0);
  const [tab, setTab] = useState("All");
  const [recent, setRecent] = useState<string[]>(loadRecent);
  const [remote, setRemote] = useState<{ q: string; rows: SymbolOption[] }>({ q: "", rows: [] });
  const listRef = useRef<HTMLUListElement>(null);

  const typed = text.trim().toUpperCase();
  const all = tab === "All";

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
  const searching = all && !!search && typed.length >= 2 && remote.q !== typed;

  const rows = useMemo(() => {
    if (!open) return [] as SymbolOption[];
    const byName = new Map(options.map((o) => [o.symbol, o.name]));
    const asOption = (s: string): SymbolOption => ({ symbol: s, name: byName.get(s) ?? "" });
    const listed = lists.find((l) => l.label === tab)?.symbols;
    if (!typed) {
      const syms = listed ?? [...new Set([...recent, ...(lists[0]?.symbols ?? [])])];
      return syms.slice(0, 200).map(asOption);
    }
    const pool = listed ? listed.map(asOption) : options;
    // best first: the exact symbol, symbols starting with the text, symbols containing it, then company names
    const score = (o: SymbolOption) => (o.symbol === typed ? 0 : o.symbol.startsWith(typed) ? 1 : o.symbol.includes(typed) ? 2 : o.name.toUpperCase().includes(typed) ? 3 : 9);
    const found = pool
      .map((o) => [score(o), o] as const)
      .filter(([s]) => s < 9)
      .sort((a, b) => a[0] - b[0] || a[1].symbol.localeCompare(b[1].symbol))
      .slice(0, MAX)
      .map(([, o]) => o);
    if (all) {
      if (remote.q === typed) found.push(...remote.rows.filter((o) => !byName.has(o.symbol)).slice(0, 8));
      if (!found.some((o) => o.symbol === typed) && /^[A-Z0-9&_-]{2,20}$/.test(typed)) found.push({ symbol: typed, name: "open as typed" });
    }
    return found;
  }, [open, options, lists, tab, typed, remote, recent, all]);

  function start(first = "") {
    setText(first);
    setAt(0);
    setTab("All");
    setOpen(true);
  }
  function choose(sym: string) {
    setOpen(false);
    const next = [sym, ...recent.filter((s) => s !== sym)].slice(0, 8);
    setRecent(next);
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(next));
    } catch {
      // best-effort
    }
    if (sym !== symbol) onPick(sym);
  }

  // typing anywhere on the chart page opens the search with that letter already in it
  useEffect(() => {
    if (!typeToOpen || open) return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable)) return;
      if (e.key !== "/" && !/^[a-z0-9]$/i.test(e.key)) return;
      e.preventDefault();
      start(e.key === "/" ? "" : e.key.toUpperCase());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [typeToOpen, open]);

  useEffect(() => {
    listRef.current?.querySelector('[data-at="1"]')?.scrollIntoView({ block: "nearest" });
  }, [at]);

  return (
    <>
      <button onClick={() => start()} title="Change the stock: click, or just start typing" className="h-8 px-2 rounded hover:bg-[#2a2e39] flex items-center gap-1.5 font-semibold text-white tracking-wide shrink-0">
        <span aria-hidden="true" className="text-[#787b86] text-[13px]">🔍</span>
        {symbol}
      </button>
      {open && (
        <div className="fixed inset-0 z-50 flex items-start justify-center pt-[10vh] bg-black/50" onMouseDown={(e) => e.target === e.currentTarget && setOpen(false)}>
          <div role="dialog" aria-label="Symbol search" className="w-[560px] max-w-[94vw] max-h-[75vh] flex flex-col rounded-lg border border-[#2a2e39] bg-[#1e222d] text-[#d1d4dc] shadow-2xl font-normal">
            <div className="flex items-center justify-between px-4 pt-3">
              <span className="text-base font-semibold text-white">Symbol search</span>
              <button onClick={() => setOpen(false)} aria-label="Close" className="text-[#787b86] hover:text-white text-lg leading-none">
                ✕
              </button>
            </div>
            <input
              autoFocus
              value={text}
              placeholder="Symbol or company name"
              spellCheck={false}
              aria-label="Stock symbol or company name"
              onFocus={(e) => e.target.setSelectionRange(e.target.value.length, e.target.value.length)}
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
                  setAt((i) => Math.min(i + 1, rows.length - 1));
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setAt((i) => Math.max(i - 1, 0));
                } else if (e.key === "Enter" && rows[at]) {
                  e.preventDefault();
                  choose(rows[at].symbol);
                }
              }}
              className="mx-4 mt-3 h-10 rounded border border-[#2a2e39] bg-[#131722] px-3 text-sm uppercase text-white outline-none focus:border-[#4a8ff0] placeholder:text-[#787b86] placeholder:normal-case"
            />
            <div className="flex flex-wrap gap-1.5 px-4 py-2.5">
              {["All", ...lists.map((l) => l.label)].map((l) => (
                <button
                  key={l}
                  onMouseDown={(e) => e.preventDefault() /* keep the cursor in the search box */}
                  onClick={() => {
                    setTab(l);
                    setAt(0);
                  }}
                  className={`px-3 py-0.5 rounded-full text-xs ${tab === l ? "bg-[#d1d4dc] text-[#131722] font-semibold" : "bg-[#2a2e39] text-[#d1d4dc] hover:bg-[#363a45]"}`}
                >
                  {l}
                </button>
              ))}
            </div>
            <ul ref={listRef} className="flex-1 min-h-0 overflow-auto border-t border-[#2a2e39]">
              {rows.map((o, i) => (
                <li key={o.symbol + i} data-at={i === at ? "1" : undefined}>
                  <button onMouseMove={() => setAt(i)} onClick={() => choose(o.symbol)} className={`w-full flex items-center gap-3 px-4 py-2 text-left border-b border-[#2a2e39]/60 ${i === at ? "bg-[#2a2e39]" : ""}`}>
                    <span className="w-32 shrink-0 truncate text-xs font-semibold text-[#5b8def]">{o.symbol}</span>
                    <span className="flex-1 truncate text-xs">{o.name}</span>
                    {!typed && all && recent.includes(o.symbol) && <span className="shrink-0 text-[10px] text-[#787b86]">recent</span>}
                    {o.exchange && <span className="shrink-0 text-[10px] text-[#787b86] border border-[#2a2e39] rounded px-1">{o.exchange}</span>}
                  </button>
                </li>
              ))}
              {searching && <li className="px-4 py-2 text-xs text-[#787b86]">Searching NSE and BSE…</li>}
              {!searching && rows.length === 0 && <li className="px-4 py-3 text-xs text-[#787b86]">No match.</li>}
            </ul>
          </div>
        </div>
      )}
    </>
  );
}
