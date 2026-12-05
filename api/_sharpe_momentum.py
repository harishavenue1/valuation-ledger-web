"""Sharpe Momentum page (2026-12-05, "can we build this backtest strategy with details in our app", Momo India Screener's public backtest #1
"Sharpe 12 Month Top 500 Universe": https://momoindiascreener.in/public-backtests/1).

This module applies that strategy's RULES to today's market using the app's own stored NSE daily files (the same split-adjusted bars and all-time highs
as the Technical page). It does not re-run the 2011-2026 backtest: the store starts in 2021.

The rules (from their page and methodology; our reading of anything they leave open is marked):
  universe     Nifty 500 (today's list: their run used membership on each date)
  rank by      12-month "Sharpe return" = 12-month return / volatility of daily returns (annualised). Their page only says "a period's return divided by
               its volatility", so the volatility scaling is ours; it cannot change the ORDER.
  keep if      adjusted close above its 200-day EMA; 12-month return above 6%; closing less than 25% below the all-time high (strictly inside);
               median daily traded value over the year of at least Rs 1 crore; at most 20 circuit-limit sessions in the year (a day up or down exactly
               4.99 / 5 / 9.99 / 10 / 19.99 / 20%).
  portfolio    up to 30 stocks, equal weight, monthly decision on the 1st; a holding is sold only when it falls below rank 75 or fails a filter.
Manual only (no schedule): the page's Run now. Underscore-prefixed: a helper module, not an API route.
"""
import csv
import io
import time
from datetime import date, timedelta

import numpy as np
import pandas as pd
import requests

import _bhav as bh
from _db import get_conn, get_meta, set_meta

LIST_URL = "https://archives.nseindia.com/content/indices/ind_nifty500list.csv"
LIST_KEY = "nifty500_list"
TARGET, WORST_RANK = 30, 75
MIN_RETURN_PCT, MAX_BELOW_ATH_PCT, MIN_TURNOVER, MAX_CIRCUITS = 6.0, 25.0, 1e7, 20
CIRCUIT_PCTS = (4.99, 5.0, 9.99, 10.0, 19.99, 20.0)
WINDOW_DAYS = 365
MIN_BARS_FOR_EMA = 200


def load_universe():
    """([(symbol, name, industry)], source note): NSE's Nifty 500 list; the last good copy if NSE does not answer."""
    try:
        r = requests.get(LIST_URL, headers={"User-Agent": "Mozilla/5.0"}, timeout=20)
        r.raise_for_status()
        rows = [(x["Symbol"].strip(), x["Company Name"].strip(), x["Industry"].strip()) for x in csv.DictReader(io.StringIO(r.text)) if x.get("Symbol")]
        if len(rows) >= 400:
            conn = get_conn()
            try:
                set_meta(conn, LIST_KEY, {"at": date.today().isoformat(), "rows": rows})
            finally:
                conn.close()
            return rows, f"NSE list read {date.today().isoformat()}"
    except (requests.RequestException, KeyError, ValueError):
        pass
    conn = get_conn()
    try:
        saved = get_meta(conn, LIST_KEY, None)
    finally:
        conn.close()
    if not saved:
        raise RuntimeError("the Nifty 500 list could not be read from NSE and none is saved")
    return [tuple(x) for x in saved["rows"]], f"saved copy of {saved['at']} (NSE did not answer)"


def circuit_sessions(close, mask):
    """How many sessions in the window moved by exactly a circuit-limit percentage from the day before."""
    pct = np.round((close[1:] / close[:-1] - 1) * 100, 2)[mask[1:]]
    return int(np.isin(np.abs(pct), CIRCUIT_PCTS).sum())


def score(sym, d, ath_old, last_day):
    """One stock: its numbers and the filters it fails. d = that symbol's adjusted bars (dates, c, h, v)."""
    dates, c, h, v = d["date"], d["c"].astype(float), d["h"].astype(float), d["v"].astype(float)
    out = {"symbol": sym, "fails": []}
    if len(c) < 30 or dates[-1] < last_day:
        out["fails"].append("no recent price data")
        return out
    start = np.datetime64(pd.Timestamp(dates[-1]) - pd.Timedelta(days=WINDOW_DAYS))
    i0 = int(np.searchsorted(dates, start))
    if i0 >= len(c) - 20 or dates[0] > start + np.timedelta64(7, "D"):
        out["fails"].append("under a year of prices")
        return out
    win = np.zeros(len(c), dtype=bool)
    win[i0:] = True
    ret = c[-1] / c[i0] - 1
    daily = c[i0 + 1:] / c[i0:-1] - 1
    vol = float(np.std(daily, ddof=1) * np.sqrt(252))
    ema200 = float(pd.Series(c).ewm(span=200, adjust=False).mean().iloc[-1]) if len(c) >= MIN_BARS_FOR_EMA else None
    ath = max(float(h.max()), float(ath_old or 0))
    turnover = float(np.median(c[i0:] * v[i0:]))  # adjusting for a split moves price and volume in opposite directions: raw traded value
    circuits = circuit_sessions(c, win)
    out.update({
        "price": round(float(c[-1]), 2), "ret_1y": round(ret * 100, 1), "vol": round(vol * 100, 1), "sharpe": round(ret / vol, 3) if vol > 0 else None,
        "vs_ema200": round((c[-1] / ema200 - 1) * 100, 1) if ema200 else None, "from_ath": round((c[-1] / ath - 1) * 100, 1),
        "median_cr": round(turnover / 1e7, 2), "circuits": circuits,
    })
    if out["sharpe"] is None:
        out["fails"].append("no volatility")
    if ema200 is None:
        out["fails"].append("under 200 days of prices")
    elif c[-1] <= ema200:
        out["fails"].append("below 200-day EMA")
    if ret * 100 <= MIN_RETURN_PCT:
        out["fails"].append("12-month return 6% or less")
    if out["from_ath"] <= -MAX_BELOW_ATH_PCT:
        out["fails"].append("25% or more below all-time high")
    if turnover < MIN_TURNOVER:
        out["fails"].append("traded value under Rs 1 Cr a day")
    if circuits > MAX_CIRCUITS:
        out["fails"].append("more than 20 circuit sessions")
    return out


def build(budget_s=120):
    """Returns (eligible rows ranked by Sharpe return, extra)."""
    t0 = time.monotonic()
    universe, list_note = load_universe()
    names = {s: (n, ind) for s, n, ind in universe}
    symbols = set(names)
    since = (date.today() - timedelta(days=bh.STORE_DAYS)).isoformat()
    conn = get_conn()
    try:
        bh.ensure_tables(conn)
        ath_state = get_meta(conn, bh.ATH_KEY, None) or {}
        if ath_state.get("basis") and ath_state.get("ath"):
            since = min(since, ath_state["basis"])
        df = bh.load_frame(conn, since, symbols=symbols)
        actions = bh.load_actions(conn)
    finally:
        conn.close()
    if df.empty:
        raise RuntimeError("no stored price bars for the Nifty 500 yet (run bhavStore first)")
    jumps = bh.find_jumps(df)  # a jump nobody has resolved cuts that symbol's history at it (a number is blank rather than wrong)
    df = bh.adjust_frame(df, actions, jumps)
    ath_extra = {}
    if ath_state.get("ath"):
        known = {(s_, ex) for s_, rws in actions.items() for ex, _f, src in rws if src != "nodata"}
        cut_syms = {s_ for s_, ex, _r in jumps if (s_, ex) not in known}
        ath_extra = {k: v for k, v in bh.ath_adjustments(actions, ath_state["basis"], ath_state["ath"]).items() if k not in cut_syms}
    last_day = df["date"].max()
    results = []
    for sym, g in df.groupby("symbol", sort=False):
        g = g.sort_values("date")
        results.append(score(sym, {"date": g["date"].to_numpy(), "c": g["c"].to_numpy(), "h": g["h"].to_numpy(), "v": g["v"].to_numpy()}, ath_extra.get(sym), np.datetime64(last_day)))
    seen = {r["symbol"] for r in results}
    results += [{"symbol": s, "fails": ["no price data in the store"]} for s in sorted(symbols - seen)]

    eligible = sorted((r for r in results if not r["fails"]), key=lambda r: (-r["sharpe"], r["symbol"]))
    for i, r in enumerate(eligible, 1):
        r["rank"] = i
        r["name"], r["industry"] = names[r["symbol"]]
    rest = [{"symbol": r["symbol"], "name": names[r["symbol"]][0], "fails": r["fails"], "sharpe": r.get("sharpe"), "ret_1y": r.get("ret_1y")} for r in results if r["fails"]]
    # how many survive each rule in turn, so the page can show where the universe is cut down
    steps = [
        ("Has prices and a year of history", {"no price data in the store", "no recent price data", "under a year of prices"}),
        ("Closes above its 200-day EMA", {"under 200 days of prices", "no volatility", "below 200-day EMA"}),
        ("12-month return above 6%", {"12-month return 6% or less"}),
        ("Less than 25% below the all-time high", {"25% or more below all-time high"}),
        ("Trades Rs 1 Cr or more a day", {"traded value under Rs 1 Cr a day"}),
        ("At most 20 circuit sessions", {"more than 20 circuit sessions"}),
    ]
    funnel, alive = [{"step": "Nifty 500", "left": len(symbols)}], results
    for label, rules in steps:
        alive = [r for r in alive if not rules & set(r["fails"])]
        funnel.append({"step": label, "left": len(alive)})
    extra = {"as_of": pd.Timestamp(last_day).date().isoformat(), "universe": len(symbols), "universe_source": list_note, "eligible": len(eligible), "funnel": funnel, "others": rest,
             "target": TARGET, "worst_rank": WORST_RANK, "seconds": round(time.monotonic() - t0, 1)}
    return eligible, extra
