"""POST /api/momentum_screeners — pushed by 4 local skill scripts after
each run (myLongTermInvestingStrategy, weekendInvesting, quantBollinger,
Nifty500RelativeStrength — all now NSE 750-scoped), one push per
screener: {"screener": "<key>", "label": "<display name>",
"as_of": "YYYY-MM-DD", "rows": [...]}. Row shape differs per screener
(each has its own columns) — stored and returned as-is, the frontend
renders each tab according to its own known fields. Unlike
guidance_tracker/viraj_screen (single blob, whole-thing overwritten
each save), this upserts just the one screener's key within the
stored dict, since the 4 scripts run independently on their own
schedules and shouldn't clobber each other's latest data.
Read back as part of the /api/stocks bundle (bundle.momentum_screeners).

GET /api/momentum_screeners?screener=<key> — runs ONE of the 4
yfinance-based NSE-750 screeners entirely on Vercel via Vercel Cron,
instead of the matching ~/.claude/skills/<Name>/scripts/*.py on
Harish's own Mac. Folded into this file rather than 4 separate cron_*
files (the original design) — the Hobby plan's 12-Serverless-
Functions-per-deployment cap was already maxed out at exactly 12
existing endpoints, hit live 2026-08-30 trying to add just 3 new
files. Auth is the only thing that differs from the POST above: see
_cron_auth.py, checked here instead of the usual cookie gate since
cron requests carry no browser cookie.

Nifty500RelativeStrength was ported first as a pilot (2026-08-30) to
answer two open questions before porting the other 3 the same way:
does a ~750-ticker yfinance bulk download finish inside Vercel's time
budget, and does Yahoo Finance (or NSE's own archives site, fetched
for the universe list) throttle/block Vercel's datacenter IP at this
scale. Confirmed live: 750 tickers, ~91s, no blocking — so
myLongTermInvestingStrategy/weekendInvesting/quantBollinger were
ported the same way immediately after. Each screener is its own cron
entry in vercel.json hitting this same path with a different
`?screener=` value, run one at a time (never chained in one request) —
each takes roughly a minute, comfortably inside the 300s cap on its
own, but four back-to-back would not be.

Ported from each script's core logic (NSE-archives universe fetch via
the shared _ms_fetch_daily below -> screener-specific weekly indicator/
signal computation, unchanged from the original scripts) — dropping
the parquet day-cache and Excel/gdrive export from all 4 (neither
applies to a one-shot stateless cloud function; this runs once per
cron trigger, not repeatedly) and writing straight to Postgres instead
of each script's own self-POST.

An optional `?limit=N` query param caps the universe to the first N
symbols — manual testing only, never set by the real cron trigger."""
import csv
import hmac
import io
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request
import warnings
from datetime import date, datetime, timedelta
from urllib.parse import parse_qs, urlparse

warnings.filterwarnings("ignore")

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from http.server import BaseHTTPRequestHandler

import numpy as np
import pandas as pd
import requests
import yfinance as yf
from bs4 import BeautifulSoup

from _cron_auth import is_authed_cron_or_cookie
from _db import get_conn, get_meta, set_meta
from _http import read_json_body, require_auth, send_json

NSE_TOTAL_MARKET_URL = "https://archives.nseindia.com/content/indices/ind_niftytotalmarket_list.csv"
FETCH_CHUNK = 40


def _ms_get_universe_symbols():
    req = urllib.request.Request(NSE_TOTAL_MARKET_URL, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        text = resp.read().decode("utf-8")
    rows = list(csv.DictReader(io.StringIO(text)))
    return [(r["Symbol"].strip(), r["Company Name"].strip(), r["Industry"].strip()) for r in rows]


def _ms_fetch_daily(symbols, start_iso, need_hl=False, need_ohlc=False, need_volume=False):
    """Shared chunked-yfinance-download helper — identical pattern all 4
    original scripts used with their own local parquet cache, just
    without the cache (this runs once per cron trigger, nothing to
    cache against). need_hl=True also keeps High/Low (quantBollinger's
    ATR/chandelier-stop math needs them; the other 3 only use Close).
    need_ohlc=True keeps Open too (maBreakout computes its EMAs on
    OHLC4 = (O+H+L+C)/4 per Harish's standing EMA rule — see
    feedback_ema_ohlc4_source.md — not Close alone). need_volume=True
    (added 2026-09-05 for volumeRockers) keeps Volume — no other
    screener in this file needed it before, so it was never fetched at
    all until now."""
    cols = ["Open", "High", "Low", "Close"] if need_ohlc else (["Close", "High", "Low"] if need_hl else ["Close"])
    if need_volume:
        cols = cols + ["Volume"]
    tickers = [f"{s}.NS" for s in symbols]
    frames = []
    for i in range(0, len(tickers), FETCH_CHUNK):
        chunk = tickers[i:i + FETCH_CHUNK]
        try:
            data = yf.download(chunk, start=start_iso, interval="1d", group_by="ticker",
                                threads=True, progress=False, auto_adjust=True)
        except Exception:
            continue
        for t in chunk:
            try:
                df = data[t] if isinstance(data.columns, pd.MultiIndex) else data
            except KeyError:
                continue
            df = df.dropna(how="all")
            if df.empty or "Close" not in df:
                continue
            df = df[cols].dropna()
            if df.empty:
                continue
            df["symbol"] = t.replace(".NS", "")
            frames.append(df)
    if not frames:
        return None
    combined = pd.concat(frames)
    combined.index.name = "date"
    return combined.reset_index()


# ── Nifty500RelativeStrength ────────────────────────────────────────────────

RS_BENCHMARK_TICKER = "^CRSLDX"  # Yahoo Finance's NIFTY 500 index symbol
RS_FETCH_MONTHS_BUFFER = 9
RS_WEIGHTS = {"rs_1w": 0.10, "rs_1m": 0.40, "rs_3m": 0.30, "rs_6m": 0.20}
RS_TOP_N = 30
RS_MIN_HISTORY_DAYS = 35


def _rs_to_records(df_slice):
    out = []
    for _, row in df_slice.sort_values("date").iterrows():
        d = row["date"]
        d = d.date() if hasattr(d, "date") else d
        out.append({"date": d.isoformat() if hasattr(d, "isoformat") else str(d), "close": float(row["Close"])})
    return out


def _rs_nearest_on_or_before(data, target_date):
    best = None
    for row in data:
        d = datetime.strptime(row["date"], "%Y-%m-%d").date()
        if d <= target_date:
            if best is None or d > datetime.strptime(best["date"], "%Y-%m-%d").date():
                best = row
    return best


def _rs_pct(a, b):
    if a is None or b is None or b == 0:
        return None
    return round((a / b - 1) * 100, 2)


def _rs_returns_for(data, last_date):
    data = sorted(data, key=lambda r: r["date"])
    last = data[-1]
    w1 = _rs_nearest_on_or_before(data, last_date - timedelta(days=7))
    m1 = _rs_nearest_on_or_before(data, last_date - timedelta(days=30))
    m3 = _rs_nearest_on_or_before(data, last_date - timedelta(days=90))
    m6 = _rs_nearest_on_or_before(data, last_date - timedelta(days=180))
    return {
        "last_close": last["close"], "last_date": last["date"],
        "r_1w": _rs_pct(last["close"], w1["close"] if w1 else None),
        "r_1m": _rs_pct(last["close"], m1["close"] if m1 else None),
        "r_3m": _rs_pct(last["close"], m3["close"] if m3 else None),
        "r_6m": _rs_pct(last["close"], m6["close"] if m6 else None),
        "data": data, "span_days": (datetime.strptime(data[-1]["date"], "%Y-%m-%d").date()
                                     - datetime.strptime(data[0]["date"], "%Y-%m-%d").date()).days,
    }


def _run_rs(symbols, name_map, sector_map):
    start = (date.today() - timedelta(days=30 * RS_FETCH_MONTHS_BUFFER)).isoformat()
    # 2026-09-14 ("how much time more can be saved" -> "yes go ahead") —
    # reads the shared nse750PriceCache instead of an independent
    # yfinance fetch; see that cache's own module comment.
    daily = _price_cache_read(symbols, start)
    # 2026-09-14 ("hope all momentum pages and also other pages reuse
    # the cache") — reads the shared benchmarkNse500 cache instead of
    # this screener's own independent fetch (the old _rs_fetch_benchmark()
    # helper, since removed — it did the exact same yf.download the
    # cache itself now does, so keeping it around unused would've just
    # been dead code, not a real rollback path). Same {"date","close"}
    # record shape _rs_to_records already produced, so nothing
    # downstream of this line changed. The cache's own 2-year daily
    # window comfortably covers this screener's 9-month need.
    bench_data = _bench_cache_read("1d")
    if daily is None or not bench_data:
        return None, "no data fetched from yfinance" if daily is None else "no benchmark data in shared cache yet (benchmarkNse500 hasn't run)"

    stocks_data = {sym: _rs_to_records(g) for sym, g in daily.groupby("symbol")}
    last_date = datetime.strptime(bench_data[-1]["date"], "%Y-%m-%d").date()
    bench = _rs_returns_for(bench_data, last_date)
    bench_by_date = {r["date"]: r["close"] for r in bench["data"]}

    rows, skipped = [], []
    for symbol, sdata in stocks_data.items():
        if not sdata:
            skipped.append(symbol)
            continue
        s = _rs_returns_for(sdata, last_date)
        if s["span_days"] < RS_MIN_HISTORY_DAYS:
            skipped.append(symbol)
            continue

        rs_1w = None if s["r_1w"] is None or bench["r_1w"] is None else round(s["r_1w"] - bench["r_1w"], 2)
        rs_1m = None if s["r_1m"] is None or bench["r_1m"] is None else round(s["r_1m"] - bench["r_1m"], 2)
        rs_3m = None if s["r_3m"] is None or bench["r_3m"] is None else round(s["r_3m"] - bench["r_3m"], 2)
        rs_6m = None if s["r_6m"] is None or bench["r_6m"] is None else round(s["r_6m"] - bench["r_6m"], 2)

        rs_parts = {"rs_1w": rs_1w, "rs_1m": rs_1m, "rs_3m": rs_3m, "rs_6m": rs_6m}
        available = {k: v for k, v in rs_parts.items() if v is not None}
        if not available:
            skipped.append(symbol)
            continue
        wsum = sum(RS_WEIGHTS[k] for k in available)
        rs_score = round(sum(v * RS_WEIGHTS[k] for k, v in available.items()) / wsum, 2)

        stock_by_date = {r["date"]: r["close"] for r in s["data"]}
        common_dates = sorted(d for d in stock_by_date if d in bench_by_date)
        if common_dates:
            base_ratio = stock_by_date[common_dates[0]] / bench_by_date[common_dates[0]]
            rs_line_vals = [(stock_by_date[d] / bench_by_date[d]) / base_ratio * 100 for d in common_dates]
            rs_new_high = rs_line_vals[-1] >= max(rs_line_vals)
        else:
            rs_new_high = False

        rows.append({
            "symbol": symbol, "name": name_map.get(symbol, symbol), "sector": sector_map.get(symbol, ""),
            "price": s["last_close"], "as_of": s["last_date"],
            "r_1w": s["r_1w"], "r_1m": s["r_1m"], "r_3m": s["r_3m"], "r_6m": s["r_6m"],
            "rs_1w": rs_1w, "rs_1m": rs_1m, "rs_3m": rs_3m, "rs_6m": rs_6m,
            "rs_score": rs_score, "rs_new_high": rs_new_high,
        })

    rows.sort(key=lambda r: -r["rs_score"])
    for i, r in enumerate(rows, 1):
        r["rank"] = i
    return {"label": "RS (NSE750)", "push_rows": rows[:RS_TOP_N], "scanned": len(rows), "skipped": len(skipped)}, None


# ── myLongTermInvestingStrategy ─────────────────────────────────────────────

LTIS_RSI_PERIOD = 14
LTIS_RSI_THRESHOLD = 66
LTIS_EMA_PERIODS = [12, 21, 33]
LTIS_EXIT_EMA = 33
LTIS_FETCH_YEARS = 4
LTIS_MIN_HISTORY_WEEKS = max(LTIS_EMA_PERIODS) + LTIS_RSI_PERIOD + 10


def _ltis_weekly_indicators(g):
    weekly = g.resample("W-FRI").agg({"Close": "last"}).dropna()
    close = weekly["Close"]
    delta = close.diff()
    gain = delta.where(delta > 0, 0.0)
    loss = -delta.where(delta < 0, 0.0)
    avg_gain = gain.ewm(alpha=1 / LTIS_RSI_PERIOD, min_periods=LTIS_RSI_PERIOD, adjust=False).mean()
    avg_loss = loss.ewm(alpha=1 / LTIS_RSI_PERIOD, min_periods=LTIS_RSI_PERIOD, adjust=False).mean()
    rs = avg_gain / avg_loss
    rsi = 100 - 100 / (1 + rs)
    rsi = rsi.where(avg_loss != 0, 100.0)

    df = pd.DataFrame({"close": close, "rsi14": rsi})
    for p in LTIS_EMA_PERIODS:
        df[f"ema{p}"] = close.ewm(span=p, adjust=False).mean()
    return df


def _ltis_signal_asof(weekly_df, asof_date):
    w = weekly_df[weekly_df.index.date <= asof_date]
    if len(w) < LTIS_MIN_HISTORY_WEEKS:
        return None
    row = w.iloc[-1]
    if pd.isna(row["rsi14"]) or any(pd.isna(row[f"ema{p}"]) for p in LTIS_EMA_PERIODS):
        return None
    close = row["close"]
    ribbon_ok = all(close > row[f"ema{p}"] for p in LTIS_EMA_PERIODS)
    signal = bool(row["rsi14"] > LTIS_RSI_THRESHOLD and ribbon_ok)
    return {
        "as_of": w.index[-1].strftime("%Y-%m-%d"), "close": round(close, 2),
        "rsi14": round(row["rsi14"], 2),
        "ema12": round(row["ema12"], 2), "ema21": round(row["ema21"], 2), "ema33": round(row["ema33"], 2),
        "pct_above_ema33": round((close / row[f"ema{LTIS_EXIT_EMA}"] - 1) * 100, 2),
        "signal": signal,
    }


def _run_ltis(symbols, name_map, sector_map):
    start = (date.today() - timedelta(days=365 * LTIS_FETCH_YEARS)).isoformat()
    # 2026-09-14 — reads the shared nse750PriceCache; see that cache's
    # own module comment.
    daily = _price_cache_read(symbols, start)
    if daily is None:
        return None, "no data fetched from yfinance"

    today = date.today()
    rows, skipped = [], []
    for sym, g in daily.groupby("symbol"):
        wdf = _ltis_weekly_indicators(g.set_index("date"))
        if len(wdf) < LTIS_MIN_HISTORY_WEEKS:
            skipped.append(sym)
            continue
        res = _ltis_signal_asof(wdf, today)
        if res is None:
            skipped.append(sym)
            continue
        res["symbol"] = sym
        res["name"] = name_map.get(sym, sym)
        res["sector"] = sector_map.get(sym, "")
        rows.append(res)

    signals = [r for r in rows if r["signal"]]
    signals.sort(key=lambda r: -r["rsi14"])
    return {"label": "myLongTermInvestingStrategy", "push_rows": signals, "scanned": len(rows), "skipped": len(skipped)}, None


# ── weeklySignals ─────────────────────────────────────────────────────────────
#
# Added 2026-09-12 ("looks we dont have plain vanilla stocks crossing
# RSI>66 on weekly basis add this to one page under momentum, also
# stocks price falling below weekly33EMA.. so these are only those
# stocks which recent on this weeks") — two simple weekly signals, each
# filtered to ONLY the most recent completed weekly candle's cross
# event, not an "is it currently true" snapshot and not a multi-week
# recency window like maBreakout's 8 weeks:
#   1. Weekly RSI(14) crossing ABOVE 66 — the "plain vanilla" version of
#      myLongTermInvestingStrategy's own entry rule (same threshold,
#      matches Harish's own standing weekly-RSI>66 rule per
#      user_trading_profile.md), but WITHOUT that screener's extra
#      12W/21W/33W EMA-ribbon condition — the RSI cross on its own.
#   2. Price crossing BELOW the 33-week EMA — the mirror-image "exit"
#      signal (myLongTermInvestingStrategy's own sell rule is close
#      below 33W EMA), also fresh-this-week only.
#
# Reuses _ltis_weekly_indicators and the LTIS_* constants UNCHANGED —
# this just adds cross-detection on top of the SAME weekly series
# myLongTermInvestingStrategy already builds (weekly resample, EWM
# Wilder RSI14, EMA12/21/33), rather than recomputing RSI/EMA a third
# way in this file.
#
# Fixed 2026-09-12 ("HEG ... is not breaking Weekly 33WEMA but why its
# part of breakdown list") — confirmed live: HEG Ltd's graphite-business
# demerger (record date 2026-09-07) cut its RAW share price ~63% in one
# week (₹729 -> ~₹260) as a pure value-transfer accounting adjustment,
# zero real bearish price action — TradingView's own weekly chart (which
# adjusts for the demerger) shows no EMA break at all. yfinance's
# auto_adjust=True (see _ms_fetch_daily) handles ordinary splits and
# dividends but NOT demergers/spin-offs/bonus-ratio actions — those show
# up as a genuine, unadjusted price cliff in the raw history, which
# _wrs_fresh_ema33_breakdown mechanically (and correctly, given the raw
# numbers) read as "crossed below the EMA this week". Fix:
# _wrs_plausible_weekly_move rejects any week whose close-to-close move
# is larger than real organic weekly price action ever plausibly is for
# an NSE stock — almost always a corporate-action data discontinuity,
# not a technical signal — and both cross checks skip a symbol whose
# latest week fails that check, rather than flag a demerger/spinoff as
# a momentum event.
#
# Widened 2026-09-12 (same session, smartMoney's very first live run) —
# India Glycols' 3-way demerger (record date 2026-09-02) landed in the
# week BEFORE the most recent one, so a lookback of only 1 week missed
# it entirely: SMA(40)/EMA(10)/EMA(20) were all still converging down
# from the pre-demerger price level, and smartMoney's state machine
# read that lagging gap as a fresh "Exit (Sell)" — a real bug in the
# ORIGINAL fix's scope, not a new failure mode. A moving average keeps
# carrying a shock's weight for as long as its own window does (a full
# SMA(40) literally includes it for 40 weeks; an EMA's weight decays
# but is still material well past its span), so the guard now checks
# EVERY week-over-week transition across a caller-supplied lookback —
# long enough to span whichever indicator's window is actually in play
# — not just the single most recent one.

WRS_MAX_PLAUSIBLE_WEEKLY_MOVE_PCT = 35.0


def _wrs_plausible_weekly_move(wdf, lookback=1):
    """False if ANY week-over-week close move within the last
    `lookback` completed weekly transitions is larger than organic
    single-week NSE price action plausibly gets — almost always a
    demerger/spin-off/bonus-ratio data discontinuity (see module
    comment above), not a real technical move. `lookback` should cover
    whichever indicator's own averaging window is being guarded (e.g.
    33 for a 33-week EMA, 40 for a 40-week SMA) — a cliff anywhere in
    that window can still be corrupting the indicator's current value
    even though it isn't the most recent week's own move."""
    if len(wdf) < 2:
        return True
    close = wdf["close"].iloc[-(lookback + 1):]
    if len(close) < 2:
        return True
    moves = ((close - close.shift(1)) / close.shift(1)).abs() * 100
    moves = moves.dropna()
    if moves.empty:
        return True
    return bool((moves <= WRS_MAX_PLAUSIBLE_WEEKLY_MOVE_PCT).all())


def _wrs_fresh_rsi_cross(wdf):
    """True if weekly RSI14 crossed from <=66 to >66 on the LAST
    completed weekly candle only — a stock that's been above 66 for
    months doesn't qualify, only a cross that happened this week."""
    if len(wdf) < 2:
        return False
    prev, last = wdf["rsi14"].iloc[-2], wdf["rsi14"].iloc[-1]
    if pd.isna(prev) or pd.isna(last):
        return False
    return bool(prev <= LTIS_RSI_THRESHOLD < last)


def _wrs_fresh_ema33_breakdown(wdf):
    """True if Close crossed from >= the 33W EMA to below it on the
    LAST completed weekly candle only."""
    if len(wdf) < 2:
        return False
    ema_col = f"ema{LTIS_EXIT_EMA}"
    prev_close, prev_ema = wdf["close"].iloc[-2], wdf[ema_col].iloc[-2]
    last_close, last_ema = wdf["close"].iloc[-1], wdf[ema_col].iloc[-1]
    if pd.isna(prev_close) or pd.isna(prev_ema) or pd.isna(last_close) or pd.isna(last_ema):
        return False
    return bool(prev_close >= prev_ema and last_close < last_ema)


def _run_weekly_signals(symbols, name_map, sector_map):
    start = (date.today() - timedelta(days=365 * LTIS_FETCH_YEARS)).isoformat()
    # 2026-09-14 — reads the shared nse750PriceCache; see that cache's own module comment.
    daily = _price_cache_read(symbols, start)
    if daily is None:
        return None, "no data fetched from yfinance"

    rsi_rows, ema_rows, skipped = [], [], []
    scanned = 0
    for sym, g in daily.groupby("symbol"):
        wdf = _ltis_weekly_indicators(g.set_index("date"))
        if len(wdf) < LTIS_MIN_HISTORY_WEEKS:
            skipped.append(sym)
            continue
        last = wdf.iloc[-1]
        if pd.isna(last["rsi14"]) or pd.isna(last[f"ema{LTIS_EXIT_EMA}"]):
            skipped.append(sym)
            continue
        scanned += 1
        base = {
            "symbol": sym, "name": name_map.get(sym, sym), "sector": sector_map.get(sym, ""),
            # 2026-09-12 ("dont need column for a date") — dropped the
            # per-row date; every row is already the same "last
            # completed weekly candle" by construction (that's the
            # whole point of the fresh-cross filter), and the page-level
            # "as of" banner above the table already covers it, same
            # convention as strategicAlpha's own as_of column removal.
            "close": round(float(last["close"]), 2),
            "rsi14": round(float(last["rsi14"]), 2),
            "ema33": round(float(last[f"ema{LTIS_EXIT_EMA}"]), 2),
            "pct_vs_ema33": round((float(last["close"]) / float(last[f"ema{LTIS_EXIT_EMA}"]) - 1) * 100, 2),
        }
        if not _wrs_plausible_weekly_move(wdf, lookback=LTIS_EXIT_EMA):
            continue  # demerger/spin-off/bonus-ratio data cliff, not a real technical move — see module comment
        if _wrs_fresh_rsi_cross(wdf):
            rsi_rows.append({**base, "signal": "RSI>66 Cross"})
        if _wrs_fresh_ema33_breakdown(wdf):
            ema_rows.append({**base, "signal": "33W EMA Breakdown"})

    rsi_rows.sort(key=lambda r: -r["rsi14"])
    ema_rows.sort(key=lambda r: r["pct_vs_ema33"])
    return {
        "label": "Weekly RSI 66 / 33W EMA Crosses",
        "push_rows": rsi_rows + ema_rows,
        "scanned": scanned,
        "skipped": len(skipped),
    }, None


# ── smartMoney ───────────────────────────────────────────────────────────────
#
# Added 2026-09-12 ("build a page to scan the stocks for entry and
# exit on weekly basis using this script, name it as SmartMoney") — a
# direct port of the "Vivek Equity Tool" Pine Script v5 indicator
# (© Vivek_AlfaTraders) the user pasted, applied on WEEKLY bars (the
# script itself defaults to the chart's own timeframe with an optional
# separate higher-timeframe trend input — here it's simply run on
# weekly OHLC throughout, since that's what was asked for). Same
# trend + momentum structure as that indicator:
#   - EMA(10) / EMA(20) — a fast momentum ribbon
#   - SMA(40) — the trend line
#   - A "neutral/ranging" zone around the SMA(40), sized by
#     Wilder ATR(40) * 0.618 (the script's own golden-ratio multiplier)
#     — a bar whose open-or-close overlaps this band doesn't count as
#     trending either way, only a bar that clears fully outside it does
#   - Direction: +1 (up) once price clears above the zone, -1 (down)
#     once below, 0 while inside it
#   - Entry: direction flips to up AND EMA10 > EMA20 (momentum agrees)
#     — the exact bar this first becomes true after NOT already being
#     in a long state
#   - Exit (Close): while already in a long/short state, the fast EMAs
#     cross against the still-standing trend — the script's own early
#     warning before a full reversal is confirmed
#   - Exit (Sell): direction flips to down AND EMA10 < EMA20 — the
#     script's short-entry condition, kept here as a stronger bearish
#     signal than the soft "Close" warning even though this app is
#     long-only elsewhere
#
# State is PATH-DEPENDENT (which state a stock is already in matters,
# same as the Pine Script's own condition[1] carried forward each
# bar), so unlike every other screener in this file this walks each
# stock's full weekly history forward bar-by-bar (_sm_walk_state, a
# plain Python loop per symbol) rather than a single vectorized
# point-in-time check — cheap relative to the network fetch that
# dominates this screener's cost anyway. Only a signal firing on the
# LAST completed weekly bar is kept — same "this week only" convention
# as weeklySignals, and reuses THAT screener's own
# _wrs_plausible_weekly_move guard unchanged (a >35% single-week move
# is almost always a demerger/spin-off data cliff, not real price
# action — see weeklySignals' own module comment, confirmed live on
# HEG Ltd's graphite-business demerger) so this doesn't ship the exact
# same false-positive class of bug on day one.

SM_EMA_FAST1 = 10
SM_EMA_FAST2 = 20
SM_SMA_TREND = 40
SM_ATR_LEN = 40
SM_RANGE_MULT = 0.618
SM_FETCH_YEARS = 4
SM_MIN_HISTORY_WEEKS = SM_SMA_TREND + SM_ATR_LEN + 15


def _sm_resample_weekly(daily_df):
    daily_df = daily_df.set_index("date")
    weekly = daily_df.resample("W-FRI").agg(
        {"Open": "first", "High": "max", "Low": "min", "Close": "last"}).dropna()
    if len(weekly) and daily_df.index.max() < weekly.index[-1] - timedelta(days=4):
        weekly = weekly.iloc[:-1]  # drop a still-forming current week, same guard weekendInvesting/quantBollinger use
    return weekly


def _sm_indicators(weekly):
    o, h, l, c = weekly["Open"], weekly["High"], weekly["Low"], weekly["Close"]
    ema1 = c.ewm(span=SM_EMA_FAST1, adjust=False).mean()
    ema2 = c.ewm(span=SM_EMA_FAST2, adjust=False).mean()
    trend = c.rolling(SM_SMA_TREND).mean()
    prev_c = c.shift(1)
    tr = pd.concat([h - l, (h - prev_c).abs(), (l - prev_c).abs()], axis=1).max(axis=1)
    atr = tr.ewm(alpha=1 / SM_ATR_LEN, min_periods=SM_ATR_LEN, adjust=False).mean()  # Wilder RMA, matches Pine's ta.atr()
    ch_basis = atr * SM_RANGE_MULT
    ch_top = trend + ch_basis
    ch_bot = trend - ch_basis
    in_range = ((o <= ch_top) | (c <= ch_top)) & ((o >= ch_bot) | (c >= ch_bot))
    dir_trend = pd.Series(0, index=weekly.index)
    dir_trend[~in_range & (c >= trend)] = 1
    dir_trend[~in_range & (c < trend)] = -1
    return pd.DataFrame({"close": c, "ema1": ema1, "ema2": ema2, "trend": trend, "dir": dir_trend})


def _sm_walk_state(ind):
    """Replays the Pine Script's own persistent state machine
    (condition[1] carried forward every bar) across the full weekly
    history, and returns (buy, sell, close) bool flags for whether
    each fired on the LAST bar only."""
    state = 0
    buy = sell = close_sig = False
    for _, row in ind.iterrows():
        if pd.isna(row["trend"]) or pd.isna(row["ema1"]) or pd.isna(row["ema2"]):
            continue
        buy_cond = row["dir"] == 1 and row["ema1"] > row["ema2"]
        sell_cond = row["dir"] == -1 and row["ema1"] < row["ema2"]
        close_cond = (row["dir"] == 1 and row["ema1"] < row["ema2"]) or (row["dir"] == -1 and row["ema1"] > row["ema2"])

        prev_state = state
        if prev_state != 1 and buy_cond:
            state = 1
        elif prev_state != -1 and sell_cond:
            state = -1
        elif prev_state != 0 and close_cond:
            state = 0
        # else: state unchanged, carried forward — matches nz(f_condition[1])

        buy = state == 1 and prev_state != 1
        sell = state == -1 and prev_state != -1
        close_sig = prev_state != 0 and close_cond
    return buy, sell, close_sig


def _run_smart_money(symbols, name_map, sector_map):
    start = (date.today() - timedelta(days=365 * SM_FETCH_YEARS)).isoformat()
    # 2026-09-14 — reads the shared nse750PriceCache; see that cache's own module comment.
    daily = _price_cache_read(symbols, start, need_ohlc=True)
    if daily is None:
        return None, "no data fetched from yfinance"

    rows, skipped = [], []
    scanned = 0
    for sym, g in daily.groupby("symbol"):
        weekly = _sm_resample_weekly(g[["date", "Open", "High", "Low", "Close"]])
        if len(weekly) < SM_MIN_HISTORY_WEEKS:
            skipped.append(sym)
            continue
        ind = _sm_indicators(weekly)
        last = ind.iloc[-1]
        if pd.isna(last["trend"]) or pd.isna(last["ema1"]) or pd.isna(last["ema2"]):
            skipped.append(sym)
            continue
        scanned += 1
        if not _wrs_plausible_weekly_move(ind, lookback=SM_SMA_TREND):
            continue  # demerger/spin-off/bonus-ratio data cliff, not a real signal — see module comment
        buy, sell, close_sig = _sm_walk_state(ind)
        if not (buy or sell or close_sig):
            continue
        signal = "Entry" if buy else "Exit (Sell)" if sell else "Exit (Close)"
        rows.append({
            "signal": signal,
            "symbol": sym, "name": name_map.get(sym, sym), "sector": sector_map.get(sym, ""),
            "close": round(float(last["close"]), 2),
            "ema10": round(float(last["ema1"]), 2),
            "ema20": round(float(last["ema2"]), 2),
            "sma40": round(float(last["trend"]), 2),
            "pct_vs_sma40": round((float(last["close"]) / float(last["trend"]) - 1) * 100, 2),
        })

    order = {"Entry": 0, "Exit (Sell)": 1, "Exit (Close)": 2}
    rows.sort(key=lambda r: (order[r["signal"]], -r["pct_vs_sma40"]))
    return {"label": "SmartMoney", "push_rows": rows, "scanned": scanned, "skipped": len(skipped)}, None


# ── weekendInvesting ─────────────────────────────────────────────────────────

WI_TOP_N = 20
WI_LOOKBACK_WEEKS = 52
WI_FETCH_MONTHS_BUFFER = 15
WI_WATCHLIST_EXTRA = 20


def _wi_resample_weekly(daily_df):
    daily_df = daily_df.set_index("date")
    weekly = daily_df.resample("W-FRI").agg({"Close": "last"}).dropna()
    if len(weekly) and daily_df.index.max() < weekly.index[-1] - timedelta(days=4):
        weekly = weekly.iloc[:-1]
    return weekly


def _wi_compute_rank_row(weekly):
    if len(weekly) < WI_LOOKBACK_WEEKS + 4:
        return None
    close = weekly["Close"]
    last_close = close.iloc[-1]
    base_close = close.iloc[-1 - WI_LOOKBACK_WEEKS]
    if pd.isna(last_close) or pd.isna(base_close) or base_close <= 0:
        return None
    roc_1y = (last_close / base_close - 1) * 100
    return {
        "as_of": weekly.index[-1].strftime("%Y-%m-%d"),
        "close": round(last_close, 2),
        "close_52w_ago": round(base_close, 2),
        "roc_1y_pct": round(roc_1y, 2),
        "weeks_of_history": len(weekly),
    }


def _run_weekend_investing(symbols, name_map, sector_map):
    start = (date.today() - timedelta(days=30 * WI_FETCH_MONTHS_BUFFER)).isoformat()
    # 2026-09-14 — reads the shared nse750PriceCache; see that cache's own module comment.
    daily = _price_cache_read(symbols, start)
    if daily is None:
        return None, "no data fetched from yfinance"

    rows, skipped = [], []
    for sym, g in daily.groupby("symbol"):
        weekly = _wi_resample_weekly(g[["date", "Close"]])
        res = _wi_compute_rank_row(weekly)
        if res is None:
            skipped.append(sym)
            continue
        res["symbol"] = sym
        res["name"] = name_map.get(sym, sym)
        res["sector"] = sector_map.get(sym, "")
        rows.append(res)

    rows.sort(key=lambda r: -r["roc_1y_pct"])
    for i, r in enumerate(rows, 1):
        r["rank"] = i
    top20 = rows[:WI_TOP_N]
    watchlist = rows[WI_TOP_N:WI_TOP_N + WI_WATCHLIST_EXTRA]
    return {"label": "weekendInvesting", "push_rows": top20 + watchlist, "scanned": len(rows), "skipped": len(skipped)}, None


# ── quantBollinger ───────────────────────────────────────────────────────────

QB_MID_WINDOW = 55
QB_BAND_SD = 3.7
QB_TRAIL_MA_WEEKS = 34
QB_ATR_WINDOW = 14
QB_ATR_MULT = 1.8
QB_INITIAL_STOP_PCT = 0.20
QB_MAX_PORTFOLIO = 25
QB_MIN_HISTORY_WEEKS = QB_MID_WINDOW + 15
QB_FETCH_YEARS = 4


def _qb_resample_weekly(daily_df):
    daily_df = daily_df.set_index("date")
    weekly = daily_df.resample("W-FRI").agg({"Close": "last", "High": "max", "Low": "min"})
    weekly = weekly.dropna(how="all")
    if len(weekly) and daily_df.index.max() < weekly.index[-1] - timedelta(days=4):
        weekly = weekly.iloc[:-1]
    return weekly


def _qb_compute_signal(weekly):
    if len(weekly) < QB_MIN_HISTORY_WEEKS:
        return None
    close = weekly["Close"]
    mid = close.rolling(QB_MID_WINDOW).mean()
    std = close.rolling(QB_MID_WINDOW).std()
    upper = mid + QB_BAND_SD * std
    ma34 = close.rolling(QB_TRAIL_MA_WEEKS).mean()

    prev_close = close.shift(1)
    tr = pd.concat([
        weekly["High"] - weekly["Low"],
        (weekly["High"] - prev_close).abs(),
        (weekly["Low"] - prev_close).abs(),
    ], axis=1).max(axis=1)
    atr = tr.rolling(QB_ATR_WINDOW).mean()

    last_close = close.iloc[-1]
    last_upper = upper.iloc[-1]
    last_mid = mid.iloc[-1]
    last_std = std.iloc[-1]
    last_ma34 = ma34.iloc[-1]
    last_atr = atr.iloc[-1]
    if pd.isna(last_upper) or pd.isna(last_ma34) or pd.isna(last_atr):
        return None

    signal = last_close > last_upper
    rs55 = None
    if len(close) > QB_MID_WINDOW:
        base = close.iloc[-QB_MID_WINDOW - 1]
        if base and not pd.isna(base) and base > 0:
            rs55 = round((last_close / base - 1) * 100, 2)

    chandelier = last_close - QB_ATR_MULT * last_atr
    initial_stop = last_close * (1 - QB_INITIAL_STOP_PCT)
    return {
        "as_of": weekly.index[-1].strftime("%Y-%m-%d"),
        "close": round(last_close, 2),
        "sma55": round(last_mid, 2),
        "std55": round(last_std, 2),
        "upper_band": round(last_upper, 2),
        "pct_above_band": round((last_close / last_upper - 1) * 100, 2),
        "signal": bool(signal),
        "rs55_pct": rs55,
        "sma34": round(last_ma34, 2),
        "pct_vs_sma34": round((last_close / last_ma34 - 1) * 100, 2),
        "atr14": round(last_atr, 2),
        "chandelier_stop": round(chandelier, 2),
        "initial_stop_20pct": round(initial_stop, 2),
        "weeks_of_history": len(weekly),
    }


def _run_quant_bollinger(symbols, name_map, sector_map):
    start = (date.today() - timedelta(days=365 * QB_FETCH_YEARS)).isoformat()
    # 2026-09-14 — reads the shared nse750PriceCache; see that cache's own module comment.
    daily = _price_cache_read(symbols, start, need_hl=True)
    if daily is None:
        return None, "no data fetched from yfinance"

    rows, skipped = [], []
    for sym, g in daily.groupby("symbol"):
        weekly = _qb_resample_weekly(g[["date", "Close", "High", "Low"]])
        res = _qb_compute_signal(weekly)
        if res is None:
            skipped.append(sym)
            continue
        res["symbol"] = sym
        res["name"] = name_map.get(sym, sym)
        res["sector"] = sector_map.get(sym, "")
        rows.append(res)

    signals = [r for r in rows if r["signal"]]
    signals.sort(key=lambda r: (r["rs55_pct"] is None, -(r["rs55_pct"] or -999)))
    kept = signals[:QB_MAX_PORTFOLIO]
    return {"label": "quantBollinger", "push_rows": kept, "scanned": len(rows), "skipped": len(skipped)}, None


# ── nseScreener ──────────────────────────────────────────────────────────────
#
# Day/Week/Month/3Month/Year % change + Wilder RSI(D/W/M) + 3-week-
# green flag, ported from ~/.claude/skills/NseScreener/scripts/
# nse_screener.py. One deliberate deviation from that script (and from
# this file's own RS/momentum_screeners naming — this section is
# "_nse_" not "_ns_" to avoid colliding with the unrelated NSE_
# constants elsewhere): the original does 3 SEPARATE yfinance pulls
# (daily/weekly/monthly intervals) per run. Three full 750-ticker bulk
# downloads back to back risked actually exceeding Vercel's 300s cap
# outright (each of the 4 single-fetch screeners already took ~90-100s
# alone) — a silent kill with no partial result, worse than a small
# fidelity gap. So this fetches ONE 5-year daily series (covers both
# the 2y window the original's weekly fetch used and the 5y window its
# monthly fetch used) and derives weekly/monthly via pandas resample
# instead — same "resample from one daily fetch" technique
# weekendInvesting/quantBollinger/myLongTermInvestingStrategy already
# use in this same file. Verified live (2026-08-30, TITAN) that
# resampled Close values match yfinance's own native weekly/monthly
# bars — both are just "last close in the period", so the numbers
# don't move, only the network cost does (1 download instead of 3).

NSE_RSI_MIN_DAILY = 30
NSE_RSI_MIN_WEEKLY = 20
NSE_RSI_MIN_MONTHLY = 15
NSE_FETCH_YEARS = 5
NSE_STALE_DAYS = 5  # matches build_row()'s own staleness guard


def _nse_wilder_rsi(series, length=14):
    delta = series.diff()
    gain = delta.clip(lower=0)
    loss = -delta.clip(upper=0)
    avg_gain = gain.iloc[1:length + 1].mean()
    avg_loss = loss.iloc[1:length + 1].mean()
    for g, l in zip(gain.iloc[length + 1:], loss.iloc[length + 1:]):
        avg_gain = (avg_gain * (length - 1) + g) / length
        avg_loss = (avg_loss * (length - 1) + l) / length
    if avg_loss == 0:
        return 100.0
    return round(100 - 100 / (1 + avg_gain / avg_loss), 2)


def _nse_pct(cd, idx):
    if len(cd) > abs(idx):
        old = float(cd.iloc[idx])
        current = float(cd.iloc[-1])
        return round((current - old) / old * 100, 2) if old else None
    return None


def _nse_pct_since(cd, offset):
    current_date = cd.index[-1]
    current = float(cd.iloc[-1])
    target = current_date - offset
    past = cd[cd.index <= target]
    if past.empty:
        return None
    old = float(past.iloc[-1])
    return round((current - old) / old * 100, 2) if old else None


def _nse_build_row(symbol, name, sector, cd, cw, cm):
    if cd is None or len(cd) < 20:
        return None
    last_date = cd.index[-1].date()
    if (date.today() - last_date).days > NSE_STALE_DAYS:
        return None

    rsi_w, green_3w = None, False
    if cw is not None and len(cw) >= NSE_RSI_MIN_WEEKLY:
        rsi_w = _nse_wilder_rsi(cw)
    if cw is not None and len(cw) >= 4:
        green_3w = bool(all(float(cw.iloc[i]) > float(cw.iloc[i - 1]) for i in [-3, -2, -1]))

    rsi_m = _nse_wilder_rsi(cm) if (cm is not None and len(cm) >= NSE_RSI_MIN_MONTHLY) else None

    return {
        "symbol": symbol, "name": name, "sector": sector,
        "price": round(float(cd.iloc[-1]), 2),
        "as_of": last_date.isoformat(),
        "change_pct": _nse_pct(cd, -2),
        "weekly_pct": _nse_pct(cd, -6),
        "monthly_pct": _nse_pct_since(cd, pd.DateOffset(months=1)),
        "three_month_pct": _nse_pct_since(cd, pd.DateOffset(months=3)),
        "yearly_pct": _nse_pct_since(cd, pd.DateOffset(years=1)),
        "rsi_d": _nse_wilder_rsi(cd) if len(cd) >= NSE_RSI_MIN_DAILY else None,
        "rsi_w": rsi_w,
        "rsi_m": rsi_m,
        "three_week_green": green_3w,
    }


def _run_nse_screener(symbols, name_map, sector_map):
    start = (date.today() - timedelta(days=365 * NSE_FETCH_YEARS)).isoformat()
    # 2026-09-14 — reads the shared nse750PriceCache; see that cache's own module comment.
    daily = _price_cache_read(symbols, start)
    if daily is None:
        return None, "no data fetched from yfinance"

    rows, skipped = [], []
    for sym, g in daily.groupby("symbol"):
        cd = g.set_index("date")["Close"]
        cw = cd.resample("W-FRI").last().dropna()
        cm = cd.resample("ME").last().dropna()
        r = _nse_build_row(sym, name_map.get(sym, sym), sector_map.get(sym, ""), cd, cw, cm)
        if r is None:
            skipped.append(sym)
            continue
        rows.append(r)

    rows.sort(key=lambda r: -(r["change_pct"] or -999))
    return {"label": "NSE Screener", "push_rows": rows, "scanned": len(rows), "skipped": len(skipped)}, None


# ── sectorAlpha ──────────────────────────────────────────────────────────────
#
# Sector rotation screen: alpha (sector return minus NIFTY 500 return)
# across 1M/3M/6M/1Y for NSE's canonical sectors — added 2026-08-30 at
# Harish's request after a Vijay Thakkar video ("Monthly Analysis"
# series) on identifying strong sectors; the video's transcript wasn't
# actually reachable (no tool here can pull YouTube captions), so the
# exact definition was confirmed directly with Harish instead of
# guessed at: alpha = sector return - NIFTY 500 return, same
# methodology his existing SectorRelativeStrength skill already uses
# (that skill's 1W/1M/3M/6M, extended here to 1M/3M/6M/1Y per his ask).
#
# Data source is the one real deviation from that skill: it reads
# sector INDEX prices from Zerodha Kite (Harish's private, authenticated
# API — not something to run from Vercel). Checked live before building
# anything: yfinance's own NSE sectoral INDEX tickers (^CNXAUTO,
# ^CNXFMCG, etc.) are stale — several hadn't updated in 6+ weeks when
# checked. Liquid NSE-listed sector ETFs (BANKBEES, ITBEES, PHARMABEES,
# ...) have fresh daily data instead, same as any stock, so those are
# the sector proxy here. Coverage is deliberately incomplete rather
# than papered over: Realty, Media, and Consumer Durables have no
# liquid tradeable ETF on NSE, and the one Chemicals ETF found had only
# 21 days of listing history (not enough for a 1Y return) — all four
# are simply left out rather than estimated from a shakier proxy, same
# "don't compute on data you don't trust" principle as the ENTERO fix
# in nseScreener above.

SECTOR_ETF_TICKERS = {
    "Auto": "AUTOIETF.NS",
    "Bank": "BANKBEES.NS",
    "PSU Bank": "PSUBNKBEES.NS",
    "Private Bank": "PVTBANIETF.NS",
    "Financial Services": "FINIETF.NS",
    "FMCG": "FMCGIETF.NS",
    "IT": "ITBEES.NS",
    "Metal": "METALIETF.NS",
    "Pharma": "PHARMABEES.NS",
    "Healthcare": "HEALTHIETF.NS",
    "Oil & Gas": "OILIETF.NS",
    "Infrastructure": "INFRAIETF.NS",
    # Added 2026-08-30 after Harish pointed at NSE's thematic-indices page
    # (nseindia.com itself times out to any fetch here — same bot-
    # protection this codebase already worked around via the archives.
    # subdomain elsewhere — so these were found by testing candidate
    # NSE-listed ETF tickers against yfinance directly, same method as
    # the original 12). Realty in particular was one of the three
    # sectors excluded outright when this screener first shipped —
    # MOREALTY.NS (listed Mar 2024, 600+ days of history) closes that
    # gap. Energy/Services/Capital Markets ETFs were found too but
    # excluded — each had well under a year of listing history (147-213
    # days), not enough for a trustworthy 1Y return; revisit once they
    # age past SEC_MIN_HISTORY_DAYS. Media and Consumer Durables still
    # have no liquid ETF found.
    "Commodities": "COMMOIETF.NS",
    "Consumption": "CONSUMIETF.NS",
    "MNC": "MNC.NS",
    "Manufacturing": "MAKEINDIA.NS",
    "EV & New Age Auto": "EVINDIA.NS",
    "Defence": "GROWWDEFNC.NS",
    "CPSE": "CPSEETF.NS",
    "Realty": "MOREALTY.NS",
    # Added same day, on request — Mirae Asset's is the only real
    # Internet-sector ETF found (NETF.NS looked promising by name but
    # is actually Tata's plain Nifty 50 ETF, a ticker-guess false
    # positive, discarded). Only listed Sep 2025, so it clears
    # SEC_MIN_HISTORY_DAYS but doesn't have a full year yet — its 1Y
    # alpha will read "—" until its first anniversary; 1M/3M/6M work now.
    "Internet": "INTERNET.NS",
    # Added 2026-09-06 from Harish's own TradingView "ETFs" watchlist
    # (tradingview.com/watchlists/72838035) — 5 themes his watchlist
    # tracks that this file didn't cover yet, all Groww/Motilal Oswal
    # thematic ETFs (confirmed live reachable via yfinance before
    # adding, same as every ticker in this dict). Capital Markets and
    # Power are freshly listed (104/222 days as of the date added) —
    # under SEC_MIN_HISTORY_DAYS for now, so they'll simply be skipped
    # (same "skipped.append(sector); continue" path every under-aged
    # ticker already takes below) until they age in, same as Internet's
    # own early days above. Railways and Tourism & Hospitality already
    # clear the 1Y bar. Chemicals is close (236 days) but not there yet.
    "Railways": "GROWWRAIL.NS",
    "Chemicals": "GROWWCHEM.NS",
    "Power": "GROWWPOWER.NS",
    "Tourism & Hospitality": "MOTOUR.NS",
    "Capital Markets": "MOCAPITAL.NS",
}
SEC_BENCHMARK_TICKER = "^CRSLDX"  # NIFTY 500 — same benchmark as Nifty500RelativeStrength above
SEC_FETCH_YEARS = 2  # comfortably covers the 1Y lookback + MIN_HISTORY check
# 2026-08-30: rebalanced to fold in rs_1w (Harish: "why 1W score not
# considered?" — his own choice of the three options offered, keeping
# the original recency-weighted shape but trimming 1M/6M/1Y to make
# room). Was {rs_1m: 0.40, rs_3m: 0.30, rs_6m: 0.20, rs_1y: 0.10} before
# rs_1w existed as a column at all — this DOES shift every sector's
# already-live rs_score/rank, done deliberately this time (not silently).
SEC_WEIGHTS = {"rs_1w": 0.10, "rs_1m": 0.35, "rs_3m": 0.30, "rs_6m": 0.15, "rs_1y": 0.10}
SEC_MIN_HISTORY_DAYS = 250  # need close to a year of real data to be scoreable at all


def _sec_fetch_series(ticker, start_iso):
    df = yf.download(ticker, start=start_iso, interval="1d", progress=False, auto_adjust=True)
    if isinstance(df.columns, pd.MultiIndex):
        df.columns = df.columns.get_level_values(0)
    df = df[["Close"]].dropna()
    df.index.name = "date"
    return df.reset_index()


def _sec_to_records(df_slice):
    out = []
    for _, row in df_slice.sort_values("date").iterrows():
        d = row["date"]
        d = d.date() if hasattr(d, "date") else d
        out.append({"date": d.isoformat() if hasattr(d, "isoformat") else str(d), "close": float(row["Close"])})
    return out


def _sec_nearest_on_or_before(data, target_date):
    best = None
    for row in data:
        d = datetime.strptime(row["date"], "%Y-%m-%d").date()
        if d <= target_date:
            if best is None or d > datetime.strptime(best["date"], "%Y-%m-%d").date():
                best = row
    return best


def _sec_pct(a, b):
    if a is None or b is None or b == 0:
        return None
    return round((a / b - 1) * 100, 2)


def _sec_returns_for(data, last_date):
    data = sorted(data, key=lambda r: r["date"])
    last = data[-1]
    w1 = _sec_nearest_on_or_before(data, last_date - timedelta(days=7))
    m1 = _sec_nearest_on_or_before(data, last_date - timedelta(days=30))
    m3 = _sec_nearest_on_or_before(data, last_date - timedelta(days=90))
    m6 = _sec_nearest_on_or_before(data, last_date - timedelta(days=180))
    y1 = _sec_nearest_on_or_before(data, last_date - timedelta(days=365))
    return {
        "last_close": last["close"], "last_date": last["date"],
        # r_1w added 2026-08-30 for sectorStockAlpha's "weekly alpha"
        # column — sectorAlpha (this helper's other caller) doesn't
        # read this key at all, so its own rows/rs_score are unaffected.
        "r_1w": _sec_pct(last["close"], w1["close"] if w1 else None),
        "r_1m": _sec_pct(last["close"], m1["close"] if m1 else None),
        "r_3m": _sec_pct(last["close"], m3["close"] if m3 else None),
        "r_6m": _sec_pct(last["close"], m6["close"] if m6 else None),
        "r_1y": _sec_pct(last["close"], y1["close"] if y1 else None),
        "data": data, "span_days": (datetime.strptime(data[-1]["date"], "%Y-%m-%d").date()
                                     - datetime.strptime(data[0]["date"], "%Y-%m-%d").date()).days,
    }


def _run_sector_alpha(symbols, name_map, sector_map):
    """Ignores symbols/name_map/sector_map (the NSE-750 universe) — this
    screener has its own fixed, small list of sector ETF tickers, not
    the per-stock universe every other screener in this file scans."""
    start = (date.today() - timedelta(days=365 * SEC_FETCH_YEARS)).isoformat()
    # 2026-09-14 — reads the shared benchmarkNse500 cache instead of an
    # independent fetch (see that screener's own module comment). Same
    # {"date","close"} shape _sec_to_records/_sec_returns_for always
    # expected, so nothing downstream of this line changed.
    bench_data = _bench_cache_read("1d")
    if not bench_data:
        return None, "no benchmark data in shared cache yet (benchmarkNse500 hasn't run)"
    last_date = datetime.strptime(bench_data[-1]["date"], "%Y-%m-%d").date()
    bench = _sec_returns_for(bench_data, last_date)

    rows, skipped = [], []
    for sector, ticker in SECTOR_ETF_TICKERS.items():
        try:
            df = _sec_fetch_series(ticker, start)
        except Exception:
            skipped.append(sector)
            continue
        if df.empty:
            skipped.append(sector)
            continue
        data = sorted(_sec_to_records(df), key=lambda r: r["date"])
        s = _sec_returns_for(data, last_date)
        if s["span_days"] < SEC_MIN_HISTORY_DAYS:
            skipped.append(sector)
            continue

        # rs_1w added 2026-08-30 ("also for sector alpha tab"), folded
        # into rs_score's weighting the same day per Harish's own
        # follow-up ("why 1W score not considered?") — see SEC_WEIGHTS.
        rs_1w = None if s["r_1w"] is None or bench["r_1w"] is None else round(s["r_1w"] - bench["r_1w"], 2)
        rs_1m = None if s["r_1m"] is None or bench["r_1m"] is None else round(s["r_1m"] - bench["r_1m"], 2)
        rs_3m = None if s["r_3m"] is None or bench["r_3m"] is None else round(s["r_3m"] - bench["r_3m"], 2)
        rs_6m = None if s["r_6m"] is None or bench["r_6m"] is None else round(s["r_6m"] - bench["r_6m"], 2)
        rs_1y = None if s["r_1y"] is None or bench["r_1y"] is None else round(s["r_1y"] - bench["r_1y"], 2)

        rs_parts = {"rs_1w": rs_1w, "rs_1m": rs_1m, "rs_3m": rs_3m, "rs_6m": rs_6m, "rs_1y": rs_1y}
        available = {k: v for k, v in rs_parts.items() if v is not None}
        if not available:
            skipped.append(sector)
            continue
        wsum = sum(SEC_WEIGHTS[k] for k in available)
        rs_score = round(sum(v * SEC_WEIGHTS[k] for k, v in available.items()) / wsum, 2)

        stock_by_date = {r["date"]: r["close"] for r in s["data"]}
        bench_by_date = {r["date"]: r["close"] for r in bench["data"]}
        common_dates = sorted(d for d in stock_by_date if d in bench_by_date)
        if common_dates:
            base_ratio = stock_by_date[common_dates[0]] / bench_by_date[common_dates[0]]
            rs_line_vals = [(stock_by_date[d] / bench_by_date[d]) / base_ratio * 100 for d in common_dates]
            rs_new_high = rs_line_vals[-1] >= max(rs_line_vals)
        else:
            rs_new_high = False

        rows.append({
            # "sector_name", not "sector" — GenericTable auto-shows a
            # sector-filter dropdown for any row shape with a "sector"
            # field, which makes no sense here since each row already
            # IS one distinct sector, not a stock classified into one.
            "sector_name": sector, "ticker": ticker.replace(".NS", ""),
            "price": s["last_close"], "as_of": s["last_date"],
            "r_1m": s["r_1m"], "r_3m": s["r_3m"], "r_6m": s["r_6m"], "r_1y": s["r_1y"],
            "rs_1w": rs_1w, "rs_1m": rs_1m, "rs_3m": rs_3m, "rs_6m": rs_6m, "rs_1y": rs_1y,
            "rs_score": rs_score, "rs_new_high": rs_new_high,
        })

    rows.sort(key=lambda r: -r["rs_score"])
    n = len(rows)
    for i, r in enumerate(rows, 1):
        r["rank"] = i
        r["zone"] = "Leader" if i <= max(1, n // 3) else ("Laggard" if i > n - max(1, n // 3) else "Middle")
    return {"label": "Sector Alpha", "push_rows": rows, "scanned": len(rows), "skipped": len(skipped)}, None


# ── sectorStockAlpha ─────────────────────────────────────────────────────────
#
# Which stocks are beating THEIR OWN sector's return — the drill-down
# sectorAlpha above doesn't give: stock alpha = stock return minus its
# sector's average return, same 1M/3M/6M/1Y windows. Added 2026-08-30
# right after sectorAlpha, at Harish's request ("video also shows
# internal stocks in each sector showing alpha against the sector
# returns over same time period").
#
# Deliberately does NOT reuse sectorAlpha's 12 ETF-branded sectors —
# checked with Harish first: those are Nifty-INDEX groupings (Pharma
# and Healthcare are two separate indices; Bank splits into PSU/
# Private; Infrastructure is a cross-sector theme with no constituent
# list at all), and none of that maps cleanly onto the NSE-750
# universe's own "Industry" tag every stock already carries elsewhere
# in this file (sector_map, from the same NSE-archives CSV RS/LTIS/WI/
# QB/nseScreener all already fetch) — that tag lumps Pharma+Healthcare
# into one "Healthcare" industry, doesn't distinguish PSU vs Private
# banks, etc. Forcing stocks into the ETF-sector list would mean
# silently misclassifying or dropping most of the universe.
#
# So this uses a DIFFERENT, self-consistent "sector" definition just
# for this screener: NSE's own Industry tag, with each industry's
# "return" computed bottom-up as the plain average of its own
# constituent stocks' returns (only industries with at least
# SSA_MIN_STOCKS_PER_SECTOR scoreable stocks are used at all) — no ETL
# ticker, no mapping guesswork, full coverage of every real industry
# in the universe rather than just the 12 with a liquid ETF proxy.
#
# Theme groups (added same day, on request; Internet + Tourism &
# Hospitality added 2026-09-06): Defence, Manufacturing, Internet, and
# Tourism & Hospitality are cross-industry THEMES (a defence stock
# might be tagged Capital Goods or IT by industry; an internet-first
# company like Zomato/ETERNAL or Nykaa/FSN gets NSE's broader "Consumer
# Services" tag; a themed constituent list cuts across several
# industries at once), so they can't be built the industry-average way
# at all — there's no single-industry bucket to average into. Instead
# these use each theme's REAL NSE index constituent list (found live on
# the archives. subdomain — nseindia.com's main site times out to any
# fetch here, same as usual, but the static archives host works, same
# trick this file already uses for the Total Market list) and compare
# each constituent's own return against that THEME'S ETF return
# (SECTOR_ETF_TICKERS' GROWWDEFNC.NS/MAKEINDIA.NS/INTERNET.NS/MOTOUR.NS
# — same tickers sectorAlpha already uses, so the tabs agree on what
# each theme means). A stock CAN appear twice — once under its
# industry, once under a theme it also belongs to — that's not a bug, a
# stock genuinely can be both. MNC/Commodities/Consumption/CPSE/EV & New
# Age Auto were also asked for but have no discoverable constituent-
# list filename on the archives host (several naming patterns tried,
# all 404) — left out rather than guessed at; Infrastructure, Railways,
# and Capital Markets (checked 2026-09-06, "not only internet, also
# others which might have mapped and not matching") hit the same
# 404-on-every-naming-pattern dead end.

SSA_FETCH_YEARS = 2
SSA_MIN_HISTORY_DAYS = 250  # ~1Y of real data to be scoreable at all
SSA_MIN_STOCKS_PER_SECTOR = 3  # need at least this many scoreable stocks for a sector average to mean anything
# 2026-08-30: rebalanced to fold in alpha_1w — same rationale/weights
# as SEC_WEIGHTS above (Harish: "why 1W score not considered?").
SSA_WEIGHTS = {"alpha_1w": 0.10, "alpha_1m": 0.35, "alpha_3m": 0.30, "alpha_6m": 0.15, "alpha_1y": 0.10}

SSA_THEME_INDEX_URLS = {
    "Defence": "https://archives.nseindia.com/content/indices/ind_niftyindiadefence_list.csv",
    "Manufacturing": "https://archives.nseindia.com/content/indices/ind_niftyindiamanufacturing_list.csv",
    # Added 2026-09-06 — "some are mapped to consumer services when
    # actual company is linked to internet" (Harish, after cross-
    # checking his TradingView ETF watchlist's constituents). NSE's own
    # Industry tag lumps internet-first companies (Zomato/ETERNAL,
    # Nykaa/FSN, Swiggy, Paytm, PolicyBazaar, ...) under "Consumer
    # Services" — real, but the coarser of two true classifications;
    # this theme (same pattern as Defence/Manufacturing above) uses the
    # REAL constituent list of the index INTERNET.NS actually tracks —
    # confirmed live: it's called "Nifty India Digital" on NSE's own
    # archives host, not "Nifty India Internet" (that exact filename
    # 404s; this is the real one) — 51 members, includes exactly the
    # companies above. A stock still appears under its NSE industry too
    # (e.g. ETERNAL both under "Consumer Services" and this theme) —
    # not a bug, same as Defence/Manufacturing already work; a company
    # genuinely can belong to both a broad industry classification and
    # a narrower cross-industry theme.
    "Internet": "https://archives.nseindia.com/content/indices/ind_niftyindiadigital_list.csv",
    # Added 2026-09-06, same request extended to every ETF-mapped
    # sector, not just Internet — checked each of the 5 newly-added
    # (2026-09-06) TradingView-watchlist themes for a real NSE
    # constituent list. Only Tourism & Hospitality has one ("Nifty
    # India Tourism" — 15 members: hotels, QSR, aviation, travel
    # agencies), confirmed live. Railways, Capital Markets, and
    # Infrastructure (already asked about in the original round, per
    # the module comment below) have no discoverable filename on the
    # archives host either — several patterns tried, all 404 — so they
    # stay without a theme override, same as MNC/Commodities/
    # Consumption/CPSE/EV & New Age Auto below.
    "Tourism & Hospitality": "https://archives.nseindia.com/content/indices/ind_niftyindiatourism_list.csv",
}


def _ssa_sector_avg(vals):
    vals = [v for v in vals if v is not None]
    return round(sum(vals) / len(vals), 2) if vals else None


def _ssa_fetch_theme_symbols(url):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        text = resp.read().decode("utf-8")
    rows = list(csv.DictReader(io.StringIO(text)))
    return {r["Symbol"].strip() for r in rows}


def _ssa_build_rows(symbols, name_map, sector_map):
    """Core per-stock alpha-vs-sector computation — shared by
    _run_sector_stock_alpha (the full list) and _run_technical_summary
    (a sector-leaders-only digest, added 2026-09-06). Unlike most pairs
    of screeners in this file (deliberately kept independent, see
    api/_multibagger.py's own comment on that), these two are meant to
    always agree on what a stock's alpha actually is — technicalSummary
    is a FILTER of this same computation, not an independent screen —
    so this is factored out rather than duplicated. Returns (rows,
    skipped); NOT sorted/ranked — each caller ranks it their own way."""
    start = (date.today() - timedelta(days=365 * SSA_FETCH_YEARS)).isoformat()
    # 2026-09-14 — reads the shared nse750PriceCache; see that cache's own module comment.
    daily = _price_cache_read(symbols, start)
    if daily is None:
        return None, None

    per_stock = {}
    for sym, g in daily.groupby("symbol"):
        recs = _rs_to_records(g)
        if not recs:
            continue
        last_date = datetime.strptime(recs[-1]["date"], "%Y-%m-%d").date()
        r = _sec_returns_for(recs, last_date)
        if r["span_days"] < SSA_MIN_HISTORY_DAYS:
            continue
        per_stock[sym] = r

    by_sector = {}
    for sym, r in per_stock.items():
        sec = sector_map.get(sym) or "Unknown"
        by_sector.setdefault(sec, []).append(r)

    sector_returns = {}
    for sec, items in by_sector.items():
        if len(items) < SSA_MIN_STOCKS_PER_SECTOR:
            continue
        sector_returns[sec] = {
            "r_1w": _ssa_sector_avg([r["r_1w"] for r in items]),
            "r_1m": _ssa_sector_avg([r["r_1m"] for r in items]),
            "r_3m": _ssa_sector_avg([r["r_3m"] for r in items]),
            "r_6m": _ssa_sector_avg([r["r_6m"] for r in items]),
            "r_1y": _ssa_sector_avg([r["r_1y"] for r in items]),
        }

    rows, skipped = [], []
    for sym, r in per_stock.items():
        sec = sector_map.get(sym) or "Unknown"
        sec_ret = sector_returns.get(sec)
        if sec_ret is None:
            skipped.append(sym)  # sector had too few scoreable stocks to average
            continue

        # alpha_1w added 2026-08-30 ("add weekly alpha column"), folded
        # into alpha_score's weighting the same day per Harish's own
        # follow-up ("why 1W score not considered?") — see SSA_WEIGHTS.
        alpha_1w = None if r["r_1w"] is None or sec_ret["r_1w"] is None else round(r["r_1w"] - sec_ret["r_1w"], 2)
        alpha_1m = None if r["r_1m"] is None or sec_ret["r_1m"] is None else round(r["r_1m"] - sec_ret["r_1m"], 2)
        alpha_3m = None if r["r_3m"] is None or sec_ret["r_3m"] is None else round(r["r_3m"] - sec_ret["r_3m"], 2)
        alpha_6m = None if r["r_6m"] is None or sec_ret["r_6m"] is None else round(r["r_6m"] - sec_ret["r_6m"], 2)
        alpha_1y = None if r["r_1y"] is None or sec_ret["r_1y"] is None else round(r["r_1y"] - sec_ret["r_1y"], 2)

        parts = {"alpha_1w": alpha_1w, "alpha_1m": alpha_1m, "alpha_3m": alpha_3m, "alpha_6m": alpha_6m, "alpha_1y": alpha_1y}
        available = {k: v for k, v in parts.items() if v is not None}
        if not available:
            skipped.append(sym)
            continue
        wsum = sum(SSA_WEIGHTS[k] for k in available)
        alpha_score = round(sum(v * SSA_WEIGHTS[k] for k, v in available.items()) / wsum, 2)

        rows.append({
            "symbol": sym, "name": name_map.get(sym, sym), "sector": sec,
            "price": r["last_close"], "as_of": r["last_date"],
            "r_1m": r["r_1m"], "r_3m": r["r_3m"], "r_6m": r["r_6m"], "r_1y": r["r_1y"],
            "alpha_1w": alpha_1w, "alpha_1m": alpha_1m, "alpha_3m": alpha_3m, "alpha_6m": alpha_6m, "alpha_1y": alpha_1y,
            "alpha_score": alpha_score,
        })

    # Theme groups (Defence/Manufacturing) — see the module comment
    # above for why these can't be built the industry-average way. A
    # constituent can be missing from per_stock (delisted, insufficient
    # history) without failing the whole theme — just skipped like any
    # other stock.
    for theme, url in SSA_THEME_INDEX_URLS.items():
        etf_ticker = SECTOR_ETF_TICKERS.get(theme)
        if not etf_ticker:
            continue
        try:
            members = _ssa_fetch_theme_symbols(url)
            theme_df = _sec_fetch_series(etf_ticker, start)
        except Exception:
            skipped.append(f"[theme:{theme}] fetch failed")
            continue
        if theme_df.empty:
            skipped.append(f"[theme:{theme}] no ETF data")
            continue
        theme_data = sorted(_sec_to_records(theme_df), key=lambda r: r["date"])
        theme_last_date = datetime.strptime(theme_data[-1]["date"], "%Y-%m-%d").date()
        theme_ret = _sec_returns_for(theme_data, theme_last_date)

        for sym in members:
            r = per_stock.get(sym)
            if r is None:
                skipped.append(sym)
                continue
            alpha_1w = None if r["r_1w"] is None or theme_ret["r_1w"] is None else round(r["r_1w"] - theme_ret["r_1w"], 2)
            alpha_1m = None if r["r_1m"] is None or theme_ret["r_1m"] is None else round(r["r_1m"] - theme_ret["r_1m"], 2)
            alpha_3m = None if r["r_3m"] is None or theme_ret["r_3m"] is None else round(r["r_3m"] - theme_ret["r_3m"], 2)
            alpha_6m = None if r["r_6m"] is None or theme_ret["r_6m"] is None else round(r["r_6m"] - theme_ret["r_6m"], 2)
            alpha_1y = None if r["r_1y"] is None or theme_ret["r_1y"] is None else round(r["r_1y"] - theme_ret["r_1y"], 2)
            parts = {"alpha_1w": alpha_1w, "alpha_1m": alpha_1m, "alpha_3m": alpha_3m, "alpha_6m": alpha_6m, "alpha_1y": alpha_1y}
            available = {k: v for k, v in parts.items() if v is not None}
            if not available:
                skipped.append(sym)
                continue
            wsum = sum(SSA_WEIGHTS[k] for k in available)
            alpha_score = round(sum(v * SSA_WEIGHTS[k] for k, v in available.items()) / wsum, 2)
            rows.append({
                "symbol": sym, "name": name_map.get(sym, sym), "sector": theme,
                "price": r["last_close"], "as_of": r["last_date"],
                "r_1m": r["r_1m"], "r_3m": r["r_3m"], "r_6m": r["r_6m"], "r_1y": r["r_1y"],
                "alpha_1w": alpha_1w, "alpha_1m": alpha_1m, "alpha_3m": alpha_3m, "alpha_6m": alpha_6m, "alpha_1y": alpha_1y,
                "alpha_score": alpha_score,
            })

    return rows, skipped


def _run_sector_stock_alpha(symbols, name_map, sector_map):
    rows, skipped = _ssa_build_rows(symbols, name_map, sector_map)
    if rows is None:
        return None, "no data fetched from yfinance"
    rows.sort(key=lambda r: -r["alpha_score"])
    for i, r in enumerate(rows, 1):
        r["rank"] = i
    return {"label": "Stocks vs Sector", "push_rows": rows, "scanned": len(rows), "skipped": len(skipped)}, None


# ── technicalSummary ─────────────────────────────────────────────────────────
#
# Added 2026-09-06 at request — a condensed weekly digest of Stocks vs
# Sector's per-sector leader: exactly ONE stock per sector/theme (the
# highest alpha_score in that group), not that tab's full ~700-stock
# list across every sector. "just a summary of technical returns and
# performance only... it has a lot of data" was the framing — the
# fewer-rows, sector-leaders-only ask, not fewer columns (Stocks vs
# Sector's own columns are already pure technical returns/alpha, so
# this reuses that row shape as-is). Shares _ssa_build_rows rather than
# recomputing alpha a different way, so the two never disagree on what
# a stock's alpha actually is.
#
# Deliberately its own weekly cron (Saturday, matching the other
# weekly screeners) rather than a live-derived view of Stocks vs
# Sector's own daily-refreshed data — "should be only a weekly
# refresh" was explicit, and a purely-derived frontend view would
# update as often as the underlying daily data does, not weekly. Lives
# on its OWN standalone page (technical-summary), not a 16th Momentum
# Screeners tab — that page's tab strip was flagged as too cluttered
# the same day this was requested.

def _run_technical_summary(symbols, name_map, sector_map):
    rows, skipped = _ssa_build_rows(symbols, name_map, sector_map)
    if rows is None:
        return None, "no data fetched from yfinance"

    best_per_sector = {}
    for r in rows:
        sec = r["sector"]
        if sec not in best_per_sector or r["alpha_score"] > best_per_sector[sec]["alpha_score"]:
            best_per_sector[sec] = r

    leaders = list(best_per_sector.values())
    leaders.sort(key=lambda r: -r["alpha_score"])
    for i, r in enumerate(leaders, 1):
        r["rank"] = i
    return {"label": "Technical Summary", "push_rows": leaders, "scanned": len(rows), "skipped": len(skipped)}, None


# ── maBreakout ───────────────────────────────────────────────────────────────
#
# Stocks that recently crossed above (and have held above) the 200-day
# EMA or the 33-week EMA, without having run too far past it — added
# 2026-08-30 on request: "stocks above 500 Cr Market Cap, crossing
# 200DEMA or 33WEMA... or crossed and stays above... recently and
# consolidates... distance ... should not be more than 20% on upside."
# Three deliberate scope decisions, all confirmed with Harish before
# building rather than assumed:
#   - No market cap filter. There's no bulk NSE/yfinance source for
#     market cap across 750 stocks — getting it would mean 750
#     individual Screener.in fetches, far too slow/risky at that scale
#     (a lighter ~110-ticker Screener.in fetch already took 230s
#     elsewhere in this file). The NSE 750 (Nifty Total Market)
#     universe's own inclusion bar already excludes true microcaps in
#     practice, so this is likely close to a no-op anyway.
#   - "Consolidates" isn't a separate tightness/range test — the
#     "not more than 20% above the MA" cap IS the consolidation
#     definition (still basing near the line, not extended).
#   - "Recently" = within the last 8 weeks (MAB_RECENCY_WEEKS) since
#     the actual cross-up event, not just "currently above" (which
#     would also match a stock that's been trending for a year).
#
# Added 2026-09-11, then corrected same day: "its not a ceiling rule,
# its a rule to filter strong stocks which cross 200DEMA (in a day) or
# 33WEMA (end of week) with 5% strong move" — NOT a floor on how far
# CURRENT price sits above the EMA (that was the first, wrong reading).
# The 5% has to be the size of the actual crossing bar itself: the one
# day (for the 200D EMA) or one week (for the 33W EMA) where price
# went from below the line to above it must itself be a >5% up-move —
# a strong breakout candle, not a slow drift that happens to have
# left the line 5%+ behind by today. MAB_MIN_CROSS_MOVE_PCT. The
# existing 20% ceiling (MAB_MAX_PCT_ABOVE, current distance from the
# line, the original "not too extended" consolidation check from
# 2026-08-30) is unrelated and unchanged.
#
# EMAs are computed on OHLC4 = (Open+High+Low+Close)/4, not Close
# alone, per Harish's standing rule (feedback_ema_ohlc4_source.md) —
# but the above/below CHECK, and this crossing-bar move %, both compare
# real Close values, not OHLC4 against itself (same memory: "SMA/
# RSI/trigger comparisons stay on Close"). The weekly OHLC4 is built
# from real weekly O/H/L/C (first/max/min/last of the week), not an
# average of daily OHLC4 values — the standard way to build a weekly
# candle from daily bars.

MAB_FETCH_YEARS = 3
MAB_MIN_HISTORY_DAYS = 250
MAB_RECENCY_WEEKS = 8
MAB_MIN_CROSS_MOVE_PCT = 5.0  # the crossing day's/week's own Close-vs-prior-Close move, not current distance from the EMA
MAB_MAX_PCT_ABOVE = 20.0
MAB_DAILY_EMA_PERIOD = 200
MAB_WEEKLY_EMA_PERIOD = 33


def _mab_analyze(close, ohlc4, ema_period, recency_periods):
    """close/ohlc4: same-length, same-index pd.Series, ascending. EMA is
    computed on ohlc4; the above/below check, the crossing-bar move %,
    and the %-above figure all compare real close values against that
    OHLC4-based EMA line. Returns None if the stock doesn't currently
    qualify: not above the EMA right now, crossed too long ago (or the
    cross predates our fetch window entirely, so recency can't be
    confirmed), the actual crossing bar wasn't itself a
    MAB_MIN_CROSS_MOVE_PCT%+ up-move, or price has run more than
    MAB_MAX_PCT_ABOVE% past the line since."""
    if len(close) < ema_period + recency_periods + 20:  # buffer before the recency window, so a real prior "below" can actually be observed
        return None
    ema = ohlc4.ewm(span=ema_period, adjust=False).mean()
    above = close > ema
    if not bool(above.iloc[-1]):
        return None
    i = len(above) - 1
    while i > 0 and bool(above.iloc[i - 1]):
        i -= 1
    if i == 0:
        return None  # already above at the start of our fetch window — can't confirm this was actually a recent cross
    periods_since_cross = len(above) - 1 - i
    if periods_since_cross > recency_periods:
        return None
    # `i` is the exact bar where price crossed from below the EMA to
    # above it (above[i] True, above[i-1] False) — the crossing bar's
    # own move is close[i] vs close[i-1], the prior (still-below) bar.
    cross_move_pct = round((float(close.iloc[i]) / float(close.iloc[i - 1]) - 1) * 100, 2)
    if cross_move_pct < MAB_MIN_CROSS_MOVE_PCT:
        return None
    last_close = float(close.iloc[-1])
    last_ema = float(ema.iloc[-1])
    pct_above = round((last_close / last_ema - 1) * 100, 2)
    if pct_above > MAB_MAX_PCT_ABOVE:
        return None
    return {"ema": round(last_ema, 2), "pct_above": pct_above, "periods_since_cross": periods_since_cross,
            "fresh": periods_since_cross <= 1, "cross_move_pct": cross_move_pct}


def _run_ma_breakout(symbols, name_map, sector_map):
    start = (date.today() - timedelta(days=365 * MAB_FETCH_YEARS)).isoformat()
    # 2026-09-14 — reads the shared nse750PriceCache; see that cache's own module comment.
    daily = _price_cache_read(symbols, start, need_ohlc=True)
    if daily is None:
        return None, "no data fetched from yfinance"

    daily_recency_bars = MAB_RECENCY_WEEKS * 5  # ~5 trading days/week
    weekly_recency_bars = MAB_RECENCY_WEEKS

    rows, skipped = [], []
    for sym, g in daily.groupby("symbol"):
        g = g.set_index("date").sort_index()
        if len(g) < MAB_MIN_HISTORY_DAYS:
            skipped.append(sym)
            continue
        close_d = g["Close"]
        ohlc4_d = (g["Open"] + g["High"] + g["Low"] + g["Close"]) / 4

        weekly_ohlc = g[["Open", "High", "Low", "Close"]].resample("W-FRI").agg(
            {"Open": "first", "High": "max", "Low": "min", "Close": "last"}).dropna()
        close_w = weekly_ohlc["Close"]
        ohlc4_w = (weekly_ohlc["Open"] + weekly_ohlc["High"] + weekly_ohlc["Low"] + weekly_ohlc["Close"]) / 4

        d200 = _mab_analyze(close_d, ohlc4_d, MAB_DAILY_EMA_PERIOD, daily_recency_bars)
        w33 = _mab_analyze(close_w, ohlc4_w, MAB_WEEKLY_EMA_PERIOD, weekly_recency_bars)
        if d200 is None and w33 is None:
            skipped.append(sym)
            continue

        via = " & ".join(v for v, ok in (("200D EMA", d200), ("33W EMA", w33)) if ok)
        rows.append({
            "symbol": sym, "name": name_map.get(sym, sym), "sector": sector_map.get(sym, ""),
            "price": round(float(close_d.iloc[-1]), 2), "via": via,
            "ema200d": d200["ema"] if d200 else None,
            "pct_above_200d": d200["pct_above"] if d200 else None,
            "days_since_cross_200d": d200["periods_since_cross"] if d200 else None,
            "cross_move_pct_200d": d200["cross_move_pct"] if d200 else None,
            "ema33w": w33["ema"] if w33 else None,
            "pct_above_33w": w33["pct_above"] if w33 else None,
            "weeks_since_cross_33w": w33["periods_since_cross"] if w33 else None,
            "cross_move_pct_33w": w33["cross_move_pct"] if w33 else None,
            "fresh_this_week": bool((d200 and d200["fresh"]) or (w33 and w33["fresh"])),
        })

    def _sort_key(r):
        candidates = [v for v in (r["pct_above_200d"], r["pct_above_33w"]) if v is not None]
        return min(candidates) if candidates else 999
    rows.sort(key=_sort_key)

    return {"label": "MA Breakout", "push_rows": rows, "scanned": len(rows), "skipped": len(skipped)}, None


# ── valueRsiTurnaround ───────────────────────────────────────────────────────
#
# "Value" strategy: monthly RSI(14) crossing above 40 and progressing —
# added 2026-08-30. Confirmed 3 specific choices with Harish before
# building rather than guessing at "crossing 40 and progressing":
#   - "Recent" cross = within the last 3 completed monthly candles.
#   - "Progressing" = current RSI is strictly higher than it was at the
#     cross month (net higher since crossing — a flat/wobbly month in
#     between doesn't disqualify it, as long as the overall move since
#     the cross is upward).
#   - Upper cap at RSI 60 — past that it's arguably already a momentum
#     stock, not a value/turnaround entry anymore.
#
# Uses a SEPARATE RSI implementation from nseScreener's _nse_wilder_rsi
# on purpose, not sharing it: that one only returns the latest scalar
# value (a manual Wilder-recursion loop), but this screener needs the
# FULL historical RSI series to find WHEN it crossed 40 and what RSI
# was at that point — so this uses the same EWM-based Wilder-equivalent
# approach myLongTermInvestingStrategy's weekly RSI already uses
# elsewhere in this file, just vectorized (pandas .ewm(alpha=1/14),
# same mathematical family as Wilder smoothing, differing only in how
# the first few periods are seeded — the two can show slightly
# different values for the same stock/period as a result). Left
# nseScreener's existing RSI untouched rather than refactor it to
# share this — that's live, user-visible data; not something to
# silently change as a side effect of adding a new screener.

VAL_FETCH_YEARS = 5  # matches nseScreener's own precedent for monthly-RSI reliability
VAL_RSI_THRESHOLD = 40
VAL_RSI_UPPER_CAP = 60
VAL_RECENCY_MONTHS = 3
VAL_MIN_MONTHLY_BARS = 24  # ~2 years of monthly closes — long enough to trust the RSI and actually observe a prior below-40 state


def _val_rsi_series(close, period=14):
    delta = close.diff()
    gain = delta.where(delta > 0, 0.0)
    loss = -delta.where(delta < 0, 0.0)
    avg_gain = gain.ewm(alpha=1 / period, min_periods=period, adjust=False).mean()
    avg_loss = loss.ewm(alpha=1 / period, min_periods=period, adjust=False).mean()
    rs = avg_gain / avg_loss
    rsi = 100 - 100 / (1 + rs)
    return rsi.where(avg_loss != 0, 100.0)


def _run_value_rsi_turnaround(symbols, name_map, sector_map):
    start = (date.today() - timedelta(days=365 * VAL_FETCH_YEARS)).isoformat()
    # 2026-09-14 — reads the shared nse750PriceCache; see that cache's own module comment.
    daily = _price_cache_read(symbols, start)
    if daily is None:
        return None, "no data fetched from yfinance"

    rows, skipped = [], []
    for sym, g in daily.groupby("symbol"):
        cd = g.set_index("date")["Close"].sort_index()
        cm = cd.resample("ME").last().dropna()
        if len(cm) < VAL_MIN_MONTHLY_BARS:
            skipped.append(sym)
            continue

        valid = _val_rsi_series(cm).dropna()
        if len(valid) < VAL_RECENCY_MONTHS + 5:
            skipped.append(sym)
            continue

        above = valid > VAL_RSI_THRESHOLD
        if not bool(above.iloc[-1]):
            skipped.append(sym)
            continue
        i = len(above) - 1
        while i > 0 and bool(above.iloc[i - 1]):
            i -= 1
        if i == 0:
            skipped.append(sym)  # already above 40 at the start of our fetch window — can't confirm this was actually a recent cross
            continue
        months_since_cross = len(above) - 1 - i
        if months_since_cross > VAL_RECENCY_MONTHS:
            skipped.append(sym)
            continue

        current_rsi = round(float(valid.iloc[-1]), 2)
        rsi_at_cross = round(float(valid.iloc[i]), 2)
        if current_rsi <= rsi_at_cross:
            skipped.append(sym)  # not "progressing" — net flat or lower since the cross
            continue
        if current_rsi > VAL_RSI_UPPER_CAP:
            skipped.append(sym)
            continue

        rows.append({
            "symbol": sym, "name": name_map.get(sym, sym), "sector": sector_map.get(sym, ""),
            "price": round(float(cd.iloc[-1]), 2),
            "rsi_m": current_rsi, "rsi_at_cross": rsi_at_cross,
            "months_since_cross": months_since_cross,
            "rsi_gain_since_cross": round(current_rsi - rsi_at_cross, 2),
        })

    rows.sort(key=lambda r: -r["rsi_gain_since_cross"])
    return {"label": "Value RSI Turnaround", "push_rows": rows, "scanned": len(rows), "skipped": len(skipped)}, None


# ── grandfatherFatherSon ─────────────────────────────────────────────────────
#
# Vishal Malkan's "Grandfather-Father-Son" / "5-Star RSI" strategy —
# added 2026-08-30 after a linked video turned out to describe a
# genuinely different, more specific setup than valueRsiTurnaround
# above (checked live via web search against multiple independent
# sources — a chartink screener, an elearnmarkets writeup, and the
# video's own title — before building, rather than guessed at):
#   - Monthly RSI(14) > 60 AND Weekly RSI(14) > 60 — the "grandfather"
#     and "father" timeframes confirm a genuinely strong, established
#     uptrend, not just a short-term bounce.
#   - Daily RSI(14) (the "son") pulled back into a 35-45 support zone
#     within the last 10 trading days — in a trend this strong, 40 on
#     the daily tends to act as support rather than get broken.
#   - The day of that pullback low must be a bullish (green) candle —
#     the "reversal at support" entry trigger — and daily RSI today
#     must be at or above that low (the bounce has actually started,
#     not still sitting at the low with no confirmation yet).
#   - The setup must still be live: no day AFTER that low has broken
#     below its candle's own low (that would mean the stop already
#     got hit — this isn't still an open, valid setup).
# Stop-loss = the low of that trigger candle, per the strategy's own
# rule. Target (daily RSI back to 60) is shown as a fact in the
# methodology note, not fabricated into a price number — RSI doesn't
# map cleanly onto price, so a "target price" here would just be
# invented precision.
#
# Reuses _val_rsi_series (the same EWM-based Wilder RSI as
# valueRsiTurnaround) for all three timeframes — not nseScreener's
# _nse_wilder_rsi, for the same reason as that screener: this needs
# full historical RSI series (to find the recent daily low and check
# no later day broke the trigger candle), not just nseScreener's
# single latest-value output.

GFS_FETCH_YEARS = 5
GFS_HIGHER_TF_RSI_THRESHOLD = 60  # monthly AND weekly RSI must clear this
GFS_SUPPORT_LOW = 35
GFS_SUPPORT_HIGH = 45
GFS_LOOKBACK_DAYS = 10  # trading days to look back for the daily RSI pullback low


def _run_grandfather_father_son(symbols, name_map, sector_map):
    start = (date.today() - timedelta(days=365 * GFS_FETCH_YEARS)).isoformat()
    # 2026-09-14 — reads the shared nse750PriceCache; see that cache's own module comment.
    daily = _price_cache_read(symbols, start, need_ohlc=True)
    if daily is None:
        return None, "no data fetched from yfinance"

    rows, skipped = [], []
    for sym, g in daily.groupby("symbol"):
        g = g.set_index("date").sort_index()
        close_d, open_d, low_d = g["Close"], g["Open"], g["Low"]

        cm = close_d.resample("ME").last().dropna()
        cw = close_d.resample("W-FRI").last().dropna()
        if len(cm) < VAL_MIN_MONTHLY_BARS or len(cw) < 30 or len(close_d) < 60:
            skipped.append(sym)
            continue

        rsi_m = _val_rsi_series(cm).dropna()
        rsi_w = _val_rsi_series(cw).dropna()
        rsi_d = _val_rsi_series(close_d).dropna()
        if rsi_m.empty or rsi_w.empty or len(rsi_d) < GFS_LOOKBACK_DAYS + 5:
            skipped.append(sym)
            continue

        monthly_rsi = float(rsi_m.iloc[-1])
        weekly_rsi = float(rsi_w.iloc[-1])
        if monthly_rsi <= GFS_HIGHER_TF_RSI_THRESHOLD or weekly_rsi <= GFS_HIGHER_TF_RSI_THRESHOLD:
            skipped.append(sym)
            continue

        # The trigger day is NOT simply "whichever day has the lowest RSI
        # in the window" — that day is almost always still a falling
        # (bearish) candle, since RSI keeps dropping as price drops. The
        # actual Malkan trigger is: scan the window for ANY day where RSI
        # sits in the 35-45 support zone AND that day's own candle is
        # bullish (confirmed empirically 2026-08-30 — the naive "RSI
        # minimum" approach found zero matches out of 750 stocks; this
        # approach found real ones immediately). Take the most recent
        # such day if more than one qualifies.
        recent_idx = rsi_d.index[-GFS_LOOKBACK_DAYS:]
        candidates = [d for d in recent_idx
                      if GFS_SUPPORT_LOW <= rsi_d.loc[d] <= GFS_SUPPORT_HIGH and close_d.loc[d] > open_d.loc[d]]
        if not candidates:
            skipped.append(sym)
            continue
        trigger_date = candidates[-1]
        trigger_rsi = float(rsi_d.loc[trigger_date])

        current_daily_rsi = float(rsi_d.iloc[-1])
        if current_daily_rsi < trigger_rsi:
            skipped.append(sym)  # hasn't turned up from the trigger day yet
            continue
        trigger_low = float(low_d.loc[trigger_date])

        after = low_d.loc[low_d.index > trigger_date]
        if not after.empty and float(after.min()) < trigger_low:
            skipped.append(sym)  # a later day already broke below the trigger candle's low — setup already stopped out
            continue

        days_since_trigger = int((close_d.index > trigger_date).sum())
        rows.append({
            "symbol": sym, "name": name_map.get(sym, sym), "sector": sector_map.get(sym, ""),
            "price": round(float(close_d.iloc[-1]), 2),
            "monthly_rsi": round(monthly_rsi, 1), "weekly_rsi": round(weekly_rsi, 1),
            "daily_rsi": round(current_daily_rsi, 1), "daily_rsi_at_support": round(trigger_rsi, 1),
            "days_since_support": days_since_trigger,
            "stop_loss": round(trigger_low, 2),
        })

    rows.sort(key=lambda r: r["days_since_support"])
    return {"label": "Grandfather-Father-Son", "push_rows": rows, "scanned": len(rows), "skipped": len(skipped)}, None


# ── 52wHigh ──────────────────────────────────────────────────────────────
#
# NSE 750 stocks currently trading within NSE_52W_BAND_PCT% of their own
# trailing-52-week CLOSING high — added 2026-09-04 on request. "High"
# here means the highest daily Close over the window, matching this
# file's Close-based convention throughout (nseScreener's RSI,
# sectorAlpha's returns, etc.), not the intraday High — a stock can be
# well within band on a closing basis while its intraday High that same
# day was further away. Only needs ~13 months of daily data, so unlike
# AllTimeHigh below this is a light, fast fetch (reuses the same
# _ms_fetch_daily helper nseScreener/maBreakout use).

NSE_52W_FETCH_DAYS = 400  # >365 with buffer for weekends/holidays/gaps
NSE_52W_BAND_PCT = 3.0    # keep stocks within 3% of their 52-week closing high
NSE_52W_MIN_BARS = 100    # need a real chunk of the year's history to trust the high, not just a recent listing


def _run_52w_high(symbols, name_map, sector_map):
    start = (date.today() - timedelta(days=NSE_52W_FETCH_DAYS)).isoformat()
    # 2026-09-14 — reads the shared nse750PriceCache; see that cache's own module comment.
    daily = _price_cache_read(symbols, start)
    if daily is None:
        return None, "no data fetched from yfinance"

    rows, skipped = [], []
    for sym, g in daily.groupby("symbol"):
        cd = g.set_index("date")["Close"].sort_index()
        if len(cd) < NSE_52W_MIN_BARS or (date.today() - cd.index[-1].date()).days > NSE_STALE_DAYS:
            skipped.append(sym)
            continue
        price = float(cd.iloc[-1])
        high_52w = float(cd.max())
        pct_off_high = round((price / high_52w - 1) * 100, 2)
        if pct_off_high < -NSE_52W_BAND_PCT:
            continue  # not "skipped" (bad data) — just outside the band, the normal case for most of the universe
        rows.append({
            "symbol": sym, "name": name_map.get(sym, sym), "sector": sector_map.get(sym, ""),
            "price": round(price, 2), "high_52w": round(high_52w, 2),
            "pct_off_high": pct_off_high,
            "new_high": bool(price >= high_52w),
        })

    rows.sort(key=lambda r: -r["pct_off_high"])  # closest to (or at) the high first
    return {"label": "52-Week High", "push_rows": rows, "scanned": len(rows), "skipped": len(skipped)}, None


# ── 52wLow ───────────────────────────────────────────────────────────────
#
# Mirror image of 52wHigh above — added 2026-09-13 ("one more page
# under momentum, 52W Lows"). NSE 750 stocks currently trading within
# NSE_52W_BAND_PCT% ABOVE their own trailing-52-week closing LOW (same
# band %, same Close-based convention, same fetch window/helper/
# staleness guard — everything reused unchanged except the direction
# of the comparison).


def _run_52w_low(symbols, name_map, sector_map):
    start = (date.today() - timedelta(days=NSE_52W_FETCH_DAYS)).isoformat()
    # 2026-09-14 — reads the shared nse750PriceCache; see that cache's own module comment.
    daily = _price_cache_read(symbols, start)
    if daily is None:
        return None, "no data fetched from yfinance"

    rows, skipped = [], []
    for sym, g in daily.groupby("symbol"):
        cd = g.set_index("date")["Close"].sort_index()
        if len(cd) < NSE_52W_MIN_BARS or (date.today() - cd.index[-1].date()).days > NSE_STALE_DAYS:
            skipped.append(sym)
            continue
        price = float(cd.iloc[-1])
        low_52w = float(cd.min())
        pct_off_low = round((price / low_52w - 1) * 100, 2)
        if pct_off_low > NSE_52W_BAND_PCT:
            continue  # not "skipped" (bad data) — just outside the band, the normal case for most of the universe
        rows.append({
            "symbol": sym, "name": name_map.get(sym, sym), "sector": sector_map.get(sym, ""),
            "price": round(price, 2), "low_52w": round(low_52w, 2),
            "pct_off_low": pct_off_low,
            "new_low": bool(price <= low_52w),
        })

    rows.sort(key=lambda r: r["pct_off_low"])  # closest to (or at) the low first
    return {"label": "52-Week Low", "push_rows": rows, "scanned": len(rows), "skipped": len(skipped)}, None


# ── allTimeHigh ──────────────────────────────────────────────────────────
#
# NSE 750 stocks within ATH_BAND_PCT% of their own all-time closing
# high — added alongside 52wHigh, same request. Unlike every other
# screener in this file, this one genuinely needs FULL listing history
# (not a fixed multi-year window), so it can't reuse _ms_fetch_daily's
# start_iso pattern or the NSE_FETCH_YEARS constants those use.
#
# Pulled as WEEKLY bars over period="max" (via _ms_fetch_weekly_max
# below), not daily — a straight daily period="max" fetch across 750
# tickers (many 15-25+ years listed) risks the 300s Vercel cap on
# bandwidth/parse time alone for data that's mostly just confirming "no,
# still not the high". Weekly closes are ~1/5th the rows and still find
# the right week; the deliberate accuracy tradeoff is that "high" here
# means the highest WEEKLY closing price on record, not the single
# highest daily close or intraday High — a one-day spike-and-fade close
# that never became a week's Friday close wouldn't be captured. Good
# enough for "is this stock near its all-time high", not for pinpointing
# the exact historical record price to the rupee.
ATH_BAND_PCT = 3.0     # within 3% of the all-time weekly-closing high
ATH_MIN_BARS = 52      # need at least ~1 year of weekly bars for "all-time" to mean anything


def _ms_fetch_weekly_max(symbols):
    """Same chunked-download shape as _ms_fetch_daily, but period="max"
    at weekly resolution instead of a fixed start_iso at daily — see the
    allTimeHigh comment above for why this screener alone needs it."""
    tickers = [f"{s}.NS" for s in symbols]
    frames = []
    for i in range(0, len(tickers), FETCH_CHUNK):
        chunk = tickers[i:i + FETCH_CHUNK]
        try:
            data = yf.download(chunk, period="max", interval="1wk", group_by="ticker",
                                threads=True, progress=False, auto_adjust=True)
        except Exception:
            continue
        for t in chunk:
            try:
                df = data[t] if isinstance(data.columns, pd.MultiIndex) else data
            except KeyError:
                continue
            df = df.dropna(how="all")
            if df.empty or "Close" not in df:
                continue
            df = df[["Close"]].dropna()
            if df.empty:
                continue
            df["symbol"] = t.replace(".NS", "")
            frames.append(df)
    if not frames:
        return None
    combined = pd.concat(frames)
    combined.index.name = "date"
    return combined.reset_index()


# ── nse750WeeklyMaxSummary (shared cache) ────────────────────────────────
#
# Added 2026-09-20 ("check for more optimized or better ui
# enhancements") — allTimeHigh and turtleWealth both independently ran
# this exact same LIVE, full-750-symbol yfinance weekly-max fetch
# (allTimeHigh weekly, turtleWealth daily — confirmed live, ~103s each
# time). Unlike nse750PriceCache (whose consumers slice the raw daily
# series many different ways — different lookback windows, OHLC vs
# Close-only, etc.), both consumers here only ever derive 3 numbers
# per stock from the full weekly series: the latest close, the
# all-time-high close, and the close ~52 weeks back (turtleWealth's
# own alpha_52w). So this caches just that tiny derived summary
# instead of the raw series — small enough it doesn't need sharding,
# and it means neither consumer needs to touch yfinance directly
# anymore, just a fast in-memory dict lookup. Runs once daily (needed
# for turtleWealth's own daily cadence — allTimeHigh, still weekly,
# just reads whatever the most recent day's cache has).
def _run_nse750_weekly_max_summary_cache(symbols, name_map, sector_map):
    weekly = _ms_fetch_weekly_max(symbols)
    if weekly is None:
        return None, "no data fetched from yfinance"

    rows = []
    for sym, g in weekly.groupby("symbol"):
        cw = g.set_index("date")["Close"].sort_index()
        if len(cw) < 2:
            continue
        past = cw.asof(cw.index[-1] - timedelta(days=364))
        close_52w_ago = round(float(past), 2) if past is not None and not (isinstance(past, float) and pd.isna(past)) else None
        rows.append({
            "symbol": sym,
            "last_close": round(float(cw.iloc[-1]), 2),
            "ath": round(float(cw.max()), 2),
            "close_52w_ago": close_52w_ago,
            "weeks_of_history": len(cw),
            "as_of": cw.index[-1].date().isoformat(),
        })
    return {"label": "NSE 750 Weekly-Max Summary Cache", "push_rows": rows, "scanned": len(rows), "skipped": len(symbols) - len(rows)}, None


def _weekly_max_summary_read_all():
    """Reads the WHOLE shared cache once per batch invocation (same
    "read once per batch, not per-symbol" discipline as
    _fund_cache_read_all/_price_cache_raw_data), returns a plain
    {symbol: row} dict."""
    conn = get_conn()
    try:
        all_screeners = get_meta(conn, "momentum_screeners", {})
    finally:
        conn.close()
    return {r["symbol"]: r for r in all_screeners.get("nse750WeeklyMaxSummary", {}).get("rows", [])}


def _run_all_time_high(symbols, name_map, sector_map):
    # 2026-09-20 — reads the shared nse750WeeklyMaxSummary cache instead
    # of an independent yfinance fetch; see that cache's own module
    # comment. No live network call anymore, just a dict lookup.
    summary = _weekly_max_summary_read_all()
    if not summary:
        return None, "no data in shared cache yet (nse750WeeklyMaxSummary hasn't run)"

    rows, skipped = [], []
    for sym in symbols:
        s = summary.get(sym)
        if not s or s["weeks_of_history"] < ATH_MIN_BARS or (date.today() - date.fromisoformat(s["as_of"])).days > NSE_STALE_DAYS + 5:
            skipped.append(sym)  # +5 days' slack vs the daily screeners' staleness guard — weekly bars land less precisely on "today"
            continue
        price = s["last_close"]
        ath = s["ath"]
        pct_off_ath = round((price / ath - 1) * 100, 2)
        if pct_off_ath < -ATH_BAND_PCT:
            continue
        rows.append({
            "symbol": sym, "name": name_map.get(sym, sym), "sector": sector_map.get(sym, ""),
            "price": price, "ath": ath,
            "pct_off_ath": pct_off_ath,
            "new_high": bool(price >= ath),
        })

    rows.sort(key=lambda r: -r["pct_off_ath"])
    return {"label": "All-Time High", "push_rows": rows, "scanned": len(rows), "skipped": len(skipped)}, None


# ── momentumPersonal ─────────────────────────────────────────────────────
#
# Reproduction of Hitesh Modi's (@imhiteshmodi on X) public "Momentum
# Portfolio Original Scan" — added 2026-09-04 after researching how he
# builds his live momentum portfolio (3.23x since Jul 2022 vs Nifty
# Smallcap 250's 2.28x, self-reported).
#
# First cut of this screener re-implemented his rule ourselves against
# this file's usual NSE 750 (Nifty Total Market) universe — logic
# verified correct (19/20 known-qualifying names matched), but the
# RESULT COUNT was way off (a handful vs his scan's ~36): his Chartink
# scan runs on the FULL NSE cash segment (~2,570 listed equities, via
# nsearchives.nseindia.com/content/equities/EQUITY_L.csv), not the 750
# this file usually works with. Fetching/scoring 2,570 tickers'
# history ourselves risked Vercel's 300s cap for a check Chartink
# already runs for free — so instead of reimplementing the scan against
# a wider universe, this queries CHARTINK ITSELF for the qualifying
# symbol list, then only pulls yfinance data (price/52W-high/20W-MA)
# for THOSE ~30-40 names, not the whole market. Chartink's own
# scan_clause POST endpoint is anonymous — no chartink_session cookie
# needed (same finding api/viraj_screen.py's _vj_chartink_scan already
# made: the cookie gates saved/premium screens, not an ad-hoc
# scan_clause). MOMP_CHARTINK_CLAUSE below is pulled VERBATIM from
# chartink.com/screener/mi50-originalkl-scan's own embedded query
# state (view-source, not reconstructed from the UI's English
# description of it) — confirmed live 2026-09-04 to return the exact
# same 36 names as visiting that page.
#
# Stock passes ALL of (every check on WEEKLY CLOSE, computed by
# Chartink): this week's close > the 52-week-high reading as of 1 week
# ago (a genuine fresh breakout) AND none of the prior 5 weeks was
# itself already a new 52-week high AND market cap between Rs 500 Cr
# and Rs 50,000 Cr. In plain terms: not just "at a 52-week high"
# (that's 52wHigh above) — specifically the FIRST week a stock breaks
# out, filtering out names already 4-5 weeks into an extended streak.
#
# His own further steps are NOT replicated here since they're
# explicitly discretionary, not part of the mechanical scan: he
# manually picks a personal "top 5" from the scan's results and says
# to "avoid cyclicals" by eye. This screener shows Chartink's FULL
# qualifying list, same convention as every other boolean-signal
# screener in this file — read it as "this week's scan output", not
# "his actual 5 picks".
#
# 20-week MA / % above it are shown for context (his own stated exit
# rule — "keep exiting with 20 week moving average below close" — is a
# per-position rule you'd apply once you actually hold something, not
# part of the entry scan), not used to filter or rank here.

MOMP_CHARTINK_CLAUSE = (
    "( {cash} (  weekly close >  1 week ago max( 52 ,  weekly close ) and "
    " 1 week ago close <  2 weeks ago max( 52 ,  weekly close ) and "
    " 2 weeks ago close <  3 weeks ago max( 52 ,  weekly close ) and "
    " 3 weeks ago close <  4 weeks ago max( 52 ,  weekly close ) and "
    " 4 weeks ago close <  5 weeks ago max( 52 ,  weekly close ) and "
    " 5 weeks ago close <  6 weeks ago max( 52 ,  weekly close ) and "
    " market cap >=  500 and  market cap <=  50000 ) )"
)
MOMP_FETCH_YEARS = 2  # only need ~52 weeks + a 20W-MA warm-up; cheap since this only runs on Chartink's small qualifying list, not the full universe


def _ms_chartink_scan(clause):
    """Anonymous ad-hoc scan_clause POST — same pattern and same
    verified-cookie-free finding as api/viraj_screen.py's
    _vj_chartink_scan. Returns the raw list of row dicts (each has at
    least nsecode/name/close), or None if Chartink's response couldn't
    be parsed (no csrf token found, non-JSON response, etc.)."""
    s = requests.Session()
    h = {"User-Agent": "Mozilla/5.0"}
    r = s.get("https://chartink.com/screener/", headers=h, timeout=15)
    csrf_m = re.search(r'meta name="csrf-token" content="([^"]+)"', r.text)
    if not csrf_m:
        return None
    resp = s.post("https://chartink.com/screener/process",
                   headers={**h, "X-CSRF-TOKEN": csrf_m.group(1), "X-Requested-With": "XMLHttpRequest",
                            "Content-Type": "application/x-www-form-urlencoded"},
                   data={"scan_clause": clause}, timeout=20)
    try:
        return resp.json().get("data", [])
    except ValueError:
        return None


# Fundamentals + chart-check score (F1-F3/C1-C3), added 2026-09-05 on
# request ("modify momentumPersonal with viraj screen type details") —
# the identical 6-rule logic api/viraj_screen.py's _vj_fetch_fundamentals/
# _vj_run_chart_checks/_vj_validate already use, DUPLICATED here rather
# than imported, same "duplicate, don't cross-import" convention this
# file's sibling api/_multibagger.py already documents (a future change
# to one screener's logic shouldn't silently change another's — fix a
# threshold in both or retire one in favor of the other). Feasible here
# (unlike smeMomentum) because momentumPersonal's own universe is small
# — Chartink's scan already caps it to ~30-40 names, not 559+, so a
# per-symbol Screener.in fetch comfortably fits Vercel's 300s budget,
# and the chart checks reuse _ms_chartink_scan (already proven live in
# this exact function) instead of the SME tab's Yahoo-direct workaround.
MOMP_FUND_DELAY_SECONDS = 1.0  # same Screener.in pacing viraj_screen.py uses
MOMP_MONTHS = {"jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6,
               "jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12}


def _mp_parse_number(s):
    if not s:
        return None
    try:
        return float(str(s).strip().replace(",", "").replace("%", ""))
    except Exception:
        return None


def _mp_yoy(curr, prev):
    if curr is None or prev is None or prev == 0:
        return None
    return round((curr - prev) / abs(prev) * 100, 1)


def _mp_parse_quarter_label(label):
    m = re.match(r"([A-Za-z]{3})[a-z]*\s*(\d{4})", (label or "").strip())
    if not m or m.group(1).lower() not in MOMP_MONTHS:
        return None
    return (int(m.group(2)), MOMP_MONTHS[m.group(1).lower()])


def _mp_find_year_ago_index(q_labels, latest_idx):
    latest = _mp_parse_quarter_label(q_labels[latest_idx])
    if not latest:
        return None
    target = (latest[0] - 1, latest[1])
    for i, lbl in enumerate(q_labels):
        if _mp_parse_quarter_label(lbl) == target:
            return i
    return None


def _mp_fetch_fundamentals(ticker):
    """Same scrape as api/viraj_screen.py's _vj_fetch_fundamentals, plus
    market cap (from Screener.in's top-ratios block) which that
    function doesn't need (viraj_screen.py already gets marketcap from
    momoindiascreener.in's own listing). Returns None if Screener.in
    has no real quarterly numbers for this ticker at all — see
    _mp_fetch_sector_fallback below for why sector is looked up
    SEPARATELY rather than folded in here: that gate would also hide a
    ticker's sector whenever its fundamentals happen to be missing,
    which is exactly backwards for a fallback whose whole point is
    covering names outside the NSE 750 sector_map."""
    headers = {"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
               "Referer": "https://www.screener.in/"}
    for url in [f"https://www.screener.in/company/{ticker}/consolidated/",
                f"https://www.screener.in/company/{ticker}/"]:
        r = None
        for attempt in range(3):
            try:
                r = requests.get(url, headers=headers, timeout=15)
            except Exception:
                time.sleep(2)
                continue
            if r.status_code == 429:
                time.sleep(8 * (attempt + 1))
                continue
            break
        if r is None or r.status_code != 200:
            continue
        soup = BeautifulSoup(r.text, "html.parser")

        marketcap = None
        ul = soup.find("ul", id="top-ratios")
        if ul:
            li = ul.find("li")
            if li:
                num = li.find("span", class_="number")
                marketcap = _mp_parse_number(num.get_text(strip=True)) if num else None

        qr = next((s for s in soup.find_all("section")
                   if s.find("h2") and ("Quarterly" in s.find("h2").text or "Half" in s.find("h2").text)), None)
        if not qr:
            continue
        table = qr.find("table")
        if not table:
            continue
        quarters = [th.get_text(strip=True) for th in table.find("thead").find_all("th")]
        rows = {}
        for tr in table.find("tbody").find_all("tr"):
            cells = tr.find_all("td")
            if len(cells) < 2:
                continue
            rows[cells[0].get_text(strip=True)] = [_mp_parse_number(td.get_text(strip=True)) for td in cells[1:]]
        sales_row = next((v for k, v in rows.items() if any(x in k.lower() for x in ["sales", "revenue"])), None)
        if not sales_row or len(sales_row) < 5 or all(v is None for v in sales_row):
            continue  # template present but Screener.in has no real numbers for this ticker
        q_labels = quarters[1:]
        ci = len(sales_row) - 1
        pi = _mp_find_year_ago_index(q_labels, ci)
        if pi is None:
            continue
        op_row = next((v for k, v in rows.items() if "operating profit" in k.lower()), None)
        eps_row = next((v for k, v in rows.items() if "eps" in k.lower()), None)
        s_curr, s_prev = sales_row[ci], sales_row[pi]
        op_curr = op_row[ci] if op_row and ci < len(op_row) else None
        op_prev = op_row[pi] if op_row and pi < len(op_row) else None
        e_curr = eps_row[ci] if eps_row and ci < len(eps_row) else None
        e_prev = eps_row[pi] if eps_row and pi < len(eps_row) else None
        sales_g = _mp_yoy(s_curr, s_prev)
        ebit_g = _mp_yoy(op_curr, op_prev)
        eps_g = None
        if e_curr is not None and e_prev is not None:
            if e_prev < 0 and e_curr > 0:
                eps_g = "T"
            elif e_prev > 0 and e_curr > 0:
                eps_g = _mp_yoy(e_curr, e_prev)
        dol = round(ebit_g / sales_g, 2) if (ebit_g and sales_g and sales_g != 0) else None
        dfl = round(eps_g / ebit_g, 2) if (isinstance(eps_g, float) and ebit_g and ebit_g != 0) else None
        dcl = round(dol * dfl, 2) if (dol and dfl) else None
        return {"marketcap": marketcap, "sales_g": sales_g, "ebit_g": ebit_g, "eps_g": eps_g,
                "op_curr": op_curr, "op_prev": op_prev, "dol": dol, "dfl": dfl, "dcl": dcl}
    return None


def _mp_fetch_sector_fallback(ticker):
    """Added 2026-09-06 ("why sector is empty for many rows"): Chartink's
    scan covers the full ~2,570-stock NSE cash segment, so a good chunk
    of momentumPersonal's qualifying names simply aren't in the NSE 750
    (Nifty Total Market) universe sector_map is built from at all — not
    a bug, just a bigger universe than the one every other tab's
    sector_map covers. Only called for exactly those rows (see
    _run_momentum_personal), from Screener.in's own peer-comparison
    breadcrumb (Broad Sector > Sector > Broad Industry > Industry, e.g.
    Industrials > Capital Goods > Electrical Equipment > Heavy
    Electrical Equipment) — "Sector" is the level used, closest in
    granularity to NSE's own Industry tag. A separate fetch from
    _mp_fetch_fundamentals on purpose: that function returns None
    whenever Screener.in has no quarterly numbers for a ticker, which
    would hide sector too for exactly the names most likely to need
    this fallback in the first place."""
    headers = {"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
               "Referer": "https://www.screener.in/"}
    for url in [f"https://www.screener.in/company/{ticker}/consolidated/",
                f"https://www.screener.in/company/{ticker}/"]:
        try:
            r = requests.get(url, headers=headers, timeout=15)
        except Exception:
            continue
        if r.status_code != 200:
            continue
        soup = BeautifulSoup(r.text, "html.parser")
        sector_a = soup.find("a", attrs={"title": "Sector"})
        if sector_a:
            text = sector_a.get_text(strip=True)
            if text:
                return text
    return None


def _mp_run_chart_checks(tickers):
    """Same 3 Chartink clauses as api/viraj_screen.py's
    _vj_run_chart_checks, reusing this file's own _ms_chartink_scan
    (already proven live for momentumPersonal's own qualifying-list
    scan above)."""
    rsi = _ms_chartink_scan("( {cash} ( weekly rsi( 14 ) > 66 ) )")
    ema200 = _ms_chartink_scan("( {cash} ( latest close > latest ema( close,200 ) ) )")
    contraction = _ms_chartink_scan("""( {cash} (
        abs( latest ema(close,10) - latest ema(close,20) ) < abs( 3 days ago ema(close,10) - 3 days ago ema(close,20) )
        and abs( latest ema(close,10) - latest ema(close,20) ) < abs( 1 days ago ema(close,10) - 1 days ago ema(close,20) )
    ) )""")
    rsi_set = {r["nsecode"] for r in (rsi or []) if r.get("nsecode")}
    ema200_set = {r["nsecode"] for r in (ema200 or []) if r.get("nsecode")}
    contraction_set = {r["nsecode"] for r in (contraction or []) if r.get("nsecode")}
    return {t: {"rsi": t in rsi_set, "ema200": t in ema200_set, "contraction": t in contraction_set} for t in tickers}


def _mp_validate(fund, chart):
    """Identical rule set/thresholds to api/viraj_screen.py's
    _vj_validate."""
    if not fund:
        return {"score": 0, "max_score": 0, "rules": {}, "verdict": "NO DATA"}
    c = chart or {}
    f1 = bool(fund.get("dol") and fund["dol"] > 1.5)
    f2 = (isinstance(fund.get("dfl"), float) and fund["dfl"] < 1.2) if fund.get("dfl") is not None else None
    f3 = bool(fund.get("op_curr") and fund.get("op_prev") and fund["op_curr"] > fund["op_prev"])
    c1, c2, c3 = c.get("rsi", False), c.get("ema200", False), c.get("contraction", False)
    rules = {"F1": f1, "F2": f2, "F3": f3, "C1": c1, "C2": c2, "C3": c3}
    score = sum(1 for v in rules.values() if v is True)
    max_score = sum(1 for v in rules.values() if v is not None)
    sales_ok = fund.get("sales_g") and fund["sales_g"] > 0
    hard_fails = sum([not f1, f2 is False, not f3])
    if not sales_ok:
        verdict = "SKIP — sales declining"
    elif hard_fails >= 2:
        verdict = "SKIP"
    elif max_score >= 5 and score == max_score:
        verdict = "⭐ ENTRY READY"
    elif max_score >= 1 and score >= max_score - 1 and not c3:
        verdict = "WATCHLIST — await EMA contraction"
    elif max_score >= 1 and score >= max_score - 1:
        verdict = "WATCHLIST"
    else:
        verdict = "SKIP"
    return {"score": score, "max_score": max_score, "rules": rules, "verdict": verdict}


def _mp_fmt_pct(v):
    if v is None:
        return "—"
    return v if isinstance(v, str) else f"{v:+.0f}%"


def _mp_fmt_num(v):
    return "—" if v is None else round(v, 2)


def _mp_tick(v):
    return "✅" if v is True else ("❌" if v is False else "—")


def _run_momentum_personal(symbols, name_map, sector_map):
    # symbols/name_map/sector_map (the NSE 750 universe every other
    # runner uses) are intentionally NOT the source of truth here —
    # Chartink's own scan already covers the full NSE cash segment.
    # name_map/sector_map are still consulted as a bonus enrichment for
    # whichever qualifying names DO happen to overlap with NSE 750.
    chartink_rows = _ms_chartink_scan(MOMP_CHARTINK_CLAUSE)
    if not chartink_rows:
        return None, "Chartink scan returned no data (endpoint may be down, blocked, or its scan_clause format changed)"

    chartink_symbols = [r["nsecode"] for r in chartink_rows if r.get("nsecode")]
    chartink_name = {r["nsecode"]: r.get("name") for r in chartink_rows if r.get("nsecode")}
    if not chartink_symbols:
        return {"label": "Momentum (Personal)", "push_rows": [], "scanned": 0, "skipped": 0}, None

    start = (date.today() - timedelta(days=365 * MOMP_FETCH_YEARS)).isoformat()
    daily = _ms_fetch_daily(chartink_symbols, start)
    if daily is None:
        return None, "Chartink returned qualifying symbols but yfinance fetch failed for all of them"

    # Viraj-style fundamentals + chart-check score, added 2026-09-05 —
    # see the module comment above _mp_fetch_fundamentals. Chart checks
    # are 3 bulk Chartink scans (one round trip each, not per-symbol);
    # fundamentals are fetched per-symbol below, same 1s-paced loop
    # viraj_screen.py itself uses.
    chart_checks = _mp_run_chart_checks(chartink_symbols)

    rows, skipped = [], []
    fetched = set()
    for sym, g in daily.groupby("symbol"):
        fetched.add(sym)
        cd = g.set_index("date")["Close"].sort_index()
        if (date.today() - cd.index[-1].date()).days > NSE_STALE_DAYS:
            skipped.append(sym)
            continue
        cw = cd.resample("W-FRI").last().dropna()
        if len(cw) < 20:
            skipped.append(sym)  # not enough history for even the 20W MA
            continue

        weekly_close = float(cw.iloc[-1])
        high_52w = float(cw.tail(52).max())
        ma20w_series = cw.rolling(20, min_periods=20).mean()
        ma20w = float(ma20w_series.iloc[-1]) if not pd.isna(ma20w_series.iloc[-1]) else None

        fund = _mp_fetch_fundamentals(sym)
        time.sleep(MOMP_FUND_DELAY_SECONDS)
        val = _mp_validate(fund, chart_checks.get(sym, {}))
        r = val["rules"]

        # sector_map only covers the NSE 750 — a good chunk of
        # Chartink's ~2,570-stock scan falls outside it. Only pay for
        # the extra Screener.in fetch when actually needed.
        sector = sector_map.get(sym)
        if not sector:
            sector = _mp_fetch_sector_fallback(sym) or ""
            time.sleep(MOMP_FUND_DELAY_SECONDS)

        rows.append({
            "symbol": sym,
            "name": name_map.get(sym) or chartink_name.get(sym) or sym,
            "sector": sector,
            "price": round(float(cd.iloc[-1]), 2),
            "weekly_close": round(weekly_close, 2),
            "high_52w": round(high_52w, 2),
            "ma20w": round(ma20w, 2) if ma20w is not None else None,
            "pct_above_ma20w": round((weekly_close / ma20w - 1) * 100, 2) if ma20w else None,
            "marketcap": fund.get("marketcap") if fund else None,
            "sales_g": _mp_fmt_pct(fund["sales_g"] if fund else None),
            "ebit_g": _mp_fmt_pct(fund["ebit_g"] if fund else None),
            "eps_g": _mp_fmt_pct(fund["eps_g"] if fund else None),
            "dol": _mp_fmt_num(fund["dol"] if fund else None),
            "dfl": _mp_fmt_num(fund["dfl"] if fund else None),
            "dcl": _mp_fmt_num(fund["dcl"] if fund else None),
            "F1": _mp_tick(r.get("F1")), "F2": _mp_tick(r.get("F2")), "F3": _mp_tick(r.get("F3")),
            "C1": _mp_tick(r.get("C1")), "C2": _mp_tick(r.get("C2")), "C3": _mp_tick(r.get("C3")),
            "score": f"{val['score']}/{val['max_score']}" if val["max_score"] else "—",
            "verdict": val["verdict"],
        })
    # A Chartink symbol yfinance couldn't resolve at all (no bars returned) — still worth counting as skipped, not silently dropped
    skipped.extend(sym for sym in chartink_symbols if sym not in fetched)

    rows.sort(key=lambda r: -(r["pct_above_ma20w"] if r["pct_above_ma20w"] is not None else -999))
    return {"label": "Momentum (Personal)", "push_rows": rows, "scanned": len(rows), "skipped": len(skipped)}, None


# ── smeMomentum ──────────────────────────────────────────────────────────────
#
# Added 2026-09-05 at Harish's request after a YouTube video arguing for
# SME-platform stocks as a source of better returns. Deliberately a
# SEPARATE tab, not folded into the NSE-750 universe every other runner
# in this file shares — the SME/Emerge platform is a different exchange
# segment NSE's own Total Market list doesn't include at all, and two
# real unknowns made blending it into the existing tabs the wrong first
# move: (1) no archives.nseindia.com-hosted bulk constituent list was
# found for it (every other universe in this file comes from that static,
# bot-protection-free subdomain) — the only working source found is
# nseindia.com's own live Emerge feed, which the rest of this file's
# comments already flag as normally blocking/timing out from Vercel's
# datacenter IP; (2) yfinance's daily-history coverage of thinly-traded
# SME names is unverified (Yahoo itself was rate-limiting test fetches
# the day this was built). Isolating it to its own tab means neither
# unknown can degrade the 13 tabs already relied on if either turns out
# false.
#
# Sidesteps unknown (2) entirely for this first cut: rather than pull
# yfinance daily history to compute RSI/EMA/return ourselves (the
# pattern every other tab uses), this reads the 1-year and 30-day %
# change NSE ALREADY computes per Emerge stock straight off the same
# live feed that supplies the universe — one lightweight JSON call,
# no bulk price-history fetch at all. Ranked the same way weekendInvesting
# ranks the main board: pure trailing return, no benchmark, no
# fundamentals — but unlike weekendInvesting's top-20 cap (which mirrors
# Alok Jain's actual 20-stock equal-weight portfolio rule), there's no
# equivalent rule here, so every scored stock is kept, full list, no cut
# line at all. A stock missing NSE's own 365-day figure (typically one
# listed under a year) is left out of the ranked list rather than
# estimated from its shorter 30-day number.

SME_EMERGE_URL = "https://www.nseindia.com/api/live-analysis-emerge"
SME_LABEL = "SME Momentum (NSE Emerge)"


def _sme_fetch_universe():
    """NSE Emerge (SME platform) live snapshot. Unlike every other
    universe fetch in this file (archives.nseindia.com — plain requests,
    no bot-protection), this hits nseindia.com's own live API, which
    normally wants a session cookie first — so a homepage GET bootstraps
    that cookie before the real request, the standard workaround for
    nseindia.com's live endpoints. Confirmed working from a residential
    IP 2026-09-05; NOT yet confirmed reachable from Vercel's datacenter
    IP — the first live cron/Run-now trigger after deploy is the real
    test, and the caller surfaces any failure as this screener's own
    error rather than raising through to the other 13 tabs."""
    s = requests.Session()
    h = {"User-Agent": "Mozilla/5.0", "Accept": "application/json,text/html"}
    s.get("https://www.nseindia.com/", headers=h, timeout=15)
    r = s.get(SME_EMERGE_URL, headers=h, timeout=20)
    r.raise_for_status()
    data = r.json().get("data", [])
    out = []
    for row in data:
        sym = (row.get("symbol") or "").strip()
        if not sym:
            continue
        out.append({
            "symbol": sym,
            "price": row.get("lastPrice"),
            "year_high": row.get("yearHigh"),
            "year_low": row.get("yearLow"),
            "pct_30d": row.get("perChange30d"),
            "pct_365d": row.get("perChange365d"),
        })
    return out


def _run_sme_momentum(symbols, name_map, sector_map):
    """Ignores the NSE-750 symbols/name_map/sector_map every other
    runner uses — see module comment above. name_map is still consulted
    as a bonus enrichment on the off chance a symbol happens to overlap
    (it generally won't; SME tickers are a disjoint list from the main
    board)."""
    try:
        universe = _sme_fetch_universe()
    except Exception as e:
        return None, f"NSE Emerge universe fetch failed: {e}"
    if not universe:
        return None, "NSE Emerge universe was empty"

    rows, skipped = [], []
    for u in universe:
        sym = u["symbol"]
        price, roc_1y = u["price"], u["pct_365d"]
        if price is None or roc_1y is None:
            skipped.append(sym)  # typically listed under a year — no trustworthy 365d figure yet
            continue
        year_high = u["year_high"]
        rows.append({
            "symbol": sym,
            "name": name_map.get(sym, sym),
            "sector": "NSE Emerge (SME)",
            "close": round(float(price), 2),
            "as_of": date.today().isoformat(),
            "pct_30d": round(float(u["pct_30d"]), 2) if u["pct_30d"] is not None else None,
            "roc_1y_pct": round(float(roc_1y), 2),
            "year_high": year_high,
            "pct_off_high": round((float(price) / year_high - 1) * 100, 2) if year_high else None,
        })

    rows.sort(key=lambda r: -r["roc_1y_pct"])
    for i, r in enumerate(rows, 1):
        r["rank"] = i
    return {"label": SME_LABEL, "push_rows": rows, "scanned": len(rows), "skipped": len(skipped)}, None


# ── volumeRockers ────────────────────────────────────────────────────────────
#
# Added 2026-09-05 on request — "add one last tab for volume rockers",
# reproducing a "Biggest Action of the Day / Top 20 High Volume & High
# Gain Stocks" table shared as a screenshot (Nifty Millionaire /
# Datawrapper source, not a video/podcast this time — no methodology to
# verify against, so this is a straightforward "today's up-movers with
# the biggest volume spike vs their own recent average" screen, the
# plain reading of the screenshot's own column names). Runs on the
# regular NSE 750 universe like most tabs here (not a special universe
# like smeMomentum) — Volume just wasn't a column any existing screener
# needed before, so _ms_fetch_daily never fetched it until now.
#
# Definition: today's Close > yesterday's Close (a gainer — the
# screenshot's rows are all positive %, so this filters out decliners
# rather than showing every stock's volume ratio regardless of
# direction) AND has enough history for a trailing ~1-month volume
# baseline. Ranked by Volume Change Times = today's volume ÷ the
# average of the PRIOR ~22 trading days' volume (one trading month,
# deliberately excluding today itself so a huge spike day doesn't
# inflate its own baseline and understate its own ratio). Turnover
# (₹ Cr) = today's volume × today's close, in crores — an approximation
# of the screenshot's own "Turnover Value" (true turnover would be the
# sum of every trade's price×quantity through the day, which isn't
# available from a daily OHLCV bar; volume×close is the standard
# approximation used when only end-of-day bars are available). No
# market-cap or absolute-volume floor — same reasoning as maBreakout/
# valueRsiTurnaround elsewhere in this file: no bulk market-cap source
# across 750 stocks, and the NSE 750 universe's own inclusion bar
# already excludes true microcaps in practice.

VR_LOOKBACK_TRADING_DAYS = 22  # ~1 trading month, for the volume baseline
VR_FETCH_DAYS_BUFFER = 55      # calendar days back — comfortably covers 22 trading days + today with holidays/weekends
VR_MIN_HISTORY_DAYS = VR_LOOKBACK_TRADING_DAYS + 2
VR_TOP_N = 20


def _run_volume_rockers(symbols, name_map, sector_map):
    start = (date.today() - timedelta(days=VR_FETCH_DAYS_BUFFER)).isoformat()
    # 2026-09-14 — reads the shared nse750PriceCache; see that cache's own module comment.
    daily = _price_cache_read(symbols, start, need_volume=True)
    if daily is None:
        return None, "no data fetched from yfinance"

    rows, skipped = [], []
    for sym, g in daily.groupby("symbol"):
        g = g.sort_values("date")
        if len(g) < VR_MIN_HISTORY_DAYS:
            skipped.append(sym)
            continue
        last, prev = g.iloc[-1], g.iloc[-2]
        if (date.today() - last["date"].date()).days > NSE_STALE_DAYS:
            skipped.append(sym)
            continue
        ltp, prev_close = float(last["Close"]), float(prev["Close"])
        day_vol = float(last["Volume"])
        if prev_close <= 0 or day_vol <= 0:
            skipped.append(sym)
            continue
        hist_vol = g["Volume"].iloc[-(VR_LOOKBACK_TRADING_DAYS + 1):-1]  # prior ~22 sessions, excluding today
        month_vol_avg = float(hist_vol.mean()) if len(hist_vol) >= 10 else None
        if not month_vol_avg or month_vol_avg <= 0:
            skipped.append(sym)
            continue

        rows.append({
            "symbol": sym,
            "name": name_map.get(sym, sym),
            "sector": sector_map.get(sym, ""),
            "ltp": round(ltp, 2),
            "as_of": last["date"].date().isoformat(),
            "day_vol": int(day_vol),
            "month_vol_avg": int(round(month_vol_avg)),
            "turnover_cr": round(day_vol * ltp / 1e7, 2),
            "day_chg_pct": round((ltp / prev_close - 1) * 100, 2),
            "vol_change_times": round(day_vol / month_vol_avg, 1),
        })

    gainers = [r for r in rows if r["day_chg_pct"] > 0]
    gainers.sort(key=lambda r: -r["vol_change_times"])
    top = gainers[:VR_TOP_N]
    for i, r in enumerate(top, 1):
        r["rank"] = i
    return {"label": "Volume Rockers", "push_rows": top, "scanned": len(rows), "skipped": len(skipped)}, None


# ── globalCountryEtfs / globalCurrencies ────────────────────────────────────
#
# Added 2026-09-06 — "our currency and country level skill we have to
# built on page... which currency and country etfs are outperforming,
# on weekly, monthly, qtr, biannual, yearly basis". Ports Harish's own
# ~/.claude/skills/MacroRegimeRadar (local, yfinance-only, no auth —
# same low-risk profile as every other yfinance-based tab in this file,
# unlike smeMomentum/portfolioAllocation) to Vercel-native, so it shows
# up as a page in this app instead of only a local Excel export.
#
# Two independent screener keys, both porting that skill's own tickers
# and formulas VERBATIM (not reimplemented by hand) — deliberately kept
# as two separate keys/sections rather than one merged table, since
# they answer two different questions with two different universes:
#   - globalCountryEtfs: scripts/global_alpha_scan.py's own 51-country/
#     region ETF universe (real tradable tickers — EWJ, EWZ, INDA, SPY,
#     etc.), ranked by alpha vs India (INDA) — "which country ETFs are
#     outperforming". TIMEFRAMES extended with 1W (the original script
#     only had 1M/3M/6M/1Y) to match "weekly...yearly" exactly, same
#     "why not 1W" addition already made twice elsewhere in this file
#     (RS_WEIGHTS, SEC_WEIGHTS/SSA_WEIGHTS).
#   - globalCurrencies: scripts/macro_regime_radar.py's Part 3
#     CURRENCY_EQUITY_UNIVERSE (12 countries), FX return ONLY (not the
#     local-index/USD-equivalent columns that script also computes) —
#     the local-index side would mostly just duplicate
#     globalCountryEtfs for the same 12 countries, so this stays
#     focused on "which currencies are strengthening".

GCE_ETF_UNIVERSE = {
    "India (benchmark)": ("INDA", "Benchmark"),
    "South Korea": ("EWY", "Asia-Pacific"),
    "Taiwan": ("EWT", "Asia-Pacific"),
    "Peru": ("EPU", "Americas"),
    "Chile": ("ECH", "Americas"),
    # 2026-09-14 ("check tickers in the list as well, some do have
    # issues") — GXG (Global X MSCI Colombia ETF) is delisted; live-
    # checked via yfinance ("possibly delisted; no price data found").
    # Global X renamed/re-ticker'd the SAME fund to COLO — confirmed
    # live: yfinance's own longName for COLO is still "Global X MSCI
    # Colombia ETF", 251 trading days of real history, and
    # AMEX:COLO loads a real TradingView chart (unlike AMEX:GXG).
    "Colombia": ("COLO", "Americas"),
    "Austria": ("EWO", "Europe"),
    "Israel": ("EIS", "Middle East/Africa"),
    "Netherlands": ("EWN", "Europe"),
    "Spain": ("EWP", "Europe"),
    "Poland": ("EPOL", "Europe"),
    "South Africa": ("EZA", "Middle East/Africa"),
    "Norway": ("NORW", "Europe"),
    "Japan": ("EWJ", "Asia-Pacific"),
    "Brazil": ("EWZ", "Americas"),
    "Canada": ("EWC", "Americas"),
    "Italy": ("EWI", "Europe"),
    "Thailand": ("THD", "Asia-Pacific"),
    "Greece": ("GREK", "Europe"),
    "Mexico": ("EWW", "Americas"),
    "Singapore": ("EWS", "Asia-Pacific"),
    "Ireland": ("EIRL", "Europe"),
    "UK": ("EWU", "Europe"),
    "Belgium": ("EWK", "Europe"),
    "Switzerland": ("EWL", "Europe"),
    "Sweden": ("EWD", "Europe"),
    "Malaysia": ("EWM", "Asia-Pacific"),
    "Australia": ("EWA", "Asia-Pacific"),
    "France": ("EWQ", "Europe"),
    "Turkey": ("TUR", "Middle East/Africa"),
    "Hong Kong": ("EWH", "Asia-Pacific"),
    "Argentina": ("ARGT", "Americas"),
    "Germany": ("EWG", "Europe"),
    "New Zealand": ("ENZL", "Asia-Pacific"),
    "Vietnam": ("VNM", "Asia-Pacific"),
    "Saudi Arabia": ("KSA", "Middle East/Africa"),
    "Philippines": ("EPHE", "Asia-Pacific"),
    "China": ("MCHI", "Asia-Pacific"),
    "Indonesia": ("EIDO", "Asia-Pacific"),
    "USA": ("SPY", "Americas"),
    "World (ACWI)": ("ACWI", "Global/Broad"),
    "Emerging Markets (EEM)": ("EEM", "Global/Broad"),
    "Developed ex-US (EFA)": ("EFA", "Global/Broad"),
    "World ex-US (ACWX)": ("ACWX", "Global/Broad"),
    "Asia ex-Japan (AAXJ)": ("AAXJ", "Global/Broad"),
    "Latin America (ILF)": ("ILF", "Global/Broad"),
    "Europe (VGK)": ("VGK", "Global/Broad"),
    # 2026-09-14 ("check tickers in the list as well, some do have
    # issues") — Frontier Markets (FM, iShares MSCI Frontier and Select
    # EM ETF) is delisted; live-confirmed two ways: yfinance ("possibly
    # delisted; no price data found") and TradingView (AMEX:FM shows
    # "This symbol doesn't exist"). Searched for a live replacement
    # tracking the same frontier-markets segment — nothing turned up
    # except mutual funds (not exchange-traded, no comparable daily
    # price series), so this row is dropped rather than guess at a
    # ticker. A real frontier-markets ETF can be added back if/when one
    # is confirmed live, same as every other entry here.
    "Qatar": ("QAT", "Middle East/Africa"),
    "UAE": ("UAE", "Middle East/Africa"),
    "Kuwait": ("KWT", "Middle East/Africa"),
}
GCE_TIMEFRAMES = [("1w", 7), ("1m", 30), ("3m", 91), ("6m", 182), ("1y", 365)]
GCE_MIN_ALPHA_1Y_TAG = 20  # same "not worth tagging below this" bar as the original script

# 2026-09-14 ("what is wrong here" — a screenshot of AMEX:ENZL's
# TradingView chart showing "This symbol doesn't exist") — exactly the
# one-off mislisting the module comment above always expected ("not
# individually verified per-ticker... if a specific one turns out to
# be mislisted, that's a one-off fix"). Live-checked on TradingView:
# ENZL (iShares MSCI New Zealand ETF) is actually listed under
# NASDAQ:ENZL, not AMEX:ENZL. Kept as a small override dict rather than
# reshaping GCE_ETF_UNIVERSE itself (every other entry's blanket AMEX
# assumption is unconfirmed but unchallenged) — extend this dict for
# any future one-off the same way.
GCE_TV_EXCHANGE_OVERRIDE = {"ENZL": "NASDAQ"}


def _gxc_fetch_history(ticker, period="2y"):
    try:
        df = yf.Ticker(ticker).history(period=period, auto_adjust=True)
        if df is None or df.empty:
            return None
        df.index = df.index.tz_localize(None) if df.index.tz is not None else df.index
        return df
    except Exception:
        return None


def _gxc_pct_return(df, days):
    if df is None or len(df) < 2:
        return None
    close = df["Close"].dropna()
    if len(close) < 2:
        return None
    end = close.iloc[-1]
    cutoff = close.index[-1] - pd.Timedelta(days=days)
    prior = close[close.index <= cutoff]
    start = prior.iloc[-1] if len(prior) else close.iloc[0]
    if start == 0 or pd.isna(start):
        return None
    return (end / start - 1.0) * 100.0


# 2026-09-28 ("macro page not matching alltechnical page, where is
# 52WH%, ATH% and other details") — same two columns All Technicals
# shows per NSE750 stock (nse750Technicals' own pct_from_ath/
# pct_from_52w_high), now for the ETF/currency universe too. "ATH" here
# means "highest point within whatever history _gxc_fetch_history
# fetched" (5y for these two call sites, bumped from the shared
# helper's 2y default) — the same honest, bounded-by-fetch-window
# caveat nse750Technicals' own ATH already carries, not a genuine
# since-inception high.
#
# is_direct mirrors _gxc_pct_return's own currency-direction handling
# (see _run_global_currencies' module comment): for a directly-quoted
# pair (USD per 1 local unit, e.g. EURUSD), "strength" tracks the raw
# price, so its peak is the raw series' own High. For an inverted pair
# (local units per 1 USD, e.g. USDINR), strength is the RECIPROCAL of
# the raw price, so strength's own peak is the raw series' own trough
# (Low) — inverted twice, the ratio flips accordingly. Country ETFs
# are always direct (a plain USD price, no inversion concept).
def _gxc_pct_from_high(df, is_direct=True, lookback_days=None):
    if df is None or len(df) < 2:
        return None
    close = df["Close"].dropna()
    if close.empty:
        return None
    extreme = df["High" if is_direct else "Low"].dropna()
    if extreme.empty:
        return None
    if lookback_days is not None:
        cutoff = extreme.index[-1] - pd.Timedelta(days=lookback_days)
        extreme = extreme[extreme.index >= cutoff]
        if extreme.empty:
            return None
    current = close.iloc[-1]
    if is_direct:
        peak = extreme.max()
        return round((current / peak - 1) * 100, 2) if peak else None
    trough = extreme.min()
    return round((trough / current - 1) * 100, 2) if trough else None


def _gce_classify(alpha_1y, alpha_3m):
    if alpha_1y is None or alpha_1y < GCE_MIN_ALPHA_1Y_TAG:
        return None
    if alpha_3m is None:
        return "Unclear"
    if alpha_3m >= 5:
        return "Accelerating"
    if alpha_3m < 0:
        return "Cooling"
    return "Steady"


def _run_global_country_etfs(symbols, name_map, sector_map):
    # 2026-09-28 — 5y, not the shared helper's 2y default, so
    # pct_from_ath below has a meaningfully deeper lookback than the
    # 52W-high figure it sits next to.
    hist = {label: _gxc_fetch_history(ticker, period="5y") for label, (ticker, _region) in GCE_ETF_UNIVERSE.items()}
    india_hist = hist.get("India (benchmark)")

    rows, skipped = [], []
    for label, (ticker, region) in GCE_ETF_UNIVERSE.items():
        if label == "India (benchmark)":
            continue
        h = hist[label]
        # 2026-09-13 ("add a price column with a link to trading View")
        # — every ETF here is a US-listed (mostly NYSE Arca) ETF; AMEX
        # is TradingView's own exchange code for that listing venue,
        # same prefix already proven working for DBC/SIL/GDX/COPX in
        # SA_ASSET_UNIVERSE above. Not individually verified per-ticker
        # (50 of them) — if a specific one turns out to be mislisted
        # (e.g. actually NASDAQ-listed), that's a one-off fix the same
        # way Gold/Silver/Copper's own chart-link mismatches were
        # caught and fixed earlier.
        close = round(float(h["Close"].dropna().iloc[-1]), 2) if h is not None and len(h["Close"].dropna()) else None
        exch = GCE_TV_EXCHANGE_OVERRIDE.get(ticker, "AMEX")
        tv_url = f"https://www.tradingview.com/chart/?symbol={urllib.parse.quote(f'{exch}:{ticker}')}"
        row = {"country": label, "symbol": ticker, "sector": region, "close": close, "tradingview_url": tv_url}
        alphas = {}
        for tf, days in GCE_TIMEFRAMES:
            r = _gxc_pct_return(h, days)
            i = _gxc_pct_return(india_hist, days)
            row[f"r_{tf}"] = round(r, 1) if r is not None else None
            alpha = None if (r is None or i is None) else round(r - i, 1)
            row[f"alpha_{tf}"] = alpha
            alphas[tf] = alpha
        if row["alpha_1y"] is None:
            skipped.append(label)
        row["tag"] = _gce_classify(alphas.get("1y"), alphas.get("3m"))
        row["pct_from_52w_high"] = _gxc_pct_from_high(h, lookback_days=365)
        row["pct_from_ath"] = _gxc_pct_from_high(h)
        rows.append(row)

    rows.sort(key=lambda r: (r["alpha_1y"] is None, -(r["alpha_1y"] if r["alpha_1y"] is not None else -999)))
    for i, r in enumerate(rows, 1):
        r["rank"] = i
    return {"label": "Global Country ETFs", "push_rows": rows, "scanned": len(rows), "skipped": len(skipped)}, None


# country, FX ticker, whether FX ticker is quoted as "USD per 1 unit of
# local" (True -> rising = local currency APPRECIATING, e.g. EURUSD=X;
# False -> ticker is "local units per 1 USD", rising = local currency
# DEPRECIATING, must be inverted, e.g. USDINR=X) — identical semantics
# and identical universe to macro_regime_radar.py's own
# CURRENCY_EQUITY_UNIVERSE (the index/idx_ticker columns from that
# tuple aren't needed here, see module comment above).
GCU_CURRENCY_UNIVERSE = [
    ("India", "USDINR=X", False),
    ("Brazil", "USDBRL=X", False),
    ("Mexico", "USDMXN=X", False),
    ("Indonesia", "USDIDR=X", False),
    ("South Africa", "USDZAR=X", False),
    ("Turkey", "USDTRY=X", False),
    ("China", "USDCNY=X", False),
    ("Japan", "USDJPY=X", False),
    ("South Korea", "USDKRW=X", False),
    ("Germany", "EURUSD=X", True),
    ("UK", "GBPUSD=X", True),
    ("Australia", "AUDUSD=X", True),
]


def _run_global_currencies(symbols, name_map, sector_map):
    fx_hist = {}
    for _country, fx_ticker, _is_direct in GCU_CURRENCY_UNIVERSE:
        if fx_ticker not in fx_hist:
            fx_hist[fx_ticker] = _gxc_fetch_history(fx_ticker, period="5y")

    rows, skipped = [], []
    for country, fx_ticker, is_direct in GCU_CURRENCY_UNIVERSE:
        h = fx_hist.get(fx_ticker)
        # 2026-09-13 ("same to currency table as well") — FX_IDC is
        # TradingView's own free, broker-agnostic FX data provider,
        # covering every major/cross pair without needing a specific
        # broker account — the standard prefix for embeddable/free FX
        # chart links. Pair name is the ticker with yfinance's "=X"
        # suffix stripped (USDINR=X -> USDINR), already how the pair
        # reads on TradingView.
        close = round(float(h["Close"].dropna().iloc[-1]), 4) if h is not None and len(h["Close"].dropna()) else None
        tv_pair = fx_ticker.replace("=X", "")
        tv_url = f"https://www.tradingview.com/chart/?symbol={urllib.parse.quote(f'FX_IDC:{tv_pair}')}"
        row = {"country": country, "symbol": fx_ticker, "close": close, "tradingview_url": tv_url}
        for tf, days in GCE_TIMEFRAMES:
            raw = _gxc_pct_return(h, days)
            ret = raw if (raw is None or is_direct) else -raw
            row[f"r_{tf}"] = round(ret, 2) if ret is not None else None
        if row["r_1m"] is None:
            skipped.append(country)
        # 2026-09-28 — direction-matched to the r_* columns above: for
        # an inverted pair (is_direct=False), "52W high"/"ATH" mean the
        # local currency's own strongest point against the dollar, not
        # a literal max of the raw quoted rate (see _gxc_pct_from_high's
        # own comment for why that's the raw series' Low, not High).
        row["pct_from_52w_high"] = _gxc_pct_from_high(h, is_direct=is_direct, lookback_days=365)
        row["pct_from_ath"] = _gxc_pct_from_high(h, is_direct=is_direct)
        rows.append(row)

    rows.sort(key=lambda r: (r["r_1m"] is None, -(r["r_1m"] if r["r_1m"] is not None else -999)))
    for i, r in enumerate(rows, 1):
        r["rank"] = i
    return {"label": "Global Currencies", "push_rows": rows, "scanned": len(rows), "skipped": len(skipped)}, None


# ── ratesFx ──────────────────────────────────────────────────────────────────
#
# 2026-10-02 ("major bond market like US & IN Yield changes, D/W/M/Y &
# also currency for same USD and INR") — shown as a compact panel on the
# Portfolio page. Started as US yields + USD/INR + DXY; the yield rows
# were removed the same day ("remove all this and only keep Currency
# changes") — what's left is USD/INR and the Dollar Index with D/W/M/Q/Y
# % changes and a TradingView link per row, plus (same day) the S&P 500,
# Nasdaq, Nifty MidSmallcap 400 and Nifty Smallcap 250. The key stays
# "ratesFx" (cron, Run now button and the pushed rows all hang off it)
# rather than renaming and orphaning the stored data.
RFX_UNIVERSE = [
    ("USD/INR", "USDINR=X", "FX_IDC:USDINR", "fx"),
    ("Dollar Index", "DX-Y.NYB", "TVC:DXY", "fx"),
    ("S&P 500", "^GSPC", "SP:SPX", "index"),
    ("Nasdaq Composite", "^IXIC", "NASDAQ:IXIC", "index"),
]
RFX_TIMEFRAMES = [("1d", 1), ("1w", 7), ("1m", 30), ("1q", 91), ("6m", 182), ("1y", 365)]  # 91/182 days = a quarter / half-year, same as GCE_TIMEFRAMES' 3m/6m

# 2026-10-02 ("can we add an indian NIFTYMIDSMALL and US Index S&P or
# NASDAQ index") — Nifty MidSmallcap 400 / Smallcap 250 can't come from
# Yahoo: their .NS tickers return a single quote point and no history
# (checked live), and niftyindices.com's own historical-data endpoint
# answers with an HTML block page instead of data. NSE's archive CSV of
# every index's daily open/high/low/close (same archives.nseindia.com
# host the stock universe above already reads from Vercel, files exist
# back many years and answer in ~0.15s) has them.
#
# 2026-10-02 ("also add these columns % vs 200D EMA, % vs 33W EMA, % from
# ATH, % from 52W High") — those need years of daily bars, so instead of
# fetching a handful of files per run the daily bars are kept in their
# own meta key (rfx_nse_history, deliberately NOT inside
# momentum_screeners so the bundle stays small). The first run backfills
# 5 years with a thread pool (~1,300 files, well inside the function's
# time limit; a time budget stops it early and the next run carries on),
# every run after that only fetches the last few days.
# (display name, NSE's own name in the CSV, TradingView symbol, our symbol key).
# Nifty Smallcap 250 added the same day ("also NIFTYSMLCAP250").
RFX_NSE_INDICES = [
    # Nifty 500 and Nifty Microcap 250 added 2026-10-04 ("under pf page add index
    # niftyMicroCap250 and nifty500"), broad -> narrow
    ("Nifty 500", "Nifty 500", "NSE:CNX500", "NIFTY500"),
    ("Nifty MidSmallcap 400", "Nifty MidSmallcap 400", "NSE:NIFTYMIDSML400", "NIFTYMIDSML400"),
    ("Nifty Smallcap 250", "Nifty Smallcap 250", "NSE:NIFTYSMLCAP250", "NIFTYSMLCAP250"),
    ("Nifty Microcap 250", "Nifty Microcap 250", "NSE:NIFTY_MICROCAP250", "NIFTYMICROCAP250"),
]
# NSE publishes an index's daily file only after ~6 pm IST, so from the close until then the
# NSE history is a session behind (2026-10-08: the table said "as of 2026-10-08" while showing
# the 7 Oct closes — Smallcap 250 +0.09% when it was -2.4%). Yahoo already carries the live /
# closing level for these four (their .NS tickers give one quote point, no history), so that
# quote is appended as a provisional bar until NSE's official file arrives and replaces it.
RFX_YAHOO_LIVE = {
    "Nifty 500": "^CRSLDX",
    "Nifty MidSmallcap 400": "NIFTYMIDSML400.NS",
    "Nifty Smallcap 250": "NIFTYSMLCAP250.NS",
    "Nifty Microcap 250": "NIFTY_MICROCAP250.NS",
}
# Read from the same daily NSE file and kept in the same history, but not shown as a ratesFx row: the 10-year benchmark G-Sec
# clean-price index, which marketPulse turns into an India 10Y yield history (2026-10-25, "USDINR, US Bond & IN Bond Yields ...
# and all correlations") because Yahoo carries no Indian yield series at all.
RFX_NSE_EXTRA = ["Nifty 10 yr Benchmark G-Sec (Clean Price)"]
RFX_NSE_HISTORY_KEY = "rfx_nse_history"
RFX_HISTORY_DAYS = 1825  # 5y, same window the ETF/currency tables' "ATH" is bounded by


def _rfx_to_float(x, fallback=None):
    try:
        return float(x)
    except (TypeError, ValueError):
        return fallback


class _RfxBlocked(Exception):
    """NSE's CDN answered 403 even after backing off — rate limiting."""


def _rfx_fetch_nse_day(d, session):
    """(date, {NSE index name: [open, high, low, close]}) for one trading
    day, (date, None) when NSE has no file for it (weekend/holiday/not yet
    published). Network errors raise, so the caller doesn't mark the day as
    checked and a later run retries it. archives.nseindia.com soft-limits
    bursts (live: 8 parallel workers got 403s for ~1,000 of 1,300 files,
    then recovered a few seconds later), hence the backoff on 403."""
    url = f"https://archives.nseindia.com/content/indices/ind_close_all_{d.strftime('%d%m%Y')}.csv"
    time.sleep(0.15)
    r = None
    for attempt in range(3):
        r = session.get(url, headers={"User-Agent": "Mozilla/5.0"}, timeout=15)
        if r.status_code != 403:
            break
        time.sleep(1.0 * (attempt + 1))
    if r.status_code == 403:
        raise _RfxBlocked(url)
    if r.status_code == 404:
        return d, None
    r.raise_for_status()
    wanted = {n.lower(): n for n in [spec[1] for spec in RFX_NSE_INDICES] + RFX_NSE_EXTRA}
    out = {}
    for row in csv.DictReader(io.StringIO(r.text)):
        name = wanted.get(row.get("Index Name", "").strip().lower())
        if not name:
            continue
        close = _rfx_to_float(row.get("Closing Index Value"))
        if close is None:
            continue
        # older files can carry "-" for open/high/low — fall back to the close
        out[name] = [
            _rfx_to_float(row.get("Open Index Value"), close),
            _rfx_to_float(row.get("High Index Value"), close),
            _rfx_to_float(row.get("Low Index Value"), close),
            close,
        ]
    return d, out


def _rfx_nse_history_update(time_budget_s=200):
    """Load the stored daily history, fetch whatever weekdays in the last
    5y it hasn't checked yet (newest first; today and yesterday are always
    re-checked since NSE publishes late), save it back, return it. Gentle
    on purpose (2 workers, backoff, stops early if NSE keeps refusing) —
    anything not reached is simply picked up by the next run."""
    from concurrent.futures import ThreadPoolExecutor

    conn = get_conn()
    try:
        hist = get_meta(conn, RFX_NSE_HISTORY_KEY, None) or {}
    finally:
        conn.close()
    days = hist.get("days") or {}
    checked = set(hist.get("checked") or [])
    today = date.today()
    start = today - timedelta(days=RFX_HISTORY_DAYS)

    always = {today, today - timedelta(days=1)}
    # An index added to RFX_NSE_INDICES after the history was first built has no
    # bars on the days already stored: re-fetch those days (the same daily file
    # carries every index) until it does. A day NSE never published stays in
    # `checked` and is not asked again.
    wanted = {spec[1] for spec in RFX_NSE_INDICES} | set(RFX_NSE_EXTRA)
    sig = "|".join(sorted(wanted))
    refetched = set(hist.get("refetched") or []) if hist.get("sig") == sig else set()  # days already re-read for THIS index set
    incomplete = {k for k, v in days.items() if not wanted.issubset(v) and k not in refetched}
    todo = []
    d = today
    while d >= start:
        if d.weekday() < 5 and (d in always or d.isoformat() not in checked or d.isoformat() in incomplete):
            todo.append(d)
        d -= timedelta(days=1)

    t0 = time.monotonic()
    session = requests.Session()
    stop = False
    for i in range(0, len(todo), 24):
        if stop or time.monotonic() - t0 > time_budget_s:
            break
        batch = todo[i:i + 24]
        blocked = 0
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(_rfx_fetch_nse_day, bd, session) for bd in batch]
            for bd, fut in zip(batch, futures):
                try:
                    _, vals = fut.result()
                except _RfxBlocked:
                    blocked += 1
                    continue
                except Exception:
                    continue
                if vals:
                    days[bd.isoformat()] = vals
                    refetched.add(bd.isoformat())
                if bd not in always or vals:
                    checked.add(bd.isoformat())
        if blocked >= len(batch) // 2:
            stop = True
    cutoff = start.isoformat()
    days = {k: v for k, v in days.items() if k >= cutoff}
    checked = {k for k in checked if k >= cutoff}
    hist = {"days": days, "checked": sorted(checked), "sig": sig, "refetched": sorted(k for k in refetched if k >= cutoff)}
    conn = get_conn()
    try:
        set_meta(conn, RFX_NSE_HISTORY_KEY, hist)
    finally:
        conn.close()
    return days


def _rfx_live_quote(ticker):
    """(IST date, last price, previous close) from Yahoo's chart meta, or None."""
    try:
        r = requests.get(f"https://query1.finance.yahoo.com/v8/finance/chart/{ticker}", params={"range": "5d", "interval": "1d"}, headers={"User-Agent": "Mozilla/5.0"}, timeout=15)
        res = r.json()["chart"]["result"][0]
        m = res["meta"]
        price, prev, ts = m.get("regularMarketPrice"), m.get("chartPreviousClose"), m.get("regularMarketTime")
        # chartPreviousClose is the close BEFORE the 5-day range when Yahoo returns several bars
        # (Smallcap 250: 17,655 = 3 sessions back, not yesterday's 17,918) — yesterday is the
        # second-to-last bar then; with a single bar it is the real previous close
        closes = [c for c in (res["indicators"]["quote"][0].get("close") or []) if c]
        if len(closes) >= 2:
            prev = closes[-2]
        if not (price and prev and ts):
            return None
        d = (datetime.utcfromtimestamp(ts) + timedelta(hours=5, minutes=30)).date()
        return d, float(price), float(prev)
    except Exception:
        return None


def _rfx_with_live_bar(frame, nse_name):
    """The NSE history frame, plus today's provisional bar from Yahoo when NSE's file
    for today isn't out yet. Skipped unless Yahoo's previous close matches NSE's last
    close (so a mismatched series can never splice in a wrong level)."""
    ticker = RFX_YAHOO_LIVE.get(nse_name)
    if frame is None or not ticker:
        return frame
    q = _rfx_live_quote(ticker)
    if not q:
        return frame
    d, price, prev = q
    last_date, last_close = frame.index[-1].date(), float(frame["Close"].iloc[-1])
    if d <= last_date or not last_close or abs(prev / last_close - 1) > 0.005:
        return frame
    ext = pd.DataFrame([[price, price, price, price]], index=pd.to_datetime([d]), columns=["Open", "High", "Low", "Close"])
    return pd.concat([frame, ext])


def _rfx_nse_frame(days, nse_name):
    """The stored daily bars for one NSE index as an Open/High/Low/Close
    DataFrame (DatetimeIndex), the same shape _gxc_fetch_history returns."""
    items = sorted((k, v[nse_name]) for k, v in days.items() if nse_name in v)
    if len(items) < 2:
        return None
    return pd.DataFrame(
        [v for _, v in items],
        index=pd.to_datetime([k for k, _ in items]),
        columns=["Open", "High", "Low", "Close"],
    )


def _rfx_change(df, days):
    if df is None or len(df) < 2:
        return None
    close = df["Close"].dropna()
    if len(close) < 2:
        return None
    end = close.iloc[-1]
    if days == 1:
        start = close.iloc[-2]
    else:
        cutoff = close.index[-1] - pd.Timedelta(days=days)
        prior = close[close.index <= cutoff]
        # No bar near the window's start (a still-backfilling NSE history,
        # say) means no honest answer — never fall back to the first bar
        # and call it a 1-year change.
        if not len(prior) or (cutoff - prior.index[-1]).days > 10:
            return None
        start = prior.iloc[-1]
    if pd.isna(start) or pd.isna(end) or start == 0:
        return None
    return round((end / start - 1) * 100, 2)


def _rfx_levels(df):
    """% vs the 20-, 50- and 200-day and 33-week EMAs and % below the all-time/52-week
    high, for one instrument's Open/High/Low/Close frame. EMAs are on OHLC4
    per this account's standing convention (the weekly one on weekly
    OHLC4 resampled from the daily bars) and compared against the latest
    close; peaks use the highs. ATH is bounded by however much history the
    frame holds (5y). None for anything without enough bars yet."""
    out = {"pct_20d_ema": None, "pct_50d_ema": None, "pct_200d_ema": None, "pct_33w_ema": None, "pct_from_ath": None, "pct_from_52w_high": None}
    if df is None or len(df) < 2:
        return out
    df = df.dropna(subset=["Open", "High", "Low", "Close"])
    if len(df) < 2:
        return out
    cur = float(df["Close"].iloc[-1])
    daily_ohlc4 = (df["Open"] + df["High"] + df["Low"] + df["Close"]) / 4
    # 2026-10-02 ("we can add 20DEMA% & 50DEMA% as well") — 20D/50D join the 200D
    for period, key in ((20, "pct_20d_ema"), (50, "pct_50d_ema"), (200, "pct_200d_ema")):
        if len(daily_ohlc4) >= period:
            ema = float(daily_ohlc4.ewm(span=period, adjust=False).mean().iloc[-1])
            out[key] = round((cur / ema - 1) * 100, 2) if ema else None
    wk = df.resample("W-FRI").agg({"Open": "first", "High": "max", "Low": "min", "Close": "last"}).dropna()
    if len(wk) >= 33:
        wk_ohlc4 = (wk["Open"] + wk["High"] + wk["Low"] + wk["Close"]) / 4
        ema = float(wk_ohlc4.ewm(span=33, adjust=False).mean().iloc[-1])
        out["pct_33w_ema"] = round((cur / ema - 1) * 100, 2) if ema else None
    # Peaks only once the history actually spans the window (ATH = the 5y
    # window, 52W high = a year) — a half-backfilled NSE history would
    # otherwise report its own short-window high as the ATH.
    span_days = (df.index[-1] - df.index[0]).days
    if span_days >= RFX_HISTORY_DAYS - 150:
        ath = float(df["High"].max())
        if ath:
            out["pct_from_ath"] = round((cur / ath - 1) * 100, 2)
    if span_days >= 360:
        recent = df[df.index >= df.index[-1] - pd.Timedelta(days=365)]
        high_52w = float(recent["High"].max()) if len(recent) else None
        if high_52w:
            out["pct_from_52w_high"] = round((cur / high_52w - 1) * 100, 2)
    return out


def _rfx_row(name, symbol, kind, tv, df):
    close = df["Close"].dropna() if df is not None else None
    if close is None or close.empty:
        return None
    row = {
        "name": name,
        "symbol": symbol,
        "kind": kind,
        "level": round(float(close.iloc[-1]), 2),
        "tradingview_url": f"https://www.tradingview.com/chart/?symbol={urllib.parse.quote(tv)}",
    }
    for tf, days in RFX_TIMEFRAMES:
        row[f"chg_{tf}"] = _rfx_change(df, days)
    row.update(_rfx_levels(df))
    return row


# 2026-10-16 ("add Gold & Silver in Rupee Terms ... since we have major allocation", then "instead of GOLDBEES ETF replace with
# actual GOLD MCX and same for Silver") — the MCX front-month futures, in rupees (gold per 10 g, silver per kg), read from
# TradingView's public scanner (mcxindia.com itself answers 403 to scripts, and MCX's iCOMDEX index has no public feed).
# The continuous front-month contract carries a small step each time it rolls to the next expiry. If the scanner can't be
# reached, the NSE gold/silver ETFs (rupee price as traded in India) stand in so the rows never vanish.
RFX_MCX = [
    ("Gold · MCX (₹/10g)", "MCX:GOLD1!", "GOLDBEES.NS", "NSE:GOLDBEES"),
    ("Silver · MCX (₹/kg)", "MCX:SILVER1!", "SILVERBEES.NS", "NSE:SILVERBEES"),
]
RFX_TV_COLS = ["close", "change", "Perf.W", "Perf.1M", "Perf.3M", "Perf.6M", "Perf.Y", "EMA20", "EMA50", "EMA200", "High.All", "price_52_week_high"]


def _rfx_mcx_rows():
    """{tv_symbol: row} for the MCX contracts, or {} when the scanner is unreachable."""
    try:
        r = requests.post(
            "https://scanner.tradingview.com/futures/scan",
            headers={"User-Agent": "Mozilla/5.0", "Origin": "https://www.tradingview.com", "Referer": "https://www.tradingview.com/"},
            json={"symbols": {"tickers": [m[1] for m in RFX_MCX], "query": {"types": []}}, "columns": RFX_TV_COLS},
            timeout=20,
        )
        if r.status_code != 200:
            return {}
        out = {}
        for item in r.json().get("data") or []:
            v = dict(zip(RFX_TV_COLS, item.get("d") or []))
            c = v.get("close")
            if not c:
                continue
            pct = lambda ref: round((c / ref - 1) * 100, 2) if ref else None
            r2 = lambda x: round(x, 2) if isinstance(x, (int, float)) else None
            out[item["s"]] = {
                "level": round(float(c), 2),
                "chg_1d": r2(v.get("change")), "chg_1w": r2(v.get("Perf.W")), "chg_1m": r2(v.get("Perf.1M")),
                "chg_1q": r2(v.get("Perf.3M")), "chg_6m": r2(v.get("Perf.6M")), "chg_1y": r2(v.get("Perf.Y")),
                "pct_20d_ema": pct(v.get("EMA20")), "pct_50d_ema": pct(v.get("EMA50")), "pct_200d_ema": pct(v.get("EMA200")),
                "pct_from_ath": pct(v.get("High.All")), "pct_from_52w_high": pct(v.get("price_52_week_high")),
            }
        return out
    except Exception:
        return {}


def _run_rates_fx(symbols, name_map, sector_map):
    rows, skipped = [], []
    for name, ticker, tv, kind in RFX_UNIVERSE:
        row = _rfx_row(name, ticker, kind, tv, _gxc_fetch_history(ticker, period="5y"))
        if row is None:
            skipped.append(name)
        else:
            rows.append(row)
    # Gold and silver (MCX, in rupees) sit right after the currencies
    mcx = _rfx_mcx_rows()
    for name, tv_sym, etf, etf_tv in RFX_MCX:
        if tv_sym in mcx:
            rows.append({"name": name, "symbol": tv_sym, "kind": "commodity", "tradingview_url": f"https://www.tradingview.com/chart/?symbol={urllib.parse.quote(tv_sym)}", **mcx[tv_sym]})
        else:
            row = _rfx_row(name.replace("MCX", "ETF proxy"), etf, "commodity", etf_tv, _gxc_fetch_history(etf, period="5y"))
            if row is not None:
                rows.append(row)
    # The Nifty indices go right after the commodities, before the US indices
    first_index = next((i for i, r in enumerate(rows) if r["kind"] == "index"), len(rows))
    try:
        days = _rfx_nse_history_update()
    except Exception:
        days = {}
    for offset, (name, csv_name, tv, symbol) in enumerate(RFX_NSE_INDICES):
        row = _rfx_row(name, symbol, "index", tv, _rfx_with_live_bar(_rfx_nse_frame(days, csv_name), csv_name))
        if row is None:
            skipped.append(name)
        else:
            rows.insert(first_index + offset, row)
    for i, r in enumerate(rows, 1):
        r["rank"] = i
    return {"label": "Currency & indices", "push_rows": rows, "scanned": len(rows), "skipped": len(skipped)}, None


# ── bhavStore / bhavTechnicals ───────────────────────────────────────────────
#
# 2026-10-02 — the daily NSE-bhavcopy store (see api/_bhav.py's module
# comment for the why and the design). bhavStore ingests every new trading
# day; bhavTechnicals reads the store, confirms split/bonus events, computes
# technicals for ALL listed stocks, verifies them against the Yahoo-based
# numbers the app already shows, and publishes the result (with an ok flag)
# to its own meta key — served via ?bhav_technicals=1 below, not through the
# shared momentum_screeners blob. The page only uses it when ok is true, so
# any failure leaves the existing Yahoo-based All Technicals untouched.
# The step-1 fetch spike (bhavSpike) that proved Vercel can reach NSE's
# archive was removed once this replaced it.
def _run_bhav_store(symbols, name_map, sector_map):
    from _bhav import run_store

    # the NSE-750 universe (this runner is called without offset/limit by its
    # cron; a sliced universe is not the whole 750, so no deep history then)
    rows = run_store(deep_symbols=set(symbols) if len(symbols) >= 500 else None)
    return {"label": "Bhavcopy store", "push_rows": rows, "scanned": len(rows), "skipped": 0}, None


def _run_ratio_board(symbols, name_map, sector_map):
    """The Ratios page: index / Nifty 50, equity / gold, gold / silver, and index P/E and P/B vs their medians (api/_ratios.py)."""
    from _ratios import build

    blocks, extra = build()
    if not blocks:
        return None, "no ratio history yet"
    return {"label": "Ratios", "push_rows": blocks, "scanned": len(blocks), "skipped": 0, "as_of": (extra.get("history") or {}).get("last"), "extra": extra}, None


def _run_high_yield(symbols, name_map, sector_map):
    """Fundoo -> Dividend yield > 3%: TradingView shortlist, each company confirmed on Screener (api/_high_yield.py).
    NOT scheduled and not in any chain ("dont create jobs we will do update manualy on weekends"): only the page's Run now button calls it."""
    from _high_yield import build

    rows, extra = build()
    if not rows:
        return None, f"no company confirmed yet ({extra['read_now']} read, {extra['waiting']} waiting)"
    return {"label": "Dividend yield > 3%", "push_rows": rows, "scanned": extra["shortlisted"], "skipped": extra["waiting"], "extra": extra}, None


def _run_pf_fundamentals(symbols, name_map, sector_map):
    """Allocation -> Fundamentals tab: the last quarters of every company held (api/_pf_fundamentals.py). Manual only, in no schedule or chain."""
    from _pf_fundamentals import build

    rows, extra = build()
    if not rows:
        return None, f"no company read yet ({extra['read_now']} read, {extra['waiting']} waiting)"
    return {"label": "Holdings fundamentals", "push_rows": rows, "scanned": extra["held"], "skipped": extra["waiting"], "extra": extra}, None


def _zone_watch_row(symbol):
    """{"demand": row or None, "supply": row or None} for one stock: its nearest fresh weekly zone on each side. None without prices."""
    from _zones import build as build_zones, long_history, nearest_fresh, score

    try:
        sym = _chart_plain_symbol(symbol)
        candles, bse_only = _chart_rows(sym, "w")  # the candles Charts -> Zones reads, so the two agree
        if not candles:
            return None
        weekly = [{"date": datetime.utcfromtimestamp(r[0]).strftime("%Y-%m-%d"), "open": round(r[1], 2), "high": round(r[2], 2), "low": round(r[3], 2),
                   "close": round(r[4], 2), "volume": int(r[5]) if r[5] is not None else None} for r in candles[-CHART_RANGE_WEEKS["5y"]:]]
        older = long_history(f"{sym}.BO" if bse_only else f"{sym}.NS", "1wk")
        built = build_zones("w", [], weekly, [], older)
        price = built["price"]
        found = {}
        for side in ("demand", "supply"):
            z = nearest_fresh(built["zones"], price, side)
            if z is None:
                found[side] = None
                continue
            up = side == "supply"
            found[side] = {"symbol": symbol, "price": price, "price_week": built["as_of"], "proximal": z["proximal"], "distal": z["distal"],
                           # how far the price is from the near line, and the move to the far line, past which the zone is gone
                           "dist_pct": round(max(0.0, z["proximal"] / price - 1 if up else price / z["proximal"] - 1) * 100, 1),
                           "inside": price >= z["proximal"] if up else price <= z["proximal"],
                           "stop_pct": round(abs(z["distal"] - price) / price * 100, 1), "score": score(z), "vol": z["vol"], "from": z["from"],
                           "pattern": z["pattern"], "left": z["left"]}
        return found
    except Exception:
        return None


def _run_zone_watch(symbols, name_map, sector_map):
    """Buy Trigger -> Zones tab: every holding and watchlist stock's nearest fresh weekly demand and supply zone. Manual only (Run now)."""
    from concurrent.futures import ThreadPoolExecutor

    conn = get_conn()
    try:
        holdings = (get_meta(conn, "momentum_screeners", {}).get("portfolioAllocation") or {}).get("rows") or []
        watch = get_meta(conn, "watchlist", {"tickers": []}).get("tickers") or []
    finally:
        conn.close()
    held = {r["symbol"]: r for r in holdings if not r.get("is_fund")}
    mine = list(dict.fromkeys([*held, *watch]))
    if not mine:
        return None, "no holdings or watchlist stocks yet"
    with ThreadPoolExecutor(max_workers=4) as ex:  # each stock is itself a few reads side by side
        results = list(ex.map(_zone_watch_row, mine))
    rows, supply, failed = [], [], []
    for symbol, found in zip(mine, results):
        if found is None:
            failed.append(symbol)
            continue
        about = {"name": name_map.get(symbol) or (held.get(symbol) or {}).get("name") or "",
                 "sector": sector_map.get(symbol) or (held.get(symbol) or {}).get("sector") or "",
                 "held": symbol in held, "watch": symbol in watch}
        for side, out in (("demand", rows), ("supply", supply)):
            if found[side]:
                out.append({**found[side], **about})
    if len(failed) == len(mine):
        return None, "no price data could be read, try again"
    for out in (rows, supply):
        out.sort(key=lambda r: (r["dist_pct"], -r["score"]))
    return {"label": "Fresh weekly demand and supply zones (holdings and watchlist)", "push_rows": rows, "scanned": len(mine) - len(failed),
            "skipped": len(failed), "extra": {"supply": supply, "symbols": mine, "failed": failed, "ran_at": int(time.time())}}, None


def _run_sm_zone(symbols, name_map, sector_map):
    """Buy Trigger -> "SM entry zone" tab: SmartMoney on the weekly bars of every NSE-750 stock, from the app's own NSE daily files, using the chart's own
    SmartMoney code (_chart_sm_series), so what is listed here is what the weekly chart marks. Keeps the stocks within 20% of the entry line (the top of the
    neutral channel, SMA40 + 0.618 x ATR40): the page narrows it from there. Includes the week still in progress, as the chart does. Manual only (Run now)."""
    import _bhav as bh

    since = (date.today() - timedelta(days=bh.DEEP_DAYS)).isoformat()
    conn = get_conn()
    try:
        bh.ensure_tables(conn)
        actions = bh.load_actions(conn)
        # 60 symbols at a time and only their weekly bars kept: all 750 daily frames at once peaked at ~490 MB, and the host has 512
        parts, last_day = [], None
        for i in range(0, len(symbols), 60):
            df = bh.load_frame(conn, since, symbols=set(symbols[i:i + 60]))
            if df.empty:
                continue
            df = bh.adjust_frame(df, actions, bh.find_jumps(df)).dropna(subset=["o", "h", "l", "c"])
            last_day = df["date"].max() if last_day is None else max(last_day, df["date"].max())
            df["wk"] = df["date"] - pd.to_timedelta(df["date"].dt.weekday, unit="D")  # a week keyed on its Monday, as the chart's store bars are
            parts.append(df.groupby(["symbol", "wk"], sort=True).agg(o=("o", "first"), h=("h", "max"), l=("l", "min"), c=("c", "last")).reset_index())
            del df
    finally:
        conn.close()
    if not parts:
        return None, "no stored price bars yet: run the NSE daily file job (bhavStore) first"
    wk = pd.concat(parts, ignore_index=True)
    del parts
    rows, scanned, skipped, long_now, entry_now = [], 0, 0, 0, 0
    for sym, g in wk.groupby("symbol", sort=False):
        if bh._is_fund(sym):
            continue
        if len(g) < SM_MIN_HISTORY_WEEKS or g["wk"].iloc[-1] < last_day - pd.Timedelta(days=13):  # too new, or not trading lately
            skipped += 1
            continue
        sm = _chart_sm_series(g["o"].tolist(), g["h"].tolist(), g["l"].tolist(), g["c"].tolist(), CHART_IND_DEFAULTS)
        n = len(g)
        top, bot = sm["ch_top"][-1], sm["ch_bot"][-1]
        if top is None or bot is None:
            skipped += 1
            continue
        scanned += 1
        close = float(g["c"].iloc[-1])
        state = sm["state"][-1]
        buys = [i for i, b in enumerate(sm["buy"]) if b]
        entered = buys[-1] if state == 1 and buys else None
        long_now += state == 1
        entry_now += entered == n - 1
        dist = (close / top - 1) * 100
        if abs(dist) > 20:
            continue
        rows.append({
            "symbol": sym, "name": name_map.get(sym, sym), "sector": sector_map.get(sym, ""), "price": round(close, 2),
            "ch_top": top, "ch_bot": bot, "trend": round(sm["trend"][-1], 2), "ema10": round(sm["fast1"][-1], 2), "ema20": round(sm["fast2"][-1], 2),
            "ema_ok": sm["fast1"][-1] > sm["fast2"][-1], "dist_pct": round(dist, 1), "state": state,
            "status": "sell" if state == -1 else "waiting" if state == 0 else "entry_now" if entered == n - 1 else "long",
            "entry_date": g["wk"].iloc[entered].date().isoformat() if entered is not None else None,
            "weeks_since": n - 1 - entered if entered is not None else None,
        })
    if not scanned:
        return None, "no stock had enough weekly history"
    rows.sort(key=lambda r: abs(r["dist_pct"]))
    return {"label": "SM entry zone", "push_rows": rows, "scanned": scanned, "skipped": skipped,
            "extra": {"as_of": last_day.date().isoformat(), "scanned": scanned, "long_now": long_now, "entry_now": entry_now, "ran_at": int(time.time())}}, None


def _run_sharpe_momentum(symbols, name_map, sector_map):
    """Sharpe Momentum page: today's ranking by Momo India's public backtest #1 rules (api/_sharpe_momentum.py), from the stored NSE daily files. Manual only: no schedule, in no chain."""
    from _sharpe_momentum import build

    rows, extra = build()
    if not rows:
        return None, "nobody passed the rules (or no stored bars yet: run bhavStore first)"
    return {"label": "Sharpe momentum ranking", "push_rows": rows, "scanned": extra["universe"], "skipped": extra["universe"] - len(rows), "as_of": extra["as_of"], "extra": extra}, None


def _run_bhav_technicals(symbols, name_map, sector_map):
    from _bhav import publish

    rows = publish()
    return {"label": "Bhavcopy technicals", "push_rows": rows, "scanned": len(rows), "skipped": 0}, None


def _run_weekly_patterns(symbols, name_map, sector_map):
    from _bhav import patch_patterns

    rows = patch_patterns()
    return {"label": "Weekly DC/RSI patterns (deep history)", "push_rows": rows, "scanned": len(rows), "skipped": 0}, None


_GUID_FWD = re.compile(
    r"\b(guid(e|es|ed|ance)|expects?|expected to|targets?|targeting|aims?|aspires?|plans? to|to (double|triple|grow|reach|touch|cross|add|invest|set up|commission)|will (grow|reach|touch|add|invest)|forecasts?|on track to|set to|eyes?|looking (at|to)|ambition|visibility|by (fy\s?\d{2}|20\d{2})|next (two|three|2|3|5) years|medium.term|raises? (capex|guidance)|revises? (guidance|target))\b",
    re.IGNORECASE,
)
_GUID_QNT = re.compile(r"(\d[\d,.]*\s?(%|per ?cent|x\b|times|crore|cr\b|lakh|bn\b|billion|mn\b|million|gw|mw|gwh|mwp|tonnes?|mt|units|stores|plants|bps))|\bfy\s?\d{2}\b|\b20\d{2}\b", re.IGNORECASE)


def _looks_like_guidance(title):
    return bool(_GUID_FWD.search(title) and _GUID_QNT.search(title))


def _run_business_radar(symbols, name_map, sector_map):
    from _business import run_radar

    stats = run_radar(name_map, sector_map)
    rows = [{"item": k, "value": v} for k, v in stats.items()]
    return {"label": "Business Radar", "push_rows": rows, "scanned": len(rows), "skipped": 0}, None


def _run_fintwit(symbols, name_map, sector_map):
    from _fintwit import fetch_from_api

    res = fetch_from_api()
    if res.get("error"):
        return None, res["error"]
    rows = [{"item": k, "value": v} for k, v in res.items()]
    return {"label": "Fintwit tweets", "push_rows": rows, "scanned": len(rows), "skipped": 0}, None


def _run_concall_guidance(symbols, name_map, sector_map):
    from _concall import run_concall_guidance

    stats = run_concall_guidance(name_map)
    rows = [{"item": k, "value": v} for k, v in stats.items()]
    return {"label": "Concall guidance", "push_rows": rows, "scanned": len(rows), "skipped": 0}, None


def _run_bhav_resolve(symbols, name_map, sector_map):
    from _bhav import resolve_deep_actions

    stats = resolve_deep_actions(symbols, ref=_price_cache_raw_data_yahoo())
    rows = [{"item": k, "value": v} for k, v in stats.items()]
    return {"label": "Bhavcopy deep actions", "push_rows": rows, "scanned": len(rows), "skipped": 0}, None


# Screeners run on BOTH price sources by bhavCompare, with the field names
# worth comparing — the decisive evidence before the source is flipped.
_BHAV_COMPARE_SCREENERS = (
    ("nseScreener", _run_nse_screener, ("price", "change_pct", "weekly_pct", "monthly_pct", "three_month_pct", "yearly_pct", "rsi_d", "rsi_w", "rsi_m")),
    ("52wHigh", _run_52w_high, ("price", "high_52w", "pct_off_high")),
    ("maBreakout", _run_ma_breakout, ("price", "ema33w", "pct_above_33w", "weeks_since_cross_33w")),
    ("myLongTermInvestingStrategy", _run_ltis, ("rsi14", "pct_above_ema33")),
    ("volumeRockers", _run_volume_rockers, ("ltp", "day_vol", "day_chg_pct", "turnover_cr", "month_vol_avg", "vol_change_times")),
    ("Nifty500RelativeStrength", _run_rs, ("r_1w", "r_1m", "r_3m", "r_6m", "rs_score")),
)


def _compare_rows(a_rows, b_rows, fields):
    """Per-field share of symbols whose two values agree (abs <= 0.15 or <= 0.7%
    relative), plus symbols present on only one side."""
    a = {r.get("symbol"): r for r in a_rows}
    b = {r.get("symbol"): r for r in b_rows}
    both = set(a) & set(b)
    out = {"only_yahoo": len(set(a) - set(b)), "only_store": len(set(b) - set(a)), "both": len(both)}
    for f in fields:
        ok = n = 0
        diffs = []
        for sym in both:
            x, y = a[sym].get(f), b[sym].get(f)
            if isinstance(x, bool) or isinstance(y, bool) or not isinstance(x, (int, float)) or not isinstance(y, (int, float)):
                if x == y:
                    ok += 1
                n += 1
                continue
            n += 1
            diffs.append(abs(x - y))
            if abs(x - y) <= 0.15 or abs(x - y) <= 0.007 * max(abs(x), abs(y)):
                ok += 1
        diffs.sort()
        med = f" median abs diff {diffs[len(diffs) // 2]:.2f} p90 {diffs[int(len(diffs) * 0.9)]:.2f}" if diffs else ""
        out[f] = f"{round(ok / n, 3) if n else None} (n={n}){med}"
    return out


def _set_price_source(source):
    conn = get_conn()
    try:
        set_meta(conn, "bhav_price_source", {"source": source, "set": datetime.utcnow().isoformat()})
    finally:
        conn.close()
    rows = [{"item": "bhav_price_source", "value": source}]
    return {"label": "Price source", "push_rows": rows, "scanned": 1, "skipped": 0}, None


def _run_bhav_ath(symbols, name_map, sector_map):
    from _bhav import run_ath_backfill

    rows = run_ath_backfill()
    return {"label": "Bhavcopy all-time-high backfill", "push_rows": rows, "scanned": len(rows), "skipped": 0}, None


def _run_bhav_use_store(symbols, name_map, sector_map):
    return _set_price_source("store")


def _run_bhav_use_yahoo(symbols, name_map, sector_map):
    return _set_price_source("yahoo")


def _run_index_directory(symbols, name_map, sector_map):
    """Rows behind the Directory page's Midcap 150 / Smallcap 250 / Microcap 250
    lists (api/_bhav.py compute_index_directory)."""
    conn = get_conn()
    try:
        scan = get_meta(conn, "bhav_scan_indexdir", None)
    finally:
        conn.close()
    if not scan:
        return None, "the index directory has not been published yet (bhavTechnicals computes it each evening)"
    rows = scan.get("rows") or []
    return {"label": "Index directory", "push_rows": rows, "scanned": len(rows), "skipped": 0, "as_of": scan.get("as_of")}, None


def _run_microcap_mom(symbols, name_map, sector_map):
    """The "Microcap Momentum" tab (Techno Charts strategy): reads what
    bhavTechnicals computed for the latest session (api/_bhav.py
    compute_microcap_momentum) over the Nifty Microcap 250."""
    conn = get_conn()
    try:
        scan = get_meta(conn, "bhav_scan_microcap", None)
    finally:
        conn.close()
    if not scan:
        return None, "the microcap ranking has not been published yet (bhavTechnicals computes it each evening)"
    funnel = scan.get("funnel") or {}
    return {"label": "Microcap Momentum", "push_rows": scan.get("rows") or [], "scanned": funnel.get("scored", 0), "skipped": 0, "as_of": scan.get("as_of"), "portfolio_month": funnel.get("portfolio_month")}, None


def _run_pullback_mom(symbols, name_map, sector_map):
    """The "Pullback Momentum" tab (@cmagurvinder): reads what bhavTechnicals
    computed for the latest session (api/_bhav.py compute_pullback_mom)."""
    conn = get_conn()
    try:
        scan = get_meta(conn, "bhav_scan_pullback", None)
    finally:
        conn.close()
    if not scan:
        return None, "the pullback scan has not been published yet (bhavTechnicals computes it each evening)"
    rows = [{**r, "sector": sector_map.get(r["symbol"], "")} for r in (scan.get("rows") or [])]
    funnel = scan.get("funnel") or {}
    return {"label": "Pullback Momentum", "push_rows": rows, "scanned": funnel.get("universe", len(rows)), "skipped": 0, "as_of": scan.get("as_of")}, None


def _run_uprun_hold(symbols, name_map, sector_map):
    """The "Uprun Hold" tab: reads what bhavTechnicals computed for the latest
    session (api/_bhav.py compute_uprun_hold) — all NSE stocks."""
    conn = get_conn()
    try:
        scan = get_meta(conn, "bhav_scan_uprun", None)
    finally:
        conn.close()
    if not scan:
        return None, "the uprun scan has not been published yet (bhavTechnicals computes it each evening)"
    rows = [{**r, "sector": sector_map.get(r["symbol"], "")} for r in (scan.get("rows") or [])]
    funnel = scan.get("funnel") or {}
    return {"label": "Uprun Hold", "push_rows": rows, "scanned": funnel.get("universe", len(rows)), "skipped": 0, "as_of": scan.get("as_of")}, None


# ── hourlyPing ───────────────────────────────────────────────────────────────
#
# 2026-10-30 ("a simple agent which keeps posting me every 1hr the index changes — MicroCap, SmallCap, MidSmallCap, CrudeOil, DXY ... on
# Telegram"). Not a screener: GET /api/momentum_screeners?hourly_ping=1 fetches the live quotes, works out each one's change vs the previous
# close and vs the last ping, and sends one Telegram message. Vercel's Hobby plan runs a cron at most once a day, so an hourly caller outside
# Vercel (cron-job.org or a GitHub Action) hits this URL with `Authorization: Bearer $CRON_SECRET`. The bot token and chat id are env vars
# (TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID) — never in code. Weekends are skipped (markets shut) unless ?force=1; ?dry=1 returns the text
# without sending or saving the snapshot. Edit HP_ITEMS to change what is posted.
HP_ITEMS = [  # (label, Yahoo ticker, NSE index? — an NSE quote goes stale after the 15:30 IST close); labels <= 8 chars: a phone fits ~30 characters of a <pre> line
    ("Nifty 50", "^NSEI", True),
    ("Microcap", "NIFTY_MICROCAP250.NS", True),
    ("Smallcap", "NIFTYSMLCAP250.NS", True),
    ("MidSmall", "NIFTYMIDSML400.NS", True),
    ("IndiaVIX", "^INDIAVIX", True),
    ("Brent", "BZ=F", False),
    ("Gold", "GC=F", False),
    ("Silver", "SI=F", False),
    ("DXY", "DX-Y.NYB", False),
    ("USD/INR", "USDINR=X", False),
]
HP_KEY = "hourly_ping"


def _hp_px(price):
    return f"{price:,.0f}" if price >= 1000 else f"{price:,.2f}"


def _hp_wt(w):
    return f"{w:.1f}" if w and w >= 0.05 else "0"


def _hp_pre(rows, aligns):
    """A <pre> block whose every column is exactly as wide as its longest cell (2026-10-30: "column width set to max as per the content in the column
    with the largest char count"). `rows` are lists of cell strings (a row may be shorter — a missing 1h column), `aligns` is "l"/"r" per column.
    None in a row = a divider line spanning the table."""
    import html as _html

    real = [r for r in rows if r is not None]
    ncol0 = max((len(r) for r in real), default=0)
    keep = [c for c in range(ncol0) if any(c < len(r) and r[c] for r in real)]  # a column empty in every row (no 1h figure yet) takes no room
    real = [[r[c] if c < len(r) else "" for c in keep] for r in real]
    rows = [None if r is None else [r[c] if c < len(r) else "" for c in keep] for r in rows]
    aligns = [aligns[c] for c in keep]
    ncol = len(keep)
    widths = [max((len(r[c]) for r in real), default=0) for c in range(ncol)]
    gap = "  "  # two spaces between columns — one space made neighbouring numbers read as one blob
    total = sum(widths) + len(gap) * max(0, ncol - 1)
    out = []
    for r in rows:
        if r is None:
            out.append("─" * total)
            continue
        cells = [(r[c].ljust(widths[c]) if aligns[c] == "l" else r[c].rjust(widths[c])) for c in range(len(r))]
        out.append(_html.escape(gap.join(cells).rstrip()))
    return "<pre>" + "\n".join(out or ["none"]) + "</pre>"


def _hp_text(quotes, snap, now_ist):
    """The top of the message: Indices, then Commodities & FX — one monospace line per item with an arrow, the level, the change vs the previous
    close and (once there is an earlier ping under ~2.5h old) the change since that ping. Emojis stay in the headings: inside a <pre> block they
    are wider than a character and pull the columns out of line."""
    last_ts = None
    try:
        last_ts = datetime.fromisoformat(snap["ts"]) if snap and snap.get("ts") else None
    except Exception:
        last_ts = None
    fresh = last_ts is not None and 0 < (now_ist - last_ts).total_seconds() <= 150 * 60
    market_open = now_ist.weekday() < 5 and (9, 15) <= (now_ist.hour, now_ist.minute) <= (15, 45)

    def row(label):
        q = quotes.get(label)
        if not q:
            return [f"• {label}", "n/a", "", "", "0"]
        price, prev = q
        day = (price / prev - 1) * 100 if prev else 0.0
        h = f"{(price / snap['vals'][label] - 1) * 100:+.2f}" if fresh and snap.get("vals", {}).get(label) else ""
        return [("▲ " if day > 0 else "▼ " if day < 0 else "• ") + label, _hp_px(price), f"{day:+.2f}", h, "0"]  # weight 0: an index or a commodity is never "held"

    al = ["l", "r", "r", "r", "r"]
    head = f"⏱ <b>{now_ist:%a %d %b · %H:%M} IST</b>\n"
    legend = "price · % vs previous close" + (" · % since last ping" if fresh else "") + " · portfolio weight %"
    s1 = f"\n<b>📊 Indices</b>{'' if market_open else ' <i>(market closed)</i>'}\n" + _hp_pre([row(l) for l, _t, n in HP_ITEMS if n], al)
    s2 = "\n<b>🛢 Commodities &amp; FX</b>\n" + _hp_pre([row(l) for l, _t, n in HP_ITEMS if not n], al)
    return head + s1 + s2 + f"\n<i>{legend}</i>"


def _hp_day_moves(items, workers=24):
    """[(symbol, day % vs the previous close, price)] from Yahoo live quotes for (symbol, exchange) pairs — NSE first, BSE if that fails. A quote
    that is not from the latest trading date seen (a stock that did not trade today) is dropped, so a stale price never passes for a move."""
    from concurrent.futures import ThreadPoolExecutor

    def one(it):
        sym, exch = it
        q = urllib.parse.quote(sym, safe="")
        for suffix in ((".BO", ".NS") if exch == "BSE" else (".NS", ".BO")):
            r = _rfx_live_quote(q + suffix)
            if r:
                return sym, (r[1] / r[2] - 1) * 100, r[1], r[0]
        return None

    with ThreadPoolExecutor(max_workers=workers) as pool:
        got = [g for g in pool.map(one, items) if g]
    if not got:
        return [], 0
    latest = max(g[3] for g in got)
    return [(g[0], g[1], g[2]) for g in got if g[3] == latest], len(got)


def _hp_top(moves, n=5):
    moves = sorted(moves, key=lambda m: m[1], reverse=True)
    return [m for m in moves if m[1] > 0][:n], [m for m in reversed(moves) if m[1] < 0][:n]


def _hp_block(title, ups, downs, weights):
    """One section: a bold heading and one <pre> with the gainers (▲) then the losers (▼) — name, price, day %, portfolio weight % (0 when the stock
    is not held), the same columns the index block has (2026-10-30). Symbols are cut at 10 characters so a long one cannot widen the whole table."""
    def row(arrow, it):
        sym, chg, price = it
        return [f"{arrow} {sym[:10]}", _hp_px(price), f"{chg:+.2f}", _hp_wt(weights.get(sym, 0.0))]

    rows = [row("▲", u) for u in ups] + ([None] if ups and downs else []) + [row("▼", d) for d in downs]
    return f"\n<b>{title}</b>\n" + _hp_pre(rows, ["l", "r", "r", "r"])


def _hp_movers_data(holding_rows, universe):
    """The numbers behind the two movers sections: your held STOCKS' top 5 gainers and losers today, then the same across the NSE 750; {"w": symbol ->
    portfolio weight %, "held": {"ups", "downs"} | None, "uni": {"ups", "downs", "note"} | None}. 2026-10-30 ("top 5 Highs & top 5 Lows of my
    holdings ... and also from Nifty750")."""
    held = [r for r in holding_rows if r.get("symbol") and not r.get("is_fund")]
    w = {r["symbol"]: r.get("pct_of_portfolio") or 0.0 for r in holding_rows if r.get("symbol")}  # anything not in it is 0
    out = {"w": w, "held": None, "uni": None}
    if held:
        moves, _found = _hp_day_moves([(r["symbol"], r.get("exchange")) for r in held], workers=16)
        ups, downs = _hp_top(moves)
        out["held"] = {"ups": ups, "downs": downs, "weights": w, "note": ""}
    if universe:
        moves, found = _hp_day_moves([(sym, None) for sym in universe])
        ups, downs = _hp_top(moves)
        out["uni"] = {"ups": ups, "downs": downs, "weights": w, "note": "" if found >= len(universe) * 0.9 else f"{found} of {len(universe)} had a live price"}
    return out


def _hp_movers_text(data):
    """The same two sections as text (the fallback message, and what a dry run shows)."""
    out = ""
    if data.get("held"):
        out += _hp_block("💼 Your holdings · top 5 up / down <i>(price, day %, weight %)</i>", data["held"]["ups"], data["held"]["downs"], data["w"])
    if data.get("uni"):
        note = f"\n<i>({data['uni']['note']})</i>" if data["uni"]["note"] else ""
        out += _hp_block("🌐 Nifty 750 · top 5 up / down <i>(price, day %, weight %)</i>", data["uni"]["ups"], data["uni"]["downs"], data["w"]) + note
    return out


def _hp_tiles(quotes, snap, now_ist):
    """One tile per HP_ITEMS entry for the picture, plus whether a 'since the last ping' figure exists (a ping under ~2.5h old)."""
    try:
        last_ts = datetime.fromisoformat(snap["ts"]) if snap and snap.get("ts") else None
    except Exception:
        last_ts = None
    fresh = last_ts is not None and 0 < (now_ist - last_ts).total_seconds() <= 150 * 60
    tiles = []
    for label, _t, is_nse in HP_ITEMS:
        q = quotes.get(label)
        if not q:
            continue
        price, prev = q
        since = (price / snap["vals"][label] - 1) * 100 if fresh and snap.get("vals", {}).get(label) else None
        tiles.append({"group": "idx" if is_nse else "oth", "label": label, "price": price, "day": (price / prev - 1) * 100 if prev else 0.0, "since": since})
    return tiles, fresh


def _hp_caption(tiles, mv, now_ist):
    """The line under the picture (Telegram allows 1024 characters): the headline numbers, so the notification preview already says something."""
    import html as _html

    def t(label):
        x = next((i for i in tiles if i["label"] == label), None)
        return f"{_html.escape(label)} {x['day']:+.2f}%" if x else ""

    lines = [f"⏱ <b>{now_ist:%a %d %b · %H:%M} IST</b>", " · ".join(v for v in (t("Nifty 50"), t("Smallcap"), t("Brent"), t("Gold"), t("USD/INR")) if v)]
    for icon, key in (("💼", "held"), ("🌐", "uni")):
        blk = (mv or {}).get(key)
        if blk and blk["ups"] and blk["downs"]:
            lines.append(f"{icon} ▲ <b>{_html.escape(blk['ups'][0][0])}</b> {blk['ups'][0][1]:+.1f}%  ·  ▼ <b>{_html.escape(blk['downs'][0][0])}</b> {blk['downs'][0][1]:+.1f}%")
    return "\n".join(lines)


def _run_hourly_ping(dry=False, force=False, card=True):
    from concurrent.futures import ThreadPoolExecutor

    now_ist = datetime.utcnow() + timedelta(hours=5, minutes=30)
    if not force and now_ist.weekday() >= 5:
        return {"ok": True, "sent": False, "skipped": "weekend"}
    with ThreadPoolExecutor(max_workers=len(HP_ITEMS)) as pool:
        got = list(pool.map(lambda it: _rfx_live_quote(it[1]), HP_ITEMS))
    quotes = {it[0]: (g[1], g[2]) for it, g in zip(HP_ITEMS, got) if g}
    if not quotes:
        return {"ok": False, "sent": False, "error": "no quotes came back from Yahoo"}
    conn = get_conn()
    try:
        snap = get_meta(conn, HP_KEY, None) or {}
    finally:
        conn.close()
    text = _hp_text(quotes, snap, now_ist)
    mv = None
    try:  # the holdings / Nifty 750 movers — never let a failure here stop the index message
        conn = get_conn()
        try:
            pa_rows = (((get_meta(conn, "momentum_screeners", {}) or {}).get("portfolioAllocation") or {}).get("rows")) or []
        finally:
            conn.close()
        try:
            universe = [sym for sym, _n, _i in _ms_get_universe_symbols()]
        except Exception:
            universe = []
        mv = _hp_movers_data(pa_rows, universe)
        text += _hp_movers_text(mv)
    except Exception:
        pass
    if dry:
        return {"ok": True, "sent": False, "dry": True, "text": text}
    token, chat = os.environ.get("TELEGRAM_BOT_TOKEN", ""), os.environ.get("TELEGRAM_CHAT_ID", "")
    if not token or not chat:
        return {"ok": False, "sent": False, "error": "set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in the Vercel project's environment variables", "text": text}
    ok, detail, mode = False, None, "text"
    if card:  # the picture first; any trouble drawing or uploading it falls back to the plain text below
        try:
            from _pingcard import render

            tiles, fresh = _hp_tiles(quotes, snap, now_ist)
            market_open = now_ist.weekday() < 5 and (9, 15) <= (now_ist.hour, now_ist.minute) <= (15, 45)
            png = render({"now_ist": now_ist, "market_open": market_open, "fresh": fresh, "tiles": tiles, "held": (mv or {}).get("held"), "uni": (mv or {}).get("uni")})
            r = requests.post(f"https://api.telegram.org/bot{token}/sendPhoto", data={"chat_id": chat, "caption": _hp_caption(tiles, mv, now_ist), "parse_mode": "HTML"}, files={"photo": ("market_pulse.png", png, "image/png")}, timeout=30)
            ok = r.status_code == 200 and bool(r.json().get("ok"))
            detail = None if ok else r.text.replace(token, "***")[:300]
            mode = "card"
        except Exception as e:
            ok, detail = False, str(e).replace(token, "***")[:300]
    if not ok:
        try:
            r = requests.post(f"https://api.telegram.org/bot{token}/sendMessage", json={"chat_id": chat, "text": text, "parse_mode": "HTML", "disable_web_page_preview": True}, timeout=15)
            ok = r.status_code == 200 and bool(r.json().get("ok"))
            detail = None if ok else r.text.replace(token, "***")[:300]
            mode = "text"
        except Exception as e:
            ok, detail = False, str(e).replace(token, "***")[:300]
    if ok:
        conn = get_conn()
        try:
            set_meta(conn, HP_KEY, {"ts": now_ist.isoformat(), "vals": {k: v[0] for k, v in quotes.items()}})
        finally:
            conn.close()
    return {"ok": bool(ok), "sent": bool(ok), "mode": mode, "error": detail, "text": text}


# ── marketPulse ──────────────────────────────────────────────────────────────
#
# 2026-10-25 ("a dashboard page which shows the day to day changes progress on Crude OIL, GOLD, SILVER,
# NIFTY500, # of Stocks in 52WH, # of Stocks in 52WLow") — one row per Indian trading day: the Nifty 500 close
# (NSE's own index file history, already kept for ratesFx), Brent / gold / silver futures closes in USD from
# Yahoo (the last close on or before each Indian trading day, so an Indian holiday never leaves a gap), and
# the 52-week high / low counts bhavTechnicals publishes (api/_bhav.py compute_breadth). The page works out
# the day-to-day changes itself from consecutive rows.
MP_DAYS = 780  # ~3 years of Indian trading days
MP_YAHOO = [("brent", "BZ=F"), ("gold", "GC=F"), ("silver", "SI=F"),
            # macro / "geopolitical" drivers (2026-10-25): the rupee, the dollar, US yields (10Y and the 3-month bill, for the curve), both VIXes, the S&P 500
            ("usdinr", "USDINR=X"), ("dxy", "DX-Y.NYB"), ("us10y", "^TNX"), ("us3m", "^IRX"), ("vix", "^VIX"), ("indiavix", "^INDIAVIX"), ("sp500", "^GSPC")]
MP_MACRO_KEYS = {"usdinr", "dxy", "us10y", "us3m", "vix", "indiavix", "sp500", "in10y", "effr", "fedlo", "fedhi", "repo"}
MP_IN10Y_KEY = "pulse_in10y"  # {date: India 10Y yield %} — real readings, one added each run (CNBC quote + its 5-day bars)
MP_IN10Y_DURATION = 6.5  # modified duration of the 10Y benchmark, for turning the gilt-index price history into yield moves


MP_FIIDII_KEY = "pulse_fiidii"  # {date: [fii net, dii net, fii buy, fii sell, dii buy, dii sell]} in Rs Cr — a month is read each run, so the store keeps growing
MP_FIIDII_URL = "https://trendlyne.com/macro-data/fii-dii/latest/cash-pastmonth/"


def _mp_fiidii_fetch():
    """(daily {date: [...]}, monthly [(month-end date, fii net, dii net)]) from Trendlyne's FII / DII cash-segment page (NSE + BSE,
    provisional numbers as the exchanges publish them each evening). The page embeds its tables as JSON: the "past month" table has one
    row per trading day, the "monthly" table one row per month back to 2013. nseindia.com's own fiidiiTradeReact API answers from a Mac
    but times out from Vercel, which is why this source is used."""
    import html as _html
    import json

    r = requests.get(MP_FIIDII_URL, headers={"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120 Safari/537.36"}, timeout=25)
    r.raise_for_status()
    daily, monthly = {}, []
    for m in re.finditer(r' data-jsondata="([^"]*)"', r.text):
        ctx = r.text[max(0, m.start() - 200):m.start()]
        kind = "d" if "cash-table-main-pastmonth" in ctx else "m" if "cash-table-main-monthly" in ctx else None
        if not kind:
            continue
        try:
            data = json.loads(_html.unescape(m.group(1))).get("data") or []
        except Exception:
            continue
        for row in data:
            if not isinstance(row[0], str) or not re.match(r"^\d{4}-\d{2}-\d{2}$", row[0]) or len(row) < 7:
                continue  # the "Last 30 Days / 2 Weeks / 1 Week" summary rows
            fb, fs, fn, dn, ds, db = row[1:7]
            if kind == "d":
                daily[row[0]] = [fn, dn, fb, fs, db, ds]
            else:
                monthly.append((row[0], fn, dn))
    return daily, sorted(monthly)[-37:]


MP_REPO_KEY = "pulse_repo"  # {date: RBI policy repo rate %} — a step list: the date each rate was first seen / took effect
# RBI repo-rate decisions (effective dates), from the RBI's own announcements — the rates before the first live reading the app
# recorded. The live homepage value is read each run and appended when it differs from the last step, so later changes record themselves.
MP_REPO_SEED = {"2022-12-07": 6.25, "2023-02-08": 6.50, "2025-02-07": 6.25, "2025-04-09": 6.00, "2025-06-06": 5.50}


def _mp_policy_rates(spine_start, conn):
    """({'effr': Series, 'fedlo': Series, 'fedhi': Series, 'repo': Series}, ...) — the US Fed funds rate and target range (NY Fed's
    reference-rate API: daily effective rate with the target range in force; reachable from Vercel, unlike FRED) and the RBI repo rate."""
    out = {}
    hdr = {"User-Agent": "Mozilla/5.0"}
    try:
        r = requests.get("https://markets.newyorkfed.org/api/rates/unsecured/effr/search.json", params={"startDate": spine_start, "endDate": date.today().isoformat(), "type": "rate"}, headers=hdr, timeout=20)
        rr = r.json().get("refRates") or []
        idx = pd.to_datetime([x["effectiveDate"] for x in rr])
        for key, f in (("effr", "percentRate"), ("fedlo", "targetRateFrom"), ("fedhi", "targetRateTo")):
            out[key] = pd.Series([x.get(f) for x in rr], index=idx, dtype=float).sort_index()
    except Exception:
        pass
    store = get_meta(conn, MP_REPO_KEY, None) or dict(MP_REPO_SEED)
    try:
        r = requests.get("https://www.rbi.org.in/", headers={"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120 Safari/537.36"}, timeout=20)
        m = re.search(r"Policy\s*Repo\s*Rate\s*:\s*([0-9.]+)\s*%", re.sub(r"<[^>]+>|&nbsp;", " ", r.text))
        live = float(m.group(1)) if m else None
        if live and 1 < live < 15:
            steps = sorted(store.items())
            if not steps or steps[-1][1] != live:
                store[date.today().isoformat()] = live  # first day the change was seen — the real effective date is the policy day, which the next line can't know
                set_meta(conn, MP_REPO_KEY, dict(sorted(store.items())))
    except Exception:
        pass
    if store:
        out["repo"] = pd.Series({pd.Timestamp(k): v for k, v in store.items()}).sort_index()
    return out


def _mp_in10y_real():
    """India 10Y government-bond yield readings from CNBC (the only free source found that is not blocked from Vercel): the latest
    quote plus the last five days of one-minute bars, reduced to one reading per Indian day = the last bar at or before 07:30 US
    Eastern (5 pm IST, after the Indian bond market closes). Returns {iso date: yield %}."""
    out = {}
    hdr = {"User-Agent": "Mozilla/5.0"}
    try:
        r = requests.get("https://ts-api.cnbc.com/harmony/app/charts/5D.json", params={"symbol": "IN10Y-IN"}, headers=hdr, timeout=15)
        for b in (r.json().get("barData") or {}).get("priceBars") or []:
            t = str(b.get("tradeTime") or "")
            if len(t) >= 14 and t[8:14] <= "073059":
                v = _rfx_to_float(b.get("close"))
                if v and 1 < v < 20:
                    out[f"{t[0:4]}-{t[4:6]}-{t[6:8]}"] = v  # bars are in time order, so the last one at or before 07:30 wins
    except Exception:
        pass
    try:
        r = requests.get("https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol", params={"symbols": "IN10Y-IN", "output": "json"}, headers=hdr, timeout=15)
        q = r.json()["FormattedQuoteResult"]["FormattedQuote"][0]
        v = _rfx_to_float(str(q.get("last", "")).replace("%", ""))
        d = str(q.get("last_time", ""))[:10]
        if v and 1 < v < 20 and len(d) == 10:
            out[d] = v
    except Exception:
        pass
    return out


def _mp_in10y_series(days, conn):
    """(Series of India 10Y yield %, set of ISO dates that are estimates). Real CNBC readings are stored run by run; before the first one
    the yield is ESTIMATED from the Nifty 10-yr Benchmark G-Sec clean-price index (yield change ~ -price change / duration), anchored on
    the earliest real reading so the two join without a jump. Daily changes are good to a basis point or two; the level drifts over months."""
    store = get_meta(conn, MP_IN10Y_KEY, None) or {}
    new = _mp_in10y_real()
    if new:
        store.update(new)
        set_meta(conn, MP_IN10Y_KEY, dict(sorted(store.items())[-1500:]))
    px = _rfx_nse_frame(days, RFX_NSE_EXTRA[0]) if days else None
    real = pd.Series({pd.Timestamp(k): v for k, v in store.items()}).sort_index() if store else pd.Series(dtype=float)
    if px is None or px.empty or real.empty:
        return (real if not real.empty else None), set()
    p = px["Close"].dropna()
    anchor = real.index[0]
    base = p[p.index <= anchor]
    if base.empty:
        return real, set()
    p0 = float(base.iloc[-1])
    est = (float(real.iloc[0]) - (p / p0 - 1) * 100 / MP_IN10Y_DURATION)
    est = est[est.index < anchor]
    out = pd.concat([est, real]).sort_index()
    return out, {d.date().isoformat() for d in est.index}


def _run_market_pulse(symbols, name_map, sector_map):
    conn = get_conn()
    try:
        breadth = get_meta(conn, "bhav_breadth", None)
        hist = get_meta(conn, RFX_NSE_HISTORY_KEY, None) or {}
    finally:
        conn.close()
    if not breadth or not breadth.get("rows"):
        return None, "the 52-week breadth has not been published yet (bhavTechnicals computes it each evening)"
    # the spine is the longest breadth series (the long-history "core" stocks, ~3 years); the all-stocks counts fill the dates they cover
    by_all = {r["date"]: r for r in breadth["rows"]}
    core = breadth.get("core") or []
    by_core = {r["date"]: r for r in core}
    cols = {}
    nifty = _rfx_nse_frame(hist.get("days") or {}, "Nifty 500") if hist else None
    if nifty is None or nifty.empty:
        nifty = _gxc_fetch_history("^CRSLDX", period="5y")
    if nifty is not None and not nifty.empty:
        cols["nifty500"] = nifty["Close"].dropna()
    # the 52-week counts only exist for the recent stretch (a count needs a year of lookback); the price series go back ~3 years, so the
    # spine also takes the Nifty 500's own trading days — the counts are simply blank before the first one
    spine_dates = sorted({r["date"] for r in (core or breadth["rows"])} | ({d.date().isoformat() for d in cols["nifty500"].index[-MP_DAYS:]} if "nifty500" in cols else set()))
    spine = pd.to_datetime(spine_dates)
    for key, ticker in MP_YAHOO:
        h = _gxc_fetch_history(ticker, period="5y")
        if h is not None and not h.empty:
            cols[key] = h["Close"].dropna()
    in10y_est = set()
    try:
        conn = get_conn()
        try:
            ys, in10y_est = _mp_in10y_series((hist or {}).get("days") or {}, conn)
            cols.update(_mp_policy_rates(spine_dates[0], conn))
        finally:
            conn.close()
        if ys is not None and len(ys):
            cols["in10y"] = ys
    except Exception:
        pass
    fiidii, months = {}, []
    try:
        conn = get_conn()
        try:
            fiidii = get_meta(conn, MP_FIIDII_KEY, None) or {}
            try:
                got, months = _mp_fiidii_fetch()
                if got:
                    fiidii.update(got)
                    set_meta(conn, MP_FIIDII_KEY, dict(sorted(fiidii.items())[-1500:]))
            except Exception:
                pass
        finally:
            conn.close()
    except Exception:
        pass
    rows = []
    for d in spine_dates:
        a, c = by_all.get(d), by_core.get(d)
        rows.append({"date": d, "wh_list": a.get("wh_list") if a else None, "wl_list": a.get("wl_list") if a else None, "wh": a["wh"] if a else None, "wl": a["wl"] if a else None, "universe": a["universe"] if a else None,
                     "wh_core": c["wh"] if c else None, "wl_core": c["wl"] if c else None, "universe_core": c["universe"] if c else None})
    for key, ser in cols.items():
        ser = ser[~ser.index.duplicated(keep="last")].sort_index()
        aligned = ser.reindex(ser.index.union(spine)).ffill().reindex(spine)
        for r, v in zip(rows, aligned):
            r[key] = None if pd.isna(v) else round(float(v), 3 if key in MP_MACRO_KEYS else 2)
    for r in rows:
        if r["date"] in in10y_est:
            r["in10y_est"] = 1
        f = fiidii.get(r["date"])
        if f:
            r["fii"], r["dii"], r["fii_buy"], r["fii_sell"], r["dii_buy"], r["dii_sell"] = f
    for d, fn, dn in months:  # one row per month (mrow) for the long FII / DII history; the page keeps them apart from the daily rows
        rows.append({"date": d, "mrow": 1, "fii": fn, "dii": dn})
    return {"label": "Market Pulse", "push_rows": rows, "scanned": len(rows), "skipped": 0, "as_of": breadth.get("as_of")}, None


def _run_gap_hold(symbols, name_map, sector_map):
    """The "Gap-Up Hold" tab (@FibTraderR): reads what bhavTechnicals computed
    for the latest session (api/_bhav.py compute_gap_hold) — all NSE stocks."""
    conn = get_conn()
    try:
        scan = get_meta(conn, "bhav_scan_gap", None)
    finally:
        conn.close()
    if not scan:
        return None, "the gap-up scan has not been published yet (bhavTechnicals computes it each evening)"
    rows = [{**r, "sector": sector_map.get(r["symbol"], "")} for r in (scan.get("rows") or [])]
    funnel = scan.get("funnel") or {}
    return {"label": "Gap-Up Hold", "push_rows": rows, "scanned": funnel.get("universe", len(rows)), "skipped": 0, "as_of": scan.get("as_of")}, None


def _run_chartist_rs(symbols, name_map, sector_map):
    """The Chartist RS page = the single NSE-750 table (2026-11-22): every stock's price, day / 1W / 1M / 3M %, distance from the 52-week and all-time high and 3M RS, with the Chartist setup
    fields (base, trigger, stop, leg) on the RS>=80 names. Computed here from the stored NSE daily files for the 750 only (api/_bhav.py chartist_all) — it no longer waits for the
    heavy all-stocks bhavTechnicals job. The Chartist_RS_Scanner idea is Himanshu Sharma's (@thechartist26)."""
    from _bhav import TECH_KEY, chartist_all

    # your own stocks ride along (holdings + funds, watchlist, journal), so Allocation / Journal / Watchlist can read this one table instead of the old 3,413-stock one
    mine = {}
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT data->'portfolioAllocation'->'rows' FROM meta WHERE key = 'momentum_screeners'")
            row_ = cur.fetchone()
            for r_ in (row_[0] if row_ and row_[0] else []):
                mine.setdefault(r_.get("symbol"), set()).add("pf")
        for t_ in (get_meta(conn, "watchlist", {}) or {}).get("tickers", []):
            mine.setdefault(t_, set()).add("watch")
        j_ = get_meta(conn, "journal", {}) or {}
        for e_ in list(j_.get("entries", [])) + list(j_.get("sells", [])):
            mine.setdefault(e_.get("symbol"), set()).add("journal")
    finally:
        conn.close()
    mine.pop(None, None)
    all_rows, scan_rows, funnel, health, as_of, tech_rows = chartist_all(symbols, sector_map, extra=set(mine))
    if not all_rows:
        return None, "no stored bars for the NSE 750 yet (run bhavStore first)"
    by_sector = {}
    for r in scan_rows:
        sec = sector_map.get(r["symbol"], "")
        if sec and not r.get("misses"):  # theme = the full matches only, so a thin or short-history name does not inflate a sector's count
            by_sector.setdefault(sec, []).append(r)
    theme = {}
    for members in by_sector.values():
        members.sort(key=lambda x: (-(x.get("rs_3m") or 0), -(x.get("pct_3m") or 0)))
        for i, m in enumerate(members, 1):
            theme[m["symbol"]] = (len(members), i)
    # Relative Strength against the Nifty 500 over 16 / 33 / 52 weeks (bharatTrader's indicator: (stock / stock[L]) / (bench / bench[L]) - 1), for the Buy Trigger page
    bench = {}
    try:
        bw = _chart_fetch_weekly_bars(RS_BENCHMARK_TICKER, "1wk")
        bc = [r[4] for r in _chart_normalise_yahoo(bw)] if bw else []
        for L, k in ((16, "16w"), (33, "33w"), (52, "52w")):
            if len(bc) > L and bc[-1 - L]:
                bench[k] = round((bc[-1] / bc[-1 - L] - 1) * 100, 2)
            if len(bc) > L + 1 and bc[-2 - L]:  # the same look-back ending last week, for the week-on-week change in RS
                bench[k + "_1w"] = round((bc[-2] / bc[-2 - L] - 1) * 100, 2)
    except Exception:
        bench = {}
    rows = []
    for r in all_rows:
        n_i = theme.get(r["symbol"])
        rs_x = {}
        for k, bv in bench.items():
            sv = r.get(f"w_pct_{k}")
            if sv is not None:
                rs_x[f"rs_{k}"] = round(((1 + sv / 100) / (1 + bv / 100) - 1) * 100, 1)
        for k in ("16w", "33w", "52w"):  # RS a week ago and the change since (Buy Trigger's Δ1W columns)
            sv, bv = r.get(f"w_pct_{k}_1w"), bench.get(f"{k}_1w")
            if sv is not None and bv is not None and f"rs_{k}" in rs_x:
                prev = round(((1 + sv / 100) / (1 + bv / 100) - 1) * 100, 1)
                rs_x[f"rs_{k}_1w"] = prev
                rs_x[f"rs_{k}_d1w"] = round(rs_x[f"rs_{k}"] - prev, 1)
        rows.append({**r, **rs_x, "sector": sector_map.get(r["symbol"], r.get("sector", "")), **({"theme_n": n_i[0], "theme_rank": n_i[1]} if n_i else {})})
    for x in rows:
        if x["symbol"] in mine:
            x["mine"] = sorted(mine[x["symbol"]])
    rows.sort(key=lambda x: (-(x.get("rs_3m") or 0), -(x.get("pct_3m") or 0)))
    for i, x in enumerate(rows, 1):
        x["all_rank"] = i
    try:  # publish the same technicals under the old key (bhav_technicals), now ~1,000 stocks and current instead of 3,413 and stale
        from datetime import date as _d
        conn = get_conn()
        try:
            set_meta(conn, TECH_KEY, {"ok": True, "as_of": as_of, "generated": _d.today().isoformat(), "stats": {"source": "nse750+mine", "rows": len(tech_rows)}, "actions": {}, "rows": tech_rows})
        finally:
            conn.close()
    except Exception:
        pass
    try:  # 2026-12-07 ("on daily basis by default update prices alone if no pf update run was done"): reprice the Allocation page from these technicals right away;
        # skipped per holding when the last PF update is as new as today's technicals, quantities stay as of that PF update
        from refresh_price import _reprice_allocation
        conn = get_conn()
        try:
            _reprice_allocation(conn)
        finally:
            conn.close()
    except Exception:
        pass
    return {"label": "Chartist_RS_Scanner", "push_rows": rows, "scanned": len(rows), "skipped": 0, "as_of": as_of,
            "extra": {"funnel": funnel, "health": health or {}, "session": as_of, "bench": bench}}, None


def _run_fno_flow(symbols, name_map, sector_map):
    """The "F&O Flow" page: every F&O underlying from NSE's end-of-day F&O bhavcopy (api/_fno.py) - futures move and open interest
    (build-up), option-chain support / resistance / PCR, conviction checks - joined to the app's own RS 3M and technicals. Keeps the
    last 8 sessions of (spot, OI) in meta fo_hist for the 5-session view and the build-up streak."""
    import _fno

    conn = get_conn()
    try:
        hist = get_meta(conn, "fo_hist", {}) or {}
        tech = get_meta(conn, "bhav_technicals", None) or {}
    finally:
        conn.close()
    hist, newest, last = _fno.load_days(requests.Session(), hist)
    if not newest or not last:
        return None, "NSE has no F&O bhavcopy for the last 16 days (or it is not published yet)"
    techs = {r["symbol"]: r for r in (tech.get("rows") or [])}
    nse750 = set(sector_map) if len(sector_map) >= 500 else set()
    rows, summary = _fno.build_rows(newest, last, hist, techs, sector_map, nse750)
    conn = get_conn()
    try:
        set_meta(conn, "fo_hist", hist)
    finally:
        conn.close()
    return {"label": "F&O Flow", "push_rows": rows, "scanned": len(rows), "skipped": 0, "as_of": newest,
            "extra": {"summary": summary, "session": newest}}, None


def _run_four_pct_scan(symbols, name_map, sector_map):
    """The "4% Scan" tab: reads what bhavTechnicals computed for the latest
    session (api/_bhav.py compute_four_pct_scan) — all NSE stocks, not only the
    NSE-750 — and attaches the sector where the NSE-750 sector map knows it."""
    conn = get_conn()
    try:
        scan = get_meta(conn, "bhav_scan4", None)
    finally:
        conn.close()
    if not scan:
        return None, "the 4% scan has not been published yet (bhavTechnicals computes it each evening)"
    rows = []
    for r in scan.get("rows") or []:
        rows.append({**r, "sector": sector_map.get(r["symbol"], "")})
    funnel = scan.get("funnel") or {}
    return {"label": "4% Scan", "push_rows": rows, "scanned": funnel.get("universe", len(rows)), "skipped": 0, "as_of": scan.get("as_of")}, None


def _run_bhav_diff(symbols, name_map, sector_map):
    """Diagnose WHY the two price sources disagree: compares the raw per-symbol
    bars (dates present, close level by age, volume) rather than screener output."""
    import statistics

    t0 = time.monotonic()
    y = _price_cache_raw_data_yahoo()
    from _bhav import store_price_data

    st = store_price_data([c[0] for c in _ms_get_universe_symbols()])
    rows = []
    syms = sorted(set(y) & set(st))
    rows.append({"item": "symbols yahoo / store / both", "value": f"{len(y)} / {len(st)} / {len(syms)}"})
    only_y = only_s = common = 0
    ex_y, ex_s = {}, {}
    buckets = {"<=1m": (0, 30), "1-3m": (30, 91), "3-12m": (91, 365), "1-3y": (365, 1095), "3-5y": (1095, 2000)}
    ratio_by = {k: [] for k in buckets}
    vol_ratio = []
    today = date.today()
    worst = []
    for sym in syms:
        yd = {r[0]: r for r in y[sym] if r[4] is not None}
        sd = {r[0]: r for r in st[sym] if r[4] is not None}
        ys, ss = set(yd), set(sd)
        oy, os_ = ys - ss, ss - ys
        only_y += len(oy)
        only_s += len(os_)
        common += len(ys & ss)
        if oy:
            ex_y[sym] = sorted(oy)[-2:]
        if os_:
            ex_s[sym] = sorted(os_)[-2:]
        sym_rat = []
        for d in ys & ss:
            ry, rs = yd[d], sd[d]
            if ry[4] and rs[4]:
                age = (today - date.fromisoformat(d)).days
                rat = rs[4] / ry[4]
                for k, (a, b) in buckets.items():
                    if a <= age < b:
                        ratio_by[k].append(rat)
                        break
                sym_rat.append((d, rat))
            if ry[5] and rs[5] and age < 400:
                vol_ratio.append(rs[5] / ry[5])
        if sym_rat:
            sym_rat.sort()
            worst.append((abs(statistics.median(r for _, r in sym_rat) - 1), sym, sym_rat[0][1], sym_rat[-1][1]))
    rows.append({"item": "dates only yahoo / only store / common", "value": f"{only_y} / {only_s} / {common}"})
    rows.append({"item": "sample dates only in yahoo", "value": str(list(ex_y.items())[:6])})
    rows.append({"item": "sample dates only in store", "value": str(list(ex_s.items())[:6])})
    for k, v in ratio_by.items():
        if v:
            v2 = sorted(v)
            w = lambda t: round(sum(1 for r in v if abs(r - 1) <= t) / len(v), 3)
            rows.append({"item": f"close store/yahoo {k}", "value": f"n={len(v)} median={v2[len(v)//2]:.4f} p5={v2[len(v)//20]:.4f} p95={v2[-len(v)//20-1]:.4f} within0.5%={w(0.005)} within2%={w(0.02)}"})
    if vol_ratio:
        v2 = sorted(vol_ratio)
        n = len(v2)
        rows.append({"item": "volume store/yahoo (<400d)", "value": f"n={n} median={v2[n//2]:.4f} p5={v2[n//20]:.4f} p95={v2[-n//20-1]:.4f} within1%={round(sum(1 for r in v2 if abs(r-1)<=0.01)/n,3)}"})
    worst.sort(reverse=True)
    for dev, sym, first, last in worst[:12]:
        rows.append({"item": f"worst {sym}", "value": f"median dev {dev:.3f}; oldest ratio {first:.3f}, newest {last:.3f}"})
    # which dates does only Yahoo have, across symbols?
    from collections import Counter

    dc = Counter()
    for sym in syms:
        sd_dates = {r[0] for r in st[sym]}
        for r in y[sym]:
            if r[0] not in sd_dates and r[0] >= "2021-01-01":
                dc[r[0]] += 1
    rows.append({"item": "dates only in yahoo (date:symbols)", "value": " ".join(f"{d}:{n}" for d, n in sorted(dc.items()) if n > 100)[:900]})
    # adjustment boundaries: day-over-day ratio of (store/yahoo) jumping >8%
    kinds = Counter()
    ev = []
    for sym in syms:
        yd = {r[0]: r[4] for r in y[sym] if r[4]}
        sd = {r[0]: r[4] for r in st[sym] if r[4]}
        cd = sorted(set(yd) & set(sd))
        for a, b in zip(cd, cd[1:]):
            q = (sd[b] / yd[b]) / (sd[a] / yd[a])
            if abs(q - 1) > 0.08:
                sc, yc = sd[b] / sd[a] - 1, yd[b] / yd[a] - 1
                kind = "store_unadjusted" if abs(sc) > abs(yc) else "yahoo_unadjusted"
                kinds[kind] += 1
                ev.append((sym, b, round(sc * 100, 1), round(yc * 100, 1), kind))
    rows.append({"item": "adjustment mismatches", "value": f"{dict(kinds)} events {len(ev)} symbols {len({e[0] for e in ev})}"})
    from _bhav import load_actions

    cn = get_conn()
    try:
        acts = load_actions(cn)
    finally:
        cn.close()
    for sym, d, sc, yc, kind in sorted(ev, key=lambda e: e[1]):
        if kind == "store_unadjusted" and abs(sc) >= 15:
            near = [a for a in acts.get(sym, []) if abs((date.fromisoformat(a[0]) - date.fromisoformat(d)).days) <= 10]
            rows.append({"item": f"BIG {sym} {d}", "value": f"store {sc}% yahoo {yc}% actions {near}"})
    rows.append({"item": "seconds", "value": round(time.monotonic() - t0, 1)})
    return {"label": "Bhavcopy vs Yahoo raw bars", "push_rows": rows, "scanned": len(rows), "skipped": 0}, None


def _run_bhav_compare(symbols, name_map, sector_map):
    """Run the real screeners on the Yahoo price cache and on the bhavcopy store
    (same process, same universe) and diff their outputs."""
    global _PRICE_SOURCE_OVERRIDE
    rows = []
    t0 = time.monotonic()
    results = {}
    for src in ("yahoo_clean", "store"):
        _PRICE_SOURCE_OVERRIDE = src
        for name, fn, _fields in _BHAV_COMPARE_SCREENERS:
            if time.monotonic() - t0 > 240:
                break
            try:
                res, err = fn(symbols, name_map, sector_map)
                results[(src, name)] = (res or {}).get("push_rows") or []
                if err:
                    rows.append({"item": f"{src} {name} error", "value": str(err)[:120]})
            except Exception as e:
                rows.append({"item": f"{src} {name} raised", "value": str(e)[:120]})
    _PRICE_SOURCE_OVERRIDE = None
    for name, _fn, fields in _BHAV_COMPARE_SCREENERS:
        if (("yahoo_clean", name) in results) and (("store", name) in results):
            rows.append({"item": f"== {name}", "value": f"yahoo(clean) rows {len(results[('yahoo_clean', name)])} / store rows {len(results[('store', name)])}"})
            for k, v in _compare_rows(results[("yahoo_clean", name)], results[("store", name)], fields).items():
                rows.append({"item": f"   {k}", "value": v})
    rows.append({"item": "seconds", "value": round(time.monotonic() - t0, 1)})
    return {"label": "Bhavcopy vs Yahoo price source", "push_rows": rows, "scanned": len(rows), "skipped": 0}, None


# ── strategicAlpha ───────────────────────────────────────────────────────────
#
# Added 2026-09-06 — "one more page to be built as a strategic alpha
# summary", from the YouTube channel of that name (Strategic Alpha /
# Suyog Dhavan)'s "Weekly Community Connect" format. Full transcript
# pulled and reviewed (not guessed at, same standard as sectorAlpha's
# own build) — v1 covers the REPEATABLE structural signals the video
# tracks every week, not that week's one-off calls (specific stock
# picks like "Bordal Chemicals", specific price levels like "gold above
# $4,300", or "country rotation" — explicitly described in the video as
# a "proprietary system" with no method disclosed, so not reproducible
# here). Two more pieces of the video's own recurring framework are
# deliberately NOT built yet: Factor Rotation (Nifty500 Momentum50/
# Value50/Quality50 vs Nifty 500 — no direct Yahoo ticker found for any
# of the three, several tried) and Market Breadth (% of NSE stocks
# above their own 30-week MA — needs a full NSE-750 fetch + per-stock
# computation, a bigger lift saved for a follow-up rather than faked
# with a rough stand-in). Granular sector rotation is already covered
# by sectorAlpha/sectorStockAlpha elsewhere in this file.
#
# Rule replicated as literally as the transcript states it: "closed
# below 200 day exponential moving average" — daily Close vs a 200-day
# EMA on Close (not this account's own OHLC4 standing rule, which only
# applies to screens THIS account invented itself, not a replica of
# someone else's stated rule — same reasoning maBreakout/Viraj-style
# ports elsewhere already follow).
#
# Expanded 2026-09-11 ("add below tickers... give tradingview link to
# all with new col 50DEMA, 33WEMA") — broad-market-cap-segment indices,
# a couple more world indices, and a metals/miners cluster (futures,
# INR-listed metal funds, and miner ETFs), plus a TradingView link and
# two new columns on EVERY row. The 50D/33W EMAs are THIS account's own
# addition on top of the video's framework (not a replica of anyone
# else's stated rule), so — unlike the 200D EMA above — they're
# computed on OHLC4 per this account's standing convention (see
# feedback_ema_ohlc4_source), 33-week on OHLC4 of WEEKLY-resampled
# bars, mirroring the exact basis myLongTermInvestingStrategy's own
# 33W EMA exit rule uses. Every ticker below was checked live against
# Yahoo's chart API before shipping (2y range, full OHLC) — one
# requested name, Nifty Microcap 250, had NO Yahoo ticker in v1
# (several tried: NIFTYMICROCAP250.NS, ^NIFTYMICROCAP250,
# ^CNXMICROCAP250 — all 404) — added back 2026-09-13 once
# NIFTY_MICROCAP250.NS (underscore, none of those three earlier
# attempts) turned up; see its own entry above for the verification
# caveat. Nifty MidSmallcap 400 was also left out of v1, added the
# same day. Three more requested names collapse onto tickers this
# screener already carries — GOLDM1!/"GOLD US$/OZ" and GC=F (no MCX or
# spot gold feed is fetchable from here, same COMEX-proxy reasoning
# Portfolio Allocation's own Gold/Silver rows already use) and
# SILVER1!/"SILVER US$/OZ" onto SI=F — so rather than pushing three
# near-identical rows with byte-identical numbers under different
# names, those requested tickers are represented via the TradingView
# link on the single Gold/Silver row instead of a separate row each.
SA_ASSET_UNIVERSE = {
    "Nifty 50": {"ticker": "^NSEI", "tv": "NSE:NIFTY", "region": "India"},
    "Nifty 500": {"ticker": "^CRSLDX", "tv": "NSE:NIFTY500", "region": "India"},
    "Nifty Smallcap 250": {"ticker": "NIFTYSMLCAP250.NS", "tv": "NSE:NIFTYSMLCAP250", "region": "India"},
    "Nifty Midcap 150": {"ticker": "NIFTYMIDCAP150.NS", "tv": "NSE:NIFTYMIDCAP150", "region": "India"},
    # 2026-09-13 ("add Nifty MidSmallCap400 Index" / "also Nifty
    # MicroCap250 Index") — the module comment above noted "Nifty
    # Microcap 250 was requested but has no fetchable Yahoo ticker
    # (several tried)"; NIFTY_MICROCAP250.NS (underscore, not the
    # plain-concatenation formats presumably tried before) turned up in
    # a fresh search with a real Yahoo Finance quote page. Not verified
    # live from here — this sandbox's yfinance access is currently
    # network-blocked (same class of issue as GC=F/SI=F/USDINR=X
    # earlier this session, which DO work fine in production) — so
    # this is added optimistically and will simply skip gracefully
    # (same as every other unfetchable ticker in this dict) if it
    # genuinely has no historical data once run live.
    "Nifty MidSmallcap 400": {"ticker": "NIFTYMIDSML400.NS", "tv": "NSE:NIFTYMIDSML400", "region": "India"},
    "Nifty Microcap 250": {"ticker": "NIFTY_MICROCAP250.NS", "tv": "NSE:NIFTY_MICROCAP250", "region": "India"},  # TV symbol corrected 2026-09-13 — user's own screenshot shows the underscore, my original guess had none
    # 2026-09-13 ("add new tab, Nifty 500 Momentum 50, Nifty Alpha 50,
    # Nifty 500 MultiCap Momentum Quality 50" + several ratio requests
    # needing the same underlying assets) — this is the "Factor
    # Rotation" family the v1 module comment above explicitly deferred
    # ("no direct Yahoo ticker found for any of the three"). Re-checked
    # live: some of these have a real raw index ticker on Yahoo (Nifty
    # Alpha 50, Nifty500 Value 50, Nifty500 Quality 50 — the last two
    # confirmed via the user's own live TradingView screenshots showing
    # the exact NSE-native symbol is actually quoted); Multicap
    # Momentum Quality 50 has no raw index ticker but DOES have a real,
    # actually-traded ETF tracking it, used as the proxy (same "real
    # market data via a tracking instrument" precedent GOLDCASE/
    # SILVERCASE already established for gold/silver). None of these
    # tickers independently confirmed on Yahoo specifically — this
    # sandbox's yfinance access is currently network-blocked (see the
    # Microcap 250 entry's own caveat above) — added optimistically,
    # will skip gracefully if any turns out to have no real data on
    # Yahoo under this exact string.
    # 2026-09-13 ("this is momentum" + screenshot) — user's own live
    # TradingView screenshot confirms the real NSE-native raw index
    # symbol NIFTY500MOMENTM50 (no underscore) is actually quoted —
    # switched from the original ETF-proxy guess (Motilal Oswal's
    # MOMENTUM50.NS) to attempt this raw index ticker instead, same
    # underscore-vs-no-underscore pattern already confirmed for
    # Value50/Quality50. Not independently confirmed on Yahoo
    # specifically — falls back to skipping gracefully like everything
    # else if Yahoo doesn't carry it under this exact string.
    "Nifty500 Momentum 50": {"ticker": "NIFTY500MOMENTM50.NS", "tv": "NSE:NIFTY500MOMENTM50", "region": "Factor"},
    "Nifty Alpha 50": {"ticker": "NIFTYALPHA50.NS", "tv": "NSE:NIFTYALPHA50", "region": "Factor"},  # real raw index ticker
    "Nifty500 Multicap Momentum Quality 50": {"ticker": "EMULTIMQ.NS", "tv": "NSE:EMULTIMQ", "region": "Factor"},  # Edelweiss ETF proxy — no raw index ticker found
    "Nifty500 Value 50": {"ticker": "NIFTY500_VALUE_50.NS", "tv": "NSE:NIFTY500_VALUE_50", "region": "Factor"},  # real raw index ticker — TV symbol confirmed live via user screenshot (underscores, not the no-underscore format first guessed)
    # 2026-09-13 ("nifty500_qlty50 is available") — user's own live
    # TradingView screenshot confirms the real NSE-native symbol
    # NIFTY500_QLTY50 (Quality 50 was earlier thought to have NO
    # fetchable ticker at all, per the note above this dict). Yahoo
    # ticker not independently confirmed (a Yahoo-specific search
    # turned up nothing under this or the earlier "QUALITY_50" spelled-
    # out guess) — added optimistically using the exact confirmed
    # NSE-native spelling, will skip gracefully if Yahoo doesn't carry it.
    "Nifty500 Quality 50": {"ticker": "NIFTY500_QLTY50.NS", "tv": "NSE:NIFTY500_QLTY50", "region": "Factor"},
    # 2026-09-14 ("add the momentume ETFs available in NSE") — real,
    # actually-traded momentum-factor ETFs, not the raw indices above
    # (Nifty500 Momentum 50/Alpha 50/etc. are raw index levels — no one
    # can actually buy the index itself). Sourced from NSE's own
    # official ETF master list (archives.nseindia.com/content/equities/
    # eq_etfseclist.csv — the same NSE-archives-CSV pattern this file's
    # own universe fetch already uses, just a different NSE list),
    # fetched and grepped live for "momentum" 2026-09-14, then every
    # ticker below independently confirmed live to have real Yahoo
    # Finance price history before shipping (same standard as every
    # other asset in this dict). Multiple AMCs list an ETF tracking the
    # SAME underlying index (e.g. 5 different Nifty200 Momentum 30
    # ETFs) — one representative per DISTINCT underlying index is kept
    # here (the earliest-listed, i.e. most-seasoned, one), not all of
    # them, to avoid a run of near-duplicate rows with byte-identical
    # numbers (same "one row, not five" precedent the Gold/Silver rows
    # already set for themselves). Nifty500 Multicap Momentum Quality 50
    # (EMULTIMQ) is skipped here — already present just above, added
    # earlier as that factor's only real-ETF proxy. One real NSE
    # momentum ETF found in the list was deliberately left out:
    # HYBRIDETF (Mirae Asset's "Nifty200 Momentum 30 Plus 8-13yr G-Sec
    # 50:50" fund) — a debt/equity hybrid, not a pure momentum-equity
    # play, not really comparable to the trend/EMA logic every other
    # row here gets run through.
    #
    # Nifty Total Market Momentum Quality 50 (AONETMMQ50, listed
    # 27-Nov-25) and BSE Midcap 150 Momentum 30 (MOMMIDCAP, listed
    # 22-Jul-26) are both real, currently-trading ETFs but too recently
    # listed to have SA_EMA_PERIOD+10 (~210 trading days) of history
    # yet as of this comment (152 and 40 rows respectively, live-
    # checked) — _sa_trend_row already skips gracefully (same as any
    # other under-history asset), so these two rows will simply be
    # empty for a few more months until they age into the 200-day EMA
    # window, no further code change needed once they do.
    "Nifty 200 Momentum 30 ETF": {"ticker": "MOMOMENTUM.NS", "tv": "NSE:MOMOMENTUM", "region": "Factor"},
    "Nifty 500 Momentum 50 ETF": {"ticker": "MOMENTUM50.NS", "tv": "NSE:MOMENTUM50", "region": "Factor"},
    "Nifty Midcap 150 Momentum 50 ETF": {"ticker": "MOMIDMTM.NS", "tv": "NSE:MOMIDMTM", "region": "Factor"},
    "Nifty Smallcap 250 Momentum Quality 100 ETF": {"ticker": "SMALLCAP.NS", "tv": "NSE:SMALLCAP", "region": "Factor"},
    "Nifty MidSmallcap 400 Momentum Quality 100 ETF": {"ticker": "MIDSMALL.NS", "tv": "NSE:MIDSMALL", "region": "Factor"},
    "Nifty Total Market Momentum Quality 50 ETF": {"ticker": "AONETMMQ50.NS", "tv": "NSE:AONETMMQ50", "region": "Factor"},
    "BSE Midcap 150 Momentum 30 ETF": {"ticker": "MOMMIDCAP.NS", "tv": "NSE:MOMMIDCAP", "region": "Factor"},
    "Nasdaq 100": {"ticker": "^NDX", "tv": "NASDAQ:NDX", "region": "International"},
    "KOSPI": {"ticker": "^KS11", "tv": "KRX:KOSPI", "region": "International"},
    "Dollar Index": {"ticker": "DX-Y.NYB", "tv": "TVC:DXY", "region": "International"},
    "Bitcoin": {"ticker": "BTC-USD", "tv": "COINBASE:BTCUSD", "region": "International"},
    "Commodity Index (DBC)": {"ticker": "DBC", "tv": "AMEX:DBC", "region": "International"},
    # 2026-09-13 ("even copper") — same fix as Gold/Silver below: this
    # row shows raw COMEX USD/lb data, so its chart link now points to
    # the actual COMEX contract (COMEX:HG1!), not MCX's own INR-priced
    # copper contract (a different instrument, no dedicated INR row
    # for it exists on this page the way Gold/Silver now have one).
    "Copper": {"ticker": "HG=F", "tv": "COMEX:HG1!", "region": "International"},
    # 2026-09-13 ("this supposed to be USD OZ Gold ... instead link
    # goes to MCX") — these rows show raw COMEX USD/oz data, so their
    # chart link now points to TVC:GOLD/TVC:SILVER (TradingView's own
    # "GOLD US$/OZ"/"SILVER US$/OZ" symbols — matches the original
    # request's own naming exactly), not MCX. The MCX link used to
    # live here as a stand-in for when there was no real MCX-priced
    # row at all; now that "Gold (INR, ~MCX GOLD1!)"/"Silver (INR,
    # ~MCX SILVER1!)" exist as their own dedicated rows below, MCX
    # belongs on THOSE links instead, not duplicated here too.
    "Gold": {"ticker": "GC=F", "tv": "TVC:GOLD", "region": "International"},
    "Silver": {"ticker": "SI=F", "tv": "TVC:SILVER", "region": "International"},
    "GOLDCASE": {"ticker": "GOLDCASE.NS", "tv": "NSE:GOLDCASE", "region": "India"},
    "SILVERCASE": {"ticker": "SILVERCASE.NS", "tv": "NSE:SILVERCASE", "region": "India"},
    # 2026-09-14 ("as per our macro skills [sheet]... did we cover all
    # in the app" -> "yes go ahead") — the macro_dashboard_09Aug26.xlsx
    # sheet behind MacroRegimeRadar's own Commodities tab has 5 more
    # commodities this file never carried: Palladium, Platinum, Brent
    # Crude, WTI Crude, Natural Gas. Same TVC-spot-feed pattern Gold/
    # Silver already use where TradingView has one (Palladium/Platinum/
    # Brent/WTI all do); Natural Gas doesn't have a clean TVC spot
    # symbol, so it uses NYMEX's own continuous-futures contract
    # (NG1!) instead — same "COMEX:HG1!" precedent Copper above already
    # set for itself when TVC had no spot feed for it either. Every
    # symbol here live-verified on TradingView before shipping (same
    # standard as every other asset in this dict).
    "Palladium": {"ticker": "PA=F", "tv": "TVC:PALLADIUM", "region": "International"},
    "Platinum": {"ticker": "PL=F", "tv": "TVC:PLATINUM", "region": "International"},
    "Brent Crude": {"ticker": "BZ=F", "tv": "TVC:UKOIL", "region": "International"},
    "WTI Crude Oil": {"ticker": "CL=F", "tv": "TVC:USOIL", "region": "International"},
    "Natural Gas": {"ticker": "NG=F", "tv": "NYMEX:NG1!", "region": "International"},
    # The sheet's own Rotation ETFs tab also specifically names GOLDBEES/
    # SILVERBEES (Nippon India's gold/silver ETFs) — added alongside
    # (not swapped for) the existing GOLDCASE/SILVERCASE rows above,
    # since those are a DIFFERENT AMC's funds tracking the same metal,
    # not the same instrument under a different name (unlike GXG/COLO
    # elsewhere in this file, which really were the same fund
    # re-ticker'd) — dropping either would lose real, distinct
    # information rather than deduplicate it.
    "GOLDBEES": {"ticker": "GOLDBEES.NS", "tv": "NSE:GOLDBEES", "region": "India"},
    "SILVERBEES": {"ticker": "SILVERBEES.NS", "tv": "NSE:SILVERBEES", "region": "India"},
    "Silver Miners (SIL)": {"ticker": "SIL", "tv": "AMEX:SIL", "region": "International"},
    "Gold Miners (GDX)": {"ticker": "GDX", "tv": "AMEX:GDX", "region": "International"},
    "Copper Miners (COPX)": {"ticker": "COPX", "tv": "AMEX:COPX", "region": "International"},
    # Global Uranium (URA) / Sprott Uranium Miners (URNM) — the sheet's
    # Rotation ETFs tab's own uranium pair, alongside the existing
    # metals-miner ETFs just above (same region, same pattern).
    "Global Uranium (URA)": {"ticker": "URA", "tv": "AMEX:URA", "region": "International"},
    "Sprott Uranium Miners (URNM)": {"ticker": "URNM", "tv": "AMEX:URNM", "region": "International"},
    # 2026-09-13 ("under international add" + a TradingView screenshot
    # of an "Emerging Markets Basket - FXCM" instrument) — FXCM's own
    # basket is a proprietary CFD product, not something Yahoo Finance
    # carries. Used the real, standard equivalent instead: EEM
    # (iShares MSCI Emerging Markets ETF), already proven working
    # elsewhere in this app (globalCountryEtfs on the Global Macro
    # page, under the exact same label "Emerging Markets (EEM)").
    "Emerging Markets (EEM)": {"ticker": "EEM", "tv": "AMEX:EEM", "region": "International"},
    # 2026-09-13 ("lets add yields charts under strategic for US,
    # INDIA") — user's own screenshot showed a TradingView "US10Y"
    # chart. US 10Y is high-confidence: ^TNX (CBOE Interest Rate 10
    # Year T Note) is a well-documented, actual Yahoo Finance ticker,
    # confirmed live on finance.yahoo.com/quote/%5ETNX (currently
    # quoted directly in percent, e.g. 4.97 = 4.97%, not the old x10
    # CBOE convention) — confirmed live (close 4.97, +0.63% 1D).
    # 2026-09-14 ("add interest rates across countries (major)") —
    # moved from region="International" into its own "Rates" tab
    # (below), now that there's more than one rate-flavored row to
    # group. Still the only row here that's a REAL yield, not a bond-
    # price proxy — see the block below for why every other country
    # couldn't get the same treatment.
    "US 10Y Yield": {"ticker": "^TNX", "tv": "TVC:US10Y", "region": "Rates"},
    # India 10Y: dropped 2026-09-13 ("drop the India 10Y row") after two
    # dead ends confirmed live in production — ^IN10Y (the real yield
    # ticker) returns no Yahoo data at all, and its price-index proxy
    # NIFTYGS10YR.NS returns only a single current data point even on a
    # 2-year range request (checked directly against Yahoo's own chart
    # API), so neither can feed this screener's trend/return
    # calculation. Not available via Yahoo through any route found.
    #
    # 2026-09-14 ("add interest rates across countries (major)") —
    # re-confirmed live that Yahoo Finance genuinely carries no
    # sovereign bond YIELD series for any country but the US (every
    # ^XX10Y-style ticker guessed 404s, and yfinance's own Search()
    # returns zero results for "<country> 10 year bond yield" queries)
    # — same dead end India's own attempt already hit, not new. What
    # IS real and live-fetchable: government-bond ETF PRICES for a few
    # major economies. A bond's price moves OPPOSITE its yield (price
    # up = yield down), so these rows are a real, honest signal about
    # rate direction, just an INVERTED one — this screener's own
    # Bull/Bear tag (price above/below its 200-day EMA) would read
    # "Bull" exactly when yields are FALLING, the opposite sense every
    # other row's Bull/Bear carries. Tagged region="Rates" (its own
    # tab, not mixed into International) specifically so the frontend
    # can carry one clear explanation for the whole group instead of
    # relying on every viewer to infer it per row. Every ticker below
    # live-verified two ways before shipping: yfinance liveness (real
    # multi-year price history, not a single stale point like the
    # India-10Y dead end) and its own longName/category confirming it's
    # actually THAT country's government bonds, not something
    # similarly-named (caught 2026-09-14: the first Japan candidate
    # tried, 1482.T, turned out to be a JPY-hedged US TREASURY fund
    # traded in Tokyo, not a JGB fund at all).
    "Germany/Eurozone Govt Bonds": {"ticker": "IEGA.L", "tv": "EURONEXT:IEGA", "region": "Rates"},
    "UK Gilts": {"ticker": "IGLT.L", "tv": "LSE:IGLT", "region": "Rates"},
    "Japan Govt Bonds": {"ticker": "2561.T", "tv": "TSE:2561", "region": "Rates"},
    "India 5Y G-Sec": {"ticker": "GILT5YBEES.NS", "tv": "NSE:GILT5YBEES", "region": "Rates"},
    "China Bonds": {"ticker": "CBON", "tv": "AMEX:CBON", "region": "Rates"},
}
SA_EMA_PERIOD = 200
SA_EMA50D_PERIOD = 50
SA_EMA33W_PERIOD = 33

# INR-derived Gold/Silver (approximating MCX GOLD1!/SILVER1!) — added
# 2026-09-13, see _run_strategic_alpha's own module comment for why
# this is derived rather than fetched from a real MCX feed. COMEX
# quotes USD per troy ounce; India conventionally quotes gold per 10
# grams and silver per kilogram.
SA_TROY_OZ_TO_GRAMS = 31.1034768
SA_GOLD_GRAMS_PER_QUOTE_UNIT = 10
SA_SILVER_GRAMS_PER_QUOTE_UNIT = 1000

# India markup (import duty + GST + local exchange premium combined) —
# added 2026-09-13 ("wrong value expected 152784" / "wrong ... expected
# 234974") after the FIRST cut (pure bullion-equivalent conversion, no
# markup) came in noticeably below the user's own live MCX quotes.
# EMPIRICALLY CALIBRATED against those two live quotes on 2026-09-13,
# not derived from a duty-rate citation — solve markup = real/derived-1
# for each: gold 152784 / 135646.41 - 1 = +12.63%, silver 234974 /
# 200560.65 - 1 = +17.16%. The two differ (not one shared "India
# markup"), consistent with gold and silver having different real-world
# duty/premium structures. This is a fixed point-in-time calibration —
# if the real MCX/derived gap drifts over time (duty rates or the
# local premium change), these two constants are the ones to re-tune,
# the same way the rest of this derivation was designed to be checked
# against reality rather than trusted blindly.
SA_GOLD_INDIA_MARKUP_PCT = 12.63
SA_SILVER_INDIA_MARKUP_PCT = 17.16


def _sa_inr_commodity_hist(usd_hist, usdinr_hist, grams_per_quote_unit, india_markup_pct=0.0):
    """Converts a USD-per-troy-ounce OHLC history into an approximate
    INR-per-`grams_per_quote_unit`-grams OHLC history using the daily
    USDINR rate, then applies a flat `india_markup_pct` (import duty +
    GST + local premium, empirically calibrated — see the module
    comment above) so the absolute level actually matches the real MCX
    print, not just tracks its day-to-day % moves. Reuses
    _sa_ratio_hist's own common-index-then-combine shape (different
    combining formula: multiply-and-scale here, divide there)."""
    if usd_hist is None or usdinr_hist is None:
        return None
    common_idx = usd_hist.index.intersection(usdinr_hist.index)
    if len(common_idx) < SA_EMA_PERIOD + 10:
        return None
    factor = (usdinr_hist["Close"].reindex(common_idx) / SA_TROY_OZ_TO_GRAMS) * grams_per_quote_unit * (1 + india_markup_pct / 100)
    out = pd.DataFrame(index=common_idx)
    for col in ("Open", "High", "Low", "Close"):
        out[col] = usd_hist[col].reindex(common_idx) * factor
    out = out.dropna()
    if len(out) < SA_EMA_PERIOD + 10:
        return None
    return out


def _sa_trend_row(label, ticker, tv_symbol, hist):
    if hist is None or len(hist) < SA_EMA_PERIOD + 10:
        return None
    close = hist["Close"].dropna()
    if len(close) < SA_EMA_PERIOD + 10:
        return None
    ema200 = close.ewm(span=SA_EMA_PERIOD, adjust=False).mean()
    last_close = float(close.iloc[-1])
    last_ema = float(ema200.iloc[-1])
    row = {
        "asset": label,
        "symbol": ticker,
        # 2026-09-11 ("trading view link should opening chart, just
        # like any other stocks") — this app's own established
        # TradingView link shape (see ScreenerTable.tsx's per-symbol
        # chart link) opens the interactive chart directly
        # (/chart/?symbol=...), not the /symbols/.../ overview page
        # this originally linked to.
        # tv_symbol is None for a derived ratio (e.g. marketRatios below) —
        # nothing to link a chart to for a numerator/denominator pair.
        "tradingview_url": f"https://www.tradingview.com/chart/?symbol={urllib.parse.quote(tv_symbol)}" if tv_symbol else None,
        # 2026-09-12 ("remove the column as of, all should be changed
        # on same date of refresh, also no need to mention actual
        # value of 200DEMA, 50DEMA and 33EMA.. and add the change over
        # 1D, 1W, 1M, 3M, 6M, 1Y") — dropped the per-row "as_of" (the
        # screener-level as_of shown once at the top of the page
        # already covers this, every row refreshes together) and the
        # raw EMA price levels (only the % distance from each EMA is
        # useful for scanning, not the absolute price). Added plain
        # trailing returns across the standard windows, reusing
        # _gxc_pct_return — the same helper globalCountryEtfs/
        # globalCurrencies already use for their own return columns.
        "close": round(last_close, 2),
        "pct_above_ema200": round((last_close / last_ema - 1) * 100, 2),
        "trend": "Bull" if last_close > last_ema else "Bear",
        "pct_vs_ema50d": None,
        "pct_vs_ema33w": None,
        "r_1d": _gxc_pct_return(hist, 1),
        "r_1w": _gxc_pct_return(hist, 7),
        "r_1m": _gxc_pct_return(hist, 30),
        "r_3m": _gxc_pct_return(hist, 91),
        "r_6m": _gxc_pct_return(hist, 182),
        "r_1y": _gxc_pct_return(hist, 365),
    }
    for k in ("r_1d", "r_1w", "r_1m", "r_3m", "r_6m", "r_1y"):
        if row[k] is not None:
            row[k] = round(row[k], 2)

    if all(c in hist.columns for c in ("Open", "High", "Low")):
        ohlc4 = ((hist["Open"] + hist["High"] + hist["Low"] + hist["Close"]) / 4).dropna()
        if len(ohlc4) >= SA_EMA50D_PERIOD + 8:
            last_ema50 = float(ohlc4.ewm(span=SA_EMA50D_PERIOD, adjust=False).mean().iloc[-1])
            row["pct_vs_ema50d"] = round((last_close / last_ema50 - 1) * 100, 2)

        weekly = hist.resample("W-FRI").agg({"Open": "first", "High": "max", "Low": "min", "Close": "last"}).dropna()
        if len(weekly) >= SA_EMA33W_PERIOD + 8:
            w_ohlc4 = (weekly["Open"] + weekly["High"] + weekly["Low"] + weekly["Close"]) / 4
            last_ema33w = float(w_ohlc4.ewm(span=SA_EMA33W_PERIOD, adjust=False).mean().iloc[-1])
            row["pct_vs_ema33w"] = round((last_close / last_ema33w - 1) * 100, 2)

    return row


def _run_strategic_alpha(symbols, name_map, sector_map):
    hist = {label: _gxc_fetch_history(spec["ticker"]) for label, spec in SA_ASSET_UNIVERSE.items()}

    rows, skipped = [], []
    for label, spec in SA_ASSET_UNIVERSE.items():
        row = _sa_trend_row(label, spec["ticker"], spec["tv"], hist[label])
        if row is None:
            skipped.append(label)
            continue
        row["region"] = spec["region"]  # 2026-09-13 ("split strategic page to india and international") — see frontend's India/International toggle
        rows.append(row)

    # 2026-09-12 ("take the ratios details and move to new page") then
    # 2026-09-13 ("merge the strategic and ratios page under
    # strategic") — the Nifty 500/Nifty 50 relative-strength ratio row
    # (and 3 more ratio pairs added along the way) briefly lived on
    # their own page/screener (marketRatios); folded back into this
    # same screener/cron, tagged region="Ratios" so the frontend's
    # existing India/International toggle just grows a third tab
    # instead of needing a separate page again. SA_RATIO_UNIVERSE/
    # _sa_ratio_hist (defined further below in this file — fine, Python
    # only needs them to exist by the time this function is actually
    # CALLED, not by the time it's defined) are unchanged from the
    # standalone marketRatios screener, just invoked from here now.
    needed = {label for pair in SA_RATIO_UNIVERSE.values() for label in pair}
    # `hist.get(label) or ...` would be wrong here — a DataFrame's
    # truthiness is ambiguous to Python (raises ValueError), not simply
    # falsy-when-empty like a list/dict, so this needs an explicit
    # `is None` check instead.
    ratio_hist_cache = {
        label: hist[label] if hist.get(label) is not None else _gxc_fetch_history(SA_ASSET_UNIVERSE[label]["ticker"])
        for label in needed
    }
    for label, (num_label, den_label) in SA_RATIO_UNIVERSE.items():
        ratio_hist = _sa_ratio_hist(ratio_hist_cache.get(num_label), ratio_hist_cache.get(den_label))
        row = _sa_trend_row(label, "—", None, ratio_hist)
        if row is None:
            skipped.append(label)
            continue
        row["region"] = "Ratios"
        rows.append(row)

    # 2026-09-13 ("add GOLD1! & SILVER1! tickers which are indian mcx
    # based tickers") — checked live whether real MCX futures data is
    # reachable: Kite's search_instruments DOES have real MCX gold/
    # silver contracts, but Kite only works from an interactive Claude
    # session (same constraint as portfolioAllocation) — no good for a
    # page that refreshes on an unattended daily cron. User's own
    # suggestion instead: derive an approximate INR price from the
    # already-fetched COMEX USD futures (Gold/Silver above) via the
    # daily USDINR rate — International Gold USD/oz × USDINR ÷
    # SA_TROY_OZ_TO_GRAMS × grams-per-quote-unit, the user's own
    # verified formula. The FIRST cut (that formula alone) landed
    # ~13-17% below the user's live MCX quotes — confirmed live that
    # the implied USDINR being used (~95.7) is a plausible real rate,
    # not a bad fetch, so the gap is import duty + GST + local exchange
    # premium, not a formula bug. SA_GOLD_INDIA_MARKUP_PCT/
    # SA_SILVER_INDIA_MARKUP_PCT (see their own comment above) close
    # that gap, empirically calibrated against those live quotes.
    # Distinct from the existing GOLDCASE/SILVERCASE rows (real
    # NSE-traded commodity-tracking instruments, not derived) and from
    # the raw Gold/Silver COMEX rows above (kept unchanged, USD global
    # view).
    usdinr_hist = _gxc_fetch_history("USDINR=X")
    gold_inr_hist = _sa_inr_commodity_hist(hist.get("Gold"), usdinr_hist, SA_GOLD_GRAMS_PER_QUOTE_UNIT, SA_GOLD_INDIA_MARKUP_PCT)
    silver_inr_hist = _sa_inr_commodity_hist(hist.get("Silver"), usdinr_hist, SA_SILVER_GRAMS_PER_QUOTE_UNIT, SA_SILVER_INDIA_MARKUP_PCT)
    for label, derived_hist, tv in (
        ("Gold (INR, ~MCX GOLD1!)", gold_inr_hist, "MCX:GOLD1!"),
        ("Silver (INR, ~MCX SILVER1!)", silver_inr_hist, "MCX:SILVER1!"),
    ):
        row = _sa_trend_row(label, tv.split(":")[1], tv, derived_hist)
        if row is None:
            skipped.append(label)
            continue
        row["region"] = "India"  # INR/MCX-linked, regardless of the underlying COMEX fetch
        rows.append(row)

    return {"label": "Strategic Alpha Summary", "push_rows": rows, "scanned": len(rows), "skipped": len(skipped)}, None


# ── goldVsBenchmarks ─────────────────────────────────────────────────────
#
# Added 2026-09-22 ("add a chart of gold against nifty50 over last
# several years... also gold against interest rates") — Strategic
# Alpha's own trend rows above are %-return snapshots (1W/1M/3M/6M/1Y),
# not a chartable multi-year series; this is a separate, purpose-built
# fetch for the two new charts, reusing the exact same tickers already
# proven in SA_ASSET_UNIVERSE (Gold=GC=F, Nifty 50=^NSEI, US 10Y
# Yield=^TNX — confirmed live ^TNX's own Close values are already
# direct percent, e.g. 4.95 = 4.95%, no /10 needed) via the same
# _gxc_fetch_history() helper, just a 10y window instead of that
# function's own 2y default. Resampled to weekly (last close of each
# week) since the three tickers trade on different calendars (a US
# futures contract, an Indian equity index, a US bond-yield index) —
# weekly closes give all three a shared date axis without daily-gap
# noise. Frontend indexes Gold/Nifty to 100 at the first shared date
# itself (not done here) so a currency-unit mismatch (Gold in USD,
# Nifty in INS points) doesn't need reconciling — only the % growth
# shape matters for that chart.
GOLD_BENCHMARK_TICKERS = {"gold_usd": "GC=F", "nifty50": "^NSEI", "us10y_yield": "^TNX"}


def _run_gold_vs_benchmarks(symbols, name_map, sector_map):
    hist = {key: _gxc_fetch_history(ticker, period="10y") for key, ticker in GOLD_BENCHMARK_TICKERS.items()}
    weekly = {}
    for key, df in hist.items():
        if df is None or df.empty:
            weekly[key] = None
            continue
        s = df["Close"].resample("W").last().dropna()
        weekly[key] = s

    available = {k: v for k, v in weekly.items() if v is not None}
    if not available:
        return None, "no data fetched for any of Gold/Nifty50/US10Y"

    all_dates = sorted(set().union(*(s.index for s in available.values())))
    rows = []
    for d in all_dates:
        row = {"date": d.date().isoformat()}
        for key, s in weekly.items():
            row[key] = round(float(s.loc[d]), 4) if (s is not None and d in s.index) else None
        rows.append(row)

    return {"label": "Gold vs Nifty50 / US 10Y Yield", "push_rows": rows,
            "scanned": len(rows), "skipped": len(GOLD_BENCHMARK_TICKERS) - len(available)}, None


# ── countryYields ────────────────────────────────────────────────────────
#
# Added 2026-09-14 — "I asked for actual Rates of the bonds traded...
# like US 10Y is at 4.99, want to other countries". The Rates tab's
# bond-ETF-price rows (above) are a real but INDIRECT signal (price,
# inverse of yield) — this is the direct one: actual current 10-year
# government bond yield LEVELS, in percent, same units as "US 10Y
# Yield" already shows.
#
# Yahoo Finance has none of this for non-US countries (confirmed dead,
# see the Rates section's own comment above) — FRED (fred.stlouisfed.org,
# the St. Louis Fed's public data service) does, sourced from the
# OECD's "long-term interest rates" series (IRLTLT01, defined by the
# OECD as the 10-year government bond yield) for every country except
# China, which isn't an OECD member/partner covered by that series —
# searched FRED directly for a China alternative, found only a
# short-term interbank rate (a different, un-comparable number), so
# China is left out here rather than shown as something it isn't. No
# API key needed — FRED's own CSV export endpoint
# (fredgraph.csv?id=<series>) is public.
#
# NOT on a daily cron: live-confirmed 2026-09-14 that
# fred.stlouisfed.org's own WAF/TLS fingerprinting blocks Vercel's
# serverless IP outright — two separate manual triggers from
# production both timed out at ~76s with all 5 series failing, not a
# transient blip. Registered in SCREENER_RUNNERS (so an interactive
# session can still call it and POST the result to
# /api/momentum_screeners directly) but has no vercel.json cron entry
# and is tagged in RunButton.tsx's LOCAL_ONLY_SCREENERS — same
# "reachable locally, blocked from Vercel" situation smeMomentum
# already has for a different host.
#
# Genuinely different SHAPE from every other row on this page, not
# just a different data source: OECD's non-US series are MONTHLY
# (US's own DGS10 is daily), so a ~24-point 2-year window never clears
# _sa_trend_row's SA_EMA_PERIOD+10 (~210 bar) minimum — reusing that
# machinery here would just return None for every non-US country,
# right back to looking unavailable. This is its own simple "latest
# level + change vs a year ago" computation instead, not a trend
# table.
FRED_10Y_YIELD_SERIES = {
    "United States": ("DGS10", "Daily — US Treasury 10Y Constant Maturity Rate"),
    "Germany": ("IRLTLT01DEM156N", "Monthly — OECD long-term interest rate (govt bond yield)"),
    "UK": ("IRLTLT01GBM156N", "Monthly — OECD long-term interest rate (govt bond yield)"),
    "Japan": ("IRLTLT01JPM156N", "Monthly — OECD long-term interest rate (govt bond yield)"),
    "India": ("INDIRLTLT01STM", "Monthly — OECD long-term interest rate (govt bond yield)"),
}


def _fred_fetch_series(series_id):
    """FRED's public CSV export — no API key needed. Returns ascending
    [(date_iso, value), ...], skipping FRED's own "." placeholder for a
    missing observation (holidays/gaps) rather than crashing on it.
    Uses urllib.request, NOT this file's usual requests.get — live-
    confirmed 2026-09-14 that fred.stlouisfed.org's own WAF/TLS
    fingerprinting blocks the requests/urllib3 stack outright (consistent
    15s read-timeout on every attempt, 0 retries succeeded) while
    urllib.request reaches it instantly — some CDN-fronted sites are
    fussier about client TLS fingerprints than others, seen once before
    in this file for a different host class of issue, not assumed to
    generalize beyond FRED specifically."""
    try:
        req = urllib.request.Request(f"https://fred.stlouisfed.org/graph/fredgraph.csv?id={series_id}",
                                      headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=15) as resp:
            text = resp.read().decode("utf-8")
        rows = []
        for row in csv.DictReader(io.StringIO(text)):
            date_str, val_str = row.get("observation_date"), row.get(series_id)
            if not date_str or val_str in (None, ".", ""):
                continue
            try:
                rows.append((date_str, float(val_str)))
            except ValueError:
                continue
        rows.sort(key=lambda r: r[0])
        return rows or None
    except Exception:
        return None


def _fred_yield_row(country, series_id, note):
    data = _fred_fetch_series(series_id)
    if not data:
        return None
    latest_date, latest_val = data[-1]
    latest_dt = datetime.strptime(latest_date, "%Y-%m-%d").date()
    cutoff = latest_dt - timedelta(days=365)
    year_ago = next((v for d, v in reversed(data) if datetime.strptime(d, "%Y-%m-%d").date() <= cutoff), None)
    return {
        "country": country,
        "series_id": series_id,
        "note": note,
        "latest_yield_pct": round(latest_val, 2),
        "as_of": latest_date,
        "chg_vs_1y_ago_bps": round((latest_val - year_ago) * 100, 1) if year_ago is not None else None,
    }


# ── dbSize (one-off diagnostic) ──────────────────────────────────────────
#
# Added 2026-09-18 ("our app has grown a lot in size" -> "we need to
# optimize") — read-only, no schedule, not registered as a page
# anywhere: exists purely to answer "where are the actual bytes"
# before optimizing the wrong thing. Queries Postgres directly
# (pg_column_size per meta key, pg_total_relation_size per table)
# rather than guessing from row counts, since JSONB storage/TOAST
# compression makes byte-size non-obvious from row counts alone.
def _run_db_size(symbols, name_map, sector_map):
    conn = get_conn()
    try:
        rows = []
        with conn.cursor() as cur:
            cur.execute("SELECT key, pg_column_size(data) FROM meta ORDER BY pg_column_size(data) DESC")
            for key, nbytes in cur.fetchall():
                rows.append({"item": f"meta:{key}", "bytes": nbytes, "mb": round(nbytes / 1024 / 1024, 2)})
            for table in ("stocks", "scenarios", "guidance", "meta", "bhav_chunks", "bhav_actions"):
                # to_regclass: NULL (not an error) for a table that doesn't exist yet
                cur.execute("SELECT pg_total_relation_size(to_regclass(%s))", (table,))
                nbytes = cur.fetchone()[0]
                if nbytes is None:
                    continue
                rows.append({"item": f"table:{table} (incl. index)", "bytes": nbytes, "mb": round(nbytes / 1024 / 1024, 2)})
            cur.execute("SELECT pg_database_size(current_database())")
            db_bytes = cur.fetchone()[0]
            rows.append({"item": "TOTAL DATABASE", "bytes": db_bytes, "mb": round(db_bytes / 1024 / 1024, 2)})
    finally:
        conn.close()
    rows.sort(key=lambda r: -r["bytes"])
    return {"label": "DB Size Diagnostic", "push_rows": rows, "scanned": len(rows), "skipped": 0}, None


# 2026-09-18 — dbSize's own live run found ~27MB (of 56.85MB total) in
# the `meta` table that pg_column_size (the CURRENT live value of every
# key) couldn't account for — classic Postgres MVCC bloat: `meta` gets
# an UPDATE-in-place write from every one of the 20+ screener crons
# every single day (each do_GET does a full read-modify-write of
# whatever key it owns), and dead row versions pile up between
# autovacuum passes. VACUUM FULL rewrites the table and returns that
# reclaimed space to the OS (plain VACUUM only marks it reusable
# in-place, doesn't shrink the reported size) — needs autocommit (a
# transaction block can't run VACUUM), and takes a brief exclusive lock
# on `meta`, acceptable for a table this size (expect well under a
# second). One-off, not scheduled — bloat re-accumulates daily from
# normal writes, worth re-running occasionally, not worth a cron.
def _run_db_vacuum(symbols, name_map, sector_map):
    conn = get_conn()
    try:
        conn.autocommit = True
        rows = []
        with conn.cursor() as cur:
            # bhav_chunks added 2026-10-02: the 2-year backfill rewrites each quarter's
            # rows more than once, so it ends up well above its live size
            for table in ("meta", "bhav_chunks"):
                cur.execute("SELECT pg_total_relation_size(to_regclass(%s))", (table,))
                before = cur.fetchone()[0]
                if before is None:
                    continue
                cur.execute(f"VACUUM FULL {table}")
                cur.execute("SELECT pg_total_relation_size(to_regclass(%s))", (table,))
                after = cur.fetchone()[0]
                rows.append({"item": f"{table} before -> after VACUUM FULL", "mb": f"{before / 1024 / 1024:.2f} -> {after / 1024 / 1024:.2f}"})
            cur.execute("SELECT pg_database_size(current_database())")
            db_after = cur.fetchone()[0]
    finally:
        conn.close()
    rows.append({"item": "TOTAL DATABASE after", "mb": round(db_after / 1024 / 1024, 2)})
    return {"label": "DB Vacuum", "push_rows": rows, "scanned": len(rows), "skipped": 0}, None


def _run_country_yields(symbols, name_map, sector_map):
    """Ignores symbols/name_map/sector_map (the NSE-750 universe) — its
    own small fixed country list, same pattern as strategicAlpha's own
    fixed-ticker screeners."""
    rows, skipped = [], []
    for country, (series_id, note) in FRED_10Y_YIELD_SERIES.items():
        row = _fred_yield_row(country, series_id, note)
        if row is None:
            skipped.append(country)
            continue
        rows.append(row)
    rows.sort(key=lambda r: -r["latest_yield_pct"])
    return {"label": "Country 10Y Government Bond Yields", "push_rows": rows, "scanned": len(rows), "skipped": len(skipped)}, None


# ── Market Ratios (folded into strategicAlpha, region="Ratios") ─────────────
#
# Added 2026-09-12 ("take the ratios details and move to new page, add
# Midcap/Nifty50, SmallCap/Nifty50, Gold/Nifty50") as its own page/
# screener, split out of strategicAlpha's own "Nifty 500 / Nifty 50
# ratio" row (the video's own stated rule: a rising ratio means the
# numerator is outperforming the denominator). Folded back in
# 2026-09-13 ("merge the strategic and ratios page under strategic") —
# see _run_strategic_alpha above, which now computes these directly
# and tags them region="Ratios" for the frontend's own toggle. Kept as
# their own named constant/helper here (not inlined into
# _run_strategic_alpha's body) since SA_RATIO_UNIVERSE is a distinct
# piece of config and _sa_ratio_hist is a genuinely separate
# transformation, not because anything still calls them standalone.
#
# Reuses _sa_trend_row UNCHANGED (not duplicated) by building a
# synthetic OHLC history for the ratio itself — Open/High/Low are all
# set equal to Close since a ratio-of-closes has no real intraday
# range, which makes the 50D/33W "OHLC4" EMAs degrade gracefully to
# plain Close-based EMAs (a reasonable approximation, not a claim of
# real OHLC data). This gives every ratio the exact same fields
# (200D-EMA Bull/Bear trend, % vs 50D/33W EMA, 1D/1W/1M/3M/6M/1Y
# returns) as every other Strategic Alpha asset, for free.
SA_RATIO_UNIVERSE = {
    "Nifty 500 / Nifty 50": ("Nifty 500", "Nifty 50"),
    "Nifty Midcap 150 / Nifty 50": ("Nifty Midcap 150", "Nifty 50"),
    "Nifty Smallcap 250 / Nifty 50": ("Nifty Smallcap 250", "Nifty 50"),
    "Gold / Nifty 50": ("Gold", "Nifty 50"),
    # 2026-09-13 ("under ratios add silver/gold") — the classic
    # precious-metals ratio (Silver/Gold, rising = silver outperforming
    # gold, a classic risk-on/industrial-demand read); reuses the raw
    # COMEX Gold/Silver rows already fetched above, no new ticker.
    "Silver / Gold": ("Silver", "Gold"),
    # 2026-09-13 ("under ratio add CNXSMALLCAP/CNX500") — CNX Smallcap
    # and CNX 500 are the pre-rebrand NSE names for today's Nifty
    # Smallcap 250 and Nifty 500 (both already fetched above for other
    # ratios, so this is a pure reuse, no new ticker).
    "Nifty Smallcap 250 / Nifty 500": ("Nifty Smallcap 250", "Nifty 500"),
    # 2026-09-13 — four more factor/segment ratios vs Nifty 500 (CNX
    # 500 in the pre-rebrand name), each reusing an asset already
    # fetched above (Factor tab or India tab) — no new tickers.
    "Nifty500 Momentum 50 / Nifty 500": ("Nifty500 Momentum 50", "Nifty 500"),
    "Nifty500 Value 50 / Nifty 500": ("Nifty500 Value 50", "Nifty 500"),
    "Nifty500 Quality 50 / Nifty 500": ("Nifty500 Quality 50", "Nifty 500"),
    "Nifty Microcap 250 / Nifty 500": ("Nifty Microcap 250", "Nifty 500"),
}


def _sa_ratio_hist(numerator_hist, denominator_hist):
    if numerator_hist is None or denominator_hist is None:
        return None
    common_idx = numerator_hist.index.intersection(denominator_hist.index)
    if len(common_idx) < SA_EMA_PERIOD + 10:
        return None
    ratio = (numerator_hist["Close"].reindex(common_idx) / denominator_hist["Close"].reindex(common_idx)).dropna()
    if len(ratio) < SA_EMA_PERIOD + 10:
        return None
    return pd.DataFrame({"Open": ratio, "High": ratio, "Low": ratio, "Close": ratio})


# ── reverseDcfScanNse750 ─────────────────────────────────────────────────────
#
# Added 2026-09-12 — "also in dcf scan lets do it for all
# NSETop750Companies... which should be obviously change to daily
# changes". The existing Reverse DCF Scan page (src/pages/
# ReverseDCFScan.tsx) only covers companies already in this app's own
# ledger (~56, whatever's been manually added) — this extends the same
# calculation across the full NSE 750 (Nifty Total Market) universe,
# refreshed daily like every other screener here.
#
# Why this can't run as ONE Vercel call like the others: every other
# screener in this file needs only price history (bulk yfinance, fast)
# or a handful of Screener.in fetches for a SUBSET of the universe.
# This needs full fundamentals — multi-year revenue, margin, tax rate,
# market cap, borrowings — for all ~750 stocks, and there's no bulk
# source for that; it's one Screener.in page fetch PER TICKER, same as
# every other per-stock fundamentals fetch in this account. At ~1.2s
# per fetch (matching this file's own established pacing), 750 stocks
# is 15+ minutes — 3x past Vercel's 300s function ceiling even before
# accounting for slow days. Confirmed with Harish before building
# ("batched crons, staggered through the day") rather than guessing:
#
#   - do_GET grew a `?offset=` param (alongside the existing `?limit=`)
#     so a single screener can be invoked on a SLICE of the NSE 750
#     universe, not just a prefix truncation.
#   - This runner reads whatever's currently stored for this screener
#     key BEFORE computing (via get_meta), replaces only the rows for
#     the tickers in ITS OWN batch, and returns the full MERGED set —
#     so the outer do_GET handler's normal set_meta write (unchanged)
#     persists the complete, stitched-together dataset every time,
#     not just the slice this one invocation touched.
#   - vercel.json gets ~10 daily cron entries (RDCF_BATCH_SIZE=80,
#     ceil(750/80)=10), offset=0,80,160,...,720, spaced through an
#     unused UTC window. Since ALL 10 fire every day (not once total,
#     rotating through different days), the WHOLE 750-stock universe
#     refreshes daily — each ticker's own row is only ever as stale as
#     "earlier today", never older, satisfying "obviously daily
#     changes" while staying inside Vercel's per-invocation limit.
#
# The solve math (_rdcf_ev_for_growth/_rdcf_solve) is a deliberate
# Python port of src/lib/reverseDcf.ts's solveReverseDcf — same
# formula, same [-50%, 200%] bisection bounds — so this scan and the
# single-stock page agree on what "implied growth" means for a given
# stock, even though the two are separate implementations (TS
# frontend vs Python backend, can't share code across that boundary).
# Only the FLAT-rate solve is ported here, not the staged-growth
# calculator — a 750-row screen has no business asking for 3 hand-
# tuned growth inputs per stock; flat is the right first-pass filter,
# same reasoning the ledger-based Scan page already documented for
# itself.

RDCF_WACC_PCT = 12.0
RDCF_TERMINAL_GROWTH_PCT = 5.0
RDCF_YEARS = 10
RDCF_BATCH_SIZE = 80

# Staged-decay verdict — added 2026-09-13 ("Reverse DCF Scan is not
# exactly as per logic we built later on Rev DCF Page"). Mirrors
# src/lib/reverseDcf.ts's computeStagedDcf/ReverseDCFScan.tsx's own
# fixed universal decay rule EXACTLY (same ratios, same terminal
# floor) — ported, not re-derived, so the two implementations agree.
# See ReverseDCFScan.tsx's own module comment for why a fixed decay
# rule (not the single-stock page's hand-tuned 3 stages) is the only
# option at scan scale.
RDCF_STAGE2_DECAY = 0.7
RDCF_STAGE3_DECAY = 0.4


def _rdcf_ev_for_growth(revenue0, margin, tax, wacc, years, tg, g):
    prev_rev = revenue0
    pv = 0.0
    final_fcff = 0.0
    for t in range(1, years + 1):
        rev = prev_rev * (1 + g)
        fcff = rev * margin * (1 - tax)  # netCapex/deltaWC both 0, same default as the frontend's own flat solve
        pv += fcff / (1 + wacc) ** t
        prev_rev = rev
        final_fcff = fcff
    if wacc <= tg:
        return float("inf")
    tv = final_fcff * (1 + tg) / (wacc - tg)
    return pv + tv / (1 + wacc) ** years


def _rdcf_solve(revenue0, margin_pct, tax_pct, target_ev):
    margin = margin_pct / 100
    tax = tax_pct / 100
    wacc = RDCF_WACC_PCT / 100
    tg = RDCF_TERMINAL_GROWTH_PCT / 100
    if wacc <= tg or revenue0 <= 0 or target_ev <= 0:
        return None
    lo, hi = -50.0, 200.0
    ev_lo = _rdcf_ev_for_growth(revenue0, margin, tax, wacc, RDCF_YEARS, tg, lo / 100)
    ev_hi = _rdcf_ev_for_growth(revenue0, margin, tax, wacc, RDCF_YEARS, tg, hi / 100)
    if not (ev_lo <= target_ev <= ev_hi):
        return None
    for _ in range(60):
        mid = (lo + hi) / 2
        ev_mid = _rdcf_ev_for_growth(revenue0, margin, tax, wacc, RDCF_YEARS, tg, mid / 100)
        if ev_mid < target_ev:
            lo = mid
        else:
            hi = mid
    return round((lo + hi) / 2, 2)


def _rdcf_staged_ev(revenue0, margin, tax, wacc, tg, stage1, stage2, stage3):
    """Same forward calculation as computeStagedDcf in reverseDcf.ts —
    fixed 10 years (3+3+4), a different growth rate per stage, no
    netCapex/deltaWC (both 0, same default as the flat solve above).
    Ported, not re-derived, to keep the two implementations agreeing."""
    prev_rev = revenue0
    pv = 0.0
    final_fcff = 0.0
    for t in range(1, RDCF_YEARS + 1):
        g = stage1 if t <= 3 else (stage2 if t <= 6 else stage3)
        rev = prev_rev * (1 + g)
        fcff = rev * margin * (1 - tax)
        pv += fcff / (1 + wacc) ** t
        prev_rev = rev
        final_fcff = fcff
    if wacc <= tg:
        return float("inf")
    tv = final_fcff * (1 + tg) / (wacc - tg)
    return pv + tv / (1 + wacc) ** RDCF_YEARS


def _rdcf_trailing_contiguous_start(period_labels):
    """2026-09-15 ("data wrong on turtle wealth" — DIACABS/Diamond Power
    Infrastructure showing Profit ATH with +143.5% alpha) — live-
    checked: its P&L table's own year columns jump straight from
    "Mar 2017" to "Mar 2024" (Diamond Power went through NCLT
    insolvency resolution in between — delisted/not reporting for 7
    years, a fundamentally different capital structure after
    emerging). revenue_hist/net_profit_hist previously flattened every
    column into one ascending list with no idea years weren't
    consecutive, so _tw_is_ath compared today's post-resolution TTM
    profit against a pre-insolvency peak as if it were one continuous
    business — mathematically "an all-time high" (193 > the old 126 Cr
    peak), substantively a name change stitched onto a bankruptcy.

    period_labels: the P&L table's own <thead> column labels, aligned
    1:1 with each row's value list (e.g. ["Mar 2009", ..., "Mar 2017",
    "Mar 2024", ..., "Mar 2026", "TTM"]). Returns the index where the
    most recent unbroken run of consecutive fiscal years begins — every
    ATH-style multi-year comparison this file does should only ever
    look at years[start:], never across a reporting gap. TTM always
    attaches to whatever run it follows (it's the same trailing period
    as the latest fiscal year, not a year of its own) and never itself
    breaks a run; an unparseable label is treated the same way."""
    years = []
    for lbl in period_labels:
        if lbl == "TTM":
            years.append(None)
            continue
        m = re.search(r"(\d{4})", lbl or "")
        years.append(int(m.group(1)) if m else None)
    n = len(years)
    if n == 0:
        return 0
    start = n - 1
    last_real_year = None
    for i in range(n - 1, -1, -1):
        y = years[i]
        if y is None:
            start = i
            continue
        if last_real_year is None or last_real_year - y == 1:
            last_real_year = y
            start = i
        else:
            break
    return start


def _rdcf_parse_quarterly(soup):
    """Last 6 quarters of Sales Growth% (YoY), Operating Profit Growth%
    (YoY — 2026-09-20, "instead of OPM details, replace with Operating
    profit growth and trend"; was raw OPM% before), and EPS Growth%
    (YoY) — added 2026-09-19 ("under fundamental main requirement is
    to have last 6 qtrs sales growth, opm%, epsGrowth"). Reads the SAME
    page _rdcf_fetch_fundamentals already fetched for the annual P&L
    (no extra Screener.in request) — same Quarterly Results table/
    row-matching technique _mp_fetch_fundamentals (momentumPersonal)
    already uses elsewhere in this file for a single quarter's YoY
    growth, extended to keep the last 6 points instead of just the
    latest. "Year ago" for YoY is 4 columns back (quarterly cadence),
    same convention as _mp_fetch_fundamentals's own
    _mp_find_year_ago_index — just index math here since consecutive
    quarterly columns don't have the label-parsing edge cases annual
    columns can (a demerger year gap, etc.).
    Returns {"labels", "sales_growth", "op_growth", "eps_growth"} —
    each list ascending chronological (oldest of the 6 first), shorter
    than 6 (or individual entries None) wherever there isn't enough
    history yet (e.g. a recent IPO with under ~10 reported quarters).
    None entirely if the page has no Quarterly Results section/table
    at all."""
    qr = next((s for s in soup.find_all("section")
               if s.find("h2") and ("Quarterly" in s.find("h2").text or "Half" in s.find("h2").text)), None)
    if not qr:
        return None
    table = qr.find("table")
    if not table:
        return None
    q_labels_all = [th.get_text(strip=True) for th in table.find("thead").find_all("th")][1:]
    rows = {}
    for tr in table.find("tbody").find_all("tr"):
        cells = tr.find_all("td")
        if len(cells) < 2:
            continue
        rows[cells[0].get_text(strip=True).rstrip("+").strip()] = [_mp_parse_number(td.get_text(strip=True)) for td in cells[1:]]
    sales_row = next((v for k, v in rows.items() if any(x in k.lower() for x in ["sales", "revenue"])), None)
    op_row = next((v for k, v in rows.items() if "operating profit" in k.lower()), None)
    eps_row = next((v for k, v in rows.items() if "eps" in k.lower()), None)
    # 2026-10-25 ("latest qtr results ... Net Profit > 25%") — Net Profit YoY for the Blockbuster Results page
    np_row = next((v for k, v in rows.items() if k.lower().startswith("net profit")), None)
    if not sales_row:
        return None

    def _yoy_with_turned(curr, prev):
        """Same 'T' (turned-profitable, no honest % against a negative
        base) convention _mp_fetch_fundamentals/momentumPersonal
        already uses for EPS — applies just as well to Operating
        Profit, which can also flip negative-to-positive a quarter."""
        if curr is None or prev is None:
            return None
        if prev < 0 and curr > 0:
            return "T"
        if prev > 0 and curr > 0:
            return _mp_yoy(curr, prev)
        return None

    n = len(q_labels_all)
    labels, sales_growth, op_growth, eps_growth, np_growth, op_abs, opm_abs = [], [], [], [], [], [], []
    for ci in range(max(0, n - 6), n):
        labels.append(q_labels_all[ci])
        pi = ci - 4
        s_curr = sales_row[ci] if ci < len(sales_row) else None
        s_prev = sales_row[pi] if 0 <= pi < len(sales_row) else None
        sales_growth.append(_mp_yoy(s_curr, s_prev))
        o_curr = op_row[ci] if op_row and ci < len(op_row) else None
        o_prev = op_row[pi] if op_row and 0 <= pi < len(op_row) else None
        op_growth.append(_yoy_with_turned(o_curr, o_prev))
        # 2026-10-30 ("QOQ & YOY Margins Delta" on Blockbuster Results) — the quarter's operating margin, Operating Profit / Sales in %, to one decimal
        # (Screener's own OPM % row is a whole number, too coarse for a delta); None when either figure is missing or Sales is not positive
        opm_abs.append(round(o_curr / s_curr * 100, 1) if o_curr is not None and s_curr is not None and s_curr > 0 else None)
        op_abs.append(o_curr)  # 2026-10-28 — the quarter's Operating Profit itself (Rs Cr), for Blockbuster Results' Mcap / (OpProfit x 4)
        e_curr = eps_row[ci] if eps_row and ci < len(eps_row) else None
        e_prev = eps_row[pi] if eps_row and 0 <= pi < len(eps_row) else None
        eps_growth.append(_yoy_with_turned(e_curr, e_prev))
        n_curr = np_row[ci] if np_row and ci < len(np_row) else None
        n_prev = np_row[pi] if np_row and 0 <= pi < len(np_row) else None
        np_growth.append(_yoy_with_turned(n_curr, n_prev))
    return {"labels": labels, "sales_growth": sales_growth, "op_growth": op_growth, "eps_growth": eps_growth, "np_growth": np_growth, "op": op_abs, "opm": opm_abs}


def _rdcf_fetch_fundamentals(ticker):
    """Annual (not quarterly — see _mp_fetch_fundamentals above for
    momentumPersonal's own quarterly fetch, a different need) P&L +
    Balance Sheet + top-ratios market cap/price for one ticker. Same
    robust label-matching _screener_fetch.py's own parse_top_ratios
    uses (li text contains "Market Cap" etc, not positional index) —
    ported here rather than imported, per this account's "duplicate,
    don't cross-import" convention (momentum_screeners.py is a
    separate Vercel function from fetch_company.py, no shared-module
    imports between them by design)."""
    headers = {"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
               "Referer": "https://www.screener.in/"}
    for url in [f"https://www.screener.in/company/{ticker}/consolidated/",
                f"https://www.screener.in/company/{ticker}/"]:
        try:
            r = requests.get(url, headers=headers, timeout=15)
        except Exception:
            continue
        if r.status_code != 200:
            continue
        soup = BeautifulSoup(r.text, "html.parser")

        current_price = marketcap = None
        ul = soup.find("ul", id="top-ratios")
        if ul:
            for li in ul.find_all("li"):
                label = li.get_text(" ", strip=True)
                nums = [_mp_parse_number(s.get_text(strip=True)) for s in li.find_all("span", class_="number")]
                nums = [n for n in nums if n is not None]
                if "Current Price" in label and nums:
                    current_price = nums[0]
                elif "Market Cap" in label and nums:
                    marketcap = nums[0]

        pl = next((s for s in soup.find_all("section")
                   if s.find("h2") and "Profit" in s.find("h2").get_text(strip=True)), None)
        if not pl:
            continue
        table = pl.find("table")
        if not table:
            continue
        # 2026-09-15 — see _rdcf_trailing_contiguous_start's own comment
        # for why: the year header row itself is the only way to know
        # whether the P&L table's columns are actually consecutive
        # fiscal years, or span a delisting/insolvency-resolution gap.
        pl_cutoff = 0
        thead = table.find("thead")
        if thead:
            period_labels = [th.get_text(strip=True) for th in thead.find_all("th")][1:]
            if period_labels:
                pl_cutoff = _rdcf_trailing_contiguous_start(period_labels)
        pl_rows = {}
        for tr in table.find("tbody").find_all("tr"):
            cells = tr.find_all("td")
            if len(cells) < 2:
                continue
            label = cells[0].get_text(strip=True).rstrip("+").strip()
            pl_rows[label] = [_mp_parse_number(td.get_text(strip=True)) for td in cells[1:]][pl_cutoff:]
        # 2026-09-14 ("why ... turtle-wealth shows only 676 tickers") —
        # live-checked HDFCBANK/BAJFINANCE: banks/NBFCs/HFCs label their
        # P&L top line "Revenue", never "Sales" (no "OPM %" row either —
        # "Financing Margin %" instead), so this previously returned
        # None for ~50-60 financial-sector names in the NSE 750
        # universe, silently dropping them from the shared fundamentals
        # cache and everything downstream of it. Now matches "revenue"
        # as a fallback (same any-of-["sales","revenue"] pattern
        # _mp_fetch_fundamentals's own quarterly parse already uses a
        # few hundred lines up) and tags which one matched via
        # is_financial_style_revenue, so callers can decide for
        # themselves whether a bank-style "Revenue" figure fits their
        # own use — see turtleWealth (uses it) vs reverseDcfScanNse750
        # (still excludes it, below) for why this is a per-consumer
        # choice, not a blanket fix.
        sales_key = next((k for k in pl_rows if "sales" in k.lower()), None)
        is_financial_style_revenue = sales_key is None
        if sales_key is None:
            sales_key = next((k for k in pl_rows if "revenue" in k.lower()), None)
        sales_row = pl_rows.get(sales_key) if sales_key else None
        if not sales_row or len(sales_row) < 4 or all(v is None for v in sales_row):
            continue  # template present but Screener.in has no real annual numbers for this ticker yet
        opm_row = next((v for k, v in pl_rows.items() if "opm" in k.lower()), None)
        tax_row = next((v for k, v in pl_rows.items() if k.lower().strip() == "tax %"), None)
        # 2026-09-13 ("turtleWealth ... ALL TIME PRICE, SALES, PROFIT") —
        # same "net profit" substring match _screener_fetch.py's own
        # find_row(pl_rows, "net profit") uses, ported here (not
        # cross-imported — see this function's own docstring).
        net_profit_row = next((v for k, v in pl_rows.items() if "net profit" in k.lower()), None)

        # 2026-09-20 ("PMS fund managers look more into ROE ROCE") — same
        # Balance Sheet table already read for borrowings, extended to also
        # capture Equity Capital + Reserves (full annual rows, not just
        # latest) so ROE can be computed the same way _screener_fetch.py's
        # fetch_one() already does for the Guide page's single-stock check
        # (Net Profit / (Equity Capital + Reserves) — Screener doesn't
        # reliably publish a multi-year ROE row for non-financials). Ported
        # here rather than imported, per this function's own "duplicate,
        # don't cross-import" convention.
        borrowings = None
        equity_capital_row = reserves_row = None
        # 2026-09-23 ("add a new column for fixed asset change... and
        # CWIP change") — same Balance Sheet table already open above,
        # extended to also capture these two full annual rows. "Fixed
        # Assets" is Screener's own expandable-total row label (Net
        # Block + CWIP + Capital WIP sub-items collapse into it); CWIP
        # is its own separate line directly below.
        fixed_assets_row = cwip_row = None
        bs = next((s for s in soup.find_all("section")
                   if s.find("h2") and s.find("h2").get_text(strip=True) == "Balance Sheet"), None)
        if bs:
            bs_table = bs.find("table")
            if bs_table:
                for tr in bs_table.find("tbody").find_all("tr"):
                    cells = tr.find_all("td")
                    if len(cells) < 2:
                        continue
                    label = cells[0].get_text(strip=True).rstrip("+").strip()
                    low = label.lower()
                    vals = [_mp_parse_number(td.get_text(strip=True)) for td in cells[1:]]
                    if "borrowings" in low:
                        borrowings = next((v for v in reversed(vals) if v is not None), None)
                    elif low == "equity capital":
                        equity_capital_row = vals
                    elif "reserves" in low:
                        reserves_row = vals
                    elif low == "fixed assets":
                        fixed_assets_row = vals
                    elif "cwip" in low:
                        cwip_row = vals

        # 2026-09-19 ("add a column under all fundamentals for working
        # capital") — same "Ratios" section/row Detail's own
        # api/_screener_fetch.py's parse_ratios_section() already
        # reads for the Guide page (ported, not cross-imported, per
        # this function's own docstring) — Working Capital Days is a
        # DIRECT Screener.in row (annual, in days), not derived from
        # Debtor/Inventory/Payable Days here. Confirmed live: financial
        # companies (banks/NBFCs) have no such row at all (their
        # Ratios section only carries ROE%, no working-capital cycle
        # to speak of) — expected None, not a bug, same as opm_pct.
        # 2026-09-20 — same loop now also captures the "ROCE %" row (full
        # annual series, Screener's own published figure) alongside
        # Working Capital Days — no longer breaks on the first match since
        # both rows are wanted.
        working_capital_days = None
        roce_row = None
        ratios_section = next((s for s in soup.find_all("section")
                                if s.find("h2") and "Ratio" in s.find("h2").get_text(strip=True)), None)
        if ratios_section:
            ratios_table = ratios_section.find("table")
            if ratios_table:
                for tr in ratios_table.find("tbody").find_all("tr"):
                    cells = tr.find_all("td")
                    if len(cells) < 2:
                        continue
                    label = cells[0].get_text(strip=True).rstrip("+").strip()
                    low = label.lower()
                    vals = [_mp_parse_number(td.get_text(strip=True)) for td in cells[1:]]
                    if "working capital days" in low:
                        working_capital_days = next((v for v in reversed(vals) if v is not None), None)
                    elif low.startswith("roce"):
                        roce_row = vals

        revenue_hist = [v for v in sales_row if v is not None]
        if not revenue_hist:
            continue
        opm_latest = next((v for v in reversed(opm_row) if v is not None), None) if opm_row else None
        tax_latest = next((v for v in reversed(tax_row) if v is not None), None) if tax_row else None
        net_profit_hist = [v for v in net_profit_row if v is not None] if net_profit_row else []

        # 2026-09-20 ("pull the 1yr, 3yr, 5yr trends") — point-in-time
        # change in percentage points, not CAGR (ROE/ROCE are already a
        # ratio, so "growth %" of a ratio is a meaningless second-order
        # thing; a PMS manager reads "ROCE went from 12% to 18%" as +6pp).
        # Indexed from the END of each row (most-recent FY last, standard
        # Screener.in column order) so a leading gap (early-listing/
        # insolvency-resolution years with no data) doesn't shift which
        # "years back" position -2/-4/-6 lands on.
        def _pt_chg(row, years_back):
            idx = -(years_back + 1)
            if not row or len(row) < years_back + 1:
                return None
            latest, past = row[-1], row[idx]
            return round(latest - past, 1) if latest is not None and past is not None else None

        # 2026-09-23 ("add a new column for fixed asset change... and
        # CWIP change") — Fixed Assets/CWIP are ₹ balance-sheet figures,
        # not ratios, so unlike ROCE/ROE's point-change above this is a
        # real % growth (same indexing convention as _pt_chg — most-
        # recent FY last, "years back" counted from the end so an early
        # data gap doesn't shift the anchor).
        def _pct_chg(row, years_back):
            idx = -(years_back + 1)
            if not row or len(row) < years_back + 1:
                return None
            latest, past = row[-1], row[idx]
            if latest is None or past is None or past == 0:
                return None
            return round((latest - past) / abs(past) * 100, 1)

        fixed_assets_cr = next((v for v in reversed(fixed_assets_row) if v is not None), None) if fixed_assets_row else None
        fixed_assets_1y_chg = _pct_chg(fixed_assets_row, 1)
        fixed_assets_2y_chg = _pct_chg(fixed_assets_row, 2)
        fixed_assets_3y_chg = _pct_chg(fixed_assets_row, 3)

        cwip_cr = next((v for v in reversed(cwip_row) if v is not None), None) if cwip_row else None
        cwip_1y_chg = _pct_chg(cwip_row, 1)
        cwip_2y_chg = _pct_chg(cwip_row, 2)
        cwip_3y_chg = _pct_chg(cwip_row, 3)

        roce_pct = next((v for v in reversed(roce_row) if v is not None), None) if roce_row else None
        roce_1y_chg = _pt_chg(roce_row, 1)
        roce_3y_chg = _pt_chg(roce_row, 3)
        roce_5y_chg = _pt_chg(roce_row, 5)

        roe_pct = roe_1y_chg = roe_3y_chg = roe_5y_chg = None
        if equity_capital_row and reserves_row and net_profit_row and len(equity_capital_row) == len(reserves_row):
            n = min(len(net_profit_row), len(equity_capital_row))
            roe_row = []
            for i in range(-n, 0):
                npv, e, r = net_profit_row[i], equity_capital_row[i], reserves_row[i]
                roe_row.append(round(npv / (e + r) * 100, 1) if (npv is not None and e is not None and r is not None and (e + r) != 0) else None)
            if roe_row:
                roe_pct = next((v for v in reversed(roe_row) if v is not None), None)
                roe_1y_chg = _pt_chg(roe_row, 1)
                roe_3y_chg = _pt_chg(roe_row, 3)
                roe_5y_chg = _pt_chg(roe_row, 5)

        quarterly = _rdcf_parse_quarterly(soup)
        return {
            "current_price": current_price,
            "marketcap": marketcap,
            "revenue_hist": revenue_hist,  # ascending chronological, oldest -> newest (same convention as bundle.stocks.revenue)
            "net_profit_hist": net_profit_hist,  # same convention — added for turtleWealth's ATH-profit check
            "opm_pct": opm_latest,
            "tax_pct": tax_latest,
            "borrowings": borrowings,
            "working_capital_days": working_capital_days,  # latest annual value, in days — None for financial companies (no working-capital cycle)
            "is_financial_style_revenue": is_financial_style_revenue,
            "roce_pct": roce_pct,  # Screener's own published ROCE %, latest FY
            "roce_1y_chg": roce_1y_chg,  # percentage-point change, not CAGR — see _pt_chg's own comment
            "roce_3y_chg": roce_3y_chg,
            "roce_5y_chg": roce_5y_chg,
            "roe_pct": roe_pct,  # computed: Net Profit / (Equity Capital + Reserves) — Screener has no reliable multi-year ROE row for non-financials
            "roe_1y_chg": roe_1y_chg,
            "roe_3y_chg": roe_3y_chg,
            "roe_5y_chg": roe_5y_chg,
            "fixed_assets_cr": fixed_assets_cr,  # ₹ Cr, latest FY, Screener's own "Fixed Assets" Balance Sheet total row
            "fixed_assets_1y_chg": fixed_assets_1y_chg,  # % growth (not pp — this is a ₹ figure, not a ratio), None if <2 years of history
            "fixed_assets_2y_chg": fixed_assets_2y_chg,
            "fixed_assets_3y_chg": fixed_assets_3y_chg,
            "cwip_cr": cwip_cr,  # ₹ Cr, latest FY, Screener's own CWIP (Capital Work in Progress) row
            "cwip_1y_chg": cwip_1y_chg,
            "cwip_2y_chg": cwip_2y_chg,
            "cwip_3y_chg": cwip_3y_chg,
            # Last 6 quarters — see _rdcf_parse_quarterly's own comment.
            # Ascending chronological (oldest of the 6 first); empty
            # lists if the page had no parseable Quarterly section.
            "q_labels": quarterly["labels"] if quarterly else [],
            "q_sales_growth": quarterly["sales_growth"] if quarterly else [],
            "q_op_growth": quarterly["op_growth"] if quarterly else [],
            "q_eps_growth": quarterly["eps_growth"] if quarterly else [],
            "q_np_growth": quarterly["np_growth"] if quarterly else [],  # Net Profit YoY, same 'T' convention — 2026-10-25
            "q_opm": quarterly["opm"] if quarterly else [],  # operating margin % per quarter (same 6 quarters as q_labels) — 2026-10-30, for Blockbuster Results' QoQ / YoY margin delta
            "q_op": quarterly["op"] if quarterly else [],  # Operating Profit per quarter in Rs Cr (same 6 quarters as q_labels; None where Screener has no figure) — 2026-10-28
        }
    return None


def _rdcf_avg_3y_growth(revenue_hist):
    yoy = [_mp_yoy(revenue_hist[i], revenue_hist[i - 1]) for i in range(1, len(revenue_hist))]
    yoy_valid = [v for v in yoy if v is not None]
    if not yoy_valid:
        return None
    last3 = yoy_valid[-3:]
    return round(sum(last3) / len(last3), 2)


# ── nse750Fundamentals (shared cache) ────────────────────────────────────
#
# Added 2026-09-14 ("start with higher time savings", after an audit —
# "list all pages its common details... so common details can be
# built from centralised page" — found reverseDcfScanNse750 and
# turtleWealth BOTH independently ran a full 750-stock, 10-batch,
# ~28-minute Screener.in fetch every single day via the exact same
# _rdcf_fetch_fundamentals(), on separate crons, for ~90% identical
# data. Measured against the alternative (a shared daily NSE 750
# PRICE cache, 13 consumers but each only ~80s) — this one wins on
# raw time saved: ~56 min/day of duplicated Screener.in scraping down
# to ~28 min/day, a live-measured saving roughly double the price
# cache's ~16 min/day, despite touching fewer screeners.
#
# Same batched-cron design both consumers already used individually
# (10 crons of 80 stocks, merge-on-read) — now runs ONCE, earlier in
# the day (09:00-09:54 UTC, vercel.json), so both consumers' own
# existing 11:00/12:00 blocks find a populated cache to read instead
# of fetching. Their own 10-batch cron STRUCTURE is left unchanged in
# this same change (each batch now does a fast in-memory dict lookup
# instead of ~80 rate-limited fetches, so those batches will finish in
# well under a second each) — collapsing them down to fewer/larger
# batches is a natural, low-risk follow-up once this is proven stable
# for a few days, not rushed into the same change as the cache itself.
def _run_nse750_fundamentals_cache(symbols, name_map, sector_map):
    new_rows = []
    for sym in symbols:
        fund = _rdcf_fetch_fundamentals(sym)
        time.sleep(1.0)  # same Screener.in pacing every other per-ticker fetch in this file already uses
        if fund is None:
            continue
        new_rows.append({"symbol": sym, "as_of": date.today().isoformat(), **fund})

    conn = get_conn()
    try:
        all_screeners = get_meta(conn, "momentum_screeners", {})
    finally:
        conn.close()
    existing_rows = all_screeners.get("nse750Fundamentals", {}).get("rows", [])
    by_symbol = {r["symbol"]: r for r in existing_rows}
    for r in new_rows:
        by_symbol[r["symbol"]] = r
    merged = list(by_symbol.values())

    return {"label": "NSE 750 Fundamentals Cache", "push_rows": merged, "scanned": len(new_rows), "skipped": len(symbols) - len(new_rows)}, None


# ── nse750Technicals (dense per-stock technicals, whole universe) ────────
#
# 2026-09-26 ("replicate similar pf page structure onto all technical
# page") — the PortfolioAllocation skill's own fetch_weekly_technicals
# ported here (not imported — momentum_screeners.py is a separate
# Vercel function from that skill's script, no shared-module imports
# between them by this account's own convention), extended to the
# WHOLE NSE750 universe rather than just current holdings. Unlike
# MA Breakout/the ATH/52W-High screeners (detector-style — only a
# stock with a signal event THIS week gets a row), this computes a
# value for every stock, every run — dense, matching what the
# Portfolio Allocation page itself shows per holding.
#
# One real difference from the ported original: that version resolves
# a .NS/.BO suffix ambiguity by sanity-checking against Kite's own
# current_price for that specific lot (a holding CAN genuinely be a
# BSE-only lot). NSE750 stocks have no such lot to check against, and
# the universe itself (_ms_get_universe_symbols, NSE's own Total
# Market list) is NSE-defined — so this always fetches .NS directly,
# no fallback/sanity-check needed.
NSE750T_EMA33W_PERIOD = 33
NSE750T_EMA200D_PERIOD = 200


def _nse750t_fetch_weekly_bars(yahoo_ticker):
    """(ohlc4_list, closes_list, highs_list) for ~5y of weekly bars —
    same shape as PortfolioAllocation's own _fetch_weekly_bars."""
    try:
        r = requests.get(f"https://query1.finance.yahoo.com/v8/finance/chart/{yahoo_ticker}",
                          params={"range": "5y", "interval": "1wk"}, headers={"User-Agent": "Mozilla/5.0"}, timeout=15)
        result = r.json()["chart"]["result"]
        if not result:
            return None
        quote = result[0]["indicators"]["quote"][0]
        o, h, l, c = quote["open"], quote["high"], quote["low"], quote["close"]
        pairs = [(oi, hi, li, ci) for oi, hi, li, ci in zip(o, h, l, c) if None not in (oi, hi, li, ci)]
        if not pairs:
            return None
        ohlc4 = [(oi + hi + li + ci) / 4 for oi, hi, li, ci in pairs]
        closes = [ci for _, _, _, ci in pairs]
        highs = [hi for _, hi, _, _ in pairs]
        return ohlc4, closes, highs
    except Exception:
        return None


def _nse750t_fetch_daily_bars(yahoo_ticker):
    """ohlc4_list for ~2y of daily bars — comfortably covers the
    200-bar EMA warmup even after weekends/holidays thin the range."""
    try:
        r = requests.get(f"https://query1.finance.yahoo.com/v8/finance/chart/{yahoo_ticker}",
                          params={"range": "2y", "interval": "1d"}, headers={"User-Agent": "Mozilla/5.0"}, timeout=15)
        result = r.json()["chart"]["result"]
        if not result:
            return None
        quote = result[0]["indicators"]["quote"][0]
        o, h, l, c = quote["open"], quote["high"], quote["low"], quote["close"]
        pairs = [(oi, hi, li, ci) for oi, hi, li, ci in zip(o, h, l, c) if None not in (oi, hi, li, ci)]
        if not pairs:
            return None
        return [(oi + hi + li + ci) / 4 for oi, hi, li, ci in pairs]
    except Exception:
        return None


def _nse750t_ema_pct_distance(ohlc4, period, current_price):
    if not ohlc4 or len(ohlc4) < period or not current_price:
        return None
    alpha = 2 / (period + 1)
    ema = ohlc4[0]
    for x in ohlc4[1:]:
        ema = alpha * x + (1 - alpha) * ema
    return round((current_price / ema - 1) * 100, 2) if ema else None


def _fetch_nse750_technicals_one(symbol):
    weekly = _nse750t_fetch_weekly_bars(f"{symbol}.NS")
    if weekly is None:
        return None
    ohlc4_w, closes, highs = weekly
    if not closes:
        return None
    current_price = closes[-1]

    out = {"price": current_price, "pct_1w": None, "pct_1m": None, "pct_3m": None, "pct_6m": None,
           "pct_33w_ema": None, "pct_200d_ema": None, "pct_from_ath": None, "pct_from_52w_high": None,
           "ath_price": None, "high_52w_price": None}

    for key, bars_back in (("pct_1w", 1), ("pct_1m", 4), ("pct_3m", 13), ("pct_6m", 26)):
        if len(closes) > bars_back and closes[-1 - bars_back]:
            out[key] = round((current_price / closes[-1 - bars_back] - 1) * 100, 2)

    out["pct_33w_ema"] = _nse750t_ema_pct_distance(ohlc4_w, NSE750T_EMA33W_PERIOD, current_price)

    # 2026-09-28 ("welcorp ATH value is less than current day") — this
    # screener's OWN current_price is only as fresh as its own weekly
    # refresh (see this file's module comment — batched, not daily),
    # but the page shows it next to nseScreener's PRICE column, which
    # refreshes daily. When a stock moves between those two snapshots,
    # the pre-baked pct_from_ath here goes stale against the displayed
    # price and can look self-contradictory (a big same-day drop next
    # to a barely-off-the-high %). Now also pushing the raw peak
    # PRICES, not just this snapshot's own %, so the frontend can
    # recompute the % against nseScreener's fresher price instead of
    # trusting this weekly one.
    if highs:
        ath = max(highs)
        if ath:
            out["pct_from_ath"] = round((current_price / ath - 1) * 100, 2)
            out["ath_price"] = ath
        high_52w = max(highs[-52:] if len(highs) >= 52 else highs)
        if high_52w:
            out["pct_from_52w_high"] = round((current_price / high_52w - 1) * 100, 2)
            out["high_52w_price"] = high_52w

    daily_ohlc4 = _nse750t_fetch_daily_bars(f"{symbol}.NS")
    out["pct_200d_ema"] = _nse750t_ema_pct_distance(daily_ohlc4, NSE750T_EMA200D_PERIOD, current_price)

    return out


def _run_nse750_tech_daily(symbols, name_map, sector_map):
    """DAILY refresh of nse750Technicals from the Yahoo price cache (the
    nse750PriceCache job, ~3:35 pm IST) — the page's fallback when the NSE store
    isn't available (2026-10-08, "if NSE fails then data should at least be loaded
    from NSE750 stocks from yfinance"). The weekly per-symbol Yahoo job below is
    the only other writer of these rows and runs Sundays, so on its own the
    fallback was up to six days old. Same definitions as that job (bar-count
    1W/1M/3M/6M on weekly closes, 33W EMA on weekly OHLC4, 200D EMA on daily OHLC4,
    52W high off weekly highs); ATH = the highest high in the 5y cache, never lower
    than the weekly job's own ATH. Reads the cache only — no network, ~10s."""
    cache = _price_cache_raw_data_yahoo()
    conn = get_conn()
    try:
        all_screeners = get_meta(conn, "momentum_screeners", {})
    finally:
        conn.close()
    existing = {r["symbol"]: r for r in all_screeners.get("nse750Technicals", {}).get("rows", [])}
    today = date.today().isoformat()
    updated = 0
    for sym in symbols:
        rows = cache.get(sym)
        if not rows or len(rows) < 60:
            continue
        df = pd.DataFrame(rows, columns=["date", "o", "h", "l", "c", "v"])
        df = df.dropna(subset=["o", "h", "l", "c"])
        if len(df) < 60:
            continue
        df["date"] = pd.to_datetime(df["date"])
        df = df.sort_values("date")
        price = float(df["c"].iloc[-1])
        ohlc4_d = ((df["o"] + df["h"] + df["l"] + df["c"]) / 4).tolist()
        wk = df.groupby(df["date"].dt.to_period("W-FRI")).agg(o=("o", "first"), h=("h", "max"), l=("l", "min"), c=("c", "last"))
        closes, highs = wk["c"].tolist(), wk["h"].tolist()
        ohlc4_w = ((wk["o"] + wk["h"] + wk["l"] + wk["c"]) / 4).tolist()
        out = dict(existing.get(sym) or {})
        out.update({"symbol": sym, "as_of": today, "price": round(price, 2)})
        for key, back in (("pct_1w", 1), ("pct_1m", 4), ("pct_3m", 13), ("pct_6m", 26)):
            out[key] = round((price / closes[-1 - back] - 1) * 100, 2) if len(closes) > back and closes[-1 - back] else None
        out["pct_33w_ema"] = _nse750t_ema_pct_distance(ohlc4_w, NSE750T_EMA33W_PERIOD, price)
        out["pct_200d_ema"] = _nse750t_ema_pct_distance(ohlc4_d, NSE750T_EMA200D_PERIOD, price)
        h52 = max(highs[-52:])
        ath = max(max(highs), out.get("ath_price") or 0)  # the weekly job reaches further back than this cache
        out["ath_price"], out["high_52w_price"] = ath, h52
        out["pct_from_ath"] = round((price / ath - 1) * 100, 2) if ath else None
        out["pct_from_52w_high"] = round((price / h52 - 1) * 100, 2) if h52 else None
        existing[sym] = out
        updated += 1
    if updated:
        # written straight into nse750Technicals (the page's key) — the dispatcher only
        # files this runner's own small summary under "nse750TechDaily"
        conn = get_conn()
        try:
            blob = get_meta(conn, "momentum_screeners", {})
            blob["nse750Technicals"] = {"label": "NSE 750 Technicals Cache", "as_of": today, "rows": list(existing.values())}
            set_meta(conn, "momentum_screeners", blob)
        finally:
            conn.close()
    summary = [{"item": "stocks refreshed from the Yahoo price cache", "value": updated}, {"item": "skipped (no/short history)", "value": len(symbols) - updated}]
    return {"label": "NSE 750 Technicals daily refresh", "push_rows": summary, "scanned": updated, "skipped": len(symbols) - updated}, None


def _run_nse750_technicals_cache(symbols, name_map, sector_map):
    """Same batched-cron/merge-on-write design as nse750Fundamentals
    (see its own module comment) — each batch's rows fold into the
    existing cache by symbol rather than replacing the whole 750-row
    set, so only 1/N of the universe is ever stale between runs."""
    new_rows = []
    for sym in symbols:
        tech = _fetch_nse750_technicals_one(sym)
        time.sleep(0.8)  # two Yahoo fetches per symbol (weekly+daily) — lighter than the 1.0s Screener.in pacing convention elsewhere in this file, Yahoo's free chart endpoint tolerates it
        if tech is None:
            continue
        new_rows.append({"symbol": sym, "as_of": date.today().isoformat(), **tech})

    conn = get_conn()
    try:
        all_screeners = get_meta(conn, "momentum_screeners", {})
    finally:
        conn.close()
    existing_rows = all_screeners.get("nse750Technicals", {}).get("rows", [])
    by_symbol = {r["symbol"]: r for r in existing_rows}
    for r in new_rows:
        by_symbol[r["symbol"]] = r
    merged = list(by_symbol.values())

    return {"label": "NSE 750 Technicals Cache", "push_rows": merged, "scanned": len(new_rows), "skipped": len(symbols) - len(new_rows)}, None


def _fund_cache_read_all():
    """Reads the WHOLE shared fundamentals cache ONCE per batch
    invocation (not per-symbol — an 80-stock loop calling this per
    symbol would just trade 80 Screener.in fetches for 80 Postgres
    round-trips, missing the point), returns a plain {symbol: row}
    dict for fast in-memory lookups. Each row has the exact same shape
    _rdcf_fetch_fundamentals() always returned (current_price,
    marketcap, revenue_hist, net_profit_hist, opm_pct, tax_pct,
    borrowings) — consumers need zero changes to their OWN downstream
    logic, only the fetch-vs-lookup swap itself."""
    conn = get_conn()
    try:
        all_screeners = get_meta(conn, "momentum_screeners", {})
    finally:
        conn.close()
    return {r["symbol"]: r for r in all_screeners.get("nse750Fundamentals", {}).get("rows", [])}


def _run_reverse_dcf_scan_nse750(symbols, name_map, sector_map):
    # 2026-09-14 ("start with higher time savings") — reads the shared
    # nse750Fundamentals cache instead of an independent per-symbol
    # Screener.in fetch; see that cache's own module comment. No sleep
    # needed anymore — this is now a fast in-memory dict lookup, not a
    # live network request.
    fund_cache = _fund_cache_read_all()
    new_rows = []
    for sym in symbols:
        fund = fund_cache.get(sym)
        if fund is None or fund["marketcap"] is None:
            continue
        # 2026-09-14 — banks/NBFCs/HFCs now DO get real fundamentals
        # data (see _rdcf_fetch_fundamentals's own comment) but this
        # screen's revenue x margin x (1-tax) cash-flow DCF model
        # doesn't fit how financials actually earn money (net interest
        # margin + capital, not a revenue-margin FCFF model) — keep
        # excluding them here specifically, same as before this fix,
        # per Harish's own choice ("fix for Turtle Wealth only") when
        # asked. Turtle Wealth's own simpler ATH-trend check has no
        # such model-fit issue, so it uses this same data unfiltered.
        if fund.get("is_financial_style_revenue"):
            continue
        revenue0 = fund["revenue_hist"][-1]
        if revenue0 is None or revenue0 <= 0:
            continue
        net_debt = fund["borrowings"] or 0
        target_ev = fund["marketcap"] + net_debt
        margin = fund["opm_pct"] if fund["opm_pct"] is not None else 15.0
        tax = fund["tax_pct"] if fund["tax_pct"] is not None else 25.0
        implied_growth = _rdcf_solve(revenue0, margin, tax, target_ev)
        avg3y = _rdcf_avg_3y_growth(fund["revenue_hist"])

        valuation_gap_pct, verdict, implied_price_per_share = None, None, None
        if implied_growth is not None:
            wacc, tg = RDCF_WACC_PCT / 100, RDCF_TERMINAL_GROWTH_PCT / 100
            stage1 = implied_growth / 100
            stage2 = stage1 * RDCF_STAGE2_DECAY
            stage3 = max(stage1 * RDCF_STAGE3_DECAY, tg)
            staged_ev = _rdcf_staged_ev(revenue0, margin / 100, tax / 100, wacc, tg, stage1, stage2, stage3)
            valuation_gap_pct = round((staged_ev - target_ev) / target_ev * 100, 2)
            verdict = "undervalued" if valuation_gap_pct > 10 else ("overvalued" if valuation_gap_pct < -10 else "fairly valued")
            price = fund["current_price"]
            shares_cr = fund["marketcap"] / price if price and price > 0 else None  # derived, not stored
            if shares_cr and shares_cr > 0:
                implied_price_per_share = round((staged_ev - net_debt) / shares_cr, 2)

        new_rows.append({
            "symbol": sym,
            "name": name_map.get(sym, sym),
            "price": fund["current_price"],
            "market_cap_cr": fund["marketcap"],
            "implied_price_per_share": implied_price_per_share,
            "valuation_gap_pct": valuation_gap_pct,
            "verdict": verdict,
            "flat_growth_pct": implied_growth,
            "avg_3y_growth_pct": avg3y,
            # 2026-09-13 ("provide user inputs for rev growth") — raw
            # inputs the staged DCF itself needs, alongside the already-
            # computed market-implied result above. Without these, the
            # frontend has no way to recompute a staged valuation against
            # a user's OWN growth assumption (only the server ever solves
            # the flat market-implied rate) — with them, ReverseDCFScan.tsx
            # can call the exact same computeStagedDcf() client-side, just
            # swapping in whatever stage1/2/3 growth the user typed.
            "revenue_cr": revenue0,
            "margin_pct": margin,
            "tax_pct": tax,
            "net_debt_cr": net_debt,
            "as_of": date.today().isoformat(),
        })

    # Merge with whatever's already stored for this screener — see the
    # module comment above for why (batched crons, one slice at a
    # time; every OTHER ticker's most-recently-computed row must
    # survive this batch's own write, not get wiped).
    conn = get_conn()
    try:
        all_screeners = get_meta(conn, "momentum_screeners", {})
    finally:
        conn.close()
    existing_rows = all_screeners.get("reverseDcfScanNse750", {}).get("rows", [])
    by_symbol = {r["symbol"]: r for r in existing_rows}
    for r in new_rows:
        by_symbol[r["symbol"]] = r
    merged = list(by_symbol.values())
    merged.sort(key=lambda r: (r.get("valuation_gap_pct") is None, -(r.get("valuation_gap_pct") or 0)))
    for i, r in enumerate(merged, 1):
        r["rank"] = i

    return {"label": "Reverse DCF Scan — NSE 750", "push_rows": merged, "scanned": len(new_rows), "skipped": len(symbols) - len(new_rows)}, None


# ── fiiSectorTrend (NSDL Fortnightly Sector-wise FPI Investment) ─────────
#
# Added 2026-09-26, from a YouTube video (ACEink — "FIIs sold ₹21,000 Cr
# but they're quietly buying THIS sector") showing a sector-wise FII
# net-investment table and a stated rule: one fortnight of buying in a
# sector "says nothing", but TWO CONSECUTIVE fortnights of buying is a
# strong signal. The video's own spreadsheet turned out to be from a
# paid tool (the channel's own "Smart Edge" product, per a pinned
# comment) — but the underlying data is NSDL's own free, public,
# no-login "Fortnightly Sector-wise FPI Investment Data" report
# (fpi.nsdl.co.in), confirmed live to use the exact same 22 BSE-
# classification sector names this app already tags every NSE750 stock
# with (PortfolioAllocation/AllTechnicals/SectorLeaderCompare etc.), and
# to publish at a predictable static URL going back at least a year —
# so this replicates the real rule off real free data, not the paid
# tool's exact spreadsheet.
#
# Each report (one fortnight-end date) is a single ~300KB static HTML
# page with ONE data table: Sr.No, Sector, then 8 repeated 12-column
# blocks (AUC-start/NetInvest-prev/NetInvest-curr/AUC-end, each in
# INR Cr then USD Mn) = 98 cells/row. The "NetInvest-curr, INR Cr,
# Equity" cell (index 50) is the fortnight-end date's OWN period's
# equity net investment for that sector — verified against the live
# page's rendered numbers before writing this parser. Unlike the
# NSE750 screeners, there's no batching here: even 2 years of
# fortnights is ~48 small fetches, comfortably inside one cron
# invocation, so this refetches the WHOLE backfilled history every run
# rather than merge-on-write by date — simpler, and cheap enough that
# the extra bandwidth doesn't matter for years to come.
FII_NSDL_HEADERS = {"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"}

# NSDL's own Sr.No 1-22 order/spelling — matches this app's existing
# BSE-classification sector tags elsewhere (confirmed live). Sr.No 23
# "Sovereign" (government debt) and 24 "Others" (unclassified/non-
# equity) are deliberately excluded from the per-sector rows — neither
# is a real equity sector, so neither fits a "which sector are FIIs
# rotating into" table. Both ARE folded into the "__TOTAL__" row below,
# matching NSDL's own published Grand Total.
FII_SECTOR_NAMES = [
    "Automobile and Auto Components", "Capital Goods", "Chemicals", "Construction",
    "Construction Materials", "Consumer Durables", "Consumer Services", "Diversified",
    "Fast Moving Consumer Goods", "Financial Services", "Forest Materials", "Healthcare",
    "Information Technology", "Media, Entertainment & Publication", "Metals & Mining",
    "Oil, Gas & Consumable Fuels", "Power", "Realty", "Services", "Telecommunication",
    "Textiles", "Utilities",
]

# 2026-09-26 ("build it since Mar2026") — the user's own requested
# history start, not a technical limit (NSDL's archive goes back much
# further; this is just how far this screener actually backfills).
FII_BACKFILL_START = date(2026, 3, 1)


def _fii_next_fortnight_end(d):
    """The next NSDL fortnight-end date after d — the 15th of a month,
    or that month's last day."""
    if d.day == 15:
        # last day of THIS month = one day before the 1st of next month
        if d.month == 12:
            return date(d.year, 12, 31)
        return date(d.year, d.month + 1, 1) - timedelta(days=1)
    # d is a month-end -> next is the 15th of the following month
    if d.month == 12:
        return date(d.year + 1, 1, 15)
    return date(d.year, d.month + 1, 15)


def _fii_fortnight_end_dates_since(start_date):
    """Every NSDL fortnight-end date from start_date through today,
    oldest first — the exact set of report URLs that exist."""
    d = date(start_date.year, start_date.month, 15)
    if d < start_date:
        d = _fii_next_fortnight_end(d)
    dates = []
    today = date.today()
    while d <= today:
        dates.append(d)
        d = _fii_next_fortnight_end(d)
    return dates


FII_SELECTION_PAGE = "https://www.fpi.nsdl.co.in/web/Reports/FPI_Fortnightly_Selection.aspx"


def _fii_report_url_map():
    """{date: full report URL}, scraped from NSDL's own report-picker
    dropdown. The file-naming convention on this site is NOT a clean,
    guessable pattern — confirmed live 2026-09-26: most months use a
    3-letter abbreviation (e.g. "Sep152026"), but June/July
    inconsistently use the FULL month name in some years and the
    abbreviation in others — "June302026" vs "Jul312026" in the SAME
    year (2026). A first version of this screener guessed the URL from
    the date directly and silently skipped both June 2026 fortnights
    as a result. Reading the dropdown's own <option value="..."> is
    the only reliable way to get the real URL for a given date."""
    try:
        r = requests.get(FII_SELECTION_PAGE, headers=FII_NSDL_HEADERS, timeout=20)
        if r.status_code != 200:
            return {}
    except Exception:
        return {}
    try:
        soup = BeautifulSoup(r.text, "html.parser")
        select = soup.find("select")
        if not select:
            return {}
        out = {}
        for opt in select.find_all("option"):
            text = opt.get_text(strip=True)
            value = opt.get("value", "")
            if not value:
                continue
            d = None
            for fmt in ("%b %d, %Y", "%B %d, %Y"):
                try:
                    d = datetime.strptime(text, fmt).date()
                    break
                except ValueError:
                    continue
            if d is None:
                continue
            out[d] = value.replace("~/", "https://www.fpi.nsdl.co.in/web/")
        return out
    except Exception:
        return {}


def _fii_period_label(d):
    """'Sep 1-15, 2026' / 'Aug 16-31, 2026' — the fortnight ENDING on d."""
    if d.day == 15:
        return f"{d.strftime('%b')} 1-15, {d.year}"
    return f"{d.strftime('%b')} 16-{d.day}, {d.year}"


def _fii_fetch_report(url):
    """{"sectors": {name: equity_net_investment_cr}, "total": ...}
    for the report at this exact URL, or None if it fails to fetch or
    parse."""
    try:
        r = requests.get(url, headers=FII_NSDL_HEADERS, timeout=20)
        if r.status_code != 200:
            return None
    except Exception:
        return None
    try:
        soup = BeautifulSoup(r.text, "html.parser")
        table = soup.find_all("table")[0]
        rows = table.find_all("tr")
        sectors = {}
        total = None
        for row in rows:
            cells = [c.get_text(strip=True) for c in row.find_all(["td", "th"])]
            if len(cells) != 98:
                continue  # header/spacer rows
            sector = cells[1]
            equity_curr = _mp_parse_number(cells[50])  # NetInvest-curr, INR Cr, Equity — see module comment
            if sector == "Grand Total":
                total = equity_curr
            elif sector in FII_SECTOR_NAMES:
                sectors[sector] = equity_curr
        if not sectors:
            return None
        return {"sectors": sectors, "total": total}
    except Exception:
        return None


def _run_fii_sector_trend(symbols, name_map, sector_map):
    url_map = _fii_report_url_map()
    dates = _fii_fortnight_end_dates_since(FII_BACKFILL_START)
    push_rows = []
    scanned = 0
    for d in dates:
        url = url_map.get(d)
        if not url:
            continue  # not yet published, or this exact date isn't in NSDL's own dropdown
        parsed = _fii_fetch_report(url)
        time.sleep(0.5)
        if parsed is None:
            continue
        scanned += 1
        period_end = d.isoformat()
        period_label = _fii_period_label(d)
        for sector, equity_cr in parsed["sectors"].items():
            push_rows.append({"period_end": period_end, "period_label": period_label, "sector": sector, "equity_net_cr": equity_cr})
        push_rows.append({"period_end": period_end, "period_label": period_label, "sector": "__TOTAL__", "equity_net_cr": parsed["total"]})

    return {"label": "FII Sector Trend (NSDL Fortnightly)", "push_rows": push_rows, "scanned": scanned, "skipped": len(dates) - scanned}, None


# ── chartData (on-demand single-symbol OHLCV + this account's own
#    3 signal systems) ──────────────────────────────────────────────────
#
# 2026-09-27 — "start with the chart" (an in-app candlestick chart,
# replacing the current out-to-TradingView links), "lets build only
# for the stocks we have bought in PF", then "the chart indicator has
# to be our own built" — a Pine Script (EMAs+Buy+Sell+SmartMoney) the
# user pasted, combining THREE systems already implemented elsewhere
# in this exact file, ported here line-for-line rather than showing
# generic MA50/EMA21/RSI:
#   1. quantBollinger (see _run_quant_bollinger below) — 55W SMA basis,
#      upper band = basis + 3.7 weekly std-dev, BUY on weekly close
#      crossing above the band; a 34W EMA trail, SELL on weekly close
#      crossing below it.
#   2. myLongTermInvestingStrategy (see _run_myltis below) — 12W/21W/
#      33W EMA ribbon on OHLC4, BUY when close is above all three AND
#      weekly RSI(14) > 66 (fresh cross only), SELL when close crosses
#      under the slow (33W) EMA.
#   3. SmartMoney (Vivek Equity Tool, ported verbatim from the pasted
#      Pine, (c) Vivek_AlfaTraders) — EMA(10)/EMA(20) momentum vs an
#      SMA(40) trend, inside a Wilder-ATR(40)*0.618 neutral/ranging
#      channel, driving a path-dependent Entry/Exit(Sell)/Exit(Close)
#      state machine carried bar-to-bar (smCondition) — ported as a
#      genuine sequential loop, matching Pine's own bar-by-bar `[1]`
#      history-reference model, since the carried state can't be
#      vectorized the way the other two systems' EMAs/crossovers can.
#
# The Pine script gates almost every signal to the WEEKLY chart
# (`isW`/`smShowOnThisTF`) — all three systems are weekly in this
# account's own screeners too (see quantBollinger/myLongTermInvesting
# Strategy's own module comments) — so this fetches WEEKLY bars, not
# daily, unlike the very first version of this endpoint.
#
# Indicators are always computed on a full 5y weekly history regardless
# of the requested display range (Bollinger alone needs 55 warmup
# bars) — the range param only trims how much of the COMPUTED series
# is returned, the same "TradingView loads full history, view window
# just crops it" behavior the Pine script itself relies on.
#
# NOT a cron/SCREENER_RUNNERS entry — unlike every other screener in
# this file, this fetches fresh data and returns it directly on each
# request, no Postgres push. A single stock's weekly bars are cheap
# and always-fresh-enough to fetch live (matches fetch_company.py's
# own on-demand-per-ticker precedent), and storing years of raw OHLCV
# for 750+ stocks would be a real storage/complexity jump this app has
# deliberately avoided everywhere else (always derived metrics, never
# raw time series, in Postgres). Symbol-agnostic — the "only bought
# stocks" scope is a FRONTEND choice (the 📈 chart link only appears
# on Portfolio Allocation's own rows), not a backend restriction.
CHART_RANGE_WEEKS = {"6mo": 26, "1y": 52, "2y": 104, "5y": 260}
# bars shown per timeframe for each range button (d = daily, w = weekly, m = monthly)
CHART_RANGE_BARS = {
    "d": {"6mo": 126, "1y": 252, "2y": 504, "5y": 1260},
    "w": CHART_RANGE_WEEKS,
    "m": {"6mo": 6, "1y": 12, "2y": 24, "5y": 60},
}
# prior-high windows (in bars of the timeframe) behind the 2M/3M/6M/9M/1Y level lines
CHART_LEVEL_WINDOWS = {"d": (42, 63, 126, 189, 252), "w": (8, 13, 26, 39, 52), "m": (2, 3, 6, 9, 12)}
# EMA 3 (the green slow line) has a length per timeframe in the user's Pine inputs: "EMA 3 (222D / 33W / 36M)"
CHART_SLOW_EMA_BY_TF = {"d": 222, "w": 33, "m": 36}
CHART_RIBBON_BY_TF = {"d": (21, 51, 222), "w": (12, 21, 33), "m": (12, 24, 36)}  # the Pine script's per-timeframe EMA ribbon (EMA 1 / EMA 2 / slow)
CHART_RIBBON_PERIODS = (12, 21, 33)  # weekly EMA ribbon — myLongTermInvestingStrategy's own lengths
CHART_RSI_PERIOD = 14
CHART_RSI_THRESHOLD = 66
CHART_QB_BASIS_LEN = 55
CHART_QB_BAND_SD = 3.7
CHART_QB_TRAIL_LEN = 34
CHART_SM_FAST1 = 10
CHART_SM_FAST2 = 20
CHART_SM_TREND_LEN = 40
CHART_SM_RANGE_MULT = 0.618


# The indicator's Inputs tab (EMAs+Buy+Sell+SmartMoney): every number the Pine script lets you change.
CHART_IND_DEFAULTS = {
    "bbLen": 55, "bbSd": 3.7, "trailLen": 34,
    "d1": 21, "d2": 51, "d3": 222, "w1": 12, "w2": 21, "w3": 33, "m1": 12, "m2": 24, "m3": 36,
    "rsiLen": 14, "rsiThr": 66, "sm1": 10, "sm2": 20, "smSma": 40, "smMult": 0.618, "smAny": 0,
    "rsA": 16, "rsB": 52,  # Relative Strength vs the Nifty 500: the two look-back periods, in bars of the chart timeframe
}
CHART_IND_LIMITS = {  # (min, max) per input
    "bbLen": (5, 300), "bbSd": (0.5, 10), "trailLen": (2, 300), "rsiLen": (2, 100), "rsiThr": (1, 99),
    "sm1": (2, 200), "sm2": (2, 200), "smSma": (5, 300), "smMult": (0.1, 5), "smAny": (0, 1), "rsA": (1, 260), "rsB": (1, 260),
    **{k: (2, 600) for k in ("d1", "d2", "d3", "w1", "w2", "w3", "m1", "m2", "m3")},
}


def _chart_ind_params(raw):
    """The user's indicator inputs from the ?ind=<json> query value: only known keys, clamped to sane ranges."""
    out = dict(CHART_IND_DEFAULTS)
    try:
        got = json.loads(raw) if raw else {}
    except Exception:
        got = {}
    if isinstance(got, dict):
        for k, (lo, hi) in CHART_IND_LIMITS.items():
            v = got.get(k)
            if isinstance(v, (int, float)) and not isinstance(v, bool) and lo <= v <= hi:
                out[k] = v if isinstance(CHART_IND_DEFAULTS[k], float) else int(v)
    return out


# Sized for the free 512 MB instance: a daily chart result is ~1.6 MB and a daily Yahoo series ~0.3 MB, so these cap the two caches near 65 + 25 MB
# (the old limits of 300 and 400 allowed ~600 MB).
CHART_RESULT_MAX, CHART_YAHOO_MAX = 40, 80
_CHART_YAHOO_CACHE = {}  # (ticker, interval) -> (fetched_at, rows): Yahoo only supplies the OLD bars (the NSE store covers the recent ones), so 6 hours is plenty
_CHART_RESULT_CACHE = {}  # (symbol, range, tf) -> (computed_at, chart): the finished payload, 5 minutes


def _chart_fetch_weekly_bars(yahoo_ticker, interval="1wk"):
    hit = _CHART_YAHOO_CACHE.get((yahoo_ticker, interval))
    if hit and time.time() - hit[0] < 6 * 3600:
        return list(hit[1])
    rows = _chart_fetch_weekly_bars_live(yahoo_ticker, interval)
    if rows:
        if len(_CHART_YAHOO_CACHE) >= CHART_YAHOO_MAX:
            _CHART_YAHOO_CACHE.pop(next(iter(_CHART_YAHOO_CACHE)))
        _CHART_YAHOO_CACHE[(yahoo_ticker, interval)] = (time.time(), list(rows))
    return rows


def _chart_fetch_weekly_bars_live(yahoo_ticker, interval="1wk"):
    """[(timestamp, open, high, low, close, volume), ...] ~5y of weekly
    bars, oldest first, or None. Same query1.finance.yahoo.com/v8
    endpoint every other per-symbol fetch in this file uses, kept here
    with its OWN timestamp field (the nse750Technicals fetchers above
    discard it — they only ever needed values, not dates)."""
    try:
        r = requests.get(f"https://query1.finance.yahoo.com/v8/finance/chart/{yahoo_ticker}",
                          params={"range": "5y", "interval": interval}, headers={"User-Agent": "Mozilla/5.0"}, timeout=15)
        result = r.json()["chart"]["result"]
        if not result:
            return None
        timestamps = result[0]["timestamp"]
        quote = result[0]["indicators"]["quote"][0]
        o, h, l, c, v = quote["open"], quote["high"], quote["low"], quote["close"], quote["volume"]
        rows = [(t, oi, hi, li, ci, vi) for t, oi, hi, li, ci, vi in zip(timestamps, o, h, l, c, v) if None not in (oi, hi, li, ci)]
        return rows or None
    except Exception:
        return None


def _chart_ema(values, period):
    """Standard EMA, alpha=2/(period+1) — this account's own EMA
    convention (see feedback_ema_ohlc4_source.md), NOT Wilder/RMA
    smoothing. Returns a list the same length as `values`; None for
    the first `period-1` bars (not enough warmup yet)."""
    alpha = 2 / (period + 1)
    out, e = [], values[0]
    for i, x in enumerate(values):
        e = x if i == 0 else alpha * x + (1 - alpha) * e
        out.append(e if i >= period - 1 else None)
    return out


def _chart_sma(values, period):
    return [sum(values[i - period + 1:i + 1]) / period if i >= period - 1 else None for i in range(len(values))]


def _chart_wilder_rma(values, period):
    """Wilder's RMA smoothing — ewm(alpha=1/period, adjust=False) —
    Pine's ta.rma, used by ta.atr. None for the first `period-1` bars."""
    s = pd.Series(values).ewm(alpha=1 / period, min_periods=period, adjust=False).mean()
    return [round(float(v), 4) if pd.notna(v) else None for v in s]


def _chart_normalise_yahoo(rows):
    """Yahoo's weekly timestamps for NSE stocks land on the Sunday before the
    week, and the in-progress week can arrive as two bars. Re-key every bar on its
    Monday and merge duplicates of the same week."""
    weeks = {}
    for t, o, h, l, c, v in rows:
        d = datetime.utcfromtimestamp(t).date()
        monday = d - timedelta(days=d.weekday()) if d.weekday() < 6 else d + timedelta(days=1)
        if monday in weeks:
            po, ph, pl, pc, pv = weeks[monday]
            weeks[monday] = (po, max(ph, h), min(pl, l), c, (pv or 0) + (v or 0))
        else:
            weeks[monday] = (o, h, l, c, v or 0)
    return [(int((datetime(m.year, m.month, m.day) - datetime(1970, 1, 1)).total_seconds()), *weeks[m]) for m in sorted(weeks)]


def _chart_store_only(symbol, tf="w"):
    try:
        from _bhav import symbol_bars

        got = symbol_bars(symbol, tf)
        if not got or len(got[0]) < 2:
            return None
        epoch = datetime(1970, 1, 1)
        return [(int((datetime.fromisoformat(w[0]) - epoch).total_seconds()), *w[1:]) for w in got[0]]
    except Exception:
        return None


def _chart_normalise_daily(rows):
    """Yahoo prints flat zero-volume bars on NSE holidays: drop them, key each
    bar on its date."""
    out = {}
    for t, o, h, l, c, v in rows:
        if not v:
            continue
        d = datetime.utcfromtimestamp(t).date()
        out[d] = (o, h, l, c, v)
    return [(int((datetime(d.year, d.month, d.day) - datetime(1970, 1, 1)).total_seconds()), *out[d]) for d in sorted(out)]


def _chart_to_monthly(rows):
    """Aggregate weekly/daily rows into calendar months (first-of-month key)."""
    months = {}
    for t, o, h, l, c, v in rows:
        d = datetime.utcfromtimestamp(t).date().replace(day=1)
        if d in months:
            po, ph, pl, pc, pv = months[d]
            months[d] = (po, max(ph, h), min(pl, l), c, (pv or 0) + (v or 0))
        else:
            months[d] = (o, h, l, c, v or 0)
    return [(int((datetime(d.year, d.month, d.day) - datetime(1970, 1, 1)).total_seconds()), *months[d]) for d in sorted(months)]


def _chart_bench_closes(tf):
    """Nifty 500 closes keyed on the same bar dates as the stock's bars for this timeframe: ([epoch], [close]) oldest first, or None."""
    rows = _chart_fetch_weekly_bars(RS_BENCHMARK_TICKER, "1d" if tf == "d" else "1wk")
    if not rows:
        return None
    if tf == "d":
        out = {}
        for t, o, h, l, c, v in rows:
            d = datetime.utcfromtimestamp(t).date()
            out[d] = c
        pts = [(int((datetime(d.year, d.month, d.day) - datetime(1970, 1, 1)).total_seconds()), out[d]) for d in sorted(out)]
    else:
        wk = _chart_normalise_yahoo(rows)
        if tf == "m":
            wk = _chart_to_monthly(wk)
        pts = [(r[0], r[4]) for r in wk]
    return ([p[0] for p in pts], [p[1] for p in pts]) if pts else None


def _chart_rs_series(times, closes, bench, period):
    """The Relative Strength indicator (bharatTrader): (stock / stock[L]) / (bench / bench[L]) - 1, L = the Period input, a plain number of bars on whatever timeframe the chart is on (no week conversion)."""
    import bisect

    if not bench:
        return [None] * len(closes)
    bt, bc = bench
    L = max(1, int(period))
    b = []
    for t in times:
        k = bisect.bisect_right(bt, t) - 1  # the latest benchmark bar on or before this one
        b.append(bc[k] if k >= 0 else None)
    out = [None] * len(closes)
    for i in range(L, len(closes)):
        if b[i] and b[i - L] and closes[i - L]:
            out[i] = round((closes[i] / closes[i - L]) / (b[i] / b[i - L]) - 1, 4)
    return out


def _chart_store_bars(symbol, tf):
    try:
        from _bhav import symbol_bars

        return symbol_bars(symbol, tf)
    except Exception:
        return None


def _chart_merge_store(symbol, rows, tf="w", got=None):
    """Weekly rows = NSE-store weeks (official closes) where the store has them,
    Yahoo only for the older weeks the store doesn't reach, rescaled so the seam
    is continuous. Any failure leaves the Yahoo rows untouched."""
    try:
        if got is None:
            got = _chart_store_bars(symbol, tf)
        if not got:
            return rows
        store_weeks, _last = got
        if len(store_weeks) < 8 and len(rows) >= len(store_weeks):  # a new SME listing: Yahoo often has a single bar, the store more
            return rows
        epoch = datetime(1970, 1, 1)
        st = [(int((datetime.fromisoformat(w[0]) - epoch).total_seconds()), *w[1:]) for w in store_weeks]
        # the store's first week may be partial (it starts mid-week): begin from its second week
        first_full = st[1][0] if len(st) > 1 else st[0][0]
        store_by_t = {r[0]: r for r in st}
        older = [r for r in rows if r[0] < first_full]
        if older and first_full in {r[0] for r in rows}:
            y_seam = next(r for r in rows if r[0] == first_full)
            ratio = store_by_t[first_full][4] / y_seam[4] if y_seam[4] else 1.0
            if abs(ratio - 1) > 0.02:  # Yahoo's history is on a different basis (missed split / dividends): re-base it
                older = [(t, o * ratio, h * ratio, l * ratio, c * ratio, v) for t, o, h, l, c, v in older]
        merged = older + [r for r in st if r[0] >= first_full]
        return merged
    except Exception:
        return rows


def _chart_plain_symbol(symbol):
    """Yahoo lists NSE's SME stocks as AIMTRON-SM (one bar of history under that name); NSE and our store call them AIMTRON."""
    for suffix in ("-SM", "-ST"):
        if symbol.endswith(suffix) and len(symbol) > len(suffix):
            return symbol[: -len(suffix)]
    return symbol


def _chart_symbol_search(q):
    """NSE and BSE listings matching a typed symbol or company name (Yahoo's search), for the chart's symbol box when the app's own lists
    don't have the stock. One row per symbol, the NSE listing preferred; an empty list on any failure."""
    q = (q or "").strip()[:40]
    if len(q) < 2:
        return []
    try:
        r = requests.get("https://query1.finance.yahoo.com/v1/finance/search", params={"q": q, "quotesCount": 20, "newsCount": 0, "region": "IN", "lang": "en-IN"},
                         headers={"User-Agent": "Mozilla/5.0"}, timeout=10)
        quotes = r.json().get("quotes") or []
    except Exception:
        return []
    found = {}
    for x in quotes:
        base, _, suffix = str(x.get("symbol") or "").partition(".")
        base = _chart_plain_symbol(base)
        if suffix not in ("NS", "BO") or not base or x.get("quoteType") not in ("EQUITY", "ETF", "MUTUALFUND"):
            continue
        if base not in found or suffix == "NS":
            found[base] = {"symbol": base, "name": x.get("longname") or x.get("shortname") or "", "exchange": "NSE" if suffix == "NS" else "BSE"}
    return list(found.values())[:10]


def _run_chart_data(symbol, range_param, tf="w", ind=None):
    ind = ind or CHART_IND_DEFAULTS
    symbol = _chart_plain_symbol(symbol)
    key = (symbol, range_param, tf, tuple(sorted(ind.items())))
    hit = _CHART_RESULT_CACHE.get(key)
    if hit and time.time() - hit[0] < 300:
        return hit[1]
    chart = _run_chart_data_uncached(symbol, range_param, tf, ind)
    if chart is not None:
        if len(_CHART_RESULT_CACHE) >= CHART_RESULT_MAX:
            _CHART_RESULT_CACHE.pop(next(iter(_CHART_RESULT_CACHE)))
        _CHART_RESULT_CACHE[key] = (time.time(), chart)
    return chart


def _chart_prepend_bse(rows, bse):
    """An NSE series that starts late (the stock was on BSE first) gets the older BSE bars in front. Only when the two agree within 10% on the
    bar where NSE starts, which also rules out a different company sharing the symbol; the older bars are scaled to that seam."""
    first = rows[0]
    seam = next((r for r in bse if r[0] == first[0]), None)
    if not seam or not seam[4] or not first[4]:
        return rows
    f = first[4] / seam[4]
    if abs(f - 1) > 0.1:
        return rows
    older = [(r[0], r[1] * f, r[2] * f, r[3] * f, r[4] * f, *r[5:]) for r in bse if r[0] < first[0]]
    return older + list(rows)


def _chart_rows(symbol, base_tf, warm=None):
    """(candles, bse_only) exactly as the chart draws them, oldest first; base_tf "d" or "w". candles is None when nothing has the symbol."""
    bse_only = False  # the prices are BSE's (the stock isn't on NSE, or NSE's series stopped): the page's TradingView button needs to know
    # the three slow reads (Yahoo, our NSE store, the index for RS) side by side instead of one after another
    from concurrent.futures import ThreadPoolExecutor

    with ThreadPoolExecutor(max_workers=3) as ex:
        f_yahoo = ex.submit(_chart_fetch_weekly_bars, f"{symbol}.NS", "1d" if base_tf == "d" else "1wk")
        f_store = ex.submit(_chart_store_bars, symbol, base_tf)
        if warm:
            ex.submit(warm)
        rows, got = f_yahoo.result(), f_store.result()
    if rows is not None:
        rows = _chart_normalise_daily(rows) if base_tf == "d" else _chart_normalise_yahoo(rows)
    rows = _chart_merge_store(symbol, rows, base_tf, got) if rows is not None else _chart_store_only(symbol, base_tf)
    # not on NSE (Yahoo or our store), or an NSE series that stopped weeks ago: try BSE (a BSE-only listing, e.g. from the chart's symbol box)
    if rows is None or time.time() - rows[-1][0] > 21 * 86400:
        bo = _chart_fetch_weekly_bars(f"{symbol}.BO", "1d" if base_tf == "d" else "1wk")
        if bo:
            bo = _chart_normalise_daily(bo) if base_tf == "d" else _chart_normalise_yahoo(bo)
            if bo and (rows is None or bo[-1][0] > rows[-1][0]):
                rows, bse_only = bo, True
    elif len(rows) < (1200 if base_tf == "d" else 250):  # NSE history shorter than the 5 years asked for: BSE may go further back
        bo = _chart_fetch_weekly_bars(f"{symbol}.BO", "1d" if base_tf == "d" else "1wk")
        if bo:
            rows = _chart_prepend_bse(rows, _chart_normalise_daily(bo) if base_tf == "d" else _chart_normalise_yahoo(bo))
    return rows, bse_only


def _chart_sm_series(opens, highs, lows, closes, ind):
    """SmartMoney (Vivek Equity Tool) on any bar series, ported verbatim from the Pine script, including its bar-to-bar carried state
    (smCondition). One implementation for the chart's SM markers and channel and for the Buy Trigger "SM entry zone" scan, so the two always agree.
    Returns a dict of per-bar lists: fast1, fast2, trend, ch_top, ch_bot, buy, sell, close, state."""
    n = len(closes)
    sm_fast1 = _chart_ema(closes, int(ind["sm1"]))
    sm_fast2 = _chart_ema(closes, int(ind["sm2"]))
    sm_trend = _chart_sma(closes, int(ind["smSma"]))
    tr = [highs[i] - lows[i] if i == 0 else max(highs[i] - lows[i], abs(highs[i] - closes[i - 1]), abs(lows[i] - closes[i - 1])) for i in range(n)]
    sm_atr_raw = _chart_wilder_rma(tr, int(ind["smSma"]))
    sm_atr = [round(v * ind["smMult"], 4) if v is not None else None for v in sm_atr_raw]

    sm_buy, sm_sell, sm_close = [False] * n, [False] * n, [False] * n
    sm_state = [0] * n  # the state machine's position after each bar: 1 long, -1 short, 0 flat
    sm_ch_top, sm_ch_bot = [None] * n, [None] * n
    prev_condition = 0
    for i in range(n):
        if sm_trend[i] is None or sm_atr[i] is None or sm_fast1[i] is None or sm_fast2[i] is None:
            sm_buy[i] = sm_sell[i] = sm_close[i] = False
            continue
        ch_top = sm_trend[i] + sm_atr[i]
        ch_bot = sm_trend[i] - sm_atr[i]
        sm_ch_top[i] = round(ch_top, 2)
        sm_ch_bot[i] = round(ch_bot, 2)
        in_range = (opens[i] <= ch_top or closes[i] <= ch_top) and (opens[i] >= ch_bot or closes[i] >= ch_bot)
        direction = 0 if in_range else (1 if closes[i] >= sm_trend[i] else -1)
        buy_cond = direction == 1 and sm_fast1[i] > sm_fast2[i]
        sell_cond = direction == -1 and sm_fast1[i] < sm_fast2[i]
        buy_close_cond = direction == 1 and sm_fast1[i] < sm_fast2[i]
        sell_close_cond = direction == -1 and sm_fast1[i] > sm_fast2[i]
        close_cond = buy_close_cond or sell_close_cond

        if prev_condition != 1 and buy_cond:
            condition = 1
        elif prev_condition != -1 and sell_cond:
            condition = -1
        elif prev_condition != 0 and close_cond:
            condition = 0
        else:
            condition = prev_condition

        sm_buy[i] = condition == 1 and prev_condition != 1
        sm_sell[i] = condition == -1 and prev_condition != -1
        sm_close[i] = prev_condition != 0 and close_cond
        prev_condition = condition
        sm_state[i] = condition
    return {"fast1": sm_fast1, "fast2": sm_fast2, "trend": sm_trend, "ch_top": sm_ch_top, "ch_bot": sm_ch_bot, "buy": sm_buy, "sell": sm_sell, "close": sm_close, "state": sm_state}


def _run_chart_data_uncached(symbol, range_param, tf="w", ind=None):
    ind = ind or CHART_IND_DEFAULTS
    """tf: "d" daily, "w" weekly (the account's own timeframe — all three signal
    systems are weekly in the Pine script, so markers are weekly-only), "m"
    monthly (aggregated from the weekly series)."""
    base_tf = "w" if tf == "m" else tf
    rows, bse_only = _chart_rows(symbol, base_tf, lambda: _chart_bench_closes(tf))  # the benchmark read warms its cache for the RS lines below
    if rows is not None and tf == "m":
        rows = _chart_to_monthly(rows)
    if rows is None:
        return None
    n = len(rows)
    opens = [r[1] for r in rows]
    highs = [r[2] for r in rows]
    lows = [r[3] for r in rows]
    closes = [r[4] for r in rows]
    ohlc4 = [(r[1] + r[2] + r[3] + r[4]) / 4 for r in rows]

    # ── system 2: myLongTermInvestingStrategy's own 12W/21W/33W ribbon
    rib = tuple(int(ind[f"{tf}{i}"]) for i in (1, 2, 3)) if tf in ("d", "w", "m") else CHART_RIBBON_PERIODS
    ema1 = _chart_ema(ohlc4, rib[0])
    ema2 = _chart_ema(ohlc4, rib[1])
    slow_ema = _chart_ema(ohlc4, rib[2])  # ema3 in the Pine script (222D / 33W / 36M)
    rsi_series = _val_rsi_series(pd.Series(closes), int(ind["rsiLen"]))
    rsi = [round(float(v), 2) if pd.notna(v) else None for v in rsi_series]
    bench = _chart_bench_closes(tf)
    rs_a = _chart_rs_series([r[0] for r in rows], closes, bench, ind["rsA"])
    rs_b = _chart_rs_series([r[0] for r in rows], closes, bench, ind["rsB"])

    # Guard on slow_ema (33W, the longest warmup of the three ribbon
    # lengths) — once it's non-None, ema1/ema2 (shorter periods,
    # computed from the same starting index) are guaranteed non-None too.
    ribbon_aligned = [
        slow_ema[i] is not None and closes[i] > ema1[i] and closes[i] > ema2[i] and closes[i] > slow_ema[i]
        for i in range(n)
    ]
    mltis_buy_raw = [bool(ribbon_aligned[i]) and rsi[i] is not None and rsi[i] > ind["rsiThr"] for i in range(n)]
    mltis_buy = [mltis_buy_raw[i] and not (i > 0 and mltis_buy_raw[i - 1]) and i > 0 for i in range(n)]
    mltis_sell = [i > 0 and slow_ema[i - 1] is not None and slow_ema[i] is not None and closes[i - 1] >= slow_ema[i - 1] and closes[i] < slow_ema[i] for i in range(n)]

    # ── system 1: quantBollinger — 55W SMA basis, upper = basis +
    # 3.7*stdev (population stdev, ddof=0 — matches Pine's ta.stdev,
    # NOT pandas' default sample stdev), 34W EMA trail.
    qb_basis = _chart_sma(closes, int(ind["bbLen"]))
    qb_std = pd.Series(closes).rolling(int(ind["bbLen"])).std(ddof=0)
    qb_upper = [round(qb_basis[i] + ind["bbSd"] * float(qb_std.iloc[i]), 2) if qb_basis[i] is not None and pd.notna(qb_std.iloc[i]) else None for i in range(n)]
    qb_trail = _chart_ema(ohlc4, int(ind["trailLen"]))
    qb_buy = [i > 0 and qb_upper[i - 1] is not None and qb_upper[i] is not None and closes[i - 1] <= qb_upper[i - 1] and closes[i] > qb_upper[i] for i in range(n)]
    qb_sell = [i > 0 and qb_trail[i - 1] is not None and qb_trail[i] is not None and closes[i - 1] >= qb_trail[i - 1] and closes[i] < qb_trail[i] for i in range(n)]

    # ── system 3: SmartMoney (Vivek Equity Tool) — ported verbatim,
    # including the bar-to-bar carried state machine (smCondition).
    sm = _chart_sm_series(opens, highs, lows, closes, ind)
    sm_fast1, sm_fast2, sm_trend, sm_ch_top, sm_ch_bot = sm["fast1"], sm["fast2"], sm["trend"], sm["ch_top"], sm["ch_bot"]
    sm_buy, sm_sell, sm_close = sm["buy"], sm["sell"], sm["close"]

    if tf != "w":  # the Pine script gates every signal to the weekly chart: lines only on D / M (SmartMoney can opt in to any timeframe)
        qb_buy = qb_sell = mltis_buy = mltis_sell = [False] * n
        if not ind["smAny"]:
            sm_buy = sm_sell = sm_close = [False] * n

    bars = []
    for i, r in enumerate(rows):
        bars.append({
            "date": datetime.utcfromtimestamp(r[0]).strftime("%Y-%m-%d"),
            "open": round(r[1], 2), "high": round(r[2], 2), "low": round(r[3], 2), "close": round(r[4], 2),
            "volume": int(r[5]) if r[5] is not None else None,
            "ema1": round(ema1[i], 2) if ema1[i] is not None else None,
            "ema2": round(ema2[i], 2) if ema2[i] is not None else None,
            "slow_ema": round(slow_ema[i], 2) if slow_ema[i] is not None else None,
            "rsi14": rsi[i],
            "rs_a": rs_a[i],
            "rs_b": rs_b[i],
            "qb_upper": qb_upper[i],
            "qb_trail": round(qb_trail[i], 2) if qb_trail[i] is not None else None,
            "qb_buy": qb_buy[i],
            "qb_sell": qb_sell[i],
            "mltis_buy": mltis_buy[i],
            "mltis_sell": mltis_sell[i],
            "sm_buy": sm_buy[i],
            "sm_sell": sm_sell[i],
            "sm_close": sm_close[i],
            # 2026-09-27 ("give controls to modify the lines... smart
            # indicator in lighter green curve") — Pine's own
            # smShowLines/smShowChannel toggles (both default OFF in
            # the pasted script) needed the underlying series exposed,
            # not just the buy/sell/close signal booleans, so the
            # frontend can plot them when the user turns them on.
            "sm_fast1": round(sm_fast1[i], 2) if sm_fast1[i] is not None else None,
            "sm_fast2": round(sm_fast2[i], 2) if sm_fast2[i] is not None else None,
            "sm_trend": round(sm_trend[i], 2) if sm_trend[i] is not None else None,
            "sm_ch_top": sm_ch_top[i],
            "sm_ch_bot": sm_ch_bot[i],
        })

    # Prior-high levels (2026-10-03, modelled on the nse-momentum-screener
    # page's "Away From High" lines): the highest weekly high in a window of
    # N weeks that ENDS round(N/3) weeks before the latest bar, so a level is
    # a previous resistance, not simply the run in progress. Computed on the
    # full ~5y history before the display range trims it.
    levels = []
    for weeks_n, label in zip(CHART_LEVEL_WINDOWS.get(tf, CHART_LEVEL_WINDOWS["w"]), ("2M", "3M", "6M", "9M", "1Y")):
        offset = round(weeks_n / 3)
        frm = n - offset - 1
        if frm < 1:
            continue
        to = max(0, frm - weeks_n)
        best = max(range(to, frm + 1), key=lambda k: highs[k])
        levels.append({"key": "h" + str((8, 13, 26, 39, 52)[("2M", "3M", "6M", "9M", "1Y").index(label)]), "label": label, "price": round(highs[best], 2), "date": bars[best]["date"]})
    # All-time high: the NSE store's split-adjusted figure (back to 2020, not
    # just these 5y), falling back to this chart's own 5y high.
    ath_price, ath_date = max(((highs[k], bars[k]["date"]) for k in range(n)), key=lambda t: t[0])
    try:
        conn = get_conn()
        try:
            stored = ((get_meta(conn, "bhav_ath_levels", {}) or {}).get("levels") or {}).get(symbol)
        finally:
            conn.close()
        if stored and stored[0] and stored[1]:
            ath_price, ath_date = float(stored[0]), stored[1]
            recent = max(range(max(0, n - 3), n), key=lambda k: highs[k])  # a fresh high not in the store yet
            if highs[recent] > ath_price:
                ath_price, ath_date = highs[recent], bars[recent]["date"]
    except Exception:
        pass
    levels.append({"key": "ath", "label": "ATH", "price": round(ath_price, 2), "date": ath_date})

    keep = CHART_RANGE_BARS.get(tf, CHART_RANGE_WEEKS).get(range_param, 260)
    return {"bars": bars[-keep:], "levels": levels, "bse_only": bse_only}


# ── turtleWealth ──────────────────────────────────────────────────────────
#
# Added 2026-09-13 ("lets build one more page turtleWealth on main page
# logic is very simple NSE750 Universe, ALL TIME PRICE, SALES, PROFIT"),
# after the user shared screenshots of Turtle Wealth's own "Stock
# Selection Process" slide (turtlewealth.in, a SEBI-registered PMS/RA —
# Portfolio Manager INP000006758 / RA INH000019868). Their full
# 5-pillar framework is All-Time-High Price (Technical) -> All-Time-
# High Profit (Fundamental) -> All-Time-High Outperformance
# (Momentum) -> Pre-Decided Exit (Downside Protection) -> Dynamic Risk
# Allocation (Risk Control), plus a second slide scoring every stock
# ADD/HOLD/EXIT by how many of (ATH Price, ATH Profit, Outperformance
# vs sector+BSE500) it meets. Full detail at their own
# turtlewealth.in/turtle-quant-process/ page. This is deliberately
# ONLY the first slice the user asked for — ATH PRICE + ATH SALES +
# ATH PROFIT, three flags, no scoring/exit/risk-allocation logic yet
# (a natural v2 if wanted later, once Outperformance-vs-sector and a
# "Turtle Exit Price" rule are actually defined).
#
# ATH PRICE reuses the exact same bulk yfinance weekly-close approach
# _run_all_time_high already uses (ATH_MIN_BARS/ATH_BAND_PCT, this
# file's own established "at least ~1yr of weekly bars, within 3% of
# the max counts as at/near the high" convention) — cheap enough to
# run on every batch's own slice, no separate cron needed for it.
# ATH SALES / ATH PROFIT need real fundamentals (annual P&L history),
# which only comes from a per-stock Screener.in fetch — same
# rate-limited, ~1 req/sec constraint as reverseDcfScanNse750, so this
# reuses the EXACT SAME batched-cron design (offset/limit slicing the
# universe across ~10 scheduled runs a day, merge-on-read against
# whatever's already stored) rather than reinventing it — see that
# screener's own module comment for the full reasoning. Reuses
# _rdcf_fetch_fundamentals (extended above to also return
# net_profit_hist) rather than a second near-identical fetch function.
#
# "All-time high" sales/profit here means: the LATEST annual figure in
# Screener's own P&L table (however many years back that table goes —
# typically ~10-12) is greater than or equal to every prior year in
# that same table. Not a claim to check the company's literal entire
# listed history beyond what Screener's own table shows — same
# "honest proxy, not the real thing" framing every other screener in
# this file already uses for its own data-source limits.
def _tw_is_ath(hist):
    """True if the LATEST value in an ascending chronological history is
    >= every prior value (ties count — matches _run_all_time_high's own
    `price >= ath` convention, not a strict `>`)."""
    vals = [v for v in hist if v is not None]
    if len(vals) < 2:
        return None  # not enough history to call it either way
    return bool(vals[-1] >= max(vals))


def _tw_r_1y(cw):
    """52-week return (%) from a date-indexed, ascending weekly-close
    Series — the closest weekly bar to 364 days before the latest one
    (Series.asof: the last valid value AT OR BEFORE that date), not a
    fixed -52-bar offset, so a short gap in the series doesn't throw
    the comparison off by a week or two."""
    if len(cw) < 2:
        return None
    latest = float(cw.iloc[-1])
    past = cw.asof(cw.index[-1] - pd.Timedelta(days=364))
    if past is None or (isinstance(past, float) and pd.isna(past)) or past <= 0:
        return None
    return round((latest / float(past) - 1) * 100, 2)


def _tw_fetch_benchmark_r_1y():
    """NIFTY 500's own 52-week return, weekly closes over as much history
    as Yahoo has — same RS_BENCHMARK_TICKER (^CRSLDX) this file's own
    Nifty500RelativeStrength/sectorAlpha screeners already use as THE
    house benchmark for "vs NSE500", same _tw_r_1y math as every stock
    gets so the comparison is apples-to-apples (both weekly closes,
    both the same asof-364-days lookup).
    2026-09-14 — reads the shared benchmarkNse500 cache (weekly rows)
    instead of an independent yfinance fetch; see that screener's own
    module comment. Reconstructs the date-indexed Series _tw_r_1y
    expects from the cache's plain {"date","close"} records."""
    recs = _bench_cache_read("1wk")
    if not recs:
        return None
    idx = pd.to_datetime([r["date"] for r in recs])
    cw = pd.Series([r["close"] for r in recs], index=idx).sort_index()
    return _tw_r_1y(cw)


def _run_turtle_wealth_nse750(symbols, name_map, sector_map):
    # 2026-09-13 ("Turtle Wealth add one more column alpha over 52W
    # w.r.t NSE500") — a step toward the 5-pillar framework's 3rd
    # pillar, All-Time-High Outperformance (Momentum): not the full
    # thing (that's vs a stock's own SECTOR too, per their ADD/HOLD/
    # EXIT scoring slide, and "all-time-high" outperformance rather
    # than a single 52-week snapshot) — just what was literally asked,
    # alpha_52w = stock's own 52-week return minus NIFTY 500's, over
    # the same window.
    bench_r_1y = _tw_fetch_benchmark_r_1y()

    # 2026-09-20 — reads the shared nse750WeeklyMaxSummary cache instead
    # of an independent yfinance fetch (this was the same fetch
    # allTimeHigh ran independently, both hitting yfinance live for the
    # ~90% identical data — see that cache's own module comment). r_1y
    # is now simple arithmetic on the cache's precomputed close_52w_ago
    # (same .asof()-364-days math _tw_r_1y itself uses, just computed
    # once at cache-build time instead of redundantly here).
    weekly_summary = _weekly_max_summary_read_all()
    ath_price_by_symbol = {}
    for sym in symbols:
        s = weekly_summary.get(sym)
        if not s or s["weeks_of_history"] < ATH_MIN_BARS or (date.today() - date.fromisoformat(s["as_of"])).days > NSE_STALE_DAYS + 5:
            continue
        price = s["last_close"]
        ath = s["ath"]
        close_52w_ago = s["close_52w_ago"]
        r_1y = round((price / close_52w_ago - 1) * 100, 2) if close_52w_ago and close_52w_ago > 0 else None
        ath_price_by_symbol[sym] = {
            "price": price,
            "pct_off_ath": round((price / ath - 1) * 100, 2),
            "price_ath": bool(price >= ath * (1 - ATH_BAND_PCT / 100)),
            "r_1y": r_1y,
            "alpha_52w": None if r_1y is None or bench_r_1y is None else round(r_1y - bench_r_1y, 2),
        }

    # 2026-09-14 ("start with higher time savings") — reads the shared
    # nse750Fundamentals cache instead of an independent per-symbol
    # Screener.in fetch (this was the same fetch reverseDcfScanNse750
    # ran independently, both hitting Screener.in for ~90% identical
    # data — see that cache's own module comment). No sleep needed
    # anymore — a fast in-memory dict lookup, not a live network call.
    fund_cache = _fund_cache_read_all()
    new_rows = []
    for sym in symbols:
        fund = fund_cache.get(sym)
        if fund is None:
            continue
        revenue_hist = fund.get("revenue_hist") or []
        profit_hist = fund.get("net_profit_hist") or []
        sales_ath = _tw_is_ath(revenue_hist)
        profit_ath = _tw_is_ath(profit_hist)
        athp = ath_price_by_symbol.get(sym)
        price_ath = athp["price_ath"] if athp else None

        new_rows.append({
            "symbol": sym,
            "name": name_map.get(sym, sym),
            "sector": sector_map.get(sym, ""),
            "price": athp["price"] if athp else fund.get("current_price"),
            "pct_off_ath": athp["pct_off_ath"] if athp else None,
            "price_ath": price_ath,
            "latest_sales_cr": revenue_hist[-1] if revenue_hist else None,
            "sales_ath": sales_ath,
            "latest_profit_cr": profit_hist[-1] if profit_hist else None,
            "profit_ath": profit_ath,
            "alpha_52w": athp["alpha_52w"] if athp else None,
            "all_three": bool(price_ath and sales_ath and profit_ath),
            "as_of": date.today().isoformat(),
        })

    # Merge with whatever's already stored — same batched-cron reasoning
    # as reverseDcfScanNse750 (see that screener's own comment).
    conn = get_conn()
    try:
        all_screeners = get_meta(conn, "momentum_screeners", {})
    finally:
        conn.close()
    existing_rows = all_screeners.get("turtleWealth", {}).get("rows", [])
    by_symbol = {r["symbol"]: r for r in existing_rows}
    for r in new_rows:
        by_symbol[r["symbol"]] = r
    merged = list(by_symbol.values())
    # All-three matches first (Turtle Wealth's own "ADD/Super Performers"
    # bucket, minus the Outperformance leg this v1 doesn't compute yet),
    # then by how close to its own price ATH within that group.
    merged.sort(key=lambda r: (not r.get("all_three"), -(r.get("pct_off_ath") if r.get("pct_off_ath") is not None else -999)))
    for i, r in enumerate(merged, 1):
        r["rank"] = i

    return {"label": "Turtle Wealth — NSE 750", "push_rows": merged, "scanned": len(new_rows), "skipped": len(symbols) - len(new_rows)}, None


# ── benchmarkNse500 (shared cache) ───────────────────────────────────────
#
# Added 2026-09-14 ("since we have built a lot of pages, with reusable
# data and refreshing each takes more time individually, do you think
# its best we build a centralized database page, and other pages can
# easily use this page to fetch data") — the NSE 500 benchmark
# (^CRSLDX) was independently fetched by at least 2 screeners
# (Nifty500RelativeStrength, sectorAlpha) plus Turtle Wealth's
# alpha_52w, each hitting Yahoo Finance separately for the exact same
# data (sectorStockAlpha, despite the similar name, computes its own
# alpha vs each stock's SECTOR AVERAGE, not vs NSE 500 directly — it
# was never actually a benchmark-fetch duplicate, corrected here after
# first assuming it was). This is the first of two de-duplication
# targets (the user picked "#1+#2" — benchmark cache + NSE 750
# price-history cache — but scoped down to just #1 in THIS change; see
# this session's own conversation for why #2 is a deliberate follow-up,
# not bundled in here: it's 750 symbols' worth of OHLC history, a real
# storage-design question — folding it into this same shared
# `momentum_screeners` meta blob every other screener already reads/
# merges against risks bloating and slowing down ALL of them, which
# needs its own design pass, not a rushed add-on to this one).
#
# Stores BOTH daily (2 years, SEC_FETCH_YEARS-matching window — covers
# sectorAlpha's own r_1y lookback) and weekly (period="max" — covers
# Turtle Wealth's need for real multi-year history, not just 52 weeks)
# closes, tagged by an "interval" field on each row so a single
# screener/meta-key serves both shapes. Runs EARLY (10:18 UTC,
# vercel.json) — before every known consumer's own cron — so nothing
# reads a stale prior-day benchmark value.
#
# Migrated to read from here instead of independently fetching:
# sectorAlpha and Nifty500RelativeStrength (both wanted the exact
# `_rs_to_records`/`_sec_returns_for`-ready {"date","close"} record
# shape this cache stores verbatim — Nifty500RelativeStrength's own
# _rs_fetch_benchmark() did the identical yf.download the cache itself
# now does, so it was removed rather than left as unused dead code),
# and Turtle Wealth's alpha_52w (wanted weekly closes as a date-indexed
# Series — reconstructed from the cached weekly rows). Every known
# ^CRSLDX-fetching consumer in this file is migrated as of 2026-09-14.
def _run_benchmark_nse500_cache(symbols, name_map, sector_map):
    """Ignores symbols/name_map/sector_map (the NSE-750 universe) — this
    is a single-ticker cache refresh, not a per-stock scan."""
    rows = []
    try:
        daily_df = _sec_fetch_series(SEC_BENCHMARK_TICKER, (date.today() - timedelta(days=365 * SEC_FETCH_YEARS)).isoformat())
        for rec in _sec_to_records(daily_df):
            rows.append({"date": rec["date"], "close": rec["close"], "interval": "1d"})
    except Exception:
        pass
    try:
        weekly_df = yf.download(RS_BENCHMARK_TICKER, period="max", interval="1wk", progress=False, auto_adjust=True)
        if isinstance(weekly_df.columns, pd.MultiIndex):
            weekly_df.columns = weekly_df.columns.get_level_values(0)
        weekly_df = weekly_df[["Close"]].dropna()
        for d, c in weekly_df["Close"].items():
            rows.append({"date": d.date().isoformat(), "close": float(c), "interval": "1wk"})
    except Exception:
        pass

    if not rows:
        return None, "no benchmark data fetched from yfinance (both daily and weekly attempts failed)"
    return {"label": "NSE 500 Benchmark Cache", "push_rows": rows, "scanned": len(rows), "skipped": 0}, None


def _bench_cache_read(interval):
    """Shared read helper for every consumer migrated to this cache —
    opens its own short-lived connection (same established pattern
    reverseDcfScanNse750/turtleWealth already use for their own
    merge-on-read), filters to one interval, returns the plain
    {"date","close"} record list sorted ascending. Empty list (not an
    exception) if the cache hasn't run yet or came back empty — callers
    already handle "no benchmark data" gracefully today, same as before
    this cache existed."""
    conn = get_conn()
    try:
        all_screeners = get_meta(conn, "momentum_screeners", {})
    finally:
        conn.close()
    cached = all_screeners.get("benchmarkNse500", {}).get("rows", [])
    return sorted(({"date": r["date"], "close": r["close"]} for r in cached if r.get("interval") == interval), key=lambda r: r["date"])


# ── nse750PriceCache (shared cache) ──────────────────────────────────────
#
# Added 2026-09-14 ("hope all momentum pages and also other pages reuse
# the cache pages" / "how much time more can be saved" / "yes go
# ahead") — this is de-duplication target #2, deliberately deferred
# out of the benchmarkNse500 change (see that screener's own module
# comment for why: "it's 750 symbols' worth of OHLC history, a real
# storage-design question — folding it into this same shared
# momentum_screeners meta blob every other screener already reads/
# merges against risks bloating and slowing down ALL of them").
#
# 13 screeners independently ran their own chunked yfinance bulk
# download of the SAME NSE-750 universe's daily OHLCV history, just
# with different lookback windows (55 days to 5 years) and different
# column subsets (Close-only / +High+Low / +Open / +Volume) — audited
# live, ~16-17 min/day of duplicated fetch time, by far the largest
# remaining opportunity after the fundamentals cache. One is excluded:
# momentumPersonal fetches Chartink's own qualifying-symbol list, NOT
# the NSE-750 universe (Chartink covers the full NSE cash segment,
# a superset) — migrating it would silently drop any qualifying symbol
# outside NSE 750, so it keeps its own independent fetch.
#
# Design, given the storage-bloat risk flagged above: this cache gets
# its OWN dedicated meta key ("nse750PriceCache"), NOT nested inside
# the shared "momentum_screeners" blob every other screener read/
# rewrites — a 750-symbol x 5-year OHLCV dataset is tens of MB, and
# every one of the other 20+ screeners would otherwise pay to
# deserialize/reserialize it on every single run even though they
# never touch price data. The do_GET handler still unconditionally
# writes SOMETHING into "momentum_screeners" for this screener key too
# (that's baked into the shared handler, not worth a special-case
# branch there) — so push_rows below is deliberately just a tiny
# one-row status summary, not the bulk data.
#
# Stores 5 years (PRICE_CACHE_FETCH_YEARS — the longest window any
# migrated consumer needs: nseScreener/valueRsiTurnaround/
# grandfatherFatherSon) of full daily OHLCV, since _ms_fetch_daily's
# underlying yf.download call already pulls every column from Yahoo
# regardless of which ones a given caller keeps — fetching the union
# once costs no more time than fetching Close alone would have.
# Organized as {"data": {symbol: [[date, O, H, L, C, V], ...]}}
# (ascending, rounded) rather than flat rows-with-a-symbol-field: same
# total price data, but avoids repeating the symbol string on every
# single row, and lets a reader slice straight to the symbols it wants
# with a dict lookup instead of a full-table filter. No batching
# needed unlike reverseDcfScanNse750/turtleWealth/nse750Fundamentals —
# this is one bulk chunked yfinance download for the whole universe,
# not 750 rate-limited per-symbol Screener.in fetches, and that shape
# already runs comfortably inside the 300s cap today (nseScreener's own
# 5-year fetch measured 93.2s live) — so a single daily cron, full
# overwrite each run, same as benchmarkNse500.
#
# 2026-09-15 ("app is not updated with latest prices though it shows
# run completed") — investigated: the daily cron's own fetch step was
# fine (it ran, took ~200s), but the FINAL write kept dying with
# "SSL connection has been closed unexpectedly" — reproduced twice in
# a row manually, not a one-off flake. Root cause: the single
# "nse750PriceCache" value was one ~40MB JSON blob (750 symbols x 5yr
# OHLCV, ~820k rows) written in ONE parameterized query — almost
# certainly hitting a message-size limit somewhere in the connection
# path (a pooler in front of Postgres, most likely), not a code logic
# bug, so it failed the SAME way every single time rather than
# intermittently. This meant every one of the 13 consumer screeners
# below was silently reading yesterday's cached prices while their OWN
# "as_of" still updated (they ran fine — reading a cache is fast and
# doesn't touch the network) — "run completed" was true and
# meaningless at the same time.
#
# Fixed by sharding the write: PRICE_CACHE_NUM_SHARDS separate meta
# keys (nse750PriceCache_shard_0..N-1), each ~150 symbols / ~8MB, each
# written on its OWN short-lived connection — comfortably under
# whatever limit was being hit. "nse750PriceCache" itself is now just
# a tiny index (as_of, num_shards, symbols_cached, rows_total), same
# "tiny status summary" shape push_rows already used — _price_cache_read
# reads the index first, then merges every shard's data dict in memory
# before slicing to the requested symbols, so every one of the 13
# consumers needed zero changes.
PRICE_CACHE_FETCH_YEARS = 5
PRICE_CACHE_NUM_SHARDS = 5


def _run_nse750_price_cache(symbols, name_map, sector_map):
    """Ignores name_map/sector_map — a straight bulk OHLCV refresh of the
    NSE-750 universe, not a per-stock scan with derived fields."""
    start = (date.today() - timedelta(days=365 * PRICE_CACHE_FETCH_YEARS)).isoformat()
    daily = _ms_fetch_daily(symbols, start, need_ohlc=True, need_volume=True)
    if daily is None:
        return None, "no price data fetched from yfinance"

    by_symbol = {}
    total_rows = 0
    for sym, g in daily.groupby("symbol"):
        g = g.sort_values("date")
        rows = []
        for _, r in g.iterrows():
            vol = r.get("Volume")
            rows.append([
                r["date"].date().isoformat(),
                round(float(r["Open"]), 2),
                round(float(r["High"]), 2),
                round(float(r["Low"]), 2),
                round(float(r["Close"]), 2),
                int(vol) if pd.notna(vol) else None,
            ])
        if rows:
            by_symbol[sym] = rows
            total_rows += len(rows)

    if not by_symbol:
        return None, "no price data survived per-symbol grouping"

    # 2026-09-15 — sharded write, see this cache's own module comment
    # for why a single ~40MB blob kept failing. Symbols sorted first so
    # the same symbol always lands in the same shard run-to-run (not
    # load-bearing for correctness — _price_cache_read merges all
    # shards regardless — just keeps each shard's size stable/
    # predictable across days rather than shuffling on dict-ordering
    # quirks).
    as_of = date.today().isoformat()
    shard_symbols = sorted(by_symbol.keys())
    shards = [[] for _ in range(PRICE_CACHE_NUM_SHARDS)]
    for i, sym in enumerate(shard_symbols):
        shards[i % PRICE_CACHE_NUM_SHARDS].append(sym)

    for i, syms in enumerate(shards):
        shard_data = {sym: by_symbol[sym] for sym in syms}
        conn = get_conn()
        try:
            set_meta(conn, f"nse750PriceCache_shard_{i}", {"as_of": as_of, "data": shard_data})
        finally:
            conn.close()

    conn = get_conn()
    try:
        set_meta(conn, "nse750PriceCache", {
            "as_of": as_of, "num_shards": PRICE_CACHE_NUM_SHARDS,
            "symbols_cached": len(by_symbol), "rows_total": total_rows,
        })
    finally:
        conn.close()

    return {
        "label": "NSE 750 Daily Price Cache",
        "push_rows": [{"symbols_cached": len(by_symbol), "rows_total": total_rows, "as_of": date.today().isoformat()}],
        "scanned": len(by_symbol), "skipped": len(symbols) - len(by_symbol),
    }, None


_PRICE_CACHE_RAW = None  # module-level, memoized for the lifetime of ONE process/invocation only — see _price_cache_raw_data()
_PRICE_RAW_BY_SOURCE = {}  # source -> data, memoized per process
_PRICE_SOURCE_OVERRIDE = None  # bhavCompare flips this to run the same screener on both sources


def _price_source():
    """"yahoo" (the nse750PriceCache shards) unless meta bhav_price_source says
    "store" (the NSE-bhavcopy store, api/_bhav.py). 2026-10-02/03, step 2 of
    retiring the Yahoo price cache — default stays Yahoo until the comparison
    (bhavCompare) has shown the two agree."""
    if _PRICE_SOURCE_OVERRIDE:
        return _PRICE_SOURCE_OVERRIDE
    try:
        conn = get_conn()
        try:
            return (get_meta(conn, "bhav_price_source", {}) or {}).get("source", "yahoo")
        finally:
            conn.close()
    except Exception:
        return "yahoo"


def _price_cache_raw_data_for(source):
    global _PRICE_SOURCE_OVERRIDE
    prev, _PRICE_SOURCE_OVERRIDE = _PRICE_SOURCE_OVERRIDE, source
    try:
        return _price_cache_raw_data()
    finally:
        _PRICE_SOURCE_OVERRIDE = prev


def _price_cache_raw_data():
    """Dispatch to the Yahoo shards or the bhavcopy store. Any failure reading
    the store falls back to Yahoo, so flipping the source can never leave the
    screeners without prices."""
    source = _price_source()
    if source in _PRICE_RAW_BY_SOURCE:
        return _PRICE_RAW_BY_SOURCE[source]
    data = None
    if source == "store":
        try:
            from _bhav import store_price_data

            data = store_price_data([c[0] for c in _ms_get_universe_symbols()]) or None
            if data:
                # a store that stopped being fed (bhavStore failing) must not quietly serve old prices
                latest = max(rows[-1][0] for rows in data.values() if rows)
                if (date.today() - date.fromisoformat(latest)).days > 4:
                    data = None
        except Exception:
            data = None
        if data is None:
            source = "yahoo"
            if source in _PRICE_RAW_BY_SOURCE:
                return _PRICE_RAW_BY_SOURCE[source]
    if source == "yahoo_clean":
        # diagnostic only (bhavCompare): the Yahoo cache minus bars on dates the
        # NSE never traded (Yahoo prints flat, zero-volume bars on exchange holidays)
        store = _price_cache_raw_data_for("store")
        cal = {r[0] for rows in store.values() for r in rows}
        data = {sym: [r for r in rows if r[0] in cal or r[0] < min(cal)] for sym, rows in _price_cache_raw_data_yahoo().items()}
    if data is None:
        data = _price_cache_raw_data_yahoo()
    _PRICE_RAW_BY_SOURCE[source] = data
    return data


def _price_cache_raw_data_yahoo():
    """The raw {symbol: rows} dict behind nse750PriceCache's shards,
    loaded from Postgres and merged ONCE per process. Split out of
    _price_cache_read() 2026-09-18 ('do the technical cron
    consolidation first') — that function used to redo this same ~21MB,
    5-shard Postgres read on EVERY call, regardless of symbols/start/
    columns requested, so ~14 technical screeners each running as their
    own separate cron invocation meant 14x this identical read. Now
    memoized here: a fresh Vercel invocation is a fresh Python process
    (this global starts back at None every time), so there is no
    staleness risk across invocations — this only helps the NEW
    consolidated technicalBatch* runners, which call multiple screener
    functions (each internally calling _price_cache_read) within the
    SAME invocation and should only pay for the Postgres read once."""
    global _PRICE_CACHE_RAW
    if _PRICE_CACHE_RAW is not None:
        return _PRICE_CACHE_RAW
    # 2026-09-15 — reads the sharded cache (see its own module comment
    # for why it's sharded, not one value): the index key first to
    # learn how many shards exist, then every shard's own data dict,
    # merged into one {symbol: rows} dict before the unchanged
    # per-symbol slicing logic below.
    conn = get_conn()
    try:
        index = get_meta(conn, "nse750PriceCache", {})
    finally:
        conn.close()
    num_shards = index.get("num_shards", 0)
    data = {}
    for i in range(num_shards):
        conn = get_conn()
        try:
            shard = get_meta(conn, f"nse750PriceCache_shard_{i}", {})
        finally:
            conn.close()
        data.update(shard.get("data", {}))
    _PRICE_CACHE_RAW = data
    return data


def _price_cache_read(symbols, start_iso, need_hl=False, need_ohlc=False, need_volume=False):
    """Drop-in replacement for _ms_fetch_daily(symbols, start_iso, ...) —
    same signature, same returned shape (a DataFrame with a "date"
    column, the requested price columns, and a "symbol" column) — so
    every migrated consumer's downstream logic (groupby("symbol"),
    column access, etc.) needed zero changes, only this one line's
    function name swapped. Reads the WHOLE shared cache (memoized, see
    _price_cache_raw_data() above) then slices to just the requested
    symbols/window/columns in memory."""
    data = _price_cache_raw_data()
    if not data:
        return None

    cols = ["Open", "High", "Low", "Close"] if need_ohlc else (["Close", "High", "Low"] if need_hl else ["Close"])
    if need_volume:
        cols = cols + ["Volume"]

    frames = []
    for sym in symbols:
        rows = data.get(sym)
        if not rows:
            continue
        filtered = [r for r in rows if r[0] >= start_iso]
        if not filtered:
            continue
        df = pd.DataFrame(filtered, columns=["date", "Open", "High", "Low", "Close", "Volume"])
        df["date"] = pd.to_datetime(df["date"])
        df = df[["date"] + cols].dropna()
        if df.empty:
            continue
        df["symbol"] = sym
        frames.append(df)
    if not frames:
        return None
    combined = pd.concat(frames)
    return combined.reset_index(drop=True)


# ── top100UsStocks ───────────────────────────────────────────────────────
#
# Added 2026-09-14 — "add a new page for top 100 US Stocks, replicate
# and one more col with alpha over Nasdaq 100", from a screenshot of
# this file's own Strategic Alpha table (Close / 1D-1W-1M-3M-6M-1Y % /
# % vs 200D-50D-33W EMA / Trend). Reuses _sa_trend_row UNCHANGED (the
# same per-asset trend/return computation strategicAlpha/the Market
# Ratios rows already share) against a fixed large-cap US stock
# universe instead of India/global indices — same "duplicate a small
# per-row shape, don't fork the whole screener" precedent Market Ratios
# already set for itself.
#
# TOP100_US_STOCKS is a hand-picked snapshot of ~100 well-known US
# mega/large-caps (roughly the S&P 100 universe), NOT a live
# index-membership fetch — same convention GCE_ETF_UNIVERSE/
# SA_ASSET_UNIVERSE already use elsewhere in this file (S&P 100
# constituents actually change periodically; this is a point-in-time
# list, not something that self-updates). The NYSE/NASDAQ exchange tag
# on each TradingView link is best-effort, not individually verified
# per ticker — same "fix one-offs later" precedent those two universes'
# own module comments already set.
#
# alpha_1y (the "one more col" asked for) = the stock's own 1Y % return
# minus Nasdaq 100's (^NDX) 1Y % return over the same window — the same
# stock-minus-benchmark convention globalCountryEtfs' own alpha_1y
# column already uses, just a different benchmark index.
TOP100_US_BENCHMARK_TICKER = "^NDX"  # Nasdaq 100

TOP100_US_STOCKS = {
    "AAPL": ("Apple", "NASDAQ"), "MSFT": ("Microsoft", "NASDAQ"), "GOOGL": ("Alphabet", "NASDAQ"),
    "AMZN": ("Amazon", "NASDAQ"), "NVDA": ("Nvidia", "NASDAQ"), "META": ("Meta Platforms", "NASDAQ"),
    "TSLA": ("Tesla", "NASDAQ"), "BRK-B": ("Berkshire Hathaway", "NYSE"), "AVGO": ("Broadcom", "NASDAQ"),
    "LLY": ("Eli Lilly", "NYSE"), "JPM": ("JPMorgan Chase", "NYSE"), "V": ("Visa", "NYSE"),
    "UNH": ("UnitedHealth Group", "NYSE"), "XOM": ("Exxon Mobil", "NYSE"), "MA": ("Mastercard", "NYSE"),
    "COST": ("Costco Wholesale", "NASDAQ"), "HD": ("Home Depot", "NYSE"), "PG": ("Procter & Gamble", "NYSE"),
    "NFLX": ("Netflix", "NASDAQ"), "JNJ": ("Johnson & Johnson", "NYSE"), "BAC": ("Bank of America", "NYSE"),
    "ABBV": ("AbbVie", "NYSE"), "CRM": ("Salesforce", "NYSE"), "ORCL": ("Oracle", "NYSE"),
    "KO": ("Coca-Cola", "NYSE"), "CVX": ("Chevron", "NYSE"), "MRK": ("Merck", "NYSE"),
    # 2026-09-14 ("check tickers in the list as well, some do have
    # issues") — live-checked via TradingView symbol search: Walmart
    # now trades on NASDAQ, not NYSE (a real listing switch since this
    # snapshot's original best-effort guess).
    "WMT": ("Walmart", "NASDAQ"), "PEP": ("PepsiCo", "NASDAQ"), "ADBE": ("Adobe", "NASDAQ"),
    "AMD": ("Advanced Micro Devices", "NASDAQ"), "TMO": ("Thermo Fisher Scientific", "NYSE"),
    "LIN": ("Linde", "NASDAQ"), "ACN": ("Accenture", "NYSE"), "MCD": ("McDonald's", "NYSE"),
    "CSCO": ("Cisco Systems", "NASDAQ"), "ABT": ("Abbott Laboratories", "NYSE"), "WFC": ("Wells Fargo", "NYSE"),
    "DHR": ("Danaher", "NYSE"), "GE": ("GE Aerospace", "NYSE"), "DIS": ("Walt Disney", "NYSE"),
    "TXN": ("Texas Instruments", "NASDAQ"), "VZ": ("Verizon Communications", "NYSE"), "PM": ("Philip Morris International", "NYSE"),
    "NOW": ("ServiceNow", "NYSE"), "INTU": ("Intuit", "NASDAQ"), "IBM": ("IBM", "NYSE"),
    "CAT": ("Caterpillar", "NYSE"), "AMGN": ("Amgen", "NASDAQ"), "CMCSA": ("Comcast", "NASDAQ"),
    "QCOM": ("Qualcomm", "NASDAQ"), "SPGI": ("S&P Global", "NYSE"), "PFE": ("Pfizer", "NYSE"),
    "UNP": ("Union Pacific", "NYSE"), "AXP": ("American Express", "NYSE"), "GS": ("Goldman Sachs", "NYSE"),
    "RTX": ("RTX Corporation", "NYSE"), "LOW": ("Lowe's", "NYSE"), "HON": ("Honeywell", "NASDAQ"),
    "COP": ("ConocoPhillips", "NYSE"), "ISRG": ("Intuitive Surgical", "NASDAQ"), "T": ("AT&T", "NYSE"),
    "BKNG": ("Booking Holdings", "NASDAQ"), "ELV": ("Elevance Health", "NYSE"), "SYK": ("Stryker", "NYSE"),
    "MDT": ("Medtronic", "NYSE"), "BLK": ("BlackRock", "NYSE"), "ADP": ("Automatic Data Processing", "NASDAQ"),
    "MS": ("Morgan Stanley", "NYSE"), "SCHW": ("Charles Schwab", "NYSE"), "BSX": ("Boston Scientific", "NYSE"),
    "GILD": ("Gilead Sciences", "NASDAQ"), "DE": ("Deere & Company", "NYSE"), "TJX": ("TJX Companies", "NYSE"),
    "VRTX": ("Vertex Pharmaceuticals", "NASDAQ"), "MDLZ": ("Mondelez International", "NASDAQ"),
    "LMT": ("Lockheed Martin", "NYSE"), "ADI": ("Analog Devices", "NASDAQ"), "MU": ("Micron Technology", "NASDAQ"),
    # 2026-09-14 ("is sandisk not top 100?") — a real gap in the
    # original hand-picked snapshot: SanDisk (spun back out as its own
    # public company in 2025) has run from ~$90 to ~$1,544/share over
    # the past year on the same memory/NAND supercycle that's also
    # behind Micron's own huge move above — live-checked market cap
    # ~$226B, comfortably large-cap, no business being left out. Added
    # rather than swapping out an existing name (no live market-cap
    # check was run across the other 100 to justify cutting any one of
    # them) — this snapshot is now 101, not a hard promise of exactly
    # 100, same "fix one-offs as found" precedent the rest of this
    # file's own fixed-ticker universes already follow.
    "SNDK": ("SanDisk", "NASDAQ"),
    "C": ("Citigroup", "NYSE"), "PLD": ("Prologis", "NYSE"), "SBUX": ("Starbucks", "NASDAQ"),
    # 2026-09-14 ("check tickers in the list as well, some do have
    # issues") — MMC stopped returning any data on yfinance (get_info's
    # own longName came back None too — not a transient fetch glitch).
    # Live-checked via TradingView symbol search: Marsh & McLennan's
    # common stock now trades under MRSH (NYSE) — MMC still exists as a
    # symbol root but only for the company's bonds now (e.g. MMC.GG),
    # not the equity. Confirmed live: yfinance's MRSH returns real
    # recent daily bars, longName "Marsh & McLennan Companies, Inc.",
    # exchange NYQ (NYSE).
    "MRSH": ("Marsh & McLennan", "NYSE"), "AMT": ("American Tower", "NYSE"), "PGR": ("Progressive", "NYSE"),
    "REGN": ("Regeneron Pharmaceuticals", "NASDAQ"), "NEE": ("NextEra Energy", "NYSE"), "EOG": ("EOG Resources", "NYSE"),
    "ETN": ("Eaton", "NYSE"), "KLAC": ("KLA Corporation", "NASDAQ"), "PANW": ("Palo Alto Networks", "NASDAQ"),
    "SO": ("Southern Company", "NYSE"), "DUK": ("Duke Energy", "NYSE"), "CB": ("Chubb", "NYSE"),
    "CI": ("Cigna", "NYSE"), "EQIX": ("Equinix", "NASDAQ"), "APD": ("Air Products and Chemicals", "NYSE"),
    "FDX": ("FedEx", "NYSE"), "NKE": ("Nike", "NYSE"), "UPS": ("United Parcel Service", "NYSE"),
}


def _run_top100_us_stocks(symbols, name_map, sector_map):
    """Ignores symbols/name_map/sector_map (the NSE-750 universe) — this
    screener has its own fixed 100-US-stock universe, same pattern as
    strategicAlpha/sectorAlpha's own fixed-ticker-list screeners."""
    bench_hist = _gxc_fetch_history(TOP100_US_BENCHMARK_TICKER)
    bench_r_1y = _gxc_pct_return(bench_hist, 365)

    rows, skipped = [], []
    for ticker, (name, exch) in TOP100_US_STOCKS.items():
        hist = _gxc_fetch_history(ticker)
        tv_symbol = f"{exch}:{ticker.replace('-', '.')}"
        row = _sa_trend_row(name, ticker, tv_symbol, hist)
        if row is None:
            skipped.append(ticker)
            continue
        row["alpha_1y"] = None if row["r_1y"] is None or bench_r_1y is None else round(row["r_1y"] - bench_r_1y, 2)
        rows.append(row)

    rows.sort(key=lambda r: (r["alpha_1y"] is None, -(r["alpha_1y"] if r["alpha_1y"] is not None else -999)))
    for i, r in enumerate(rows, 1):
        r["rank"] = i
    return {"label": "Top 100 US Stocks", "push_rows": rows, "scanned": len(rows), "skipped": len(skipped)}, None


# ── technical cron consolidation ─────────────────────────────────────────
#
# Added 2026-09-18 ("do the technical cron consolidation first") — the
# Vercel usage-limit email ("approaching your limits... Fluid Active
# CPU") plus the "All Technicals" page design work surfaced that ~14
# separate technical-screener crons each independently re-read and
# re-parsed the WHOLE ~21MB nse750PriceCache from Postgres on every
# invocation (see _price_cache_raw_data()'s own comment) — genuine
# redundant work, not just redundant cron ENTRIES. Two batches, not
# one, because the underlying screeners aren't all on the same cadence
# for real reasons: myLongTermInvestingStrategy/weeklySignals/
# quantBollinger are WEEKLY-CANDLE screens by construction (their own
# signal only changes once a week), so merging them with the daily
# ones would either water down the weekly ones to daily noise or slow
# the daily ones to weekly — this keeps each screener's existing
# cadence exactly as it was, just consolidating same-cadence crons
# into one invocation apiece. sectorAlpha/momentumPersonal don't
# actually touch the price cache (sectorAlpha fetches a handful of
# sector ETFs directly, momentumPersonal only ~30-40 Chartink-matched
# tickers) but are folded into the daily batch anyway for the
# invocation-count reduction — their own fetch is cheap enough not to
# add meaningful runtime.
TECHNICAL_BATCH_DAILY = [
    "Nifty500RelativeStrength", "nseScreener", "sectorAlpha", "sectorStockAlpha",
    "maBreakout", "grandfatherFatherSon", "52wHigh", "52wLow", "volumeRockers",
    "momentumPersonal",
]
TECHNICAL_BATCH_WEEKLY = [
    "technicalSummary", "myLongTermInvestingStrategy", "weeklySignals", "smartMoney",
    "weekendInvesting", "quantBollinger", "valueRsiTurnaround", "allTimeHigh",
]
# The evening NSE-file chain, in dependency order inside ONE invocation: store the day's bhavcopy -> publish the
# all-stocks technicals -> patch the weekly DC/RSI patterns into them -> the scans that read what was published.
# As separate crons (13:30 store, 13:50 publish, 13:58-14:05 scans/patterns) nothing guaranteed that order — a late or
# skipped store run meant the publish/scans re-ran on yesterday's data, and a publish after the patterns wiped them.
# main (2026-11-22, one-page plan): only the day's NSE file and the single NSE-750 table (Chartist RS page). The rest of the old chain is paused; see paused_crons.json / git history.
BHAV_DAILY = ["bhavStore", "chartistRs", "ratioBoard"]

TECHNICAL_BATCHES = {
    "technicalBatchDaily": TECHNICAL_BATCH_DAILY,
    "technicalBatchWeekly": TECHNICAL_BATCH_WEEKLY,
    "bhavDaily": BHAV_DAILY,
}


SCREENER_RUNNERS = {
    "Nifty500RelativeStrength": _run_rs,
    "myLongTermInvestingStrategy": _run_ltis,
    "weeklySignals": _run_weekly_signals,
    "smartMoney": _run_smart_money,
    "weekendInvesting": _run_weekend_investing,
    "quantBollinger": _run_quant_bollinger,
    "nseScreener": _run_nse_screener,
    "sectorAlpha": _run_sector_alpha,
    "sectorStockAlpha": _run_sector_stock_alpha,
    "maBreakout": _run_ma_breakout,
    "valueRsiTurnaround": _run_value_rsi_turnaround,
    "grandfatherFatherSon": _run_grandfather_father_son,
    "52wHigh": _run_52w_high,
    "52wLow": _run_52w_low,
    "allTimeHigh": _run_all_time_high,
    "nse750WeeklyMaxSummary": _run_nse750_weekly_max_summary_cache,
    "momentumPersonal": _run_momentum_personal,
    "smeMomentum": _run_sme_momentum,
    "volumeRockers": _run_volume_rockers,
    "technicalSummary": _run_technical_summary,
    "globalCountryEtfs": _run_global_country_etfs,
    "globalCurrencies": _run_global_currencies,
    "ratesFx": _run_rates_fx,
    "bhavStore": _run_bhav_store,
    "ratioBoard": _run_ratio_board,
    "highYield": _run_high_yield,
    "pfFundamentals": _run_pf_fundamentals,
    "sharpeMomentum": _run_sharpe_momentum,
    "zoneWatch": _run_zone_watch,
    "smZone": _run_sm_zone,
    "bhavTechnicals": _run_bhav_technicals,
    "weeklyPatterns": _run_weekly_patterns,
    "businessRadar": _run_business_radar,
    "fintwit": _run_fintwit,
    "concallGuidance": _run_concall_guidance,
    "bhavResolve": _run_bhav_resolve,
    "bhavCompare": _run_bhav_compare,
    "bhavDiff": _run_bhav_diff,
    "fourPctScan": _run_four_pct_scan,
    "chartistRs": _run_chartist_rs,
    "foFlow": _run_fno_flow,
    "gapHold": _run_gap_hold,
    "pullBackMom": _run_pullback_mom,
    "uprunHold": _run_uprun_hold,
    "marketPulse": _run_market_pulse,
    "microcapMom": _run_microcap_mom,
    "indexDirectory": _run_index_directory,
    "bhavUseStore": _run_bhav_use_store,
    "bhavAth": _run_bhav_ath,
    "bhavUseYahoo": _run_bhav_use_yahoo,
    "strategicAlpha": _run_strategic_alpha,
    "goldVsBenchmarks": _run_gold_vs_benchmarks,
    "reverseDcfScanNse750": _run_reverse_dcf_scan_nse750,
    "fiiSectorTrend": _run_fii_sector_trend,
    "turtleWealth": _run_turtle_wealth_nse750,
    "benchmarkNse500": _run_benchmark_nse500_cache,
    "nse750Fundamentals": _run_nse750_fundamentals_cache,
    "nse750Technicals": _run_nse750_technicals_cache,
    "nse750TechDaily": _run_nse750_tech_daily,
    "nse750PriceCache": _run_nse750_price_cache,
    "top100UsStocks": _run_top100_us_stocks,
    "countryYields": _run_country_yields,
    "dbSize": _run_db_size,
    "dbVacuum": _run_db_vacuum,
}


class handler(BaseHTTPRequestHandler):
    def do_POST(self):
        if not require_auth(self):
            return
        body = read_json_body(self)
        if body.get("fintwit"):  # tweets pushed in for the Business page's Tweets tab (api/_fintwit.py)
            from _fintwit import ingest

            conn = get_conn()
            try:
                send_json(self, 200, {"ok": True, **ingest(conn, body.get("tweets") or [])})
            finally:
                conn.close()
            return
        screener = body.get("screener")
        if not isinstance(screener, str) or not screener:
            send_json(self, 400, {"error": "screener (string) is required"})
            return
        if not isinstance(body.get("rows"), list) or not isinstance(body.get("as_of"), str):
            send_json(self, 400, {"error": "as_of (string) and rows (list) are required"})
            return
        conn = get_conn()
        try:
            all_screeners = get_meta(conn, "momentum_screeners", {})
            all_screeners[screener] = {
                "label": body.get("label", screener),
                "as_of": body["as_of"],
                "rows": body["rows"],
            }
            set_meta(conn, "momentum_screeners", all_screeners)
            send_json(self, 200, {"ok": True, "count": len(body["rows"])})
        finally:
            conn.close()

    def do_GET(self):
        query = parse_qs(urlparse(self.path).query)
        # The hourly Telegram ping also accepts its OWN key (env HOURLY_PING_KEY, sent as `Authorization: Bearer <key>`), good for that one URL only:
        # an outside scheduler can hold it without ever holding CRON_SECRET (a sensitive variable Vercel will not show again) or a login cookie.
        ping_key = os.environ.get("HOURLY_PING_KEY", "")
        ping_ok = bool(ping_key) and bool((query.get("hourly_ping") or [None])[0]) and hmac.compare_digest(self.headers.get("Authorization", ""), f"Bearer {ping_key}")
        if not ping_ok and not is_authed_cron_or_cookie(self):
            send_json(self, 401, {"error": "unauthorized"})
            return

        # ?live_quotes=A,B,C — Yahoo live price + previous close for up to 200 NSE symbols (BSE as a fallback), for the Trade Desk page
        if (query.get("live_quotes") or [None])[0]:
            from concurrent.futures import ThreadPoolExecutor

            syms = [x.strip().upper() for x in query["live_quotes"][0].split(",") if x.strip()][:200]

            def one(sym):
                q = urllib.parse.quote(sym, safe="")
                for suffix in (".NS", ".BO"):
                    r = _rfx_live_quote(q + suffix)
                    if r:
                        return sym, {"price": r[1], "prev": r[2], "date": r[0].isoformat(), "day": round((r[1] / r[2] - 1) * 100, 2)}
                return sym, None

            with ThreadPoolExecutor(max_workers=16) as pool:
                out = dict(pool.map(one, syms))
            send_json(self, 200, {"quotes": {k: v for k, v in out.items() if v}})
            return

        # ?hourly_ping=1 — the hourly Telegram post (see _run_hourly_ping); called by an external hourly scheduler
        if (query.get("hourly_ping") or [None])[0]:
            out = _run_hourly_ping(dry=bool((query.get("dry") or [""])[0]), force=bool((query.get("force") or [""])[0]), card=(query.get("format") or ["card"])[0] != "text" and os.environ.get("PING_FORMAT", "card") != "text")
            send_json(self, 200 if out.get("ok") else 502, out)
            return

        # ?chart_symbol=... short-circuits before the screener dispatch
        # below — see _run_chart_data's own module comment for why this
        # isn't a registered SCREENER_RUNNERS entry.
        search = (query.get("symbol_search") or [None])[0]
        if search is not None:
            send_json(self, 200, {"results": _chart_symbol_search(search)})
            return

        zones_symbol = (query.get("chart_zones") or [None])[0]
        if zones_symbol:  # Charts -> Zones: demand / supply zones, only when switched on (api/_zones.py)
            from _zones import build as build_zones, long_history

            sym = _chart_plain_symbol(zones_symbol.strip().upper())
            tfs = "".join(c for c in "dwmqhy" if c in (query.get("tfs") or ["wm"])[0])
            from concurrent.futures import ThreadPoolExecutor

            need_long = bool(set(tfs) & set("mqhy"))
            with ThreadPoolExecutor(max_workers=4) as ex:  # the reads side by side
                f_weekly = ex.submit(_run_chart_data, sym, "5y", "w")
                f_daily = ex.submit(_run_chart_data, sym, "5y", "d") if "d" in tfs else None
                f_long = ex.submit(long_history, f"{sym}.NS", "1mo") if need_long else None
                f_long_w = ex.submit(long_history, f"{sym}.NS", "1wk") if "w" in tfs else None
                weekly = f_weekly.result()
                daily = f_daily.result() if f_daily else None
                long = f_long.result() if f_long else []
                long_w = f_long_w.result() if f_long_w else []
            if weekly is None:
                send_json(self, 404, {"error": f"No price data for {sym}"})
                return
            if weekly.get("bse_only"):
                long = long_history(f"{sym}.BO", "1mo") if need_long else long
                long_w = long_history(f"{sym}.BO", "1wk") if "w" in tfs else long_w
            send_json(self, 200, {"symbol": sym, **build_zones(tfs, (daily or {}).get("bars") or [], weekly["bars"], long, long_w)})
            return

        chart_symbol = (query.get("chart_symbol") or [None])[0]
        if chart_symbol:
            range_param = (query.get("range") or ["2y"])[0]
            if range_param not in CHART_RANGE_WEEKS:
                range_param = "2y"
            tf_param = (query.get("tf") or ["w"])[0]
            if tf_param not in CHART_RANGE_BARS:
                tf_param = "w"
            chart = _run_chart_data(chart_symbol.upper(), range_param, tf_param, _chart_ind_params((query.get("ind") or [""])[0]))
            if chart is None:
                send_json(self, 502, {"error": f"chart data fetch failed for {chart_symbol}"})
            else:
                send_json(self, 200, {"symbol": chart_symbol.upper(), "range": range_param, "bars": chart["bars"], "levels": chart["levels"], **({"exchange": "BSE"} if chart.get("bse_only") else {})})
            return

        # ?bhav_technicals=1 — the all-stocks technicals published by
        # bhavTechnicals, kept out of the shared momentum_screeners blob
        # (every cron rewrites that whole blob; ~3,000 rows would double it).
        if (query.get("bhav_technicals") or [None])[0]:
            conn = get_conn()
            try:
                payload = get_meta(conn, "bhav_technicals", None)
            finally:
                conn.close()
            if payload and payload.get("rows"):
                # fields the page never reads (bars, per-row as_of, raw volume): ~10% of the bytes
                payload = {**payload, "rows": [{k: v for k, v in r.items() if k not in ("bars", "as_of", "volume")} for r in payload["rows"]]}
            # changes once a day: let the browser reuse it for 5 min and revalidate in the background after that
            send_json(self, 200, payload or {"ok": False, "reason": "not published yet", "rows": []}, extra_headers={"Cache-Control": "private, max-age=60"})  # no stale-while-revalidate: it let a browser show a day-old copy after a refresh
            return

        # ?concall_guidance=1 — management guidance lines parsed from concall transcripts (api/_concall.py)
        if (query.get("concall_guidance") or [None])[0]:
            from _concall import feed as concall_feed

            conn = get_conn()
            try:
                payload = concall_feed(conn)
            finally:
                conn.close()
            send_json(self, 200, payload, extra_headers={"Cache-Control": "private, max-age=300, stale-while-revalidate=3600"})
            return

        # ?fintwit=1 — the stored tweets of the followed accounts (api/_fintwit.py)
        if (query.get("fintwit") or [None])[0]:
            from _fintwit import feed

            conn = get_conn()
            try:
                payload = feed(conn)
            finally:
                conn.close()
            send_json(self, 200, payload, extra_headers={"Cache-Control": "private, max-age=120, stale-while-revalidate=3600"})
            return

        # ?business_profile=SYMBOL — one company's Screener.in business profile (cached 7 days in meta)
        prof_sym = (query.get("business_profile") or [None])[0]
        if prof_sym:
            from _business import fetch_profile

            try:
                send_json(self, 200, fetch_profile(prof_sym.strip().upper()), extra_headers={"Cache-Control": "private, max-age=600"})
            except Exception as e:
                send_json(self, 502, {"error": f"profile fetch failed: {e}"})
            return

        # ?business_radar=1 — the Business Radar page's accumulated news/catalyst items (api/_business.py)
        if (query.get("business_radar") or [None])[0]:
            conn = get_conn()
            try:
                payload = get_meta(conn, "business_radar", None)
                wl_syms = set((get_meta(conn, "watchlist", {"tickers": []}) or {}).get("tickers") or [])
                hold_syms = {r.get("symbol") for r in (((get_meta(conn, "momentum_screeners", {}) or {}).get("portfolioAllocation") or {}).get("rows") or [])}
            finally:
                conn.close()
            one = (query.get("symbol") or [None])[0]
            if one:  # full items (with their links) for one company, loaded when its row is expanded
                send_json(self, 200, {"items": ((payload or {}).get("items") or {}).get(one, [])})
                return
            if payload:
                # the list view gets the newest 25 per company and only the newest one's link: the links dominate the size
                slim = {}
                for s_, its in (payload.get("items") or {}).items():
                    keep_links = s_ in wl_syms or s_ in hold_syms  # alerts need the links of the stocks you own/watch
                    # the Guidance tab links every headline that reads like guidance (same patterns as src/lib/guidance.ts)
                    slim[s_] = [({**i} if (k == 0 or keep_links or _looks_like_guidance(i.get("t", ""))) else {kk: vv for kk, vv in i.items() if kk != "u"}) for k, i in enumerate(its[:25])]
                payload = {k: v for k, v in payload.items() if k not in ("checked", "items", "sector_cache")}
                payload["items"] = slim
            send_json(self, 200, payload or {"items": {}, "names": {}, "as_of": None}, extra_headers={"Cache-Control": "private, max-age=300, stale-while-revalidate=3600"})
            return

        screener = (query.get("screener") or [None])[0]
        batch_names = TECHNICAL_BATCHES.get(screener)
        runner = None if batch_names is not None else SCREENER_RUNNERS.get(screener)
        if batch_names is None and runner is None:
            send_json(self, 400, {"error": f"?screener= must be one of {sorted(SCREENER_RUNNERS)} or {sorted(TECHNICAL_BATCHES)}"})
            return

        limit = None
        if query.get("limit"):
            try:
                limit = int(query["limit"][0])
            except ValueError:
                limit = None
        # offset — added 2026-09-12 for reverseDcfScanNse750's batched
        # crons (750 individual Screener.in fetches can't fit in one
        # Vercel invocation's 300s ceiling, so it's split into ~10
        # daily cron slots, each covering its own slice of the
        # universe via offset+limit — see that screener's own module
        # comment for the merge-on-read logic that stitches the
        # batches back into one full dataset). Every other screener
        # keeps working exactly as before: offset defaults to 0.
        offset = 0
        if query.get("offset"):
            try:
                offset = int(query["offset"][0])
            except ValueError:
                offset = 0

        start_t = time.monotonic()
        try:
            constituents = _ms_get_universe_symbols()
        except Exception as e:
            send_json(self, 502, {"error": f"NSE universe fetch failed: {e}"})
            return
        symbols = [c[0] for c in constituents]
        name_map = {c[0]: c[1] for c in constituents}
        sector_map = {c[0]: c[2] for c in constituents}
        if offset:
            symbols = symbols[offset:]
        if limit:
            symbols = symbols[:limit]

        if batch_names is not None:
            # 2026-09-18 ("do the technical cron consolidation first") —
            # runs every screener in this batch within ONE invocation,
            # sharing the memoized price-cache read (_price_cache_raw_data)
            # across all of them instead of each running as its own
            # separate cron and independently re-reading it. Each
            # screener still writes to its OWN existing meta key below —
            # zero frontend changes, every page reads exactly as before.
            # A single screener's own failure doesn't abort the rest of
            # the batch (per_screener records its own error instead).
            per_screener = {}
            conn = get_conn()
            try:
                all_screeners = get_meta(conn, "momentum_screeners", {})
            finally:
                conn.close()
            for name in batch_names:
                t0 = time.monotonic()
                sub_runner = SCREENER_RUNNERS[name]
                try:
                    result, err = sub_runner(symbols, name_map, sector_map)
                except Exception as e:
                    result, err = None, str(e)
                if err or result is None:
                    per_screener[name] = {"ok": False, "error": err or "unknown error", "elapsed_s": round(time.monotonic() - t0, 1)}
                    continue
                all_screeners[name] = {
                    "label": result["label"],
                    "as_of": date.today().isoformat(),
                    "rows": result["push_rows"],
                    **(result.get("extra") or {}),
                }
                per_screener[name] = {
                    "ok": True, "scanned": result["scanned"], "skipped": result["skipped"],
                    "pushed": len(result["push_rows"]), "elapsed_s": round(time.monotonic() - t0, 1),
                }
            conn = get_conn()
            try:
                set_meta(conn, "momentum_screeners", all_screeners)
            finally:
                conn.close()

            send_json(self, 200, {
                "ok": True,
                "batch": screener,
                "universe": len(symbols),
                "elapsed_s": round(time.monotonic() - start_t, 1),
                "screeners": per_screener,
            })
            return

        try:
            result, err = runner(symbols, name_map, sector_map)
        except Exception as e:
            send_json(self, 502, {"error": f"{screener} failed: {e}"})
            return
        if err:
            send_json(self, 502, {"error": err})
            return

        conn = get_conn()
        try:
            all_screeners = get_meta(conn, "momentum_screeners", {})
            all_screeners[screener] = {
                "label": result["label"],
                "as_of": date.today().isoformat(),
                "rows": result["push_rows"],
                **(result.get("extra") or {}),
            }
            set_meta(conn, "momentum_screeners", all_screeners)
        finally:
            conn.close()

        send_json(self, 200, {
            "ok": True,
            "screener": screener,
            "universe": len(symbols),
            "scanned": result["scanned"],
            "skipped": result["skipped"],
            "pushed": len(result["push_rows"]),
            "elapsed_s": round(time.monotonic() - start_t, 1),
        })
