"""Charts -> Zones (2026-12-20, "can we build this indicator" — an automatic demand / supply zone tool like GTF's).

The rules are GTF's own, taken from their free course (youtube.com/watch?v=1kvknZoU--M: marking, "without base candle",
significant gap, trade score):
  exciting candle  body more than half its range; a boring (base) candle is half or less. A base-sized candle that gaps past
                   the previous candle's range and holds it (closes no worse than it opened) also counts as exciting. GTF judge a
                   "significant" gap by eye; "past the previous high / low" is this file's reading of it
  zone             a leg-in (exciting), up to 5 base candles (more is a "garbage" zone), a leg-out (exciting) closing beyond the base
  no base          two exciting candles in opposite directions, back to back, are a zone too
  demand           leg-out up: drop-base-rally (DBR), rally-base-rally (RBR), or drop-rally (DR, no base)
  supply           leg-out down: rally-base-drop (RBD), drop-base-drop (DBD), or rally-drop (RD)
  lines            proximal = the base bodies' edge nearest price (no base: the higher of the two bodies' bottoms, mirrored for
                   supply); distal = the far wick of base + leg-out (+ leg-in for a reversal)
  status           fresh until price has come back AND left again; gone when any wick passes the distal line (where their stop
                   sits) or after a second test
  trade score      out of 7, worked out in the chart: freshness 3 / 1.5, strength 2 (two exciting candles out, or one with a
                   gap) / 1, base candles 2 (up to 3) / 1 (4 or 5)
  closing          whether the move closed beyond the leg-in; GTF treat one that did not as somewhat less likely to hold
  not from GTF     volume (shown, never used to drop a zone: the biggest volume on the move away and the base's average, each
                   against the 20 candles before the leg-out) and hiding a zone that mostly overlaps a better one
  history          broken zones are returned too, with the dates each one formed, was tested and ended, so the chart can show
                   what stood at any past date when the user scrolls back (nothing after that date is used to choose them)
Underscore-prefixed: a helper module, not an API route.
"""
import time
from datetime import date, datetime, timedelta

import requests

MAX_BASE = 5
MAX_TESTS = 1  # a second test ends the zone
VOL_LOOK = 20  # candles of normal volume before the leg-out
_EPOCH = datetime(1970, 1, 1)
_LONG = {}  # {(ticker, interval): (fetched_at, rows)} older history, small and bounded


def _gap(rows, k):
    """+1 / -1 when candle k opened beyond the previous candle's whole range, else 0."""
    if k == 0:
        return 0
    o = rows[k][1]
    return 1 if o > rows[k - 1][2] else -1 if o < rows[k - 1][3] else 0


def _candle(rows, k):
    """+1 / -1 for an exciting candle (up / down), 0 for a base candle."""
    _, o, h, l, c = rows[k][:5]
    if h > l and abs(c - o) > 0.5 * (h - l):
        return 1 if c > o else -1
    gap = _gap(rows, k)
    return gap if gap and gap * (c - o) >= 0 else 0


def volume_ratios(rows, k, base, move):
    """(move away, base) volume against normal; None without at least 10 earlier candles that traded."""
    before = [r[5] for r in rows[max(0, k - VOL_LOOK):k] if len(r) > 5 and r[5]]
    if len(before) < 10:
        return None, None
    normal = sum(before) / len(before)
    out = max(rows[m][5] if len(rows[m]) > 5 else 0 for m in move)
    calm = [b[5] for b in base if len(b) > 5 and b[5]]
    return (round(out / normal, 1) if out else None), (round(sum(calm) / len(calm) / normal, 1) if calm else None)


def detect(rows, forming=False):
    """rows: [(epoch, o, h, l, c, v)] oldest first. forming: the last candle is still open, so it cannot complete a zone.
    Every zone that ever formed is returned; "until" is set once it has ended."""
    n = len(rows)
    last_legout = n - 2 if forming else n - 1
    out = []

    def day(t):
        return (_EPOCH + timedelta(seconds=t)).strftime("%Y-%m-%d")

    def seen(j):  # the day candle j was complete: the day before the next one starts (the latest candle: its own date)
        return day(rows[j + 1][0] - 86400) if j + 1 < n else day(rows[j][0])

    i = 0
    while i < n - 1:
        legin_way = _candle(rows, i)
        if not legin_way:
            i += 1
            continue
        k = i + 1
        while k < n and k - i - 1 < MAX_BASE and not _candle(rows, k):
            k += 1
        if k > last_legout or not _candle(rows, k):
            i += 1
            continue
        sign = _candle(rows, k)
        base = rows[i + 1:k]
        leg_in, leg_out = rows[i], rows[k]
        reversal = legin_way != sign
        if not base and not reversal:
            i = k
            continue
        kind = "demand" if sign == 1 else "supply"
        edge, far_of = (max, min) if sign == 1 else (min, max)  # nearest price / furthest from it
        wick, opposite = (3, 2) if sign == 1 else (2, 3)
        if base:
            proximal = edge(edge(b[1], b[4]) for b in base)
            beyond = max(b[2] for b in base) if sign == 1 else min(b[3] for b in base)
            pattern = ("DBR" if reversal else "RBR") if sign == 1 else ("RBD" if reversal else "DBD")
        else:
            proximal = edge((min if sign == 1 else max)(x[1], x[4]) for x in (leg_in, leg_out))
            beyond = proximal
            pattern = "DR" if sign == 1 else "RD"
        distal = far_of(x[wick] for x in [*base, leg_out, *([leg_in] if reversal else [])])
        height = abs(proximal - distal)
        if sign * (leg_out[4] - beyond) <= 0 or height <= 0:
            i += 1
            continue

        move, m = [k], k + 1  # the leg-out and the exciting candles that follow it
        while m <= last_legout and _candle(rows, m) == sign:
            move.append(m)
            m += 1

        left, inside, touched, until = False, False, [], None
        for j in range(k, n):
            near = rows[j][wick]  # the wick towards the zone
            if sign * (near - distal) < 0:
                until = seen(j)
                break
            touching = sign * (near - proximal) <= 0
            if not left:
                left = not touching
            elif touching:
                inside = True
            elif inside:  # a test counts once price has left again
                inside = False
                touched.append(seen(j))
                if len(touched) > MAX_TESTS:
                    until = seen(j)
                    break

        vol, base_vol = volume_ratios(rows, k, base, move)
        out.append({"type": kind, "pattern": pattern, "proximal": round(proximal, 2), "distal": round(distal, 2), "tests": len(touched), "vol": vol, "base_vol": base_vol,
                    "bases": len(base), "gap": _gap(rows, k) == sign, "strong_at": seen(move[1]) if len(move) > 1 else None,
                    "closing": any(sign * (rows[m][4] - leg_in[opposite]) > 0 for m in move), "left": left,
                    "from": day((base[0] if base else leg_in)[0]), "known": seen(k), "touched": touched, "until": until})
        i = k  # the leg-out can be the next zone's leg-in
    return out


def score(z):
    """GTF's trade score out of 7 as it stands today (the chart works out the same for past dates): freshness, move away, base candles."""
    fresh = 3 if z["tests"] == 0 else 1.5
    return fresh + (2 if z["gap"] or z["strong_at"] else 1) + (2 if z["bases"] <= 3 else 1)


def nearest_fresh(zones, price, side):
    """The untested zone of one side ("demand" under the price, "supply" over it) closest to the price or around it, or None. Same pick as
    the chart: of the zones of that side still standing, one lying mostly inside a higher-scoring or newer one is dropped first."""
    standing = [z for z in zones if z["type"] == side and not z["until"]]
    kept = []
    for z in sorted(sorted(standing, key=lambda z: z["from"], reverse=True), key=score, reverse=True):
        lo, hi = sorted((z["proximal"], z["distal"]))
        for k in kept:
            klo, khi = sorted((k["proximal"], k["distal"]))
            if min(hi, khi) - max(lo, klo) > 0.5 * min(hi - lo, khi - klo):
                break
        else:
            kept.append(z)
    up = side == "supply"
    fresh = [z for z in kept if z["tests"] == 0 and (price <= z["distal"] if up else price >= z["distal"])]
    away = lambda z: max(0.0, z["proximal"] / price - 1 if up else price / z["proximal"] - 1)
    return min(fresh, key=lambda z: (away(z), -score(z))) if fresh else None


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


def long_history(ticker, interval):
    """Yahoo's older candles, stamped at the start of their month ("1mo", whole listing) or week ("1wk", 10 years). Cached 6 hours."""
    hit = _LONG.get((ticker, interval))
    if hit and time.time() - hit[0] < 6 * 3600:
        return hit[1]
    rows = []
    try:
        r = requests.get(f"https://query1.finance.yahoo.com/v8/finance/chart/{ticker}", params={"range": "max" if interval == "1mo" else "10y", "interval": interval},
                         headers={"User-Agent": "Mozilla/5.0"}, timeout=15)
        res = r.json()["chart"]["result"][0]
        q = res["indicators"]["quote"][0]
        for t, o, h, l, c, v in zip(res["timestamp"], q["open"], q["high"], q["low"], q["close"], q["volume"]):
            if None not in (o, h, l, c):
                d = datetime.utcfromtimestamp(t + 19800).date()  # stamped at IST midnight
                start = d.replace(day=1) if interval == "1mo" else d - timedelta(days=d.weekday())
                rows.append((int((datetime(start.year, start.month, start.day) - _EPOCH).total_seconds()), o, h, l, c, v or 0))
    except Exception:
        return []
    if len(_LONG) >= 40:
        _LONG.pop(next(iter(_LONG)))
    _LONG[(ticker, interval)] = (time.time(), rows)
    return rows


def with_history(recent, long):
    """recent: monthly or weekly rows built from the chart's own prices. Put Yahoo's older ones in front, re-based onto the chart's scale;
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
    first = recent[1][0]  # the chart's first candle can be partial
    older = [(t, o * ratio, h * ratio, l * ratio, c * ratio, v / ratio) for t, o, h, l, c, v in long if t < first]  # a re-based price re-bases share counts
    return older + [r for r in recent if r[0] >= first]


def rows_of(bars):
    return [(int((datetime.strptime(b["date"], "%Y-%m-%d") - _EPOCH).total_seconds()), b["open"], b["high"], b["low"], b["close"], b.get("volume") or 0) for b in bars]


def build(tfs, daily, weekly, long, long_weeks=()):
    """tfs: subset of "dwmqhy". daily / weekly: the chart's bars (daily may be empty when "d" is not asked).
    long / long_weeks: long_history() monthly and weekly, so that older zones exist when the chart is scrolled back."""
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
            rows, forming = with_history(weeks, list(long_weeks)), is_forming(start, 0, latest)
        else:
            if monthly is None:
                monthly = with_history(aggregate(weeks, 1), long)
            months = {"m": 1, "q": 3, "h": 6, "y": 12}[tf]
            rows = aggregate(monthly, months)
            start = (_EPOCH + timedelta(seconds=rows[-1][0])).date()
            forming = is_forming(start, months, latest)
        zones += [{"tf": tf, **z} for z in detect(rows, forming)]
    return {"zones": zones, "price": price, "as_of": base[-1]["date"]}
