"""Sharpe Momentum -> Momo India Screener's public Trade log (backtest #1), all pages, saved to src/data/momoTrades.json.
The page is public (no login) and loads its trade log through its own paged JSON feed (Inertia partial reload, 100 trades a page); this reads that feed the
way the page does. Manual only (weekend): .venv/bin/python scripts/fetch_momo_trades.py
Row layout (compact, newest first): [date, symbol, type, reason, detail, qty, raw_price, adj_price, gross, charges, net, pnl, pnl_pct]
"""
import json, re, html, sys, time
from datetime import date
from pathlib import Path
import requests

ROOT = Path(__file__).resolve().parent.parent
URL = "https://momoindiascreener.in/public-backtests/1"
Q = {"benchmark": "nifty-midcap150-momentum-50"}
H = {"User-Agent": "Mozilla/5.0"}

page = requests.get(URL, params=Q, headers=H, timeout=40)
page.raise_for_status()
d = json.loads(html.unescape(re.search(r'data-page="([^"]+)"', page.text).group(1)))
version = d["version"]
hdr = {**H, "X-Inertia": "true", "X-Inertia-Version": version, "X-Inertia-Partial-Component": "Backtests/Show", "X-Inertia-Partial-Data": "trades,tradeLogSummary",
       "X-Requested-With": "XMLHttpRequest", "Accept": "text/html, application/xhtml+xml"}
rows, summary, p, last = [], None, 1, 1
while p <= last:
    r = requests.get(URL, params={**Q, "trades_page": p}, headers=hdr, timeout=60)
    r.raise_for_status()
    pr = r.json()["props"]
    t = pr["trades"]
    summary = pr["tradeLogSummary"]
    last = t["last_page"]
    for x in t["data"]:
        rows.append([x["date"][:10], x["symbol"], x["trade_type"], x["reason_category"], x["reason"], x["quantity"], float(x["raw_price"]), float(x["price"]),
                     float(x["gross_amount"]), float(x["total_charges"]), float(x["net_amount"]),
                     None if x["realized_pnl"] is None else float(x["realized_pnl"]), None if x["realized_pnl_pct"] is None else float(x["realized_pnl_pct"])])
    p += 1
    time.sleep(0.4)
if len(rows) != summary["total"]:
    sys.exit(f"read {len(rows)} trades but the page says {summary['total']}: not saved")
out = {"source": URL, "read": date.today().isoformat(), "total": summary["total"], "buys": summary["buys"], "sells": summary["sells"], "reasons": summary["reasons"], "rows": rows}
(ROOT / "src/data/momoTrades.json").write_text(json.dumps(out, separators=(",", ":")))
print(len(rows), "trades,", rows[0][0], "to", rows[-1][0], "->", (ROOT / "src/data/momoTrades.json").stat().st_size // 1024, "KB")
