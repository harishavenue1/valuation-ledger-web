"""Sharpe Momentum -> "Rebalance log" tab (2026-12-05). Replays the strategy's monthly decisions on this app's own stored NSE prices and writes
src/data/sharpeLedger.json: for each monthly decision date, what our reading of the rules would have bought and sold.

Manual only (run it on a weekend; nothing is scheduled):   .venv/bin/python scripts/build_sharpe_ledger.py
Assumptions, all shown on the page: today's Nifty 500 list for every past date (stocks that dropped out are missing); the store starts in 2021 so the
first decisions are about mid-2022; every date starts from the previous date's holdings (own path, not Momo's); prices are the store's adjusted closes.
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
jumps = bh.find_jumps(df); df = bh.adjust_frame(df, actions, jumps)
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

held, rows = {}, []
for d in decisions:
    elig, allr = rank_on(d)
    rk = {r["symbol"]: r for r in elig}
    sells = []
    for s in list(held):
        r = rk.get(s)
        if r is None:
            sells.append({"symbol": s, "rank": None, "why": "; ".join(allr[s]["fails"]) if s in allr else "no price data"}); held.pop(s)
        elif r["rank"] > WORST:
            sells.append({"symbol": s, "rank": r["rank"], "why": f"rank {r['rank']}, below {WORST}"}); held.pop(s)
    buys = []
    for r in elig:
        if len(held) >= TARGET: break
        if r["symbol"] in held: continue
        held[r["symbol"]] = d
        buys.append({"symbol": r["symbol"], "rank": r["rank"], "sharpe": r["sharpe"], "ret_1y": r["ret_1y"]})
    di = int(np.searchsorted(days, d))
    fill = days[di + 1] if di + 1 < len(days) else None
    fill_s = str(fill)[:10] if fill is not None else None
    rows.append({
        "decision": str(d)[:10], "fill": fill_s, "eligible": len(elig), "held_after": len(held), "cash_slots": TARGET - len(held),
        "buys": buys, "sells": sells, "kept": len(held) - len(buys),
        "holdings": sorted(({"symbol": s, "rank": rk[s]["rank"]} for s in held if s in rk), key=lambda x: x["rank"]),
        "backtest_buys": sorted(bt_buys.get(fill_s, [])) if fill_s else [],
    })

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

out = {"built": date.today().isoformat(), "universe_note": note, "target": TARGET, "worst_rank": WORST, "rows": rows,
       "december_2026": {"decision": "2026-12-01", "fill": "2026-12-02", "on_decision_day": vs_backtest("2026-12-01"), "on_3_dec": vs_backtest("2026-12-03")}}
(ROOT / "src/data/sharpeLedger.json").write_text(json.dumps(out, separators=(",", ":")))
print(len(rows), "decision dates", rows[0]["decision"], "to", rows[-1]["decision"], "; file", (ROOT / "src/data/sharpeLedger.json").stat().st_size // 1024, "KB")
for r in rows[:3] + rows[-3:]:
    print(r["decision"], "elig", r["eligible"], "buys", len(r["buys"]), "sells", len(r["sells"]), "held", r["held_after"], "bt", r["backtest_buys"])
