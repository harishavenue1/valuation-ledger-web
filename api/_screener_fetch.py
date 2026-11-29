#!/usr/bin/env python3
"""
Self-contained Screener.in fetch logic — no dependency on any other
local skill/script, so this repo runs standalone (local machine,
another machine, or Streamlit Community Cloud via GitHub).

Ported from ~/.claude/skills/ValuationTool/scripts/fetch_valuation_data.py
(2026-08-13/14 build) — same fetch/parse logic, same bug fixes (TTM
column stripping, standalone-fallback for companies with no real
consolidated financials). Kept in sync by hand; if you fix a bug in one,
fix it in the other or retire one in favor of the other.

Quarterly Results support (2026-08-16, "can we also pull in quarterly
results") ported the date-matched YoY logic from
~/.claude/skills/SectorLeaderCompare/scripts/compare_to_leader.py
instead — annual columns are evenly spaced so fetch_one()'s own
yoy_series() (fixed -1 index) is fine for those, but the quarterly table
can have gaps (a company skipping/delaying a quarter), where a fixed
-4 offset silently pairs the wrong periods (confirmed there on Krishna
Defence & Allied Industries, missing a Jun-2025 column entirely).
"""
import re, statistics, time
from datetime import datetime, timedelta
import requests
from bs4 import BeautifulSoup

HEADERS_BASE = {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
    "Referer": "https://www.screener.in/",
}


def parse_number(s):
    if not s:
        return None
    s = str(s).strip().replace(",", "").replace("%", "")
    try:
        return float(s)
    except ValueError:
        return None


def fetch_metric_series(company_id, headers, metric, days):
    """(date, value) pairs for any of Screener's own internal chart-widget
    metrics — not a public/documented endpoint, found by inspecting the
    company page's own chart (data-company-id + a
    /api/company/<id>/chart/?q=<metric>&days=N request). "Price" is the
    only source that has price history for EVERY ticker this app
    supports, including SME/small-caps (verified: yfinance has zero
    coverage for Yash Highvoltage/544310, ruled out for that reason
    2026-08-16) — that trade-off is specific to Price, not this function
    in general. "Price to Earning" (2026-08-22, "PE history s available
    on screener" — confirmed live: same endpoint, q="Price to Earning",
    weekly granularity) backs the CAGR Estimator's PE History chips.

    Screener silently changes granularity based on `days` for the Price
    metric specifically — empirically daily up to ~400-ish, auto-
    downsampled to ~weekly (7-day gaps) once you ask for a long enough
    range. See DAILY_DAYS_FOR_EMA/WEEKLY_DAYS_FOR_EMA below for the
    specific values fetch_price_emas() relies on to get each
    granularity — if Screener ever changes that threshold, the daily
    fetch silently becoming weekly (or vice versa) would skew every EMA
    quietly, so re-verify the gap pattern here if EMA values ever look
    implausible. PE history has always come back weekly regardless of
    `days` in testing, so no equivalent threshold to track there.

    Up to 2 retries with increasing backoff on failure (2026-08-16, "EMA
    distance missing for many companies", then "2 companies still not
    retrieved" after a first pass at just 1 retry wasn't quite enough)
    — this endpoint is hit multiple times per company with zero pacing
    between companies in refresh_all_stocks()'s bulk loop, and confirmed
    live: several companies came back with real quarterly data (parsed
    from the same already-fetched page, no extra request) but null EMAs
    (this separate chart-API call specifically failing) after a
    "Refresh all now", while a standalone re-fetch of the exact same
    tickers moments later succeeded — consistent with transient rate-
    limiting/timeouts under that rapid back-to-back load, not a real
    per-company data problem."""
    # 3 attempts, not 2 (2026-08-16, "2 companies still not retrieved" —
    # still failing occasionally for a couple of tickers with just one
    # retry; upped to two, with increasing backoff, and paired with the
    # inter-chart-call delay added in fetch_price_emas()/fetch_pe_history_stats()).
    backoffs = [1.5, 3.0]
    for attempt in range(3):
        try:
            r = requests.get(f"https://www.screener.in/api/company/{company_id}/chart/",
                              params={"q": metric, "days": days}, headers=headers, timeout=15)
        except requests.RequestException:
            r = None
        if r is not None and r.status_code == 200:
            try:
                raw_values = r.json()["datasets"][0]["values"]
            except (KeyError, IndexError, ValueError, TypeError):
                raw_values = None
            if raw_values:
                out = []
                for d, v in raw_values:
                    p = parse_number(v)
                    if p is not None:
                        out.append((d, p))
                return out
        if attempt < len(backoffs):
            time.sleep(backoffs[attempt])
    return []


def fetch_price_series(company_id, headers, days):
    """Price metric specifically — see fetch_metric_series()'s docstring."""
    return fetch_metric_series(company_id, headers, "Price", days)


def ema(values, period):
    """Standard EMA (seeded with the SMA of the first `period` values,
    then iterated forward), computed over whatever history is actually
    available even when that's less than `period` points — common for
    recently-listed stocks. Converges less precisely with thin history,
    but a rougher estimate beats refusing to show anything. Returns the
    EMA as of the LAST point in `values` (i.e. "today"), or None if
    `values` is empty."""
    if not values:
        return None
    n = min(period, len(values))
    e = sum(values[:n]) / n
    alpha = 2 / (period + 1)
    for v in values[n:]:
        e = v * alpha + e * (1 - alpha)
    return e


DAILY_DAYS_FOR_EMA = 400    # confirmed daily granularity (~271 trading-day points)
WEEKLY_DAYS_FOR_EMA = 3000  # confirmed weekly granularity (auto-downsampled by Screener)


def fetch_price_emas(company_id, headers):
    """20-day / 50-day EMA from daily closes, 33-week EMA from weekly
    closes — see fetch_price_series()'s docstring for the Close-only /
    SME-coverage trade-off this relies on.

    Small delay between the two chart-API calls (2026-08-16, "2
    companies still not retrieved") — these were still coming back None
    for a couple of companies even with fetch_price_series()'s own
    retry and refresh_all_stocks()'s inter-ticker pacing, confirmed live
    (standalone single-company calls for the exact same tickers
    succeeded instantly right after). The two chart requests for one
    company fired back-to-back with zero gap between THEM specifically
    (only between different companies, before this) was the remaining
    gap in the pacing — this closes it."""
    daily_closes = [p for _, p in fetch_price_series(company_id, headers, DAILY_DAYS_FOR_EMA)]
    time.sleep(0.5)
    weekly_closes = [p for _, p in fetch_price_series(company_id, headers, WEEKLY_DAYS_FOR_EMA)]
    return {
        "ema20d": ema(daily_closes, 20),
        "ema50d": ema(daily_closes, 50),
        "ema33w": ema(weekly_closes, 33),
        # 2026-09-18 ("what is trend timeframe used on summary, make it
        # 1Y weekly") — the Summary page's trend sparkline previously
        # plotted 4 different EMA values as if they were a price line
        # (a rough approximation, not an actual trend); weekly_closes
        # above already carries far more than a year of real weekly
        # closes (WEEKLY_DAYS_FOR_EMA=3000), just trimmed to the last
        # value for the EMA — last 52 points (chronological, oldest
        # first, matching ema()'s own "last = today" convention) is the
        # real trailing 1-year weekly price series.
        "price_history_52w": weekly_closes[-52:],
    }


PE_HISTORY_FETCH_DAYS = 1095   # 3Y — comfortably covers "last FY" too, not just the 2Y stat window
PE_HISTORY_STAT_DAYS = 1095    # 3Y (2026-11-15, user: "instead of 2Y lets use 3Y") — matches the "PE History · 3Y" chip row


def _ttm_eps_at(target_date, q_dates, q_eps):
    """Sum of the 4 most recent quarters' EPS with period-end <=
    target_date, or None if fewer than 4 prior quarters exist yet or
    any of those 4 is itself None (already-blanked outlier, or just
    missing) — a partial-quarter TTM would understate/misrepresent the
    trailing year, so this only ever returns a real 4-quarter sum or
    nothing. q_dates/q_eps are the FULL (untrimmed to 8) chronologically
    ascending quarterly arrays fetch_one() parses."""
    idxs = [i for i, d in enumerate(q_dates) if d is not None and d <= target_date]
    if len(idxs) < 4:
        return None
    vals = [q_eps[i] for i in idxs[-4:]]
    if any(v is None for v in vals):
        return None
    return sum(vals)


def fetch_pe_history_stats(company_id, headers, last_fy_year, q_eps, q_dates):
    """Min/Median/Avg/Max PE over the trailing 2Y, plus the PE as of the
    last actual reported fiscal year-end (31 Mar `last_fy_year`) —
    backs the CAGR Estimator card's "PE History" quick-apply chips
    (2026-08-22, "PE history s available on screener").

    Computed as weekly price ÷ trailing-4-quarter EPS sum (a real TTM
    PE), NOT read off Screener's own internal "Price to Earning" chart
    metric — that metric turned out to be a materially different (and
    less reliable) calculation from what Screener's own site displays
    as "PE Ratio" (2026-08-22: user supplied a screenshot of Screener's
    own PE Ratio chart for GNG Electronics staying in a ~30-55x range
    with Median PE=38.0, while the internal chart-API metric gave
    77-192x for the same period — that metric reacts to each quarter's
    raw EPS directly, including the same pre-IPO tiny-share-count
    glitch the annual/quarterly EPS fields needed fixing for, whereas
    Screener's own chart evidently smooths against a proper TTM figure
    instead). Uses the Price metric (same one price_series/EMAs already
    trust) combined with q_eps/q_dates, which by the time this is called
    already has _blank_eps_outliers() applied — so a glitchy quarter
    simply makes any TTM window that includes it undefined (None) rather
    than poisoning the PE with a bad EPS.

    Fetches a 3Y price window so the last-FY point is very likely
    present even though the stat window itself is only 2Y. Returns None
    (not a dict of Nones) if there's not enough clean data to compute
    even one TTM PE point — best-effort add-on, same degrade-gracefully
    posture as EMAs, never fails the whole fetch."""
    try:
        price_series = fetch_metric_series(company_id, headers, "Price", PE_HISTORY_FETCH_DAYS)
    except Exception:
        price_series = []
    if not price_series:
        return None

    series = []
    for d, price in price_series:
        dt = _parse_chart_date(d)
        if dt is None or not price or price <= 0:
            continue
        ttm = _ttm_eps_at(dt, q_dates, q_eps)
        if ttm is None or ttm <= 0:
            continue
        series.append((d, price / ttm))
    if not series:
        return None
    series = _drop_pe_outliers(series)  # cheap extra insurance, not the primary fix anymore
    if not series:
        return None

    cutoff = datetime.now() - timedelta(days=PE_HISTORY_STAT_DAYS)
    recent = [(d, v) for d, v in series if _parse_chart_date(d) is not None and _parse_chart_date(d) >= cutoff]
    if not recent:
        recent = series[-1:]  # thin history — at least surface something rather than nothing
    recent_vals = [v for _, v in recent]

    fy_end = datetime(last_fy_year, 3, 31)
    at_last_fy = None
    best_diff = None
    for d, v in series:
        dt = _parse_chart_date(d)
        if dt is None:
            continue
        diff = abs((dt - fy_end).days)
        if best_diff is None or diff < best_diff:
            best_diff, at_last_fy = diff, v

    return {
        "min": round(min(recent_vals), 1),
        "median": round(statistics.median(recent_vals), 1),
        "avg": round(sum(recent_vals) / len(recent_vals), 1),
        "max": round(max(recent_vals), 1),
        "at_last_fy": round(at_last_fy, 1) if at_last_fy is not None else None,
        "last_fy_year": last_fy_year,
        "window_years": 3,
    }


PE_TRAILING_FETCH_DAYS = 1900  # ~5.2Y — comfortably covers a true 5Y average window


def fetch_pe_trailing_averages(company_id, headers, q_eps, q_dates):
    """Current/1Y-avg/3Y-avg/5Y-avg PE — added 2026-08-30 for the Guide
    page's MultibaggerChecklist mirror (point 8: is the market already
    paying a richer multiple than its own trailing averages, i.e. is
    there re-rating room left). Deliberately a SEPARATE function from
    fetch_pe_history_stats() above rather than widening that one's
    PE_HISTORY_FETCH_DAYS/PE_HISTORY_STAT_DAYS — those back the live
    CAGR Estimator's PE History chips, and changing their fetch window
    would change that feature's own numbers as a side effect of adding
    this one. Same reliable methodology as that function (price ÷
    trailing-4-quarter EPS sum — NOT Screener's own internal "Price to
    Earning" chart metric, which that function's docstring already
    found to be a different, less reliable calculation), just its own
    5Y fetch + true calendar-day-window averaging instead of point
    samples. Returns None (not a dict of Nones) if there's not enough
    clean data for even a "current" PE point."""
    try:
        price_series = fetch_metric_series(company_id, headers, "Price", PE_TRAILING_FETCH_DAYS)
    except Exception:
        price_series = []
    if not price_series:
        return None

    series = []
    for d, price in price_series:
        dt = _parse_chart_date(d)
        if dt is None or not price or price <= 0:
            continue
        ttm = _ttm_eps_at(dt, q_dates, q_eps)
        if ttm is None or ttm <= 0:
            continue
        series.append((dt, price / ttm))
    if not series:
        return None
    series.sort()
    latest_dt, current = series[-1]

    def avg_window(days_back):
        cutoff = latest_dt - timedelta(days=days_back)
        vals = [v for dt, v in series if dt >= cutoff]
        return round(sum(vals) / len(vals), 1) if vals else None

    return {"current": round(current, 1), "avg_1y": avg_window(365),
            "avg_3y": avg_window(1095), "avg_5y": avg_window(1825)}


def _parse_chart_date(s):
    try:
        return datetime.strptime(s, "%Y-%m-%d")
    except (ValueError, TypeError):
        return None


def _blank_eps_outliers(vals, band=8):
    """Same magnitude-outlier idea as _drop_pe_outliers(), applied to a
    plain fixed-length quarterly EPS list instead of a (date, value)
    chart series — blanks (sets to None) any value outside
    [median/band, median*band] of the OTHER quarters' median, keeping
    the list's length/alignment with the `quarters` labels intact
    (unlike the PE series, this can't just drop points). A wider 8x
    band than PE's 5x — a genuinely seasonal or one-off-charge business
    can legitimately swing EPS quarter to quarter more than PE swings
    year to year, so this is deliberately more permissive; the pre-IPO
    tiny-share-count artifact this targets is typically off by 1000x+,
    nowhere near the boundary either band would flag correctly."""
    present = [v for v in vals if v is not None and v != 0]
    if len(present) < 3:
        return vals
    med = statistics.median(abs(v) for v in present)
    if med <= 0:
        return vals
    lo, hi = med / band, med * band
    return [v if (v is None or lo <= abs(v) <= hi) else None for v in vals]


def _drop_pe_outliers(series, band=5):
    """Drop points whose PE sits outside [median/band, median*band] of
    the series' OWN overall median — a magnitude-outlier filter, not an
    exact-repeat one. First attempt here was exact-consecutive-run
    detection, but GNG Electronics' actual glitch period (2026-08-22,
    "PE details wrong for GNG") alternates 0.5/0.6 rather than holding
    one constant value, so runs of identical values were individually
    short enough to survive that filter while the whole ~2.5-month
    block was still garbage (real value ~80-190 range collapsing to
    0.5-0.6 and back is not a real market move without an actual
    corporate action, which would show as a real, moderate step, not a
    two-orders-of-magnitude round trip). A 5x band is generous — real
    PE re-rating that large within the 2Y window is rare but the goal
    here is only to catch Screener data artifacts, not to second-guess
    genuine volatility."""
    if len(series) < 5:
        return series
    vals = sorted(v for _, v in series if v > 0)
    if not vals:
        return series
    med = statistics.median(vals)
    if med <= 0:
        return series
    lo, hi = med / band, med * band
    return [(d, v) for d, v in series if lo <= v <= hi]


def resolve_url(ticker, headers):
    r = requests.get("https://www.screener.in/api/company/search/",
                      params={"q": ticker}, headers=headers, timeout=15)
    if r.status_code != 200:
        return None
    results = r.json()
    if not results:
        return None
    tkr_low = ticker.lower()
    exact = next((x for x in results
                  if x["url"].strip("/").split("/")[1].lower() == tkr_low), None)
    chosen = exact or results[0]
    base = chosen["url"].rstrip("/")
    if base.endswith("/consolidated"):
        base = base[: -len("/consolidated")]
    return base, chosen["name"], chosen["id"]


def fetch_page(base_url, headers):
    r = requests.get(f"https://www.screener.in{base_url}/consolidated/", headers=headers, timeout=15)
    if r.status_code == 200:
        return r.text, True
    r = requests.get(f"https://www.screener.in{base_url}/", headers=headers, timeout=15)
    if r.status_code == 200:
        return r.text, False
    return None, None


def parse_top_ratios(soup):
    out = {"current_price": None, "pe_ratio": None, "market_cap_cr": None, "week52_high": None,
           "roce_pct": None, "roe_pct": None, "face_value": None, "dividend_yield_pct": None}
    top_ratios = soup.find("ul", id="top-ratios")
    if not top_ratios:
        return out
    for li in top_ratios.find_all("li"):
        label = li.get_text(" ", strip=True)
        nums = [parse_number(s.get_text(strip=True)) for s in li.find_all("span", class_="number")]
        nums = [n for n in nums if n is not None]
        if "Current Price" in label and nums:
            out["current_price"] = nums[0]
        elif "Stock P/E" in label and nums:
            out["pe_ratio"] = nums[0]
        elif "Market Cap" in label and nums:
            out["market_cap_cr"] = nums[0]
        elif "High" in label and "Low" in label and nums:
            out["week52_high"] = nums[0]
        # ROCE/ROE — added 2026-08-30 for the Guide page's multibagger
        # checklist (Sector Leader Compare skill's fundamental quality
        # bar). Same <ul id="top-ratios"> list every other field here
        # already reads, just two more of its <li> entries — no extra
        # request. Checked "ROCE" before "ROE" is a non-issue either
        # way: "ROE" is not a substring of "ROCE" (ROCE = R-O-C-E), so
        # the two labels never collide.
        elif label.strip().upper().startswith("ROCE") and nums:
            out["roce_pct"] = nums[0]
        elif label.strip().upper().startswith("ROE") and nums:
            out["roe_pct"] = nums[0]
        # Face Value — added 2026-08-30 for the Guide page's dilution
        # timeline (MultibaggerChecklist mirror): share count = Equity
        # Capital / Face Value.
        elif "Face Value" in label and nums:
            out["face_value"] = nums[0]
        elif "Dividend Yield" in label and nums:
            out["dividend_yield_pct"] = nums[0]
    return out


def parse_pl_section(soup):
    section = next((s for s in soup.find_all("section")
                     if s.find("h2") and "Profit" in s.find("h2").get_text(strip=True)), None)
    if not section:
        return None, None
    table = section.find("table")
    if not table:
        return None, None
    years = [th.get_text(strip=True) for th in table.find("thead").find_all("th")][1:]
    rows = {}
    for tr in table.find("tbody").find_all("tr"):
        cells = tr.find_all("td")
        if len(cells) < 2:
            continue
        label = cells[0].get_text(strip=True).rstrip("+").strip()
        vals = [parse_number(td.get_text(strip=True)) for td in cells[1:]]
        rows[label] = vals
    return years, rows


def parse_balance_sheet_section(soup):
    """Screener's "Balance Sheet" section (Equity Capital/Reserves/
    Borrowings/...) — added 2026-08-30 for the Guide page's
    FundamentalTrend/MultibaggerChecklist mirrors: Borrowings growth,
    computed ROE (Net Profit / (Equity Capital + Reserves) — Screener
    doesn't reliably publish a multi-year ROE row for non-financials),
    and the share-count dilution timeline (Equity Capital ÷ Face
    Value). Same shape as parse_pl_section()."""
    section = next((s for s in soup.find_all("section")
                     if s.find("h2") and s.find("h2").get_text(strip=True) == "Balance Sheet"), None)
    if not section:
        return None, None
    table = section.find("table")
    if not table:
        return None, None
    years = [th.get_text(strip=True) for th in table.find("thead").find_all("th")][1:]
    rows = {}
    for tr in table.find("tbody").find_all("tr"):
        cells = tr.find_all("td")
        if len(cells) < 2:
            continue
        label = cells[0].get_text(strip=True).rstrip("+").strip()
        vals = [parse_number(td.get_text(strip=True)) for td in cells[1:]]
        rows[label] = vals
    return years, rows


def parse_cash_flow_section(soup):
    """Screener's "Cash Flow" section — added 2026-08-30 for the Guide
    page's multibagger checklist (cash conversion, the third leg of the
    Sector Leader Compare skill's fundamental bar alongside ROE/ROCE
    above). Screener already computes the exact ratio itself as a
    "CFO/OP" row (Cash from Operating Activity ÷ Operating Profit, e.g.
    "92%") — read straight off that row via find_row() rather than
    re-deriving it from Cash from Operating Activity + operating_profit
    (which would need the two tables' year columns matched up; this
    row is already aligned since it's computed by Screener itself in
    the same table). Same shape/parsing as parse_pl_section(), just a
    different section header."""
    section = next((s for s in soup.find_all("section")
                     if s.find("h2") and "Cash Flow" in s.find("h2").get_text(strip=True)), None)
    if not section:
        return None, None
    table = section.find("table")
    if not table:
        return None, None
    years = [th.get_text(strip=True) for th in table.find("thead").find_all("th")][1:]
    rows = {}
    for tr in table.find("tbody").find_all("tr"):
        cells = tr.find_all("td")
        if len(cells) < 2:
            continue
        label = cells[0].get_text(strip=True).rstrip("+").strip()
        vals = [parse_number(td.get_text(strip=True)) for td in cells[1:]]
        rows[label] = vals
    return years, rows


def parse_ratios_section(soup):
    """Screener's "Ratios" section (Debtor Days/Inventory Days/Days
    Payable/Cash Conversion Cycle/Working Capital Days/...) — added
    2026-08-30 for the Guide page's Ratios panel. Only populated with
    these working-capital-cycle rows for non-financial companies
    (verified live: TCS has the full set, IFCI — an NBFC, no
    inventory/debtor cycle to speak of — only has "ROE %" in this
    section) so a financial company's working_capital_days is
    expected to come back None, not a bug. Same shape as
    parse_pl_section()."""
    section = next((s for s in soup.find_all("section")
                     if s.find("h2") and "Ratio" in s.find("h2").get_text(strip=True)), None)
    if not section:
        return None, None
    table = section.find("table")
    if not table:
        return None, None
    years = [th.get_text(strip=True) for th in table.find("thead").find_all("th")][1:]
    rows = {}
    for tr in table.find("tbody").find_all("tr"):
        cells = tr.find_all("td")
        if len(cells) < 2:
            continue
        label = cells[0].get_text(strip=True).rstrip("+").strip()
        vals = [parse_number(td.get_text(strip=True)) for td in cells[1:]]
        rows[label] = vals
    return years, rows


def find_row(rows, *keywords):
    for label, vals in rows.items():
        low = label.lower()
        if all(k in low for k in keywords):
            return vals
    return None


def yoy_series(vals):
    out = [None]
    for i in range(1, len(vals)):
        cur, prev = vals[i], vals[i - 1]
        if cur is None or prev is None or prev == 0:
            out.append(None)
            continue
        out.append(round((cur - prev) / abs(prev) * 100, 1))
    return out


def parse_period_label(label):
    label = label.strip()
    for fmt in ("%b %Y", "%B %Y"):
        try:
            return datetime.strptime(label, fmt)
        except ValueError:
            continue
    return None


def months_between(later, earlier):
    return (later.year - earlier.year) * 12 + (later.month - earlier.month)


def find_year_ago_index(period_dates, idx, tolerance=1):
    """Index of the column ~12 months before period_dates[idx], matched by
    actual calendar date rather than a fixed -4 position offset — see this
    module's docstring for why (Screener's quarterly table can have gaps,
    e.g. a skipped/delayed quarter)."""
    target = period_dates[idx]
    if target is None:
        return None
    best_idx, best_diff = None, None
    for i, d in enumerate(period_dates):
        if d is None or i == idx:
            continue
        diff = abs(months_between(target, d) - 12)
        if diff <= tolerance and (best_diff is None or diff < best_diff):
            best_idx, best_diff = i, diff
    return best_idx


def yoy_series_by_date(vals, period_dates):
    """Per-column YoY % growth matched by calendar date (find_year_ago_index),
    not a fixed -4 index offset. None wherever there's no value or no
    matching prior-year column (a gap, or simply not enough history yet
    for that position)."""
    out = []
    for i, cur in enumerate(vals):
        prev_idx = find_year_ago_index(period_dates, i)
        prev = vals[prev_idx] if prev_idx is not None else None
        if cur is None or prev is None or prev == 0:
            out.append(None)
        else:
            out.append(round((cur - prev) / abs(prev) * 100, 1))
    return out


def parse_quarterly_section(soup):
    """Screener's "Quarterly Results" section (or "Half-Yearly Results"
    for some SME-listed companies that report semi-annually — kept
    generic here since callers only care about the row data/dates, not
    the reporting cadence itself). Same table shape as parse_pl_section()'s
    annual Profit & Loss, just period-labeled columns, plus the parsed
    calendar dates per column for yoy_series_by_date() to match on.
    Returns (labels, rows, period_dates) or (None, None, None)."""
    section = next((s for s in soup.find_all("section")
                     if s.find("h2") and ("Quarterly" in s.find("h2").get_text(strip=True)
                                           or "Half" in s.find("h2").get_text(strip=True))), None)
    if not section:
        return None, None, None
    table = section.find("table")
    if not table:
        return None, None, None
    labels = [th.get_text(strip=True) for th in table.find("thead").find_all("th")][1:]
    period_dates = [parse_period_label(lbl) for lbl in labels]
    rows = {}
    for tr in table.find("tbody").find_all("tr"):
        cells = tr.find_all("td")
        if len(cells) < 2:
            continue
        label = cells[0].get_text(strip=True).rstrip("+").strip()
        vals = [parse_number(td.get_text(strip=True)) for td in cells[1:]]
        rows[label] = vals
    return labels, rows, period_dates


def fetch_one(ticker, session_id=None):
    """Returns (data_dict, None) on success or (None, error_message) on
    failure. data_dict["ticker"] is the *resolved canonical* symbol,
    which can differ from the `ticker` argument if you passed free text
    (e.g. "Yash Highvoltage Ltd" resolves to BSE code "544310") —
    always use data["ticker"] as your storage key, not the input.

    session_id is optional (verified 2026-08-15): Screener's search API,
    top-ratios, and full multi-year P&L table all return complete data
    to a fully anonymous request — confirmed against both a large-cap
    (Titan, 12yr consolidated) and a micro-cap SME (Yash Highvoltage). No
    known feature this app uses is gated behind login. Kept as an
    optional param (unused when None/falsy) rather than removed
    outright, in case a future Screener change or an as-yet-untested
    company/data type turns out to need it.

    Consolidated is now kept as-is whenever it exists at all, however few
    years (2026-08-16 request: "use consolidated results always") —
    standalone is only substituted when consolidated is completely absent
    (see the not-pl_years check below). Yash Highvoltage is the concrete
    example of the trade-off this accepts: it only has 2 years of
    consolidated P&L (Mar 2025-2026) vs. 7 years standalone, so its
    consolidated CAGR/trend work is now thinner than it used to be —
    correct per this request, but worth knowing if a specific company's
    numbers look sparse."""
    headers = {**HEADERS_BASE}
    if session_id:
        headers["Cookie"] = f"sessionid={session_id}"
    resolved = resolve_url(ticker, headers)
    if not resolved:
        return None, f"could not resolve '{ticker}' via Screener's search API"
    base_url, company_name, company_id = resolved

    html, consolidated = fetch_page(base_url, headers)
    if html is None:
        return None, f"HTTP fetch failed for {base_url} (session cookie may be expired — check Settings)"
    soup = BeautifulSoup(html, "html.parser")

    top = parse_top_ratios(soup)
    pl_years, pl_rows = parse_pl_section(soup)
    if consolidated and not pl_years:
        # /consolidated/ returning HTTP 200 doesn't guarantee it actually
        # HAS consolidated financials — some companies only ever publish
        # standalone figures, and Screener still serves the /consolidated/
        # URL with a structurally empty P&L table (blank header, no year
        # columns) rather than a 404. This is the ONLY case that falls
        # back to standalone now (2026-08-16 request: "use consolidated
        # results always" — this used to also swap in standalone whenever
        # it simply had MORE years than a short-but-real consolidated
        # history; that preference is gone, consolidated is kept as-is
        # whenever it exists at all, however few years). Without this one
        # remaining fallback, a company with zero consolidated data would
        # fail to fetch entirely instead of degrading to standalone.
        r = requests.get(f"https://www.screener.in{base_url}/", headers=headers, timeout=15)
        if r.status_code == 200:
            standalone_soup = BeautifulSoup(r.text, "html.parser")
            standalone_years, standalone_rows = parse_pl_section(standalone_soup)
            if standalone_years:
                html, consolidated, soup = r.text, False, standalone_soup
                top = parse_top_ratios(soup)
                pl_years, pl_rows = standalone_years, standalone_rows
    if not pl_years:
        return None, "Profit & Loss section not found on this page (tried both consolidated and standalone)"

    revenue = find_row(pl_rows, "sales") or find_row(pl_rows, "revenue")
    expenses = find_row(pl_rows, "expenses")
    op_profit = find_row(pl_rows, "operating profit")
    opm = find_row(pl_rows, "opm")
    other_income = find_row(pl_rows, "other income")
    interest = find_row(pl_rows, "interest")
    depreciation = find_row(pl_rows, "depreciation")
    pbt = find_row(pl_rows, "profit before tax")
    tax_pct = find_row(pl_rows, "tax %")
    net_profit = find_row(pl_rows, "net profit")
    eps = find_row(pl_rows, "eps")

    if not (revenue and net_profit and eps):
        return None, "Sales/Net Profit/EPS rows not all found — Screener layout may differ for this ticker"

    n = len(pl_years)

    def pad(vals):
        if vals is None:
            return [None] * n
        return (vals + [None] * n)[:n]

    revenue, expenses, op_profit, opm = pad(revenue), pad(expenses), pad(op_profit), pad(opm)
    other_income, interest, depreciation = pad(other_income), pad(interest), pad(depreciation)
    pbt, tax_pct, net_profit, eps = pad(pbt), pad(tax_pct), pad(net_profit), pad(eps)

    shares_cr = []
    for npv, e in zip(net_profit, eps):
        if npv is None or e in (None, 0):
            shares_cr.append(None)
        else:
            shares_cr.append(round(npv / e, 3))

    # A recently-listed company's pre-IPO years often carry a tiny
    # nominal share count in Screener's own historical table (a handful
    # of founder shares before the actual public float/bonus-issue/split
    # that came with listing) — not a real, comparable share base, so
    # dividing PAT by it produces an EPS in the thousands that looks like
    # a data error even though it's technically "real" per that stale
    # count (2026-08-22, "keep left columns empty if not track record" —
    # confirmed live on GNG Electronics: shares_cr of 0.004 Cr/40,000
    # shares for 3 straight years produced EPS of 5,213/8,440/13,438
    # against a normal ~7-12 range either side). 0.05 Cr (500,000
    # shares) is comfortably below any real listed company's actual
    # float, so treating both fields as untrustworthy below that and
    # blanking them to None (rendered as "—") rather than showing either
    # the inflated EPS or the near-zero share count.
    MIN_PLAUSIBLE_SHARES_CR = 0.05
    for i, s in enumerate(shares_cr):
        if s is None or s < MIN_PLAUSIBLE_SHARES_CR:
            shares_cr[i] = None
            eps[i] = None

    canonical_ticker = base_url.rstrip("/").split("/")[-1]

    # EMAs are a best-effort add-on, not core to what this function has
    # always returned (price/P&L) — a hiccup fetching/parsing them
    # (network blip, Screener's chart API shape changing) degrades to
    # None fields rather than failing the whole company fetch.
    try:
        emas = fetch_price_emas(company_id, headers)
    except Exception:
        emas = {"ema20d": None, "ema50d": None, "ema33w": None, "price_history_52w": []}

    # Quarterly Results — moved ahead of PE History (which now needs its
    # cleaned quarterly EPS+dates) but otherwise unchanged: same best-
    # effort-add-on treatment as EMAs, a missing/unparseable section (or
    # a company that simply doesn't have one) degrades to an empty
    # "quarters" list rather than failing the whole fetch.
    # 2026-08-16 request: "can we also pull in quarterly results".
    quarters, q_data = [], {}
    full_q_eps, full_q_dates = [], []  # untrimmed — PE History's TTM math needs more than the last 8
    try:
        q_labels, q_rows, q_dates = parse_quarterly_section(soup)
        if q_labels and q_rows:
            nq = len(q_labels)

            def qpad(vals):
                if vals is None:
                    return [None] * nq
                return (vals + [None] * nq)[:nq]

            q_revenue = qpad(find_row(q_rows, "sales") or find_row(q_rows, "revenue"))
            q_expenses = qpad(find_row(q_rows, "expenses"))
            q_op_profit = qpad(find_row(q_rows, "operating profit"))
            q_opm = qpad(find_row(q_rows, "opm"))
            q_other_income = qpad(find_row(q_rows, "other income"))
            q_interest = qpad(find_row(q_rows, "interest"))
            q_depreciation = qpad(find_row(q_rows, "depreciation"))
            q_pbt = qpad(find_row(q_rows, "profit before tax"))
            q_tax_pct = qpad(find_row(q_rows, "tax %"))
            q_net_profit = qpad(find_row(q_rows, "net profit"))
            # Blanked to None wherever it's a magnitude outlier vs. the
            # other quarters (2026-08-22, "keep left columns empty if
            # not track record" — same pre-IPO tiny-share-count artifact
            # as the annual EPS fix above, just no q_shares field here to
            # cross-check against directly, so a magnitude filter instead;
            # confirmed live on GNG Electronics: Sep-2024 quarter's EPS
            # of 5,943.30 against ~1.5-4 every other quarter).
            q_eps = _blank_eps_outliers(qpad(find_row(q_rows, "eps")))
            full_q_eps, full_q_dates = q_eps, q_dates
            # YoY (not QoQ) — computed over the FULL fetched history before
            # trimming below, so the earliest kept quarter still gets a
            # real figure instead of losing it to truncation; date-matched
            # (see module docstring), not a fixed -4 offset.
            q_revenue_growth_pct = yoy_series_by_date(q_revenue, q_dates)
            q_pat_growth_pct = yoy_series_by_date(q_net_profit, q_dates)
            # Added 2026-08-30 for the Guide page's Quarterly Growth
            # table ("OpGr" column) — same date-matched YoY as the two
            # above, just on Operating Profit instead of Sales/PAT.
            q_op_growth_pct = yoy_series_by_date(q_op_profit, q_dates)

            # Last N only (2026-08-16 request: "last 8 quarters";
            # widened to 12 on 2026-08-23) — trimmed after growth%
            # above, not before.
            LAST_N_QUARTERS = 12

            def qtrim(vals):
                return vals[-LAST_N_QUARTERS:]

            quarters = qtrim(q_labels)
            q_data = {
                "q_revenue": qtrim(q_revenue), "q_revenue_growth_pct": qtrim(q_revenue_growth_pct),
                "q_expenses": qtrim(q_expenses), "q_operating_profit": qtrim(q_op_profit),
                "q_opm_pct": qtrim(q_opm), "q_other_income": qtrim(q_other_income),
                "q_interest": qtrim(q_interest), "q_depreciation": qtrim(q_depreciation),
                "q_pbt": qtrim(q_pbt), "q_tax_pct": qtrim(q_tax_pct),
                "q_net_profit": qtrim(q_net_profit), "q_pat_growth_pct": qtrim(q_pat_growth_pct),
                "q_operating_profit_growth_pct": qtrim(q_op_growth_pct),
                "q_eps": qtrim(q_eps),
            }
    except Exception:
        quarters, q_data = [], {}

    # PE History stats (min/median/avg/max over 2Y + the value as of the
    # last actual FY-end) — same best-effort-add-on treatment as EMAs.
    # Computed as price ÷ trailing-4-quarter EPS sum, NOT read off
    # Screener's own internal "Price to Earning" chart metric — that
    # metric turned out to be a genuinely different (and less reliable)
    # calculation from what Screener's own site displays as "PE Ratio"
    # (2026-08-22, user supplied a screenshot of Screener's own PE Ratio
    # chart for GNG Electronics staying in a ~30-55x range with Median
    # PE=38.0, while the internal chart-API metric gave 77-192x for the
    # same period — the metric reacts to each quarter's raw EPS
    # directly, including the same pre-IPO tiny-share-count glitch
    # fixed above for the EPS rows, where Screener's own chart evidently
    # smooths against a proper TTM figure instead). pl_years may still
    # have a trailing "TTM" here (clean_stock() runs AFTER fetch_one()
    # returns, in fetch_company.py) — walk backward for the last real
    # "Mon YYYY" fiscal label rather than trusting [-1].
    pe_history = None
    try:
        fy_label = next((y for y in reversed(pl_years) if re.match(r"^(Mar|Jun|Sep|Dec)\s+\d{4}$", y)), None)
        if fy_label and full_q_eps and any(v is not None for v in full_q_eps):
            last_fy_year = int(fy_label.split(" ")[1])
            pe_history = fetch_pe_history_stats(company_id, headers, last_fy_year, full_q_eps, full_q_dates)
    except Exception:
        pe_history = None

    pe_trailing_averages = None
    try:
        if full_q_eps and any(v is not None for v in full_q_eps):
            pe_trailing_averages = fetch_pe_trailing_averages(company_id, headers, full_q_eps, full_q_dates)
    except Exception:
        pe_trailing_averages = None

    # Cash Flow / Ratios / Balance Sheet — best-effort, same
    # degrade-gracefully treatment as EMAs/PE history above. Parsed
    # once each into FULL multi-year rows (not just the latest value)
    # so the Guide page's FundamentalTrend/MultibaggerChecklist mirrors
    # (added 2026-08-30) can do their own 1Y/3Y/5Y CAGR/point-change
    # math without a second fetch — "latest" convenience fields below
    # are just `[-1]` of these same rows, kept for the existing Ratios
    # panel that only ever wanted the current value.
    cfo = None
    cash_conversion_pct = None
    try:
        cf_years, cf_rows = parse_cash_flow_section(soup)
        if cf_rows:
            cfo = find_row(cf_rows, "cash from operating")
            cfo_op_row = find_row(cf_rows, "cfo/op")
            if cfo_op_row:
                cash_conversion_pct = next((v for v in reversed(cfo_op_row) if v is not None), None)
    except Exception:
        cfo, cash_conversion_pct = None, None

    debtor_days = inventory_days = days_payable = cash_conversion_cycle = None
    working_capital_days_annual = None
    roce_series = None
    working_capital_days = None
    try:
        ratio_years, ratio_rows = parse_ratios_section(soup)
        if ratio_rows:
            debtor_days = find_row(ratio_rows, "debtor days")
            inventory_days = find_row(ratio_rows, "inventory days")
            days_payable = find_row(ratio_rows, "days payable")
            cash_conversion_cycle = find_row(ratio_rows, "cash conversion cycle")
            working_capital_days_annual = find_row(ratio_rows, "working capital days")
            roce_series = find_row(ratio_rows, "roce")
            if working_capital_days_annual:
                working_capital_days = next((v for v in reversed(working_capital_days_annual) if v is not None), None)
    except Exception:
        pass

    bs_years_out = None
    borrowings = equity_capital = reserves = None
    try:
        bs_years_out, bs_rows = parse_balance_sheet_section(soup)
        if bs_rows:
            borrowings = find_row(bs_rows, "borrowings")
            equity_capital = find_row(bs_rows, "equity capital")
            reserves = find_row(bs_rows, "reserves")
    except Exception:
        pass

    # ROE — computed (Net Profit / (Equity Capital + Reserves)), not a
    # row Screener reliably publishes for non-financials. Aligned to
    # Balance Sheet years by trailing position (P&L/Balance Sheet year
    # counts can differ slightly — trim to the shorter of the two).
    roe_series = None
    if equity_capital and reserves and net_profit and len(equity_capital) == len(reserves):
        n = min(len(net_profit), len(equity_capital))
        roe_series = []
        for i in range(-n, 0):
            npv, e, r = net_profit[i], equity_capital[i], reserves[i]
            roe_series.append(round(npv / (e + r) * 100, 1) if (npv is not None and e is not None and r is not None and (e + r) != 0) else None)

    return {
        "ticker": canonical_ticker,
        "name": company_name,
        "base_url": base_url,
        "consolidated": consolidated,
        "current_price": top["current_price"],
        "pe_ratio": top["pe_ratio"],
        "market_cap_cr": top["market_cap_cr"],
        "week52_high": top["week52_high"],
        "roce_pct": top["roce_pct"],
        "roe_pct": top["roe_pct"],
        "face_value": top["face_value"],
        # Fundoo page: yield with the price it was quoted at (today's yield = dividend per share / today's price), and the latest annual payout ratio
        "dividend_yield_pct": top["dividend_yield_pct"],
        "dividend_yield_price": top["current_price"],
        "dividend_payout_pct": next((v for v in reversed(find_row(pl_rows, "dividend payout") or []) if v is not None), None),
        "cash_conversion_pct": cash_conversion_pct,
        "working_capital_days": working_capital_days,
        # Full multi-year annual rows (added 2026-08-30 for the Guide
        # page's FundamentalTrend/MultibaggerChecklist mirrors) — same
        # trailing-position alignment as `years`/`revenue`/etc. above;
        # any of these can legitimately be None/shorter for a company
        # whose Screener page doesn't publish that row at all (e.g. a
        # financial company has no Cash Conversion Cycle).
        "cfo": cfo,
        "debtor_days": debtor_days,
        "inventory_days": inventory_days,
        "days_payable": days_payable,
        "cash_conversion_cycle": cash_conversion_cycle,
        "working_capital_days_annual": working_capital_days_annual,
        "roce_series": roce_series,
        "roe_series": roe_series,
        "pe_trailing_averages": pe_trailing_averages,
        "balance_sheet_years": bs_years_out,
        "borrowings": borrowings,
        "equity_capital": equity_capital,
        "reserves": reserves,
        "ema20d": emas["ema20d"],
        "ema50d": emas["ema50d"],
        "ema33w": emas["ema33w"],
        "price_history_52w": emas.get("price_history_52w", []),
        "pe_history": pe_history,
        "years": pl_years,
        "revenue": revenue,
        "revenue_growth_pct": yoy_series(revenue),
        "expenses": expenses,
        "operating_profit": op_profit,
        "opm_pct": opm,
        "other_income": other_income,
        "interest": interest,
        "depreciation": depreciation,
        "pbt": pbt,
        "tax_pct": tax_pct,
        "net_profit": net_profit,
        "pat_growth_pct": yoy_series(net_profit),
        "eps": eps,
        "shares_cr": shares_cr,
        "quarters": quarters,
        **q_data,
        "fetched_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        # Separate from "fetched_at" (2026-08-16, stale-data flag) —
        # fetch_price_only() below also stamps "fetched_at" on every
        # daily price-only refresh, which would make a company's EMA/
        # quarterly/P&L data look freshly updated when only its price
        # actually was (merge_price_only() overlays "fetched_at" but
        # leaves this key alone since price_data never sets it, so it
        # only ever moves forward on an actual full fetch_one() run —
        # exactly what a staleness check on the heavier data needs).
        "fundamentals_fetched_at": time.strftime("%Y-%m-%d %H:%M:%S"),
    }, None


def fetch_price_only(ticker, session_id=None):
    """Lightweight sibling of fetch_one() — current_price/pe_ratio/
    market_cap_cr/week52_high only, no P&L/quarterly/EMA. 2026-08-16
    request: "2 refresh for fundamental data & prices alone, as prices
    do need daily updates" — fundamentals (annual P&L, Quarterly
    Results) don't change day to day so refreshing them daily is wasted
    load, but EMA specifically is the expensive/fragile part (2 extra
    chart-API requests per company, already the confirmed source of
    transient failures under bulk load — see fetch_price_series()'s
    retry). Skipping it here roughly halves the request count per
    company (resolve + page, vs. resolve + page + 2x chart), so a daily
    all-tickers price refresh is both faster and lower-risk than running
    the full fetch_one() for every ticker every day.

    Same return shape as fetch_one() — (data_dict, None) or
    (None, error) — but data_dict only has ticker/name/current_price/
    pe_ratio/market_cap_cr/week52_high (+ fetched_at). Caller is
    responsible for merging this into an existing stored record rather
    than treating it as a full replacement (it deliberately has none of
    fetch_one()'s other fields)."""
    headers = {**HEADERS_BASE}
    if session_id:
        headers["Cookie"] = f"sessionid={session_id}"
    resolved = resolve_url(ticker, headers)
    if not resolved:
        return None, f"could not resolve '{ticker}' via Screener's search API"
    base_url, company_name, company_id = resolved

    html, consolidated = fetch_page(base_url, headers)
    if html is None:
        return None, f"HTTP fetch failed for {base_url} (session cookie may be expired — check Settings)"
    soup = BeautifulSoup(html, "html.parser")
    top = parse_top_ratios(soup)
    if consolidated and top["current_price"] is None:
        # a company with no consolidated accounts still gets an (empty) /consolidated/ page with HTTP 200: use the standalone one, or the price refresh would blank the record
        r = requests.get(f"https://www.screener.in{base_url}/", headers=headers, timeout=15)
        if r.status_code == 200:
            top = parse_top_ratios(BeautifulSoup(r.text, "html.parser"))
    if top["current_price"] is None:
        return None, f"no price on the Screener page for {base_url}"

    canonical_ticker = base_url.rstrip("/").split("/")[-1]
    return {
        "ticker": canonical_ticker,
        "name": company_name,
        "current_price": top["current_price"],
        "pe_ratio": top["pe_ratio"],
        "market_cap_cr": top["market_cap_cr"],
        "week52_high": top["week52_high"],
        # Fundoo page: keep the yield together with the price it was quoted at, so today's yield = dividend per share / today's price (no drift)
        **({"dividend_yield_pct": top["dividend_yield_pct"], "dividend_yield_price": top["current_price"]} if top["dividend_yield_pct"] is not None and top["current_price"] else {}),
        "fetched_at": time.strftime("%Y-%m-%d %H:%M:%S"),
    }, None
