"""Fundoo -> "Dividend yield > 3%" tab (2026-11-29, "under fundoo, add companies with Dividend Yields above 3% as a new tab").

TradingView's public India screener gives a SHORTLIST in one request (yield above 2.5%). Its yields are not trusted on their own: on a 20-stock
check against Screener some were doubled (CESC, VRL Logistics), apparently around splits / bonuses. A company is listed only when SCREENER's
yield, re-priced to the latest close, is above 3%.

MANUAL ONLY (user: "dont create jobs we will do update manualy on weekends"): runs when Run now is pressed. One click re-reads every company
(about 3 minutes). A reading under 2 days old is kept, so a second click after a cut-short run only does what is left.
TradingView answers this Mac but refused Render's shared server every time ("429 Too Many Requests", 2026-11-29). The shortlist is therefore
saved whenever it is read; where TradingView refuses, the saved one is used with the latest NSE close from the app's own price store. Running
`build()` from the Mac (scripts/update_high_yield.py) is what picks up NEW candidates.
Underscore-prefixed: a helper module, not an API route.
"""
import re
import time
from datetime import date, timedelta
from urllib.parse import quote

import requests
from bs4 import BeautifulSoup

from _db import get_conn, get_meta, set_meta
from _screener_fetch import parse_top_ratios

CACHE_KEY = "high_yield_cache"
LIST_KEY = "high_yield_shortlist"
MIN_YIELD = 3.0
SHORTLIST_YIELD = 2.5
MIN_MCAP_CR = 500
FRESH_DAYS = 2
UA = {"User-Agent": "Mozilla/5.0"}
_TRUST_NAME = re.compile(r"\b(trust|reit|invit)\b|invit", re.I)
_TRUST_INDUSTRY = {"Real Estate Investment Trusts", "Investment Trusts/Mutual Funds"}
_COLS = ["name", "description", "close", "market_cap_basic", "dividends_yield_current", "dividend_payout_ratio_fy",
         "continuous_dividend_payout", "net_income_cagr_5y", "sector", "industry"]


def shortlist():
    """NSE companies of at least MIN_MCAP_CR whose TradingView yield is above SHORTLIST_YIELD; REITs and InvITs are left out."""
    body = {
        "filter": [
            {"left": "dividends_yield_current", "operation": "greater", "right": SHORTLIST_YIELD},
            {"left": "market_cap_basic", "operation": "egreater", "right": MIN_MCAP_CR * 1e7},
            {"left": "exchange", "operation": "equal", "right": "NSE"},
            {"left": "type", "operation": "equal", "right": "stock"},
        ],
        "columns": _COLS, "sort": {"sortBy": "market_cap_basic", "sortOrder": "desc"}, "range": [0, 600],
    }
    r = requests.post("https://scanner.tradingview.com/india/scan", json=body, headers=UA, timeout=30)
    r.raise_for_status()
    rows = [dict(zip(_COLS, x["d"])) for x in r.json()["data"]]
    return [x for x in rows if x["close"] and x["industry"] not in _TRUST_INDUSTRY
            and not x["name"].endswith(".RR") and not _TRUST_NAME.search(f"{x['name']} {x['description'] or ''}")]


def saved_shortlist(conn):
    """The last shortlist read from TradingView, with each close replaced by the latest NSE close in the app's price store. (rows, date saved)"""
    from _bhav import load_frame

    doc = get_meta(conn, LIST_KEY, None)
    if not doc:
        return None, None
    rows, cache = doc["rows"], get_meta(conn, CACHE_KEY, None) or {}
    nse = {}  # TradingView name -> NSE symbol (as found on Screener)
    for c in rows:
        top = (cache.get(c["name"]) or {}).get("top")
        nse[c["name"]] = top["sym"] if top else c["name"]
    df = load_frame(conn, (date.today() - timedelta(days=21)).isoformat(), symbols=set(nse.values()))
    last = df.groupby("symbol")["c"].last().to_dict() if len(df) else {}
    for c in rows:
        close = last.get(nse[c["name"]])
        if close and close == close and close > 0:
            c["close"] = float(close)
    return rows, doc["at"]


class RateLimited(Exception):
    pass


def screener_header(tv_name, session):
    """The figures at the top of the company's Screener page, or None when it has no page / no price there."""
    # TradingView writes both "-" and "&" in NSE symbols as "_"
    candidates = [tv_name.replace("_", "-"), tv_name.replace("_", "&")] if "_" in tv_name else [tv_name]
    for sym in candidates:
        best = None
        for suffix in ("consolidated/", ""):
            r = session.get(f"https://www.screener.in/company/{quote(sym)}/{suffix}", headers=UA, timeout=15)
            if r.status_code == 429:
                raise RateLimited()
            if r.status_code != 200:
                continue
            start = r.text.find('id="top-ratios"')
            if start < 0:
                continue
            end = r.text.find("</ul>", start)  # parse only the header list: far less work than the whole page
            top = parse_top_ratios(BeautifulSoup("<ul " + r.text[start:end] + "</ul>", "html.parser"))
            if top["current_price"] and top["dividend_yield_pct"] is not None:
                best = {"sym": sym, **top}
                if top["pe_ratio"] is not None:  # Screener leaves /consolidated/ blank for some companies: try the plain page
                    return best
        if best:
            return best
    return None


def build(budget_s=300, today=None):
    """Returns (rows, extra). Rows are the companies whose Screener yield is above MIN_YIELD at the latest close."""
    t0 = time.monotonic()
    today = today or date.today()
    try:
        cands, list_date = shortlist(), today.isoformat()
        conn = get_conn()
        try:
            set_meta(conn, LIST_KEY, {"at": list_date, "rows": cands})
        finally:
            conn.close()
        from_saved = False
    except requests.RequestException:
        conn = get_conn()
        try:
            cands, list_date = saved_shortlist(conn)
        finally:
            conn.close()
        if not cands:
            raise
        from_saved = True
    conn = get_conn()
    try:
        cache = get_meta(conn, CACHE_KEY, None) or {}
    finally:
        conn.close()
    stale_before = (today - timedelta(days=FRESH_DAYS)).isoformat()
    # never-read companies first (largest first, the shortlist's order), then the oldest readings
    due = sorted((c for c in cands if c["name"] not in cache or cache[c["name"]]["at"] <= stale_before),
                 key=lambda c: cache.get(c["name"], {}).get("at", ""))
    session, fetched, errors, limited = requests.Session(), 0, 0, False
    for c in due:
        if time.monotonic() - t0 > budget_s or errors >= 5:
            break
        try:
            top = screener_header(c["name"], session)
            cache[c["name"]] = {"at": today.isoformat(), "top": top}
            fetched += 1
        except RateLimited:
            limited = True
            break
        except Exception:
            errors += 1
        time.sleep(1.2)
    names = {c["name"] for c in cands}
    cache = {k: v for k, v in cache.items() if k in names}
    conn = get_conn()
    try:
        set_meta(conn, CACHE_KEY, cache)
    finally:
        conn.close()

    rows, below, no_page, waiting = [], 0, 0, 0
    for c in cands:
        got = cache.get(c["name"])
        if not got:
            waiting += 1
            continue
        top = got["top"]
        if not top:
            no_page += 1
            continue
        move = c["close"] / top["current_price"]  # price change since Screener was read: yield falls and P/E rises with price
        yld = top["dividend_yield_pct"] / move
        if yld <= MIN_YIELD:
            below += 1
            continue
        rows.append({
            "symbol": top["sym"], "name": c["description"], "sector": c["sector"], "price": round(c["close"], 2), "yld": round(yld, 2),
            "pe": round(top["pe_ratio"] * move, 2) if top["pe_ratio"] and top["pe_ratio"] > 0 else None,
            "mcap_cr": round(top["market_cap_cr"] * move) if top["market_cap_cr"] else None,
            "roe": top["roe_pct"], "roce": top["roce_pct"],
            "payout": round(c["dividend_payout_ratio_fy"], 1) if c["dividend_payout_ratio_fy"] else None,  # 0 / blank = not reported
            "years_paid": c["continuous_dividend_payout"],
            "profit_cagr5": round(c["net_income_cagr_5y"], 1) if c["net_income_cagr_5y"] is not None else None,
            "checked": got["at"],
        })
    rows.sort(key=lambda r: -r["yld"])
    extra = {"shortlisted": len(cands), "listed": len(rows), "below": below, "no_page": no_page, "waiting": waiting,
             "read_now": fetched, "errors": errors, "rate_limited": limited, "min_mcap_cr": MIN_MCAP_CR,
             "list_date": list_date, "list_saved": from_saved}
    return rows, extra
