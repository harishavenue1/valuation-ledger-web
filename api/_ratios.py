"""The Ratios page (2026-11-29, "create a ratios page and include all mentioned here" - StrategicAlpha Weekly Community Connect, 28 Nov 2026,
youtube irvL9YJACyE). Relative-strength ratios (index / Nifty 50, equity / gold, gold / silver) and index P/E and P/B against their medians.

Data: NSE's daily index file (ind_close_all_DDMMYYYY.csv) carries close, P/E and P/B for every index. One trading day per week is stored in meta
`ratio_hist` (10 years; ~520 small files once, then one or two a run), plus the latest day. Gold, silver and USD/INR come from Yahoo daily.
NOTE: NSE switched index P/E to CONSOLIDATED earnings from April 2021, so a 10-year P/E median mixes two methods; both medians are published.
Underscore-prefixed: a helper module, not an API route.
"""
import csv
import io
import time
from datetime import date, timedelta

import numpy as np
import pandas as pd
import requests

from _db import get_conn, get_meta, set_meta

HIST_KEY = "ratio_hist"
YEARS = 10
PE_CHANGE = "2021-04-01"  # NSE index P/E on consolidated earnings from here
# our label -> the names NSE has used for it (compared case-insensitively)
INDEX_NAMES = {
    "Nifty 50": ["Nifty 50"],
    "Nifty 500": ["Nifty 500"],
    "Nifty Midcap 100": ["Nifty Midcap 100", "Nifty Free Float Midcap 100"],
    "Nifty Midcap 150": ["Nifty Midcap 150"],
    "Nifty MidSmallcap 400": ["Nifty MidSmallcap 400"],
    "Nifty Smallcap 250": ["Nifty Smallcap 250"],
    "Nifty Microcap 250": ["Nifty Microcap 250"],
    "Nifty Bank": ["Nifty Bank"],
    "Nifty Realty": ["Nifty Realty"],
}
# 2026-11-29 ("leadership wont be same always, add all sectors majorly tracked, list them in order of leadership"):
# (key, shown name, name in NSE's daily file, TradingView symbol - each checked against TradingView's symbol search)
SECTORS = [
    ("AUTO_N50", "Auto", "Nifty Auto", "CNXAUTO"),
    ("BANK_N50", "Bank", "Nifty Bank", "BANKNIFTY"),
    ("PVTBANK_N50", "Private Bank", "Nifty Private Bank", "NIFTYPVTBANK"),
    ("PSUBANK_N50", "PSU Bank", "Nifty PSU Bank", "CNXPSUBANK"),
    ("FINSERV_N50", "Financial Services", "Nifty Financial Services", "CNXFINANCE"),
    ("CAPMKT_N50", "Capital Markets", "Nifty Capital Markets", "NIFTY_CAPITAL_MKT"),
    ("IT_N50", "IT", "Nifty IT", "CNXIT"),
    ("FMCG_N50", "FMCG", "Nifty FMCG", "CNXFMCG"),
    ("CONSDUR_N50", "Consumer Durables", "Nifty Consumer Durables", "NIFTY_CONSR_DURBL"),
    ("CONSUMP_N50", "Consumption", "Nifty India Consumption", "CNXCONSUMPTION"),
    ("PHARMA_N50", "Pharma", "Nifty Pharma", "CNXPHARMA"),
    ("HEALTH_N50", "Healthcare", "Nifty Healthcare Index", "NIFTY_HEALTHCARE"),
    ("METAL_N50", "Metal", "Nifty Metal", "CNXMETAL"),
    ("COMMOD_N50", "Commodities", "Nifty Commodities", "CNXCOMMODITIES"),
    ("CHEM_N50", "Chemicals", "Nifty Chemicals", "NIFTY_CHEMICALS"),
    ("OILGAS_N50", "Oil & Gas", "Nifty Oil & Gas", "NIFTY_OIL_AND_GAS"),
    ("ENERGY_N50", "Energy", "Nifty Energy", "CNXENERGY"),
    ("INFRA_N50", "Infrastructure", "Nifty Infrastructure", "CNXINFRA"),
    ("PSE_N50", "PSE (public sector)", "Nifty PSE", "CNXPSE"),
    ("DEFENCE_N50", "Defence", "Nifty India Defence", "NIFTY_IND_DEFENCE"),
    ("MFG_N50", "Manufacturing", "Nifty India Manufacturing", "NIFTY_INDIA_MFG"),
    ("REALTY_N50", "Realty", "Nifty Realty", "CNXREALTY"),
    ("MEDIA_N50", "Media", "Nifty Media", "CNXMEDIA"),
]
for _, _, _label, _ in SECTORS:
    INDEX_NAMES.setdefault(_label, [_label])
LABELS_V = 2  # raise when INDEX_NAMES grows: stored weeks are then re-read from NSE
_ALIAS = {a.lower(): k for k, v in INDEX_NAMES.items() for a in v}


def _num(x):
    try:
        v = float(str(x).strip())
        return v if v == v else None
    except (TypeError, ValueError):
        return None


def _fetch_day(d, session):
    """{label: [close, pe, pb]} for one date, or None when NSE has no file for it. Network errors / blocks raise (the week is retried next run)."""
    url = f"https://archives.nseindia.com/content/indices/ind_close_all_{d.strftime('%d%m%Y')}.csv"
    r = None
    for attempt in range(3):
        time.sleep(0.15)
        r = session.get(url, headers={"User-Agent": "Mozilla/5.0"}, timeout=15)
        if r.status_code != 403:
            break
        time.sleep(1.5 * (attempt + 1))
    if r.status_code == 404:
        return None
    r.raise_for_status()
    out = {}
    for row in csv.DictReader(io.StringIO(r.text)):
        label = _ALIAS.get((row.get("Index Name") or "").strip().lower())
        close = _num(row.get("Closing Index Value"))
        if label and close:
            out[label] = [close, _num(row.get("P/E")), _num(row.get("P/B"))]
    return out or None


def update_history(budget_s=60, today=None):
    """Fill missing weeks (newest first, so a short budget still leaves the recent years usable) and refresh the current week with the latest published day."""
    t0 = time.monotonic()
    today = today or date.today()
    conn = get_conn()
    try:
        doc = get_meta(conn, HIST_KEY, None) or {"weeks": {}}
    finally:
        conn.close()
    weeks = doc["weeks"]
    monday = today - timedelta(days=today.weekday())
    session = requests.Session()
    fetched, errors, w = 0, 0, 0
    while w <= YEARS * 53:
        start = monday - timedelta(weeks=w)
        key = start.isoformat()
        w += 1
        have = weeks.get(key)
        if have and have.get("k") != LABELS_V:  # stored before the index list grew: read the same day again
            if time.monotonic() - t0 > budget_s or errors >= 5:
                break
            try:
                v = _fetch_day(date.fromisoformat(have["d"]), session)
                if v:
                    have = weeks[key] = {"d": have["d"], "v": v, "k": LABELS_V}
                    fetched += 1
            except Exception:
                errors += 1
                time.sleep(2)
        last_two = w <= 2  # this week and last week: keep walking forward to the latest published day
        if have and not (last_two and have["d"] < min(today, start + timedelta(days=4)).isoformat()):
            continue
        if time.monotonic() - t0 > budget_s or errors >= 5:
            break
        try:
            for off in (4, 3, 2, 1, 0, 5, 6):  # Friday backwards; weekend specials last
                d = start + timedelta(days=off)
                if d > today or (have and d.isoformat() <= have["d"]):
                    continue
                v = _fetch_day(d, session)
                if v:
                    weeks[key] = {"d": d.isoformat(), "v": v, "k": LABELS_V}
                    fetched += 1
                    break
        except Exception:
            errors += 1
            time.sleep(2)
    cutoff = (monday - timedelta(weeks=YEARS * 53)).isoformat()
    doc["weeks"] = {k: v for k, v in weeks.items() if k >= cutoff}
    conn = get_conn()
    try:
        set_meta(conn, HIST_KEY, doc)
    finally:
        conn.close()
    return doc["weeks"], {"fetched": fetched, "errors": errors, "weeks": len(doc["weeks"])}


# ---- RSI divergence of each sector against the Nifty 50 (2026-12-13, "under ratios page add a new tab with all sectors/nifty divergence")
DAILY_KEY = "ratio_daily"  # {"v": LABELS_V, "days": {iso: {label: close}}, "none": [dates NSE has no file for]}
DAILY_DAYS = 400  # calendar days: about 270 trading days, enough for RSI(14) to settle and to see a few months of swings


def update_daily(budget_s=90, today=None):
    """Daily closes of the Nifty 50 and the sector indices for the last DAILY_DAYS, newest first, resumable across runs."""
    from concurrent.futures import ThreadPoolExecutor

    t0 = time.monotonic()
    today = today or date.today()
    conn = get_conn()
    try:
        doc = get_meta(conn, DAILY_KEY, None) or {}
    finally:
        conn.close()
    if doc.get("v") != LABELS_V:
        doc = {"v": LABELS_V, "days": {}, "none": []}
    days, none = doc["days"], set(doc.get("none") or [])
    wanted = {"Nifty 50"} | {label for _, _, label, _ in SECTORS}
    todo = []
    for back in range(DAILY_DAYS + 1):
        d = today - timedelta(days=back)
        if d.weekday() < 5 and d.isoformat() not in days and d.isoformat() not in none:
            todo.append(d)
    session = requests.Session()

    def one(d):
        try:
            return d, _fetch_day(d, session), False
        except Exception:
            return d, None, True

    with ThreadPoolExecutor(max_workers=2) as pool:
        for i in range(0, len(todo), 16):
            if time.monotonic() - t0 > budget_s:
                break
            results = list(pool.map(one, todo[i:i + 16]))
            for d, v, failed in results:
                if failed:
                    continue
                if v:
                    days[d.isoformat()] = {k: x[0] for k, x in v.items() if k in wanted}
                elif (today - d).days > 3:  # recent days may simply not be published yet
                    none.add(d.isoformat())
            if sum(f for *_, f in results) > len(results) // 2:  # NSE refusing: try again next run
                break
    cutoff = (today - timedelta(days=DAILY_DAYS)).isoformat()
    doc = {"v": LABELS_V, "days": {k: v for k, v in days.items() if k >= cutoff}, "none": sorted(k for k in none if k >= cutoff)}
    conn = get_conn()
    try:
        set_meta(conn, DAILY_KEY, doc)
    finally:
        conn.close()
    return doc["days"]


def _rsi(s, n=14):
    d = s.diff()
    up = d.clip(lower=0).ewm(alpha=1 / n, adjust=False, min_periods=n).mean()
    down = (-d.clip(upper=0)).ewm(alpha=1 / n, adjust=False, min_periods=n).mean()
    return 100 - 100 / (1 + up / down)


def _divergence(s, k, recent, look, keep):
    """Regular RSI divergences on a series of closes, plus what the page needs to draw them.
    A swing high (low) is the highest (lowest) close within k bars either side. Bearish: a higher swing high than the one before it, with a lower RSI.
    Bullish: a lower swing low with a higher RSI. The newer swing may still be forming (fewer than k bars after it); the older one is at most `look`
    bars before it. A divergence stays CURRENT (type/from/to) until the series closes beyond its newer swing, for at most `recent` bars after that
    swing; `all` holds every one inside the last `keep` bars, for the chart's mark-up."""
    s = s.dropna()
    if len(s) < 60:
        return None
    r = _rsi(s)
    v, n = s.to_numpy(float), len(s)
    start = max(0, n - keep)
    point = lambda i: [s.index[i].date().isoformat(), round(float(v[i]), 5), round(float(r.iloc[i]), 1)]
    found, current, swings = [], None, {}
    for kind, sign in (("bear", 1), ("bull", -1)):
        x = v * sign
        pivots = [i for i in range(k, n - k) if x[i] == x[i - k:i + k + 1].max()]
        forming = [i for i in range(n - k, n) if x[i] == x[i - k:].max()]
        swings["hi" if kind == "bear" else "lo"] = point(pivots[-1]) if pivots else None
        ends = [(i, False) for i in pivots] + ([(forming[-1], True)] if forming else [])
        for p2, is_forming in ends:
            earlier = [i for i in pivots if p2 - look <= i < p2 - k]
            if not earlier:
                continue
            p1 = earlier[-1]
            gap = float(sign * (r.iloc[p1] - r.iloc[p2]))
            if not (x[p2] > x[p1] and gap >= 2):
                continue
            broken = bool((x[p2 + 1:] > x[p2]).any())
            item = {"type": kind, "gap": round(gap, 1), "forming": is_forming, "from": point(p1), "to": point(p2),
                    "broken": broken, "ago": n - 1 - p2, "since": round(float(v[-1] / v[p2] - 1) * 100, 1)}
            if p1 >= start:
                found.append(item)
            if not broken and n - 1 - p2 <= recent and (current is None or p2 > current[0]):
                current = (p2, item)
    out = current[1] if current else {"type": None}
    series = [[s.index[i].date().isoformat(), round(float(v[i]), 5), round(float(r.iloc[i]), 1)] for i in range(start, n) if r.iloc[i] == r.iloc[i]]
    return {**out, "rsi": round(float(r.iloc[-1]), 1), "all": sorted(found, key=lambda f: f["to"][0]), "series": series, **swings}


def _yahoo(ticker, period="max"):
    import yfinance as yf

    for attempt in range(3):
        try:
            s = yf.Ticker(ticker).history(period=period, interval="1d", auto_adjust=False)["Close"].dropna()
            if len(s):
                s.index = pd.to_datetime([d.date() for d in s.index])
                return s[~s.index.duplicated(keep="last")].sort_index()
        except Exception:
            time.sleep(2 * (attempt + 1))
    return None


def _month_ends(s):
    """Last observation of each month; the running month keeps today's date."""
    m = s.resample("ME").last().dropna()
    m.index = m.index.where(m.index <= s.index[-1], s.index[-1])
    return m


def _macd_state(m):
    """MACD(12,26,9) on a close series: is the MACD line above its signal now, and since when."""
    if len(m) < 35:
        return None
    line = m.ewm(span=12, adjust=False).mean() - m.ewm(span=26, adjust=False).mean()
    diff = line - line.ewm(span=9, adjust=False).mean()
    above = bool(diff.iloc[-1] > 0)
    flips = diff.index[(diff > 0) != (diff.shift(1) > 0)][1:]
    # how far the gap is from crossing, relative to its own typical size
    typical = float(diff.abs().tail(36).mean()) or 1.0
    return {"above": above, "since": flips[-1].strftime("%b %Y") if len(flips) else None, "near_cross": bool(abs(float(diff.iloc[-1])) < 0.25 * typical)}


def _ratio_block(key, title, tv, r, group, note, zones=None, channel=False, ma_months=20):
    """Everything the page shows for one ratio, from its (weekly or daily) series."""
    r = r.dropna()
    if len(r) < 60:
        return None
    cur = float(r.iloc[-1])
    last = r.index[-1]

    def chg(days):
        prior = r[r.index <= last - pd.Timedelta(days=days)]
        if not len(prior) or (last - pd.Timedelta(days=days) - prior.index[-1]).days > 12:
            return None
        return round((cur / float(prior.iloc[-1]) - 1) * 100, 1)

    monthly = r.resample("ME").last().dropna()
    monthly.index = monthly.index.where(monthly.index <= last, last)  # the running month carries today's date
    weekly = r.resample("W-FRI").last().dropna()
    ma = monthly.ewm(span=ma_months, adjust=False).mean()
    prior5 = monthly[(monthly.index <= last - pd.Timedelta(days=92)) & (monthly.index > last - pd.Timedelta(days=92 + 5 * 365))]
    block = {
        "symbol": key, "name": title, "group": group, "note": note, "tv": tv,
        "now": cur, "as_of": last.date().isoformat(), "from": r.index[0].date().isoformat(),
        "chg_1w": chg(7), "chg_1m": chg(30), "chg_60d": chg(60), "chg_3m": chg(91), "chg_6m": chg(182), "chg_1y": chg(365),
        "pctile": round(float((r < cur).mean() * 100)),
        "low": float(r.min()), "high": float(r.max()), "median": float(r.median()),
        "vs_ma": round((cur / float(ma.iloc[-1]) - 1) * 100, 1), "ma_months": ma_months,
        "vs_prior5y_high": round((cur / float(prior5.max()) - 1) * 100, 1) if len(prior5) > 24 else None,
        "macd_m": _macd_state(monthly), "macd_w": _macd_state(weekly),
        "zones": zones or [],
        "series": [[d.strftime("%Y-%m-%d"), round(float(v), 6), round(float(a), 6)] for d, v, a in zip(monthly.index, monthly.values, ma.values)],
    }
    if channel:  # a straight trend channel (log scale) fitted from the COVID low: mid line +/- 2 standard deviations
        s = monthly[monthly.index >= "2020-03-01"]
        if len(s) >= 24:
            x = np.array([(d - s.index[0]).days for d in s.index], dtype=float)
            y = np.log(s.values.astype(float))
            slope, icpt = np.polyfit(x, y, 1)
            sd = float(np.std(y - (slope * x + icpt))) or 1e-9
            mid = slope * x + icpt
            pos = (np.log(cur) - (slope * (last - s.index[0]).days + icpt)) / sd
            block["channel"] = {
                "from": s.index[0].strftime("%Y-%m-%d"), "slope_pct_year": round((float(np.exp(slope * 365.25)) - 1) * 100, 1), "pos_sd": round(float(pos), 1),
                "lines": [[d.strftime("%Y-%m-%d"), round(float(np.exp(m_ - 2 * sd)), 6), round(float(np.exp(m_ + 2 * sd)), 6)] for d, m_ in zip(s.index, mid)],
            }
    return block


def build(budget_s=60):
    """Returns (ratio blocks, extra) where extra = {valuation: [...], silver: {...}, history: {...}}."""
    weeks, stats = update_history(budget_s=budget_s)
    recs = sorted(weeks.values(), key=lambda w: w["d"])
    idx = pd.to_datetime([w["d"] for w in recs])

    def col(label, i):
        return pd.Series([(w["v"].get(label) or [None, None, None])[i] for w in recs], index=idx, dtype="float64")

    n50 = col("Nifty 50", 0)
    daily = update_daily()
    ddays = sorted(daily)
    didx = pd.to_datetime(ddays)
    dcol = lambda label: pd.Series([daily[d].get(label) for d in ddays], index=didx, dtype="float64")
    divergence = []
    for key, short, label, sym in SECTORS:
        d = _divergence(dcol(label) / dcol("Nifty 50"), k=5, recent=25, look=90, keep=130)  # stays current up to 5 weeks; 6 months charted
        w = _divergence(col(label, 0) / n50, k=3, recent=13, look=40, keep=60)  # stays current up to 3 months; a bit over a year charted
        if d or w:
            divergence.append({"symbol": key, "sector": short, "tv": f"NSE:{sym}/NSE:NIFTY", "d": d, "w": w})
    blocks = []

    def add(b):
        if b:
            blocks.append(b)

    for key, title, label, tv, note, channel in (
        ("N500_N50", "Nifty 500 ÷ Nifty 50", "Nifty 500", "NSE:CNX500/NSE:NIFTY", "Rising = the broader market is beating the largest 50.", True),
        ("MSC400_N50", "MidSmallcap 400 ÷ Nifty 50", "Nifty MidSmallcap 400", "NSE:NIFTYMIDSML400/NSE:NIFTY", "Rising = mid and small caps are beating large caps.", True),
        ("SC250_N50", "Smallcap 250 ÷ Nifty 50", "Nifty Smallcap 250", "NSE:NIFTYSMLCAP250/NSE:NIFTY", "The small-cap cycle: below its moving average with a monthly MACD breakdown is when small caps have struggled.", True),
        # 2026-11-29 "add microcap index under Large caps vs the rest" (not one of the video's ratio charts)
        ("MC250_N50", "Microcap 250 ÷ Nifty 50", "Nifty Microcap 250", "NSE:NIFTY_MICROCAP250/NSE:NIFTY",
         "Rising = the smallest companies are beating the largest 50. Not one of the video's ratio charts; NSE's daily file has this index only from May 2021, so its channel starts there.", True),
    ):
        add(_ratio_block(key, title, tv, (col(label, 0) / n50), "equity", note, channel=channel))
    for key, short, label, sym in SECTORS:  # the page orders these by leadership
        b = _ratio_block(key, f"{short} ÷ Nifty 50", f"NSE:{sym}/NSE:NIFTY", col(label, 0) / n50, "sector", None)
        if b:
            add({**b, "sector": short})

    gold, silver, fx, nifty_long = _yahoo("GC=F"), _yahoo("SI=F"), _yahoo("INR=X"), _yahoo("^NSEI")
    silver_info = None
    if gold is not None and fx is not None and nifty_long is not None:
        med = fx.rolling(21, center=True, min_periods=5).median()
        fx = fx[(fx / med - 1).abs() < 0.08]  # Yahoo's occasional bad FX print
        gi = gold.reindex(gold.index.union(fx.index)).ffill() * fx.reindex(gold.index.union(fx.index)).ffill() * 1.1 / 31.1
        gi = gi.dropna()
        eq = (nifty_long / gi.reindex(gi.index.union(nifty_long.index)).ffill().reindex(nifty_long.index)).dropna()
        if len(eq):
            lo, hi = float(eq.quantile(0.2)), float(eq.quantile(0.8))
            add(_ratio_block("EQ_GOLD", "Equity ÷ Gold (Nifty 50 ÷ rupee gold per gram ×1.1)", "NSE:NIFTY/(TVC:GOLD*FX_IDC:USDINR*1.1/31.1)", eq, "allocation",
                             "Low zone = own more equity; high zone = own more gold. The dashed levels are the lowest and highest fifth of this history (the video draws its zones by eye).",
                             zones=[{"y": lo, "label": "low fifth: favour equity"}, {"y": hi, "label": "high fifth: favour gold"}]))
    if gold is not None and silver is not None:
        gs = (gold / silver.reindex(gold.index)).dropna()
        gs = gs[(gs > 20) & (gs < 150)]
        add(_ratio_block("GOLD_SILVER", "Gold ÷ Silver", "TVC:GOLD/TVC:SILVER", gs, "allocation",
                         "The video: at 80 to 100, silver is cheap relative to gold (a zone to accumulate silver, not a trigger).",
                         zones=[{"y": 80, "label": "80"}, {"y": 100, "label": "100"}]))
        q = silver.resample("QE").last().dropna()
        silver_info = {"now": round(float(silver.iloc[-1]), 2), "as_of": silver.index[-1].date().isoformat(), "level": 50.0,
                       "last_quarter_close": round(float(q.iloc[-2]), 2) if len(q) > 1 else None, "last_quarter": q.index[-2].strftime("%b %Y") if len(q) > 1 else None,
                       "quarter_ends": pd.Timestamp(silver.index[-1]).to_period("Q").end_time.date().isoformat(), "quarter_high": round(float(silver[silver.index >= pd.Timestamp(silver.index[-1]).to_period("Q").start_time].max()), 2),
                       "series": [[d.strftime("%Y-%m-%d"), round(float(v), 2)] for d, v in _month_ends(silver).items()]}

    valuation = []
    since_covid_end = "2020-12-31"
    for label in ("Nifty 50", "Nifty 500", "Nifty Midcap 100", "Nifty Midcap 150", "Nifty Smallcap 250", "Nifty Microcap 250"):  # broad indices only (2026-11-29: no sector valuations)
        row = {"index": label}
        for name, i in (("pe", 1), ("pb", 2)):
            s = col(label, i).dropna()
            s = s[s > 0]
            if not len(s):
                continue
            cur = float(s.iloc[-1])
            new = s[s.index >= PE_CHANGE]
            covid = s[(s.index >= "2020-03-01") & (s.index <= since_covid_end)]
            row[name] = {
                "now": cur, "med": round(float(s.median()), 2), "from": s.index[0].strftime("%b %Y"), "pctile": round(float((s < cur).mean() * 100)),
                "med_new": round(float(new.median()), 2) if len(new) > 26 else None, "pctile_new": round(float((new < cur).mean() * 100)) if len(new) > 26 else None,
                "covid_low": round(float(covid.min()), 2) if len(covid) else None,
                "series": [[d.strftime("%Y-%m-%d"), round(float(v), 2)] for d, v in _month_ends(s).items()],  # for the chart
            }
        if "pe" in row or "pb" in row:
            valuation.append(row)
    history = {**stats, "first": recs[0]["d"] if recs else None, "last": recs[-1]["d"] if recs else None}
    try:  # the Checklist tab; a failure there must not lose the ratios
        from _checklist import build as build_checklist

        checklist = build_checklist(recs, col, SECTORS)
    except Exception as e:
        checklist = {"rows": [], "error": f"{type(e).__name__}: {e}"}
    return blocks, {"valuation": valuation, "silver": silver_info, "history": history, "checklist": checklist,
                    "divergence": {"rows": divergence, "as_of": ddays[-1] if ddays else None, "days": len(ddays)}}
