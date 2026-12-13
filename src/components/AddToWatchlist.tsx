import { useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";

// The Watchlist page's "add a stock" box: type a symbol or company name, pick from the list (↑↓ + Enter or a click). Matches come from the app's own
// stocks first, then an NSE / BSE search; only a listed match can be added, so a typo never lands on the watchlist.
interface Option {
  symbol: string;
  name: string;
  exchange?: "NSE" | "BSE";
}

export default function AddToWatchlist({ known, onList, held, onAdd }: { known: Map<string, string>; onList: Set<string>; held: Set<string>; onAdd: (symbol: string) => Promise<void> }) {
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null);
  const [remote, setRemote] = useState<{ q: string; rows: Option[] }>({ q: "", rows: [] });
  const typed = text.trim().toUpperCase();

  // a moment after the typing stops; an answer for older text is ignored
  useEffect(() => {
    if (typed.length < 2) return;
    let live = true;
    const t = window.setTimeout(() => {
      api.searchSymbols(typed).then(
        (r) => live && setRemote({ q: typed, rows: r.results }),
        () => live && setRemote({ q: typed, rows: [] }),
      );
    }, 300);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [typed]);
  const searching = typed.length >= 2 && remote.q !== typed;

  const matches = useMemo(() => {
    if (!typed) return [] as Option[];
    // best first: the exact symbol, symbols starting with the text, symbols containing it, then company names
    const score = (s: string, n: string) => (s === typed ? 0 : s.startsWith(typed) ? 1 : s.includes(typed) ? 2 : n.toUpperCase().includes(typed) ? 3 : 9);
    const found: Option[] = [...known]
      .map(([symbol, name]) => [score(symbol, name), { symbol, name }] as const)
      .filter(([s]) => s < 9)
      .sort((a, b) => a[0] - b[0] || a[1].symbol.localeCompare(b[1].symbol))
      .slice(0, 8)
      .map(([, o]) => o);
    if (remote.q === typed) found.push(...remote.rows.filter((o) => !known.has(o.symbol)).slice(0, 6));
    return found;
  }, [known, typed, remote]);

  async function add(symbol: string) {
    if (busy) return;
    if (onList.has(symbol)) {
      setNote({ text: `${symbol} is already on the watchlist (under ${held.has(symbol) ? "Held" : "Not held"}).`, bad: true });
      return;
    }
    setBusy(true);
    setNote(null);
    try {
      await onAdd(symbol);
      setNote({ text: `Added ${symbol} (under ${held.has(symbol) ? "Held" : "Not held"}).` });
      setText("");
      setOpen(false);
    } catch {
      setNote({ text: `Could not add ${symbol}. Try again.`, bad: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="relative">
        <input
          value={text}
          placeholder="➕ Add a stock: symbol or name"
          spellCheck={false}
          aria-label="Add a stock to the watchlist"
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onChange={(e) => {
            setText(e.target.value);
            setAt(0);
            setOpen(true);
            setNote(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") setOpen(false);
            else if (e.key === "ArrowDown") {
              e.preventDefault();
              setAt((i) => Math.min(i + 1, matches.length - 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setAt((i) => Math.max(i - 1, 0));
            } else if (e.key === "Enter" && matches[at]) {
              e.preventDefault();
              add(matches[at].symbol);
            }
          }}
          className="border border-indigo-400 rounded px-3 py-1.5 text-sm w-72"
        />
        {open && typed && (
          <ul className="absolute left-0 top-10 z-30 w-96 max-w-[90vw] max-h-80 overflow-auto rounded border border-slate-300 bg-white shadow-lg text-sm">
            {matches.map((o, i) => (
              <li key={o.symbol}>
                <button
                  onMouseDown={(e) => e.preventDefault() /* keep the box focused so the click lands */}
                  onMouseEnter={() => setAt(i)}
                  onClick={() => add(o.symbol)}
                  className={`w-full flex items-baseline gap-2 px-3 py-1.5 text-left ${i === at ? "bg-slate-100" : ""}`}
                >
                  <span className="font-semibold shrink-0">{o.symbol}</span>
                  <span className="flex-1 truncate text-xs text-slate-500">{o.name}</span>
                  {o.exchange && <span className="shrink-0 text-[10px] text-slate-500 border border-slate-300 rounded px-1">{o.exchange}</span>}
                  {onList.has(o.symbol) && <span className="shrink-0 text-[10px] text-amber-600">on list</span>}
                </button>
              </li>
            ))}
            {searching && <li className="px-3 py-1.5 text-xs text-slate-500">Searching NSE and BSE…</li>}
            {!searching && matches.length === 0 && <li className="px-3 py-1.5 text-xs text-slate-500">No NSE or BSE stock matches.</li>}
          </ul>
        )}
      </div>
      {note && <span className={`text-xs ${note.bad ? "text-amber-600" : "text-emerald-600"}`}>{note.text}</span>}
    </div>
  );
}
