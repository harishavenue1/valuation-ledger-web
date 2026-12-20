"""Ratios → Checklist (2026-12-20, "table with all details for all major sectors/index in india with this check points").

WealthLab's "8 questions for 3 years or more", filled in per index from data the app already has:
  1 Cycle         3-year return in the weakest third of these indices, or about flat over 2 years
  2 Valuation     P/E (P/B for banks and finance) in the lowest third of the index's own history
  3 Business      the typical (median) member's sales and net profit up YoY in the last two quarters, margin holding
  4 Disconnect    profit growing while the price is not
  6 Confirmation  no new 52-week low in 13 weeks, strength against the Nifty 500 flat or rising, not in a Stage 4 fall
  7 Instrument    the most traded ETF on the index
5 (why the market is pessimistic) and 8 (horizon and exit) are the user's own words, saved by api/watchlist.py.
Underscore-prefixed: a helper module, not an API route.
"""
import csv
import io
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta

import numpy as np
import pandas as pd
import requests

from _db import get_conn, get_meta, set_meta

PE_CHANGE = "2021-04-01"  # NSE index P/E on consolidated earnings from here
WEAK_THIRD = 100 / 3
P_B_SECTORS = {"BANK_N50", "PVTBANK_N50", "PSUBANK_N50", "FINSERV_N50"}
# key -> the file stem of NSE's constituent list (ind_<stem>list.csv), each checked to download
LISTS = {
    "AUTO_N50": "niftyauto", "BANK_N50": "niftybank", "PVTBANK_N50": "nifty_privatebank", "PSUBANK_N50": "niftypsubank", "FINSERV_N50": "niftyfinance",
    "CAPMKT_N50": "niftyCapitalMarkets_", "IT_N50": "niftyit", "FMCG_N50": "niftyfmcg", "CONSDUR_N50": "niftyconsumerdurables", "CONSUMP_N50": "niftyconsumption",
    "PHARMA_N50": "niftypharma", "HEALTH_N50": "niftyhealthcare", "METAL_N50": "niftymetal", "COMMOD_N50": "niftycommodities", "CHEM_N50": "niftyChemicals_",
    "OILGAS_N50": "niftyoilgas", "ENERGY_N50": "niftyenergy", "INFRA_N50": "niftyinfra", "PSE_N50": "niftypse", "DEFENCE_N50": "niftyindiadefence_",
    "MFG_N50": "niftyindiamanufacturing_", "REALTY_N50": "niftyrealty", "MEDIA_N50": "niftymedia",
    "N50": "nifty50", "N500": "nifty500", "MC150": "niftymidcap150", "SC250": "niftysmallcap250", "MICRO250": "niftymicrocap250_",
}
BROAD = [("N50", "Nifty 50", "Nifty 50"), ("N500", "Nifty 500", "Nifty 500"), ("MC150", "Midcap 150", "Nifty Midcap 150"),
         ("SC250", "Smallcap 250", "Nifty Smallcap 250"), ("MICRO250", "Microcap 250", "Nifty Microcap 250")]


def _f(x):
    try:
        v = float(x)
        return v if v == v else None
    except (TypeError, ValueError):
        return None


def _r(x, n=1):
    return None if x is None or x != x else round(float(x), n)


def _list(stem):
    """Symbols in one NSE constituent file, or [] if neither host serves it."""
    from _bhav import HEADERS

    for host in ("nsearchives", "archives"):
        try:
            r = requests.get(f"https://{host}.nseindia.com/content/indices/ind_{stem}list.csv", headers=HEADERS, timeout=15)
            if r.status_code == 200 and "Symbol" in r.text[:200]:
                return sorted(x["Symbol"].strip() for x in csv.DictReader(io.StringIO(r.text)) if x.get("Symbol"))
        except Exception:
            continue
    return []


def _members(conn):
    """{key: [symbols]} from NSE's constituent files, cached a week in one meta entry; a stale list beats none."""
    cached = get_meta(conn, "checklist_members", None) or {}
    conn.commit()
    old = cached.get("lists") or {}
    if set(LISTS) <= set(old) and cached.get("fetched", "") >= (date.today() - timedelta(days=7)).isoformat():
        return old
    with ThreadPoolExecutor(max_workers=6) as pool:
        got = dict(zip(LISTS, pool.map(_list, LISTS.values())))
    out = {key: got[key] or old.get(key) or [] for key in LISTS}
    if all(out.values()):  # a partial fetch is retried next time, not cached
        set_meta(conn, "checklist_members", {"fetched": date.today().isoformat(), "lists": out})
    return out


def _etf_norm(name):
    n = " ".join(str(name).lower().split())
    return n.replace(" index", "").replace("capital markets", "capital market")


def _etfs(conn):
    """{normalised index name: [ETF symbols]} from NSE's ETF list, cached a week."""
    cached = get_meta(conn, "checklist_etfs", None) or {}
    if cached.get("map") and cached.get("fetched", "") >= (date.today() - timedelta(days=7)).isoformat():
        return cached["map"]
    try:
        r = requests.get("https://nsearchives.nseindia.com/content/equities/eq_etfseclist.csv", headers={"User-Agent": "Mozilla/5.0"}, timeout=20)
        r.raise_for_status()
        out = {}
        for x in csv.DictReader(io.StringIO(r.content.decode("utf-8", "replace"))):
            if (x.get("ETF Underlying") or "").strip() == "EQUITY" and x.get("Symbol"):
                out.setdefault(_etf_norm(x.get("Underlying Key") or ""), []).append(x["Symbol"].strip())
    except Exception:
        return cached.get("map") or {}
    if out:
        set_meta(conn, "checklist_etfs", {"fetched": date.today().isoformat(), "map": out})
    return out or cached.get("map") or {}


def _turnover(conn, symbols):
    """{symbol: median daily traded value in ₹ crore over the last 20 sessions}, from the stored NSE daily files."""
    from _bhav import load_frame

    if not symbols:
        return {}
    df = load_frame(conn, (date.today() - timedelta(days=45)).isoformat(), symbols=set(symbols))
    if df.empty:
        return {}
    df = df.sort_values(["symbol", "date"]).groupby("symbol", sort=False).tail(20)
    val = (df["c"].astype(float) * df["v"].astype(float) / 1e7).groupby(df["symbol"]).median()
    return {s: round(float(v), 2) for s, v in val.items() if v == v}


# ---- 3: the members' quarterly results
def _quarter(label):
    """'Sep 2026\\n (S)' -> (date(2026, 9, 1), 'Sep 2026')."""
    parts = str(label or "").split()
    if len(parts) < 2:
        return None
    try:
        return date(int(parts[1]), "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split().index(parts[0][:3]) + 1, 1), f"{parts[0][:3]} {parts[1]}"
    except ValueError:
        return None


def business(members, fund):
    """Median member's YoY sales and net profit growth for the last four reported quarters, and its margin change on a year ago."""
    per = []
    for sym in members:
        r = fund.get(sym)
        labels = (r or {}).get("q_labels") or []
        if not labels:
            continue
        q = {}
        for i, lab in enumerate(labels):
            key = _quarter(lab)
            if not key:
                continue
            at = lambda name: _f((r.get(name) or [None] * len(labels))[i]) if i < len(r.get(name) or []) else None
            opm, before = at("q_opm"), None
            if i >= 4 and i - 4 < len(r.get("q_opm") or []):
                before = _f(r["q_opm"][i - 4])
            q[key] = {"s": at("q_sales_growth"), "p": at("q_np_growth"), "m": opm, "dm": None if opm is None or before is None else opm - before}
        if q:
            per.append(q)
    if not members or len(per) < max(3, 0.6 * len(members)):
        return None
    keys = sorted({k for q in per for k in q})
    # a quarter counts once at least half of the members have reported it
    keys = [k for k in keys if sum(k in q for q in per) >= 0.5 * len(per)][-4:]
    if len(keys) < 2:
        return None
    quarters = []
    for k in keys:
        vals = [q[k] for q in per if k in q]
        med = lambda name: _r(np.median([v[name] for v in vals if v[name] is not None])) if any(v[name] is not None for v in vals) else None
        half = lambda name: med(name) if sum(v[name] is not None for v in vals) >= 0.5 * len(vals) else None  # banks have no margin
        quarters.append({"q": k[1], "sales": med("s"), "profit": med("p"), "opm": half("m"), "opm_chg": half("dm"), "n": len(vals)})
    last2 = quarters[-2:]
    chg = next((x["opm_chg"] for x in reversed(quarters) if x["opm_chg"] is not None), None)
    known = all(x["sales"] is not None and x["profit"] is not None for x in last2)
    return {"quarters": quarters, "covered": len(per), "members": len(members), "opm_chg": chg,
            "pass": bool(all(x["sales"] > 0 and x["profit"] > 0 for x in last2) and (chg is None or chg >= -1)) if known else None}


# ---- 1, 2, 6: the index's own weekly history
def _back(s, days):
    """% change against the last reading at least `days` before the latest one (None without that much history)."""
    prior = s[s.index <= s.index[-1] - pd.Timedelta(days=days)]
    if not len(prior) or (s.index[-1] - pd.Timedelta(days=days) - prior.index[-1]).days > 12:
        return None
    return (float(s.iloc[-1]) / float(prior.iloc[-1]) - 1) * 100


def _own_history(s):
    s = s.dropna()
    s = s[s > 0]
    if len(s) < 52:
        return None
    cur = float(s.iloc[-1])
    return {"now": _r(cur, 2), "med": _r(float(s.median()), 2), "pctile": round(float((s < cur).mean() * 100)), "since": s.index[0].strftime("%b %Y")}


def confirmation(close, bench):
    """Stage (30-week average), whether 52-week closing lows have stopped, and strength against the Nifty 500 over 13 weeks."""
    s = close.dropna()
    if len(s) < 60:
        return None
    ma = s.rolling(30).mean()
    slope = (ma.iloc[-1] / ma.iloc[-9] - 1) * 100
    above = s.iloc[-1] > ma.iloc[-1]
    if above and slope > 0.5:
        stage = 2
    elif not above and slope < -0.5:
        stage = 4
    else:  # a flat or turning average: a base (1) if it was falling before, a top (3) if it was rising
        earlier = ma.iloc[-9] / ma.iloc[-31] - 1 if ma.iloc[-31] == ma.iloc[-31] else 0
        stage = 1 if earlier < 0 else 3
    lows = s.rolling(52, min_periods=40).min()
    stopped = bool(not (s.iloc[-13:] <= lows.iloc[-13:]).any())
    rs = None
    if bench is not None:
        ratio = (s / bench).dropna()
        if len(ratio) >= 14:
            rs = _r((ratio.iloc[-4:].mean() / ratio.iloc[-13:-9].mean() - 1) * 100)
    return {"stage": stage, "lows_stopped": stopped, "rs_13w": rs, "pass": bool(stopped and stage != 4 and (rs is None or rs >= -1))}


def build(weeks_rows, index_of, sectors):
    """weeks_rows: _ratios' stored weekly readings, oldest first. index_of(label, i) -> series (0 close, 1 P/E, 2 P/B)."""
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT data->'nse750Fundamentals' FROM meta WHERE key = 'momentum_screeners'")
            row = cur.fetchone()
        conn.commit()
        doc = (row[0] if row else None) or {}
        fund = {r["symbol"]: r for r in doc.get("rows") or []}
        tech = get_meta(conn, "bhav_technicals", None) or {}
        above200 = {r["symbol"]: r["pct_200d_ema"] > 0 for r in tech.get("rows") or [] if r.get("pct_200d_ema") is not None}
        members = _members(conn)
        etf_map = _etfs(conn)
        universe = [(key, short, label, "sector", f"NSE:{tv}") for key, short, label, tv in sectors] + [(k, s, l, "broad", None) for k, s, l in BROAD]
        wanted = {key: etf_map.get(_etf_norm(label), []) for key, _, label, _, _ in universe}
        turnover = _turnover(conn, [s for v in wanted.values() for s in v])
    finally:
        conn.close()

    n500 = index_of("Nifty 500", 0)
    out = []
    for key, short, label, group, tv in universe:
        close = index_of(label, 0).dropna()
        if len(close) < 26:
            continue
        pe, pb = index_of(label, 1), index_of(label, 2)
        m = members.get(key) or []
        have = [above200[s] for s in m if s in above200]
        etfs = sorted(wanted[key], key=lambda s: -(turnover.get(s) or 0))
        ret3, ret2, ret1, bench3 = _back(close, 1096), _back(close, 731), _back(close, 365), _back(n500.dropna(), 1096)
        biz = business(m, fund)
        conf = confirmation(close, None if key == "N500" else n500)
        if conf:
            conf["above200"] = round(100 * sum(have) / len(have)) if len(have) >= 0.6 * len(m) else None
        profit = None
        if biz:
            vals = [q["profit"] for q in biz["quarters"][-2:] if q["profit"] is not None]
            profit = _r(sum(vals) / len(vals)) if vals else None
        by_pb = key in P_B_SECTORS
        val = {"by": "P/B" if by_pb else "P/E", "pe": _own_history(pe[pe.index >= PE_CHANGE]), "pb": _own_history(pb)}
        used = val["pb" if by_pb else "pe"]
        val["pass"] = None if not used else bool(used["pctile"] <= WEAK_THIRD)
        out.append({
            "key": key, "name": short, "index": label, "group": group, "tv": tv, "members": len(m),
            "cycle": {"ret3y": _r(ret3), "ret2y": _r(ret2), "vs_n500_3y": None if ret3 is None or bench3 is None else _r(((1 + ret3 / 100) / (1 + bench3 / 100) - 1) * 100)},
            "valuation": val,
            "business": biz,
            "disconnect": None if profit is None or ret1 is None else {"profit": profit, "price_1y": _r(ret1), "pass": bool(profit > 5 and ret1 < 5)},
            "confirmation": conf,
            "etf": [{"symbol": s, "turnover_cr": turnover.get(s)} for s in etfs[:3]],
            "etf_count": len(etfs),
        })
    # 1 needs every index's 3-year return: the weakest third of those that have one
    ranked = sorted(r["cycle"]["ret3y"] for r in out if r["cycle"]["ret3y"] is not None)
    cut = ranked[max(0, len(ranked) // 3 - 1)] if ranked else None
    for r in out:
        c = r["cycle"]
        weak = c["ret3y"] is not None and cut is not None and c["ret3y"] <= cut
        flat = c["ret2y"] is not None and c["ret2y"] <= 10
        c.update(weak=bool(weak), flat=bool(flat), **{"pass": None if c["ret3y"] is None and c["ret2y"] is None else bool(weak or flat)})
        checks = [(r.get(k) or {}).get("pass") for k in ("cycle", "valuation", "business", "disconnect", "confirmation")]
        r["passed"] = sum(1 for x in checks if x)
        r["known"] = sum(1 for x in checks if x is not None)
    return {"rows": out, "weak_cut": cut, "results_as_of": str(doc.get("as_of") or "")[:10] or None,
            "as_of": weeks_rows[-1]["d"] if weeks_rows else None}
