"""POST /api/refresh_price — lightweight price-only refresh for one
ticker (current_price/pe_ratio/market_cap_cr/week52_high), merged onto
the existing stored record rather than replacing it. Called per-ticker
from the frontend with limited concurrency (see Summary.tsx's
"Refresh all prices") instead of one long server-side loop — keeps each
call comfortably inside a serverless function's timeout and refreshes
the whole ledger in parallel rather than one ticker at a time.

GET /api/refresh_price — the same price-only refresh, but for EVERY
ticker in the ledger, one at a time, triggered by Vercel Cron (see
vercel.json's "crons") instead of a browser click — daily, 3:45 PM IST
(shortly after NSE market close; moved 2026-09-04 from 5:00 AM IST the
next day — Watchlist/NSE Screener were showing the prior day's close
for most of the trading day since that's when this and the other daily
screener crons used to fire), so prices are fresh the same evening
regardless of whether any machine of Harish's is awake. Folded into
this file rather than its own
cron_refresh_prices.py (a separate file was the original design, but
the Hobby plan's 12-Serverless-Functions-per-deployment cap was
already maxed out — hit live 2026-08-30 deploying that as a 13th file)
— auth is the only thing that differs: see _cron_auth.py, checked here
instead of the usual cookie gate since cron requests carry no browser
cookie."""
import os
import sys
import time

import psycopg2.extras
from http.server import BaseHTTPRequestHandler
from urllib.parse import parse_qs, urlparse

# See login.py's comment on this line — Vercel's Python runtime doesn't
# put this file's own directory on sys.path, so sibling `_xxx` imports
# fail without it.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from _cron_auth import is_authed_cron_or_cookie
from _db import bump as _db_bump, get_all_json, get_conn, get_json, get_meta, set_meta, upsert_json
from _http import read_json_body, require_auth, send_json
from _screener_fetch import fetch_price_only


# Allocation row field <- bhav_technicals field (same definitions the PF update uses: weekly-bar returns, OHLC4 EMAs)
_PF_TECH = {"day_change_pct": "change_pct", "pct_1w": "w_pct_1w", "pct_1m": "w_pct_1m", "pct_3m": "w_pct_3m", "pct_6m": "w_pct_6m", "pct_1y": "yearly_pct",
            "pct_20d_ema": "pct_20d_ema", "pct_50d_ema": "pct_50d_ema", "pct_200d_ema": "pct_200d_ema", "pct_33w_ema": "pct_33w_ema",
            "pct_from_ath": "pct_from_ath", "pct_from_52w_high": "pct_from_52w_high"}


def _reprice_allocation(conn):
    """2026-11-29 ("why portfolio-allocation dont take latest values"): the Allocation page keeps its own copy, written at the last PF update. Bring each holding's price and technical columns up to the
    latest published technicals (bhav_technicals, rebuilt by the evening job just before this refresh), recompute P&L % from the saved average price, and re-weight: new weight proportional to
    old weight x (new price / old price), same total. That holds only while the QUANTITIES are unchanged - a buy or sell still needs a PF update (quantities are never stored).
    A holding with no technicals, a >33% jump (possible split) or a PF update newer than the technicals is left as it is. Returns how many rows moved."""
    import json as _json

    with conn.cursor() as cur:
        cur.execute("SELECT data->'portfolioAllocation' FROM meta WHERE key = 'momentum_screeners'")
        got = cur.fetchone()
    blob = got[0] if got else None
    tech = {r.get("symbol"): r for r in ((get_meta(conn, "bhav_technicals", {}) or {}).get("rows") or [])}
    rows = (blob or {}).get("rows") or []
    if not rows or not tech:
        return 0
    total = sum(r.get("pct_of_portfolio") or 0 for r in rows)
    factor, moved, latest = {}, 0, None
    for i, r in enumerate(rows):
        t = tech.get(r.get("symbol"))
        factor[i] = 1.0
        have = r.get("price_as_of") or r.get("as_of") or ""
        if not t or not t.get("price") or not r.get("price") or str(t.get("as_of") or "") <= str(have):
            continue
        ratio = t["price"] / r["price"]
        if not 0.75 <= ratio <= 1.33:
            continue
        factor[i] = ratio
        r["price"], r["price_as_of"] = t["price"], t["as_of"]
        for dst, src in _PF_TECH.items():
            if t.get(src) is not None:
                r[dst] = t[src]
        if t.get("pct_33w_ema") is not None:
            r["above_ema33w"] = t["pct_33w_ema"] > 0
        if r.get("avg_price"):
            r["pnl_pct"] = round((r["price"] / r["avg_price"] - 1) * 100, 2)
        if r.get("market_cap_cr"):
            r["market_cap_cr"] = round(r["market_cap_cr"] * ratio)
        moved += 1
        latest = max(latest or "", t["as_of"])
    if not moved:
        return 0
    raw = [(r.get("pct_of_portfolio") or 0) * factor[i] for i, r in enumerate(rows)]
    scale = total / sum(raw) if sum(raw) else 1.0
    for r, w in zip(rows, raw):
        r["pct_of_portfolio"] = round(w * scale, 2)
    rows.sort(key=lambda r: -(r.get("pct_of_portfolio") or 0))
    for i, r in enumerate(rows, 1):
        r["rank"] = i
    blob["prices_as_of"] = latest
    with conn.cursor() as cur:
        cur.execute("UPDATE meta SET data = jsonb_set(data, '{portfolioAllocation}', %s::jsonb) WHERE key = 'momentum_screeners'", (_json.dumps(blob),))
    conn.commit()
    _db_bump()
    return moved


def _refresh_from_store(conn, stocks, tickers):
    """2026-11-22 ("switch price refresh to NSE file"): update every ledger stock's price from the daily NSE file already stored by bhavStore, instead of visiting each company's Screener page
    (264 s on Render for 51 of 190 stocks). current_price = the latest stored close; market cap and P/E move in proportion (shares and trailing EPS do not change between results);
    the 52-week high is raised if a newer high was made. A move outside [0.75, 1.33] in one go may be a split or bonus (stored prices are raw): that stock is left alone and listed under `check`.
    Returns the result dict (same shape as the Screener sweep, plus source / as_of / check / not_in_store)."""
    from datetime import date, timedelta

    from _bhav import load_frame

    # the Guidance Value page keeps its own price per company (guidanceValuation = held, guidanceScan750 = not held): refresh those from the same file
    with conn.cursor() as cur:
        cur.execute("SELECT data->'guidanceValuation', data->'guidanceScan750' FROM meta WHERE key = 'momentum_screeners'")
        gv = cur.fetchone() or (None, None)
    gblobs = {"guidanceValuation": gv[0], "guidanceScan750": gv[1]}
    gsyms = {r.get("symbol") for b in gblobs.values() for r in ((b or {}).get("rows") or []) if r.get("symbol")}
    df = load_frame(conn, (date.today() - timedelta(days=21)).isoformat(), symbols=set(tickers) | gsyms)
    if df.empty:
        return None
    last = df.sort_values(["symbol", "date"]).groupby("symbol", sort=False).tail(1).set_index("symbol")
    hi = df.groupby("symbol", sort=False)["h"].max()
    as_of = df["date"].max().date().isoformat()
    ok, check, missing, updates = 0, [], [], []
    for t in tickers:
        st = stocks.get(t) or {}
        if t not in last.index:
            missing.append(t)
            continue
        new, old = float(last.at[t, "c"]), st.get("current_price")
        if not new > 0:
            continue
        if old and not 0.75 <= new / old <= 1.33:
            check.append({"ticker": t, "old": old, "new": round(new, 2)})
            continue
        r = (new / old) if old else None
        upd = {**st, "current_price": round(new, 2), "price_as_of": str(last.at[t, "date"].date())}
        if r and st.get("market_cap_cr"):
            upd["market_cap_cr"] = round(st["market_cap_cr"] * r)
        if r and st.get("pe_ratio"):
            upd["pe_ratio"] = round(st["pe_ratio"] * r, 1)
        if t in hi.index and (st.get("week52_high") is None or float(hi[t]) > st["week52_high"]):
            upd["week52_high"] = round(float(hi[t]), 2)
        updates.append((t, psycopg2.extras.Json(upd)))
        ok += 1
    if updates:  # ONE statement for all rows (a round trip per stock cost ~0.5 s each against the hosted database)
        with conn.cursor() as cur:
            psycopg2.extras.execute_values(
                cur, "INSERT INTO stocks (ticker, data, updated_at) VALUES %s ON CONFLICT (ticker) DO UPDATE SET data = EXCLUDED.data, updated_at = now()",
                updates, template="(%s, %s, now())")
        conn.commit()
        _db_bump()
    g_ok = 0
    for key, blob in gblobs.items():
        if not blob:
            continue
        for row in blob.get("rows") or []:
            sym = row.get("symbol")
            if sym not in last.index or not float(last.at[sym, "c"]) > 0:
                continue
            new, old = float(last.at[sym, "c"]), row.get("price")
            if old and not 0.75 <= new / old <= 1.33:
                continue
            if old and row.get("pe_now"):
                row["pe_now"] = round(row["pe_now"] * new / old, 1)
            row["price"], row["price_as_of"] = round(new, 2), str(last.at[sym, "date"].date())
            g_ok += 1
        blob["prices_as_of"] = as_of
    if any(gblobs.values()):
        import json as _json
        with conn.cursor() as cur:
            for key, blob in gblobs.items():
                if blob:
                    cur.execute("UPDATE meta SET data = jsonb_set(data, %s, %s::jsonb) WHERE key = 'momentum_screeners'", ("{" + key + "}", _json.dumps(blob)))
        conn.commit()
        _db_bump()
    try:
        pf_moved = _reprice_allocation(conn)
    except Exception as e:  # the ledger prices above are already saved
        conn.rollback()
        pf_moved = f"failed: {str(e)[:120]}"
    return {"allocation_rows_updated": pf_moved, "at": time.strftime("%Y-%m-%d %H:%M:%S"), "source": "nse_store", "as_of": as_of, "total": len(tickers), "ok": ok, "failed": [], "skipped": [], "check": check, "not_in_store": missing, "guidance_rows_updated": g_ok}

CRON_DELAY_SECONDS = 1.5  # gap between tickers on the full-ledger cron sweep — the "slowly" part
CRON_TIME_BUDGET_SECONDS = 260  # stop with headroom under the 300s function cap


class handler(BaseHTTPRequestHandler):
    def do_POST(self):
        if not require_auth(self):
            return
        body = read_json_body(self)
        ticker = (body.get("ticker") or "").strip()
        if not ticker:
            send_json(self, 400, {"error": "ticker is required"})
            return
        price_data, err = fetch_price_only(ticker)
        if err:
            send_json(self, 502, {"error": err})
            return
        conn = get_conn()
        try:
            existing = get_json(conn, "stocks", ticker) or {}
            merged = {**existing, **price_data}
            upsert_json(conn, "stocks", ticker, merged)
            send_json(self, 200, {"stock": merged})
        finally:
            conn.close()

    def do_GET(self):
        if not is_authed_cron_or_cookie(self):
            send_json(self, 401, {"error": "unauthorized"})
            return

        limit = None
        query = parse_qs(urlparse(self.path).query)
        if query.get("limit"):
            try:
                limit = int(query["limit"][0])
            except ValueError:
                limit = None

        start = time.monotonic()
        conn = get_conn()
        try:
            stocks = get_all_json(conn, "stocks")
            tickers = sorted(stocks.keys())
            if limit:
                tickers = tickers[:limit]
            total = len(tickers)

            if (query.get("source") or ["store"])[0] != "screener":  # default: the stored NSE file; ?source=screener = the old per-company Screener sweep
                res = _refresh_from_store(conn, stocks, tickers)
                if res is not None:
                    set_meta(conn, "last_refresh", {**get_meta(conn, "last_refresh", {}), "prices": res})
                    send_json(self, 200, {"ok": True, **res})
                    return

            ok, failed, skipped = 0, [], []
            for i, ticker in enumerate(tickers):
                if time.monotonic() - start > CRON_TIME_BUDGET_SECONDS:
                    skipped = tickers[i:]
                    break
                price_data, err = fetch_price_only(ticker)
                if err:
                    failed.append({"ticker": ticker, "error": err})
                else:
                    upsert_json(conn, "stocks", ticker, {**stocks.get(ticker, {}), **price_data})
                    ok += 1
                if i < total - 1:
                    time.sleep(CRON_DELAY_SECONDS)

            result = {
                "at": time.strftime("%Y-%m-%d %H:%M:%S"),
                "total": total, "ok": ok, "failed": failed, "skipped": skipped,
            }
            set_meta(conn, "last_refresh", {**get_meta(conn, "last_refresh", {}), "prices": result})
            send_json(self, 200, {"ok": True, **result})
        finally:
            conn.close()
