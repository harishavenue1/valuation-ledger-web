"""Sharpe Momentum -> "Rebalance log" tab (2026-12-05). Replays the strategy's monthly decisions on this app's own stored NSE prices and writes
src/data/sharpeLedger.json: every trade our reading of the rules would have made, in the same layout as Momo India's Trade log (symbol, type, reason, qty, raw and
adjusted price, gross, charges, net, P&L), plus the December 2026 check against Momo's real 30 holdings.

Manual only (run it on a weekend; nothing is scheduled):   .venv/bin/python scripts/build_sharpe_ledger.py
Money model, copied from how Momo's own log behaves: Rs 50 L at the first decision; a decision is taken on the first trading day of the month and filled at that next
trading day's close; every buy gets (cash / empty slots), as many shares as that buys after charges; sells release the whole position; cash earns 6% a year; charges
are theirs (STT 0.1% both sides, exchange 0.00307%, SEBI 0.0001%, GST 18% on those two, stamp 0.015% on buys).
Assumptions, all shown on the page: today's Nifty 500 list for every past date (stocks that dropped out are missing); the store starts in 2021 so the first decisions
are about Nov 2022; every date starts from the previous date's holdings (own path, not Momo's); Raw Price is the NSE close that day, Adj. Price the split/bonus-adjusted one.
Rule applied each decision day: sell a holding whose rank is below 75 or that fails a filter; buy the best-ranked stocks not held until 30 are held.
"""
import json, os, sys
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "api"))
for l in (ROOT / ".env.local").read_text().splitlines():
    if "=" in l and not l.startswith("#"):
        k, v = l.split("=", 1); os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))
import numpy as np, pandas as pd
import _bhav as bh
from _db import get_conn, get_meta
import _sharpe_momentum as sm

TARGET, WORST = sm.TARGET, sm.WORST_RANK
universe, note = sm.load_universe()
names = {s: n for s, n, _i in universe}
conn = get_conn()
try:
    bh.ensure_tables(conn)
    ath_state = get_meta(conn, bh.ATH_KEY, None) or {}
    since = "2021-07-01"  # the earliest stored quarter: the ledger replays every month it can
    df = bh.load_frame(conn, since, symbols=set(names)); actions = bh.load_actions(conn)
finally:
    conn.close()
jumps = bh.find_jumps(df)
raw_close = {sym: (g["date"].to_numpy(), g["c"].to_numpy().astype(float)) for sym, g in df.sort_values(["symbol", "date"]).groupby("symbol", sort=False)}  # NSE closes as traded
df = bh.adjust_frame(df, actions, jumps)
known = {(s_, ex) for s_, rws in actions.items() for ex, _f, src in rws if src != "nodata"}
cut = {s_ for s_, ex, _r in jumps if (s_, ex) not in known and str(ex)[:10] >= ath_state["basis"]}  # as the live ranking: only jumps after the stored-high day cast doubt on it
ath_extra = {k: v for k, v in bh.ath_adjustments(actions, ath_state["basis"], ath_state["ath"]).items() if k not in cut}
ath_on = {k: np.datetime64(v[1]) for k, v in ath_state["ath"].items()}  # the day each stored all-time high was set: before that day it must not be used

days = np.array(sorted(df["date"].unique()), dtype="datetime64[ns]")
first_day = days[0]
series = {}
for sym, g in df.groupby("symbol", sort=False):
    g = g.sort_values("date")
    series[sym] = (g["date"].to_numpy(), g["c"].to_numpy(), g["h"].to_numpy(), g["v"].to_numpy())

# decision day = first trading day of each month; fill = the next trading day
by_month = {}
for d in days:
    by_month.setdefault(str(d)[:7], d)
decisions = [d for m, d in sorted(by_month.items()) if d >= first_day + np.timedelta64(380, "D")]

def rank_on(day):
    res = []
    for sym, (dt, c, h, v) in series.items():
        i = int(np.searchsorted(dt, day, side="right"))
        if i < 30: continue
        old = ath_extra.get(sym) if ath_on.get(sym, day + 1) <= day else None  # an all-time high set after this day is future knowledge
        res.append(sm.score(sym, {"date": dt[:i], "c": c[:i], "h": h[:i], "v": v[:i]}, old, day))
    elig = sorted((r for r in res if not r["fails"]), key=lambda r: (-r["sharpe"], r["symbol"]))
    for i, r in enumerate(elig, 1): r["rank"] = i
    return elig, {r["symbol"]: r for r in res}

bt = json.loads((ROOT / "src/data/sharpeMomentumBacktest.json").read_text())
bt_buys = {}
for p in bt["open_positions"]:
    bt_buys.setdefault(p["entry_date"][:10], []).append(p["symbol"])

adj_tab = {k: (v[0], v[1]) for k, v in series.items()}  # split/bonus-adjusted closes
BUY_RATE = 0.001 + 0.0000307 + 0.000001 + 0.18 * (0.0000307 + 0.000001) + 0.00015   # STT + exchange + SEBI + GST + stamp
SELL_RATE = 0.001 + 0.0000307 + 0.000001 + 0.18 * (0.0000307 + 0.000001)
START_CASH, CASH_RATE = 5_000_000.0, 0.06

def price_on(table, sym, day, exact):
    """close of sym on `day`; exact=False falls back to the last close before it (a position that stopped trading). Returns (value, date) or None."""
    if sym not in table: return None
    dt, c = table[sym][0], table[sym][1]
    i = int(np.searchsorted(dt, day, side="right")) - 1
    if i < 0: return None
    if exact and dt[i] != day: return None
    return float(c[i]), dt[i]

def why_text(r, name):
    """Momo-style exit text from a stock's filter failures."""
    f, parts = r.get("fails", []), []
    if "12-month return 6% or less" in f: parts.append(f"Return below minimum ({r['ret_1y']:.2f}%)")
    if "below 200-day EMA" in f: parts.append("Below 200-day EMA")
    if "25% or more below all-time high" in f: parts.append(f"Too far from ATH ({r['from_ath']:.2f}%)")
    if "traded value under Rs 1 Cr a day" in f: parts.append("Volume below threshold")
    if "more than 20 circuit sessions" in f: parts.append(f"Too many circuits ({r['circuits']})")
    return "; ".join(parts) or "; ".join(f) or "No price data"

held, cash, last_fill = {}, START_CASH, None
trades, dates, dec_rows = [], {}, []
for d in decisions:
    di = int(np.searchsorted(days, d))
    if di + 1 >= len(days): continue
    fill = days[di + 1]
    fill_s = str(fill)[:10]
    if last_fill is not None: cash *= 1 + CASH_RATE * ((fill - last_fill) / np.timedelta64(1, "D")) / 365
    last_fill = fill
    elig, allr = rank_on(d)
    rk = {r["symbol"]: r for r in elig}
    day_sells, day_buys = [], []
    for s_ in list(held):
        r = rk.get(s_)
        if r is not None and r["rank"] <= WORST: continue
        if r is not None:
            cat, detail, rank = "rank-exit", f"Rank exceeded threshold ({r['rank']} > {WORST})", r["rank"]
        else:
            cat, detail, rank = "filter-exit", why_text(allr.get(s_, {"fails": []}), s_), None
        raw, adj = price_on(raw_close, s_, fill, True), price_on(adj_tab, s_, fill, True)
        if raw is None or adj is None:  # stopped trading: out at the last close, as Momo's "assumed delisting"
            raw, adj = price_on(raw_close, s_, fill, False), price_on(adj_tab, s_, fill, False)
            if raw is not None: cat, detail = "assumed-delisting", f"No valid price on {fill_s}; exit at last traded close ({str(raw[1])[:10]})"
        if raw is None or adj is None: continue
        h = held.pop(s_)
        gross = h["qty"] * adj[0]; ch = gross * SELL_RATE; net = gross - ch
        day_sells.append([fill_s, s_, "sell", cat, detail, h["qty"], round(raw[0], 2), round(adj[0], 2), round(gross, 2), round(ch, 2), round(net, 2),
                          round(net - h["cost"], 2), round((net - h["cost"]) / h["cost"] * 100, 2), rank])
        cash += net
    empty = TARGET - len(held)
    if empty > 0:
        alloc = cash / empty
        for r in elig:
            if len(held) >= TARGET: break
            s_ = r["symbol"]
            if s_ in held: continue
            raw = price_on(raw_close, s_, fill, True); adj = price_on(adj_tab, s_, fill, True)
            if raw is None or adj is None: continue
            qty = int(alloc // (adj[0] * (1 + BUY_RATE)))
            if qty < 1: continue
            gross = qty * adj[0]; ch = gross * BUY_RATE; net = gross + ch
            held[s_] = {"qty": qty, "cost": net}
            cash -= net
            day_buys.append([fill_s, s_, "buy", "new-entry", "New entry", qty, round(raw[0], 2), round(adj[0], 2), round(gross, 2), round(ch, 2), round(net, 2), None, None, r["rank"]])
    nav = cash + sum(h["qty"] * (price_on(adj_tab, k, fill, False) or (0,))[0] for k, h in held.items())
    trades += day_buys + day_sells
    dates[fill_s] = {"decision": str(d)[:10], "eligible": len(elig), "held": len(held), "cash": round(cash), "nav": round(nav)}

# the backtest's own 30 on 3 Dec 2026: what the process says about them at the December decision day and on 3 Dec
def vs_backtest(day):
    elig, allr = rank_on(np.datetime64(day))
    rk = {r["symbol"]: r["rank"] for r in elig}
    hb = [p["symbol"] for p in bt["open_positions"]]
    keep = [s for s in hb if rk.get(s, 999) <= WORST]
    sell = [{"symbol": s, "rank": rk.get(s), "why": (f"rank {rk[s]}, below {WORST}" if s in rk else "; ".join(allr[s]["fails"]) if s in allr else "not in the Nifty 500 list or the price store, cannot be scored")} for s in hb if s not in keep]
    slots = TARGET - len(keep)
    buy = [{"symbol": r["symbol"], "rank": r["rank"], "sharpe": r["sharpe"], "ret_1y": r["ret_1y"]} for r in elig if r["symbol"] not in hb][:slots]
    top_not_held = [{"symbol": r["symbol"], "rank": r["rank"]} for r in elig[:TARGET] if r["symbol"] not in hb]
    return {"as_of": day, "eligible": len(elig), "keep": len(keep), "sell": sell, "buy": buy, "top30_not_held": top_not_held,
            "held_outside_top30": sorted(({"symbol": s, "rank": rk.get(s)} for s in hb if rk.get(s, 999) > TARGET), key=lambda x: x["rank"] or 999)}

# ── Check against Momo: the same rules, but every decision day starts from Momo's REAL holdings (rebuilt from their trade log) ────────────────────────────────
# Momo-only rows (event exits, stocks our reading cannot score) are kept so each date can be read side by side. Row = Momo's layout + [rank, tag]; tag: match | ours | momo
momo = json.loads((ROOT / "src/data/momoTrades.json").read_text())["rows"]  # [date, sym, type, cat, detail, qty, raw, adj, gross, charges, net, pnl, pnl%]
momo_by = {}
for r in sorted(momo, key=lambda r: (r[0], 0 if r[2] == "buy" else 1)):
    momo_by.setdefault(r[0], []).append(r)
first_fill = str(days[int(np.searchsorted(days, decisions[0])) + 1])[:10]
fill_to_dec = {str(days[int(np.searchsorted(days, d)) + 1])[:10]: d for d in decisions if int(np.searchsorted(days, d)) + 1 < len(days)}
all_dates = sorted({*(k for k in momo_by if k >= first_fill), *fill_to_dec})
mh = {}   # Momo's holdings: symbol -> {"qty", "cost"}
for k in sorted(momo_by):  # everything before our first date
    if k >= first_fill: break
    for r in momo_by[k]:
        if r[2] == "buy": mh[r[1]] = {"qty": r[5], "cost": r[10]}
        else: mh.pop(r[1], None)
UNSCORABLE = {"no recent price data", "no price data in the store", "under a year of prices"}
chk_trades, chk_dates = [], {}
for f in all_dates:
    mt = momo_by.get(f, [])
    note = []
    ours_s, ours_b = [], []
    if f in fill_to_dec:
        d = fill_to_dec[f]
        elig, allr = rank_on(d)
        rk = {r["symbol"]: r for r in elig}
        for s_, h in list(mh.items()):
            r = rk.get(s_)
            if r is not None and r["rank"] <= WORST: continue
            fl = set(allr.get(s_, {}).get("fails", ["no price data in the store"]))
            if r is None and fl <= UNSCORABLE:  # cannot be judged from the stored prices: left alone, and said so
                note.append(s_); continue
            if r is not None: cat, detail, rank = "rank-exit", f"Rank exceeded threshold ({r['rank']} > {WORST})", r["rank"]
            else: cat, detail, rank = "filter-exit", why_text(allr.get(s_, {"fails": []}), s_), None
            ours_s.append((s_, cat, detail, rank))
        empty = TARGET - (len(mh) - len(ours_s))
        for r in elig:
            if len(ours_b) >= max(empty, 0): break
            if r["symbol"] not in mh: ours_b.append(r)
    momo_sell = {r[1]: r for r in mt if r[2] == "sell"}; momo_buy = {r[1]: r for r in mt if r[2] == "buy"}
    rows = []
    proceeds = 0.0
    for s_, cat, detail, rank in ours_s:
        h = mh[s_]; m = momo_sell.get(s_)
        raw, adj = price_on(raw_close, s_, np.datetime64(f), True), price_on(adj_tab, s_, np.datetime64(f), True)
        if m: price_raw, price_adj = m[6], m[7]
        elif raw and adj: price_raw, price_adj = raw[0], adj[0]
        else: price_raw = price_adj = None
        if price_adj is None: rows.append([f, s_, "sell", cat, detail, h["qty"], None, None, 0, 0, 0, None, None, rank, "momo" if m else "ours"]); continue
        gross = h["qty"] * price_adj; ch = gross * SELL_RATE; net = gross - ch; proceeds += net
        rows.append([f, s_, "sell", cat, detail, h["qty"], round(price_raw, 2), round(price_adj, 2), round(gross, 2), round(ch, 2), round(net, 2), round(net - h["cost"], 2), round((net - h["cost"]) / h["cost"] * 100, 2), rank, "match" if m else "ours"])
    buy_rows = []
    alloc = proceeds / len(ours_b) if ours_b and proceeds else (float(np.median([r[8] for r in momo_buy.values()])) if momo_buy else 0)
    for r in ours_b:
        s_ = r["symbol"]; m = momo_buy.get(s_)
        raw, adj = price_on(raw_close, s_, np.datetime64(f), True), price_on(adj_tab, s_, np.datetime64(f), True)
        if not (raw and adj): continue
        qty = int(alloc // (adj[0] * (1 + BUY_RATE)))
        gross = qty * adj[0]; ch = gross * BUY_RATE
        buy_rows.append([f, s_, "buy", "new-entry", "New entry", qty, round(raw[0], 2), round(adj[0], 2), round(gross, 2), round(ch, 2), round(gross + ch, 2), None, None, r["rank"], "match" if m else "ours"])
    for k, m in momo_sell.items():  # Momo sold it, our rules did not
        if k not in {x[0] for x in ours_s}: rows.append(m + [None, "momo"])
    for k, m in momo_buy.items():
        if k not in {x["symbol"] for x in ours_b}: buy_rows.append(m + [None, "momo"])
    chk_trades += buy_rows + rows
    # roll Momo's holdings forward with THEIR trades, so the next date starts from what they really held
    for r in mt:
        if r[2] == "buy": mh[r[1]] = {"qty": r[5], "cost": r[10]}
        else: mh.pop(r[1], None)
    chk_dates[f] = {"decision": str(fill_to_dec[f])[:10] if f in fill_to_dec else None, "monthly": f in fill_to_dec, "unscorable": note,
                    "momo_sells": len(momo_sell), "momo_buys": len(momo_buy), "ours_sells": len(ours_s), "ours_buys": len(ours_b),
                    "match_sells": sum(1 for x in ours_s if x[0] in momo_sell), "match_buys": sum(1 for x in ours_b if x["symbol"] in momo_buy)}
tot = {k: sum(v[k] for v in chk_dates.values() if v["monthly"]) for k in ("momo_sells", "momo_buys", "ours_sells", "ours_buys", "match_sells", "match_buys")}
(ROOT / "src/data/sharpeCheck.json").write_text(json.dumps({"built": date.today().isoformat(), "totals": tot, "dates": chk_dates, "trades": chk_trades}, separators=(",", ":")))
print("CHECK vs Momo (monthly dates only):", tot, "dates", len(chk_dates))

out = {"built": date.today().isoformat(), "universe_note": note, "target": TARGET, "worst_rank": WORST, "start_cash": START_CASH, "trades": trades, "dates": dates,
       "december_2026": {"decision": "2026-12-01", "fill": "2026-12-02", "on_decision_day": vs_backtest("2026-12-01"), "on_3_dec": vs_backtest("2026-12-03")}}
(ROOT / "src/data/sharpeLedger.json").write_text(json.dumps(out, separators=(",", ":")))
print(len(trades), "trades on", len(dates), "dates,", min(dates), "to", max(dates), "; file", (ROOT / "src/data/sharpeLedger.json").stat().st_size // 1024, "KB")
for f in list(dates)[:2] + list(dates)[-3:]:
    print(f, dates[f], [t[1:3] for t in trades if t[0] == f][:6])
