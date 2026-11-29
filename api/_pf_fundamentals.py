"""Allocation -> Fundamentals tab (2026-11-29, "add one more tab for fundamentals of stocks held with sales growth, margins, eps growth for
last 4 qtrs"). For each company held: sales growth, operating and net margin and EPS growth from Screener's Quarterly Results table.

Consolidated figures are used, EXCEPT where that table is behind or has gaps and the standalone one is more complete (seen the same day:
SIMPLEXCAS consolidated stops at Sep 2021, MTARTECH was a quarter behind, DIVGIITTS had two quarters missing). Such a company is marked.

MANUAL ONLY (no scheduled job): the tab's Run now button. A reading under 2 days old is kept, so a second click only does what is left.
Underscore-prefixed: a helper module, not an API route.
"""
import re
import time
from datetime import date, timedelta
from urllib.parse import quote

import requests
from bs4 import BeautifulSoup

from _db import get_conn, get_meta, set_meta
from _screener_fetch import find_row, parse_quarterly_section, parse_top_ratios

CACHE_KEY = "pf_fund_cache"
FRESH_DAYS = 2
KEEP_QUARTERS = 5
UA = {"User-Agent": "Mozilla/5.0"}
_MONTHS = {m: i for i, m in enumerate("Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split())}


class RateLimited(Exception):
    pass


def _qnum(label):
    """"Sep 2026" -> months since year 0, so quarters can be compared and the year-ago one found."""
    m, y = label.split()
    return int(y) * 12 + _MONTHS[m]


def _expected_latest(today):
    """The newest calendar quarter that ended at least 50 days ago (results are due within 45)."""
    cut = today - timedelta(days=50)
    n = cut.year * 12 + cut.month - 1  # month index of the cut-off date
    return n - ((n - 2) % 3) - (0 if (n - 2) % 3 else 3)


def read_top(html):
    """P/E (Screener's "Stock P/E", on trailing twelve months earnings), ROE and ROCE from the list at the top of the page; None where it shows none."""
    start = html.find('id="top-ratios"')
    if start < 0:
        return {"pe": None, "roe": None, "roce": None}
    top = parse_top_ratios(BeautifulSoup("<ul " + html[start:html.find("</ul>", start)] + "</ul>", "html.parser"))
    return {"pe": top["pe_ratio"], "roe": top["roe_pct"], "roce": top["roce_pct"]}


def read_table(html):
    """{label: {sales, opm, np, eps, oi, pbt}} from the page's quarterly section; {} when it has none."""
    start = html.find('id="quarters"')
    if start < 0:
        return {}
    start = html.rfind("<section", 0, start)
    end = html.find("</section>", start)  # parse only this section: far less work than the whole page
    labels, rows, _ = parse_quarterly_section(BeautifulSoup(html[start:end + 10], "html.parser"))
    if not labels:
        return {}
    # banks and lenders call the top line "Revenue" (find_row needs ALL its words, so ask one at a time)
    pick = {"sales": find_row(rows, "sales") or find_row(rows, "revenue"), "opm": find_row(rows, "opm"), "np": find_row(rows, "net profit"),
            "eps": find_row(rows, "eps"), "oi": find_row(rows, "other income"), "pbt": find_row(rows, "profit before tax")}
    out = {}
    for i, raw in enumerate(labels):
        m = re.search(r"(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{4})", raw)
        if not m:
            continue
        q = {k: (v[i] if v and i < len(v) else None) for k, v in pick.items()}
        q["s"] = "(S)" in raw  # Screener's mark for a standalone figure standing in on the consolidated page
        if q["sales"] is not None or q["eps"] is not None:
            out[f"{m.group(1)} {m.group(2)}"] = q
    return out


def _coverage(table, expected):
    """(latest quarter, how many of the 8 quarters up to the expected one are present) - bigger is better."""
    if not table:
        return (0, 0)
    have = {_qnum(k) for k in table}
    return (min(max(have), expected), sum(1 for j in range(8) if expected - 3 * j in have))


def growth(cur, base):
    """Per cent change, or a word where a per cent would mislead (a loss on either side)."""
    if cur is None or base is None:
        return None
    if base <= 0:
        return "turned" if cur > 0 else "loss"
    if cur <= 0:
        return "to loss"
    return round((cur / base - 1) * 100, 1)


def summarise(table):
    """The latest KEEP_QUARTERS quarters, each compared with the same quarter a year earlier."""
    by_num = {_qnum(k): v for k, v in table.items()}
    out = {}
    for label in sorted(table, key=_qnum)[-KEEP_QUARTERS:]:
        q, base = table[label], by_num.get(_qnum(label) - 12) or {}
        npm = lambda x: round(x["np"] / x["sales"] * 100, 1) if x.get("sales") and x.get("np") is not None else None
        chg = lambda a, b: round(a - b, 1) if a is not None and b is not None else None
        out[label] = {
            "sales": q["sales"], "sales_g": growth(q["sales"], base.get("sales")),
            "opm": q["opm"], "opm_chg": chg(q["opm"], base.get("opm")),
            "npm": npm(q), "npm_chg": chg(npm(q), npm(base)),
            "eps": q["eps"], "eps_g": growth(q["eps"], base.get("eps")),
            "np_g": growth(q["np"], base.get("np")),
            # other income as a share of pre-tax profit
            "oi_share": round(q["oi"] / q["pbt"] * 100) if q.get("oi") is not None and q.get("pbt") and q["pbt"] > 0 else None,
        }
    return out


def fetch_company(symbol, base_url, session, expected):
    path = (base_url or f"/company/{quote(symbol)}/").rstrip("/")
    if path.endswith("/consolidated"):
        path = path[: -len("/consolidated")]

    def get(suffix):
        r = session.get(f"https://www.screener.in{path}/{suffix}", headers=UA, timeout=15)
        if r.status_code == 429:
            raise RateLimited()
        return (read_table(r.text), read_top(r.text)) if r.status_code == 200 else ({}, read_top(""))

    (table, top), basis = get("consolidated/"), "consolidated"
    best = _coverage(table, expected)
    if best != (expected, 8):
        time.sleep(0.8)
        alone, alone_top = get("")
        if _coverage(alone, expected) > best:
            # an identical standalone page means the company has no consolidated accounts at all
            table, basis, top = alone, ("standalone" if table else "standalone only"), alone_top  # header ratios from the same page as the figures
    if not table:
        return None
    months = {k.split()[0] for k in table}
    quarters = summarise(table)
    lender = all(v["opm"] is None for v in table.values())  # banks / NBFCs have no operating margin on Screener
    if lender:  # their "other income" is ordinary fee income, so it is no one-off warning
        for v in quarters.values():
            v["oi_share"] = None
    # a company with no consolidated accounts gets a consolidated page filled with (S) quarters: say so, and note where only some are
    shown = [table[k]["s"] for k in quarters]
    mixed = False
    if basis == "consolidated":
        if all(shown):
            basis = "standalone only"
        else:
            mixed = any(table[k]["s"] for k in sorted(table, key=_qnum)[-9:])  # the quarters shown and the year-ago ones they are compared with
    # such a page also leaves some header ratios blank; the plain page has them. NOT done for a properly consolidated company: there a
    # blank P/E means a consolidated loss, and a standalone figure would hide it.
    from_alone = []
    if any(v is None for v in top.values()) and (basis == "standalone only" or mixed):
        time.sleep(0.8)
        other = get("")[1]
        for k, v in top.items():
            if v is None and other[k] is not None:
                top[k] = other[k]
                from_alone.append(k)
    return {"basis": basis, **top, "from_standalone": from_alone if basis == "consolidated" else [], "mixed": mixed, "half_yearly": months <= {"Mar", "Sep"}, "lender": lender, "latest": max(table, key=_qnum), "q": quarters}


def build(budget_s=300, today=None):
    """Returns (rows, extra): one row per company held (funds and ETFs left out)."""
    t0 = time.monotonic()
    today = today or date.today()
    expected = _expected_latest(today)
    conn = get_conn()
    try:
        pf = (get_meta(conn, "momentum_screeners", {}).get("portfolioAllocation") or {}).get("rows") or []
        cache = get_meta(conn, CACHE_KEY, None) or {}
        with conn.cursor() as cur:
            cur.execute("SELECT ticker, data->>'base_url' FROM stocks")
            urls = dict(cur.fetchall())
    finally:
        conn.close()
    held = [r["symbol"] for r in pf if not r.get("is_fund")]
    stale_before = (today - timedelta(days=FRESH_DAYS)).isoformat()
    due = sorted((s for s in held if s not in cache or cache[s]["at"] <= stale_before), key=lambda s: cache.get(s, {}).get("at", ""))
    session, fetched, errors, limited = requests.Session(), 0, 0, False
    for symbol in due:
        if time.monotonic() - t0 > budget_s or errors >= 5:
            break
        try:
            data = fetch_company(symbol, urls.get(symbol), session, expected)
            cache[symbol] = {"at": today.isoformat(), "data": data}
            fetched += 1
        except RateLimited:
            limited = True
            break
        except Exception:
            errors += 1
        time.sleep(1.0)
    cache = {k: v for k, v in cache.items() if k in held}
    conn = get_conn()
    try:
        set_meta(conn, CACHE_KEY, cache)
    finally:
        conn.close()
    rows = [{"symbol": s, "checked": cache[s]["at"], **cache[s]["data"]} for s in held if s in cache and cache[s]["data"]]
    extra = {"held": len(held), "waiting": sum(1 for s in held if s not in cache or cache[s]["at"] <= stale_before),
             "no_data": [s for s in held if s in cache and not cache[s]["data"]],
             "read_now": fetched, "errors": errors, "rate_limited": limited}
    return rows, extra
