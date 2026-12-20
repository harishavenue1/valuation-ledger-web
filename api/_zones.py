"""Charts -> Zones (2026-12-20, "can we build this indicator" — an automatic demand / supply zone tool like GTF's).

The standard leg-base-leg method, written from the public description of it (GTF does not publish its own rules):
  exciting candle  body more than half its range; a boring (base) candle is half or less
  zone             a leg-in (exciting), 1 to 6 base candles, then a leg-out (exciting) closing beyond the whole base
  demand           leg-out up: drop-base-rally (DBR) or rally-base-rally (RBR)
  supply           leg-out down: rally-base-drop (RBD) or drop-base-drop (DBD)
  lines            proximal = the base bodies' edge nearest price; distal = the far wick of base + leg-out (+ leg-in for a reversal)
  departure        price must travel at least twice the zone's height before coming back
  status           fresh = never revisited, tested N = revisited N times, gone once a close goes past the distal line
  volume           shown, never used to drop a zone: the biggest volume on the move away (and the base's average),
                   each against the average of the 20 candles before the leg-out
Underscore-prefixed: a helper module, not an API route.
"""
import time
from datetime import date, datetime, timedelta

import requests

MAX_BASE = 6
MIN_DEPARTURE = 2.0  # times the zone's height
KEEP = 8  # nearest zones per side and timeframe (the chart can filter further)
VOL_LOOK = 20  # candles of normal volume before the leg-out
_EPOCH = datetime(1970, 1, 1)
_LONG = {}  # {ticker: (fetched_at, rows)} long monthly history, small and bounded


def _exciting(r):
    _, o, h, l, c = r[:5]
    return h > l and abs(c - o) > 0.5 * (h - l)


def volume_ratios(rows, k, base, last):
    """(move away, base) volume against normal; None without at least 10 earlier candles that traded."""
    before = [r[5] for r in rows[max(0, k - VOL_LOOK):k] if len(r) > 5 and r[5]]
    if len(before) < 10:
        return None, None
    normal = sum(before) / len(before)
    up = rows[k][4] > rows[k][1]
    move, m = [], k
    while m <= last and _exciting(rows[m]) and (rows[m][4] > rows[m][1]) == up:  # the leg-out and the strong candles that follow it
        move.append(rows[m][5] if len(rows[m]) > 5 else 0)
        m += 1
    calm = [b[5] for b in base if len(b) > 5 and b[5]]
    return (round(max(move) / normal, 1) if move and max(move) else None), (round(sum(calm) / len(calm) / normal, 1) if calm else None)


def detect(rows, forming=False):
    """rows: [(epoch, o, h, l, c, v)] oldest first. forming: the last candle is still open, so it cannot complete a zone."""
    n = len(rows)
    last_legout = n - 2 if forming else n - 1
    out = []
    i = 0
    while i < n - 2:
        if not _exciting(rows[i]):
            i += 1
            continue
        k = i + 1
        while k < n and k - i - 1 < MAX_BASE and not _exciting(rows[k]):
            k += 1
        base = rows[i + 1:k]
        if not base or k > last_legout or not _exciting(rows[k]):
            i += 1
            continue
        leg_in, leg_out = rows[i], rows[k]
        up = leg_out[4] > leg_out[1]
        if up and leg_out[4] > max(b[2] for b in base):
            kind, reversal = "demand", leg_in[4] < leg_in[1]
            pattern = "DBR" if reversal else "RBR"
            proximal = max(max(b[1], b[4]) for b in base)
            distal = min(x[3] for x in [*base, leg_out, *([leg_in] if reversal else [])])
        elif not up and leg_out[4] < min(b[3] for b in base):
            kind, reversal = "supply", leg_in[4] > leg_in[1]
            pattern = "RBD" if reversal else "DBD"
            proximal = min(min(b[1], b[4]) for b in base)
            distal = max(x[2] for x in [*base, leg_out, *([leg_in] if reversal else [])])
        else:
            i += 1
            continue
        height = abs(proximal - distal)
        if height <= 0:
            i += 1
            continue
        sign = 1 if kind == "demand" else -1
        left, inside, tests, best, broken = False, False, 0, 0.0, False
        for x in rows[k:]:
            near, far = (x[3], x[2]) if sign == 1 else (x[2], x[3])  # the wick towards the zone, and away from it
            if sign * (x[4] - distal) < 0:
                broken = True
                break
            touching = sign * (near - proximal) <= 0
            if tests == 0 and not (left and touching):
                best = max(best, sign * (far - proximal))
            if not left:
                left = not touching
            elif touching:
                if not inside:
                    tests += 1
                inside = True
            else:
                inside = False
        if not broken and best >= MIN_DEPARTURE * height:
            vol, base_vol = volume_ratios(rows, k, base, last_legout)
            out.append({"type": kind, "pattern": pattern, "proximal": round(proximal, 2), "distal": round(distal, 2), "tests": tests, "vol": vol, "base_vol": base_vol,
                        "from": (_EPOCH + timedelta(seconds=base[0][0])).strftime("%Y-%m-%d")})
        i = k  # the leg-out can be the next zone's leg-in
    return out


def _distinct(zones):
    """Drop a zone lying mostly inside a fresher / newer one of the same side."""
    kept = []
    for z in sorted(sorted(zones, key=lambda z: z["from"], reverse=True), key=lambda z: z["tests"]):
        lo, hi = sorted((z["proximal"], z["distal"]))
        for k in kept:
            klo, khi = sorted((k["proximal"], k["distal"]))
            if k["type"] == z["type"] and min(hi, khi) - max(lo, klo) > 0.5 * min(hi - lo, khi - klo):
                break
        else:
            kept.append(z)
    return kept


def nearest(zones, price):
    out = []
    for kind in ("demand", "supply"):
        side = [z for z in _distinct(zones) if z["type"] == kind]
        out += sorted(side, key=lambda z: abs(price - z["proximal"]))[:KEEP]
    return out


def aggregate(monthly, months):
    """Monthly rows -> calendar periods of `months` months (1, 3, 6, 12), keyed on the period's first day."""
    groups = {}
    for t, o, h, l, c, *rest in monthly:
        d = (_EPOCH + timedelta(seconds=t)).date()
        key = date(d.year, (d.month - 1) // months * months + 1, 1)
        g = groups.get(key)
        v = (rest[0] or 0) if rest else 0
        groups[key] = (o, h, l, c, v) if g is None else (g[0], max(g[1], h), min(g[2], l), c, g[4] + v)
    return [(int((datetime(k.year, k.month, k.day) - _EPOCH).total_seconds()), *groups[k]) for k in sorted(groups)]


def is_forming(start, months, latest):
    """Is the period starting at `start` (months=0: one week) still open on the latest traded day?"""
    if months:
        y, m = divmod(start.month - 1 + months, 12)
        end = date(start.year + y, m + 1, 1) - timedelta(days=1)
    else:
        end = start + timedelta(days=4)
    while end.weekday() > 4:
        end -= timedelta(days=1)
    return latest < end


def long_monthly(ticker):
    """Yahoo's whole monthly history (about 20-30 rows a year of listing is 12), cached 6 hours."""
    hit = _LONG.get(ticker)
    if hit and time.time() - hit[0] < 6 * 3600:
        return hit[1]
    rows = []
    try:
        r = requests.get(f"https://query1.finance.yahoo.com/v8/finance/chart/{ticker}", params={"range": "max", "interval": "1mo"},
                         headers={"User-Agent": "Mozilla/5.0"}, timeout=15)
        res = r.json()["chart"]["result"][0]
        q = res["indicators"]["quote"][0]
        for t, o, h, l, c, v in zip(res["timestamp"], q["open"], q["high"], q["low"], q["close"], q["volume"]):
            if None not in (o, h, l, c):
                d = datetime.utcfromtimestamp(t + 19800)  # stamped at IST midnight
                rows.append((int((datetime(d.year, d.month, 1) - _EPOCH).total_seconds()), o, h, l, c, v or 0))
    except Exception:
        return []
    if len(_LONG) >= 40:
        _LONG.pop(next(iter(_LONG)))
    _LONG[ticker] = (time.time(), rows)
    return rows


def with_history(recent, long):
    """recent: monthly rows built from the chart's own prices. Put Yahoo's older months in front, re-based onto the chart's scale;
    none are added when the two series do not agree on a common scale (an unadjusted split, a different company)."""
    if len(recent) < 4 or not long:
        return recent
    by_t = {r[0]: r for r in long}
    ratios = sorted(r[4] / by_t[r[0]][4] for r in recent[1:8] if r[0] in by_t and by_t[r[0]][4])
    if len(ratios) < 3:
        return recent
    ratio = ratios[len(ratios) // 2]
    if ratios[-1] - ratios[0] > 0.1 * ratio:
        return recent
    first = recent[1][0]  # the chart's first month is partial
    older = [(t, o * ratio, h * ratio, l * ratio, c * ratio, v / ratio) for t, o, h, l, c, v in long if t < first]  # a re-based price re-bases share counts
    return older + [r for r in recent if r[0] >= first]


def rows_of(bars):
    return [(int((datetime.strptime(b["date"], "%Y-%m-%d") - _EPOCH).total_seconds()), b["open"], b["high"], b["low"], b["close"], b.get("volume") or 0) for b in bars]


def build(tfs, daily, weekly, long):
    """tfs: subset of "dwmqhy". daily / weekly: the chart's bars (daily may be empty when "d" is not asked). long: long_monthly()."""
    base = daily or weekly
    if not weekly or not base:
        return {"zones": [], "price": None, "as_of": None}
    price, latest = base[-1]["close"], datetime.strptime(base[-1]["date"], "%Y-%m-%d").date()
    weeks = rows_of(weekly)
    monthly = None
    zones = []
    for tf in "dwmqhy":
        if tf not in tfs:
            continue
        if tf == "d":
            rows, forming = rows_of(daily), False
        elif tf == "w":
            start = (_EPOCH + timedelta(seconds=weeks[-1][0])).date()
            rows, forming = weeks, is_forming(start, 0, latest)
        else:
            if monthly is None:
                monthly = with_history(aggregate(weeks, 1), long)
            months = {"m": 1, "q": 3, "h": 6, "y": 12}[tf]
            rows = aggregate(monthly, months)
            start = (_EPOCH + timedelta(seconds=rows[-1][0])).date()
            forming = is_forming(start, months, latest)
        zones += [{"tf": tf, **z} for z in nearest(detect(rows, forming), price)]
    return {"zones": zones, "price": price, "as_of": base[-1]["date"]}
