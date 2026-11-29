"""Allocation -> Fundamentals tab (2026-11-29, "add one more tab for fundamentals of stocks held with sales growth, margins, eps growth for
last 4 qtrs"). For each company held: sales growth, operating and net margin and EPS growth from Screener's Quarterly Results table.

Consolidated figures are used, EXCEPT where that table is behind or has gaps and the standalone one is more complete (seen the same day:
SIMPLEXCAS consolidated stops at Sep 2021, MTARTECH was a quarter behind, DIVGIITTS had two quarters missing). Such a company is marked.

MANUAL ONLY (no scheduled job): the tab's Run now button. A reading under 2 days old is kept, so a second click only does what is left.
Underscore-prefixed: a helper module, not an API route.
"""
import re
import time
from datetime import date, datetime, timedelta
from urllib.parse import quote

import requests
from bs4 import BeautifulSoup

from _db import get_conn, get_meta, set_meta
from _screener_fetch import find_row, parse_balance_sheet_section, parse_quarterly_section, parse_top_ratios

CACHE_KEY = "pf_fund_cache"
# result dates and the P/E on them never change once known, so they are kept apart and only new quarters are asked for
RESULTS_KEY = "pf_result_cache"
PE_CHECK = 10  # per cent: how far this method's P/E for today may sit from Screener's before the company is marked
FRESH_DAYS = 2
KEEP_QUARTERS = 7  # six are shown ("increase all durations to 6 Qtrs"); the one before them colours the first ROE / ROCE
UA = {"User-Agent": "Mozilla/5.0"}
_MONTHS = {m: i for i, m in enumerate("Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split())}


class RateLimited(Exception):
    pass


def result_dates(symbol, session):
    """{quarter label: "YYYY-MM-DD HH:MM"} - when each quarter's results were FIRST published, from NSE's integrated filing feed (it starts at
    Dec 2024). Raises on a refusal or network error; {} for a company that does not file with NSE."""
    r = session.get("https://www.nseindia.com/api/integrated-filing-results", params={"symbol": symbol, "type": "Integrated Filing- Financials"},
                    headers={"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", "Accept": "application/json",
                             "Referer": "https://www.nseindia.com/companies-listing/corporate-integrated-filing"}, timeout=15)
    if r.status_code != 200:
        raise requests.HTTPError(f"NSE {r.status_code}")
    out = {}
    for row in r.json().get("data") or []:
        try:
            end = datetime.strptime(row["qe_Date"], "%d-%b-%Y")
            when = datetime.strptime(row["broadcast_Date"], "%d-%b-%Y %H:%M:%S")
        except (KeyError, TypeError, ValueError):
            continue
        label = f"{end:%b} {end.year}"
        text = f"{when:%Y-%m-%d %H:%M}"
        if label not in out or text < out[label]:  # standalone / consolidated / revisions: the earliest is when the market learnt it
            out[label] = text
    return out


def price_history(company_id, session, days=400):
    """[(date, close)] from the company's Screener price chart (adjusted for splits and bonuses): daily for about 13 months at days=400,
    weekly when asked for longer."""
    r = session.get(f"https://www.screener.in/api/company/{company_id}/chart/?q=Price&days={days}", headers=UA, timeout=15)
    if r.status_code == 429:
        raise RateLimited()
    if r.status_code != 200:
        return []
    try:
        return [(d, float(v)) for d, v in r.json()["datasets"][0]["values"]]
    except (KeyError, IndexError, TypeError, ValueError):
        return []


def close_after(prices, when):
    """(date, price) of the first close after the results were out: the same day if published before the 15:30 close, else the next session."""
    day, clock = when.split()
    for d, v in prices:
        if d > day or (d == day and clock < "15:30"):
            # a gap of more than ten days means the chart does not reach back to the results
            return (d, v) if (date.fromisoformat(d) - date.fromisoformat(day)).days <= 10 else None
    return None


def nse_closes(symbol, since):
    """[(date, raw close)] from the app's own NSE daily-file store, oldest first; [] when it has none."""
    from _bhav import load_frame

    conn = get_conn()
    try:
        df = load_frame(conn, since, symbols={symbol})
    finally:
        conn.close()
    return [(d.date().isoformat(), float(c)) for d, c in zip(df["date"], df["c"]) if c == c] if len(df) else []


def older_close(weekly, raw, when):
    """For results older than the daily chart: that day's raw NSE close, put on the chart's split-adjusted basis using the first weekly chart
    point from then on. Without NSE prices, the first weekly point after the results (up to 10 days on) is used and marked rough."""
    hit = close_after(raw, when)
    if hit:
        by_day = dict(raw)
        anchor = next(((d, v) for d, v in weekly if d >= hit[0] and by_day.get(d)), None)
        if anchor:
            factor = anchor[1] / by_day[anchor[0]]
            return hit[0], round(hit[1] * (1 if abs(factor - 1) < 0.02 else factor), 2), False
    hit = close_after(weekly, when)
    return (hit[0], hit[1], True) if hit else None


def trailing_eps(by_num, n):
    """(sum of the four quarters' EPS to quarter n, did the share count move within them) - None when a quarter is missing."""
    quarters = [by_num.get(n - 3 * j) for j in range(4)]
    if any(q is None or q["eps"] is None for q in quarters):
        return None, False
    # net profit / EPS is the share count: if it differs across the four quarters, adding their EPS up is only rough
    shares = [q["np"] / q["eps"] for q in quarters if q["np"] and abs(q["eps"]) >= 0.5 and q["np"] / q["eps"] > 0]
    return sum(q["eps"] for q in quarters), bool(len(shares) > 1 and max(shares) / min(shares) > 1.25)


def pe_on_results(symbol, company_id, by_num, labels, known, session):
    """Fill known[label] = {at, pe, on, price, eps, rough} for the quarters shown. pe is None when the 12 months made a loss."""
    missing = [q for q in labels if q not in known]
    if not missing or not company_id:
        return known, None
    try:
        dates = result_dates(symbol, session)
    except (requests.RequestException, ValueError) as e:
        return known, f"NSE: {e}"
    wanted = [q for q in missing if q in dates]
    if wanted:
        prices, weekly, raw = price_history(company_id, session), None, None
        for label in wanted:
            hit = close_after(prices, dates[label])
            eps, rough = trailing_eps(by_num, _qnum(label))
            if not hit and eps is not None:
                if weekly is None:
                    weekly = price_history(company_id, session, days=700)
                    raw = nse_closes(symbol, (date.fromisoformat(dates[min(wanted, key=_qnum)][:10]) - timedelta(days=5)).isoformat())
                old = older_close(weekly, raw, dates[label])
                if old:
                    hit, rough = old[:2], rough or old[2]
            if hit and eps is not None:
                known[label] = {"at": dates[label], "pe": round(hit[1] / eps, 1) if eps > 0 else None, "on": hit[0], "price": hit[1],
                                "eps": round(eps, 2), "rough": rough}
    return known, None


def _section(html, section_id):
    """Just one <section> of the page, parsed: far less work than the whole page."""
    start = html.find(f'id="{section_id}"')
    if start < 0:
        return None
    start = html.rfind("<section", 0, start)
    return BeautifulSoup(html[start:html.find("</section>", start) + 10], "html.parser")


def read_balance(html):
    """(equity, capital employed) as {quarter number: ₹ Cr} for each balance sheet date Screener shows (March year ends and the latest half-year).
    Equity = capital + reserves; capital employed = equity + borrowings."""
    soup = _section(html, "balance-sheet")
    years, rows = parse_balance_sheet_section(soup) if soup else (None, None)
    if not years:
        return {}, {}
    capital, reserves, debt = find_row(rows, "equity", "capital"), find_row(rows, "reserves"), find_row(rows, "borrowing")
    out, employed = {}, {}
    for i, raw in enumerate(years):
        m = re.search(r"(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{4})", raw)
        if m and capital and reserves and i < len(capital) and capital[i] is not None and reserves[i] is not None:
            n = _qnum(f"{m.group(1)} {m.group(2)}")
            out[n] = capital[i] + reserves[i]
            if debt and i < len(debt) and debt[i] is not None:
                employed[n] = out[n] + debt[i]
    return out, employed


def equity_at(equity, n):
    """The published figure for that date, else a straight line between the published dates either side (the latest one after the last; None before the first)."""
    if n in equity:
        return equity[n]
    before = max((k for k in equity if k < n), default=None)
    after = min((k for k in equity if k > n), default=None)
    if before is None:
        return None
    if after is None:
        return equity[before]
    return equity[before] + (equity[after] - equity[before]) * (n - before) / (after - before)


def trailing_roe(by_num, equity, n, lender):
    """Return on equity for the 12 months to quarter n, CALCULATED HERE (Screener publishes no quarterly ROE): four quarters' net profit over
    the average of equity at the start and end of the year. Checked on 79 holdings for the year to Mar 2026 against Screener's own ROE:
    median gap 0.4 points, 60 within 1 point (year-end equity was worse: 1.4 and 28)."""
    quarters = [by_num.get(n - 3 * j) for j in range(4)]
    end, start = equity_at(equity, n), equity_at(equity, n - 12)
    out = {"roe": None, "equity_moved": False, "oi_ttm": None}
    if any(q is None or q["np"] is None for q in quarters) or end is None or end <= 0 or (start is not None and start <= 0):
        return out
    base = (start + end) / 2 if start is not None else end
    out["roe"] = round(sum(q["np"] for q in quarters) / base * 100, 1)
    # a big jump or fall in equity (capital raised, demerger, write-off) makes a 12-month return unreliable
    out["equity_moved"] = start is not None and not 0.7 <= end / start <= 1.6
    pbt = sum(q["pbt"] or 0 for q in quarters)
    if not lender and pbt > 0:
        out["oi_ttm"] = round(sum(q["oi"] or 0 for q in quarters) / pbt * 100)
    return out


def trailing_roce(by_num, employed, n, lender):
    """Return on capital employed for the 12 months to quarter n, CALCULATED HERE: four quarters' profit before interest and tax over the
    average of equity + borrowings at the start and end of the year. None for banks / NBFCs, where borrowing is the raw material."""
    quarters = [by_num.get(n - 3 * j) for j in range(4)]
    end, start = equity_at(employed, n), equity_at(employed, n - 12)
    if lender or any(q is None or q["pbt"] is None or q["int"] is None for q in quarters) or end is None or end <= 0 or (start is not None and start <= 0):
        return {"roce": None, "capital_moved": False}
    base = (start + end) / 2 if start is not None else end
    return {"roce": round(sum(q["pbt"] + q["int"] for q in quarters) / base * 100, 1), "capital_moved": start is not None and not 0.7 <= end / start <= 1.6}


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
        return {"pe": None, "roe": None, "roce": None, "price": None}
    top = parse_top_ratios(BeautifulSoup("<ul " + html[start:html.find("</ul>", start)] + "</ul>", "html.parser"))
    return {"pe": top["pe_ratio"], "roe": top["roe_pct"], "roce": top["roce_pct"], "price": top["current_price"]}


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
            "eps": find_row(rows, "eps"), "oi": find_row(rows, "other income"), "pbt": find_row(rows, "profit before tax"),
            "int": find_row(rows, "interest")}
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


# price-chart adjustments that are plainly a split or bonus: Screener restates the old EPS for these, so price / EPS still holds
_CLEAN = (1.2, 1.25, 4 / 3, 1.5, 2, 2.5, 3, 4, 5, 10)


def check_prices(rows, nse_close):
    """Screener's price chart is adjusted backwards for corporate actions. Compare each result-day price with the raw NSE close of that day
    (nse_close[(symbol, date)]). A clean split / bonus ratio is fine. A large other ratio is a demerger or the like: the old EPS still holds the
    businesses that left, so NONE of that company's result-day P/Es can be trusted (found 2026-11-29: VEDL showed 6.8 where the price that day
    gives about 19). A small other ratio (a rights issue) is marked rough. Returns the rows with fresh at_result dicts; the cache is not touched."""
    out = []
    for r in rows:
        quarters, void = {}, False
        for label, q in r["q"].items():
            a = q.get("at_result")
            raw = nse_close.get((r["symbol"], a["on"])) if a else None
            if a and raw and a["price"]:
                f = raw / a["price"]
                if abs(f - 1) > 0.03:
                    a = {**a, "nse_price": round(float(raw), 2)}
                    size = max(f, 1 / f)
                    if not any(abs(size / c - 1) <= 0.015 for c in _CLEAN):
                        if size > 1.25:
                            void = True
                        else:
                            a["rough"] = True
            quarters[label] = {**q, "at_result": a}
        if void:
            for q in quarters.values():
                if q["at_result"]:
                    q["at_result"] = {**q["at_result"], "pe": None, "void": True}
        out.append({**r, "q": quarters})
    return out


def fetch_company(symbol, base_url, session, expected, known):
    path = (base_url or f"/company/{quote(symbol)}/").rstrip("/")
    if path.endswith("/consolidated"):
        path = path[: -len("/consolidated")]

    company_id = []

    def get(suffix):
        r = session.get(f"https://www.screener.in{path}/{suffix}", headers=UA, timeout=15)
        if r.status_code == 429:
            raise RateLimited()
        if r.status_code == 200 and not company_id:
            found = re.search(r'data-company-id="(\d+)"', r.text)
            if found:
                company_id.append(found.group(1))
        return (read_table(r.text), read_top(r.text), read_balance(r.text)) if r.status_code == 200 else ({}, read_top(""), ({}, {}))

    (table, top, balance), basis = get("consolidated/"), "consolidated"
    best = _coverage(table, expected)
    if best != (expected, 8):
        time.sleep(0.8)
        alone, alone_top, alone_balance = get("")
        if _coverage(alone, expected) > best:
            # an identical standalone page means the company has no consolidated accounts at all
            # header ratios and balance sheet from the same page as the quarters
            table, basis, top, balance = alone, ("standalone" if table else "standalone only"), alone_top, alone_balance
    if not table:
        return None
    months = {k.split()[0] for k in table}
    quarters = summarise(table)
    lender = all(v["opm"] is None for v in table.values())  # banks / NBFCs have no operating margin on Screener
    if lender:  # their "other income" is ordinary fee income, so it is no one-off warning
        for v in quarters.values():
            v["oi_share"] = None
    by_num = {_qnum(k): v for k, v in table.items()}
    equity, employed = balance
    for label, v in quarters.items():
        v.update(trailing_roe(by_num, equity, _qnum(label), lender))
        v.update(trailing_roce(by_num, employed, _qnum(label), lender))
    # a company with no consolidated accounts gets a consolidated page filled with (S) quarters: say so, and note where only some are
    shown = [table[k]["s"] for k in quarters]
    mixed = False
    if basis == "consolidated":
        if all(shown):
            basis = "standalone only"
        else:
            mixed = any(table[k]["s"] for k in sorted(table, key=_qnum)[-10:])  # the quarters shown and the year-ago ones they are compared with
    # such a page also leaves some header ratios blank; the plain page has them. NOT done for a properly consolidated company: there a
    # blank P/E means a consolidated loss, and a standalone figure would hide it.
    top_price = {"price": top.pop("price", None)}
    from_alone = []
    if any(v is None for v in top.values()) and (basis == "standalone only" or mixed):
        time.sleep(0.8)
        other = get("")[1]
        other.pop("price", None)
        for k, v in top.items():
            if v is None and other[k] is not None:
                top[k] = other[k]
                from_alone.append(k)
    shown_quarters = sorted(quarters, key=_qnum)[-(KEEP_QUARTERS - 1):]
    known, nse_error = pe_on_results(symbol, company_id[0] if company_id else None, by_num, shown_quarters, known, session)
    for label, v in quarters.items():
        v["at_result"] = known.get(label)
    # today's P/E by the same method against Screener's own, as a check on it for this company
    now_eps = trailing_eps(by_num, max(by_num))[0]
    price_now = top_price.get("price")
    pe_gap = round((price_now / now_eps / top["pe"] - 1) * 100) if price_now and now_eps and now_eps > 0 and top["pe"] else None
    march = _qnum(f"Mar {(max(by_num) - 2) // 12}")  # the latest full year, to compare with Screener's own ROE / ROCE
    return {"basis": basis, "roe_year_calc": trailing_roe(by_num, equity, march, lender)["roe"],
            "roce_year_calc": trailing_roce(by_num, employed, march, lender)["roce"], "pe_gap": pe_gap, "nse_error": nse_error, "results": known, **top, "from_standalone": from_alone if basis == "consolidated" else [], "mixed": mixed, "half_yearly": months <= {"Mar", "Sep"}, "lender": lender, "latest": max(table, key=_qnum), "q": quarters}


def build(budget_s=300, today=None):
    """Returns (rows, extra): one row per company held (funds and ETFs left out)."""
    t0 = time.monotonic()
    today = today or date.today()
    expected = _expected_latest(today)
    conn = get_conn()
    try:
        pf = (get_meta(conn, "momentum_screeners", {}).get("portfolioAllocation") or {}).get("rows") or []
        cache = get_meta(conn, CACHE_KEY, None) or {}
        results = get_meta(conn, RESULTS_KEY, None) or {}
        with conn.cursor() as cur:
            cur.execute("SELECT ticker, data->>'base_url' FROM stocks")
            urls = dict(cur.fetchall())
    finally:
        conn.close()
    held = [r["symbol"] for r in pf if not r.get("is_fund")]
    stale_before = (today - timedelta(days=FRESH_DAYS)).isoformat()
    due = sorted((s for s in held if s not in cache or cache[s]["at"] <= stale_before), key=lambda s: cache.get(s, {}).get("at", ""))
    session, fetched, errors, limited, nse_failed = requests.Session(), 0, 0, False, 0
    for symbol in due:
        if time.monotonic() - t0 > budget_s or errors >= 5:
            break
        try:
            data = fetch_company(symbol, urls.get(symbol), session, expected, dict(results.get(symbol) or {}))
            if data:
                results[symbol] = data.pop("results")
                nse_failed += bool(data.pop("nse_error"))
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
        set_meta(conn, RESULTS_KEY, {k: v for k, v in results.items() if k in held})
    finally:
        conn.close()
    rows = [{"symbol": s, "checked": cache[s]["at"], **cache[s]["data"]} for s in held if s in cache and cache[s]["data"]]
    try:
        from _bhav import load_frame

        conn = get_conn()
        try:
            df = load_frame(conn, (today - timedelta(days=600)).isoformat(), symbols={r["symbol"] for r in rows})
        finally:
            conn.close()
        rows = check_prices(rows, {(s, d.date().isoformat()): c for s, d, c in zip(df["symbol"], df["date"], df["c"]) if c == c})
    except Exception as e:  # without the check the tab is still useful, but say it was not done
        price_check_error = str(e)[:120]
    else:
        price_check_error = None
    extra = {"price_check_error": price_check_error, "held": len(held), "waiting": sum(1 for s in held if s not in cache or cache[s]["at"] <= stale_before),
             "no_data": [s for s in held if s in cache and not cache[s]["data"]],
             "read_now": fetched, "errors": errors, "rate_limited": limited, "nse_failed": nse_failed}
    return rows, extra
