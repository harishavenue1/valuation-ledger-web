"""Weekend update of Fundoo -> "Dividend yield > 3%", run from the Mac: TradingView refuses Render's server, so only this picks up new candidates.
    .venv/bin/python scripts/update_high_yield.py
Reads DATABASE_URL from .env.local and writes straight to the app's database. Not scheduled."""
import os
import sys
from datetime import date

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
for line in open(os.path.join(ROOT, ".env.local")):
    if "=" in line and not line.startswith("#"):
        k, v = line.strip().split("=", 1)
        os.environ.setdefault(k, v.strip('"'))
sys.path.insert(0, os.path.join(ROOT, "api"))

from _db import get_conn, get_meta, set_meta  # noqa: E402
from _high_yield import build  # noqa: E402

rows, extra = build(budget_s=600)
if not rows:
    sys.exit(f"Nothing confirmed; the saved list was left as it is. {extra}")
conn = get_conn()
try:
    screeners = get_meta(conn, "momentum_screeners", {})
    screeners["highYield"] = {"label": "Dividend yield > 3%", "as_of": date.today().isoformat(), "rows": rows, **extra}
    set_meta(conn, "momentum_screeners", screeners)
finally:
    conn.close()
print(f"{len(rows)} companies above 3% (of {extra['shortlisted']} candidates, list of {extra['list_date']}"
      f"{', SAVED list: TradingView refused' if extra['list_saved'] else ''}); read {extra['read_now']} from Screener, {extra['waiting']} still waiting.")
