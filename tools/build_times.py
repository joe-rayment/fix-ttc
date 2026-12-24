#!/usr/bin/env python3
"""Build the timetables the page shows for railways with no open live feed: every station a train to or from Toronto calls at.

Usage: python3 tools/build_times.py go GO-GTFS.zip UP-GTFS.zip web/go-times.json
       python3 tools/build_times.py via viarail.zip web/via-times.json
       python3 tools/build_times.py northlander gtfs.zip web/northlander-times.json

From each railway's published schedule (GTFS): for each date, when trains leave each station, and where each one calls. One file per railway, so that one
that can't be fetched doesn't hold up the others.
- GO and UP Express (Metrolinx, https://www.gotransit.com/en/partner-with-us/software-developers). GO's rail routes hold real trains
  only; a trip run by bus is on a bus route. When GO's buses that do a line's job leave from beside a station is noted too. Which line
  a bus stands in for isn't in the data (the 65 is "Newmarket / Toronto", the 31 "Guelph / Toronto"), so it's worked out: a bus that
  calls at Union belongs to the rail line whose other stations it stops beside the most.
- VIA Rail (https://www.viarail.ca/en/developer-resources, Open Government Licence - Canada), with Amtrak's train to New York.
- Ontario Northland's Northlander (https://ontarionorthland.tmix.se/gtfs/gtfs.zip). Its file calls every route a bus; the two named
  Northlander are the train: same stops, days and times as the train timetable it posts (checked 23 Dec 2026).

.github/workflows/web.yml runs this before every deploy and once a day; the copies in the repository are the fallback.
Refuses to write (exit 1) when the result doesn't look like a timetable.
"""
import collections, csv, datetime, io, json, math, os, sys, zipfile

BESIDE_M = 350  # a bus stop this near a station is that station's
DAYS = 70       # how far ahead to go
NIGHT = 240     # a departure up to 4 a.m. belongs to the night before

def rows(z, name):
    with z.open(name + ".txt") as f:
        yield from csv.DictReader(io.TextIOWrapper(f, "utf-8-sig"))

def mins(t):
    h, m, _ = t.split(":"); return int(h) * 60 + int(m)  # past 24:00 = after midnight, still that service day

def meters(a, b):
    return math.hypot((a[0] - b[0]) * 111130, (a[1] - b[1]) * 111320 * math.cos(math.radians(43.7)))

def tidy(name):  # "LW - West Harbour GO" → "West Harbour", "UP Express Pearson Airport" → "Pearson Airport"
    h = name.split(" - ", 1)[-1].replace("UP Express ", "").replace("Durham College Oshawa", "Oshawa")
    return h[:-3] if h.endswith(" GO") else h

def day(date, k): return f"{datetime.datetime.strptime(date, '%Y%m%d') + datetime.timedelta(days=k):%Y%m%d}"
def shift(date, t):  # a train on its way for days calls here on a later service day than the one it set out on
    k = max(0, (t - NIGHT) // 1440); return (day(date, k) if k else date), t - k * 1440

def load(path, first, last):
    """trips by id (with date, route, headsign), their calls in order, and the stops, for those dates"""
    z = zipfile.ZipFile(path); has = {n[:-4] for n in z.namelist()}; info = next(rows(z, "feed_info"))
    last = min(last, info.get("feed_end_date") or last)
    routes = {r["route_id"]: r for r in rows(z, "routes")}
    stops = {s["stop_id"]: (s["stop_name"], float(s["stop_lat"]), float(s["stop_lon"]), s.get("stop_timezone") or "America/Toronto") for s in rows(z, "stops")}
    dates = collections.defaultdict(set)
    for c in rows(z, "calendar") if "calendar" in has else []:
        d = max(first, c["start_date"])
        while d <= min(last, c["end_date"]):
            if c[f"{datetime.datetime.strptime(d, '%Y%m%d'):%A}".lower()] == "1": dates[c["service_id"]].add(d)
            d = day(d, 1)
    for c in rows(z, "calendar_dates"):
        if first <= c["date"] <= last: (dates[c["service_id"]].add if c["exception_type"] == "1" else dates[c["service_id"]].discard)(c["date"])
    trips = {t["trip_id"]: (sorted(dates[t["service_id"]]), routes[t["route_id"]], t["trip_headsign"], t.get("trip_short_name", "").split("-")[0]) for t in rows(z, "trips") if dates.get(t["service_id"])}
    calls = collections.defaultdict(list)
    for x in rows(z, "stop_times"):
        if x["trip_id"] in trips and x["departure_time"].strip(): calls[x["trip_id"]].append((int(x["stop_sequence"]), x["stop_id"], mins(x["departure_time"]), x.get("pickup_type") == "1", x.get("drop_off_type") == "1"))
    for c in calls.values(): c.sort()
    # when it was published: GO's version says; else the files' own dates; else (VIA blanks those) the zip's, as downloaded with curl -R
    v = info.get("feed_version", ""); made = v[:8] if v[:8].isdigit() else "%04d%02d%02d" % max(i.date_time for i in z.infolist())[:3]
    if made < "2020": made = f"{datetime.datetime.fromtimestamp(os.path.getmtime(path), datetime.timezone.utc):%Y%m%d}"
    return trips, calls, stops, made

# ---- each railway: add(station, its place, dates, minutes, line, toward Union?, where it goes, the stations it calls at from there, train number)
# for every departure of every train ----
def onward(seq, k, pre=""): return {pre + c[1] for c in seq[k + 1:] if not c[4]}  # (where you can get off)
LONG = 7  # days a train can be on its way: the Canadian takes four

def go(paths, first, last, add, lines, union):
    feeds = [load(p, first, last) for p in paths]; places, serves = {}, collections.defaultdict(set)
    for trips, calls, stops, _ in feeds:
        for tid, (dates, r, head, _) in trips.items():
            if r["route_type"] != "2": continue
            line, seq = r["route_short_name"], calls[tid]; ids = [c[1] for c in seq]
            lines[line] = ["UP Express" if line == "UP" else r["route_long_name"], "#" + r["route_color"].lower()]
            for k, (_, s, t, closed, _) in enumerate(seq):
                n, *at = stops[s]; places.setdefault(s, (n.replace(" GO/UP", " GO").replace("Union Station GO", "Union Station").replace("UP Express ", ""), *at)); serves[line].add(s)
                if k < len(seq) - 1 and not closed: add(s, places[s], dates, t, line, "UN" in ids[k + 1:], tidy(head), onward(seq, k))
                if s == "UN" and k < len(seq) - 1 and not closed:
                    for d in dates: union[d, line][0] += 1
    # buses that call at Union and do a rail line's job
    trips, calls, stops, made = feeds[0]
    beside = {b: next((s for s in sorted(places, key=lambda s: meters(places[s][1:], stops[b][1:])) if meters(places[s][1:], stops[b][1:]) < BESIDE_M), None) for b in stops}
    buses = {tid: [beside[c[1]] for c in calls[tid]] for tid, (_, r, _, _) in trips.items() if r["route_type"] != "2"}
    buses = {tid: at for tid, at in buses.items() if "UN" in at}
    reach = collections.defaultdict(set)
    for tid, at in buses.items(): reach[trips[tid][1]["route_short_name"]] |= {s for s in at if s and s != "UN"}
    stands = {n: max((l for l in lines if l != "UP"), key=lambda l: len(got & serves[l])) for n, got in reach.items() if got}
    for tid, at in buses.items():
        dates, r, _, _ = trips[tid]; n = r["route_short_name"]; line = stands.get(n)
        if not line: continue
        u = at.index("UN")
        for k, (_, _, t, closed, _) in enumerate(calls[tid]):
            s = at[k]
            if s is None or s not in serves[line] or k == len(at) - 1 or closed or (s == "UN" and k != max(i for i, x in enumerate(at) if x == "UN")): continue
            add(s, places[s], dates, t, line, k < u, n, bus=True)
            if s == "UN":
                for d in dates: union[d, line][1] += 1
    return made, ", buses standing in: " + ", ".join(f"{n} for {l}" for n, l in sorted(stands.items()))

def via(paths, first, last, add, lines, union):
    trips, calls, stops, made = load(paths[0], first, last); TORONTO = next(s for s, p in stops.items() if p[0] == "Toronto")
    for tid, (dates, r, _, no) in trips.items():  # no: VIA's train number, which its live tracker goes by ("97-64" is VIA's 97, Amtrak's 64)
        seq = calls[tid]; ids = [c[1] for c in seq]
        if r["route_type"] != "2" or TORONTO not in ids: continue
        end = stops[ids[-1]][0]
        for k, (_, s, t, closed, _) in enumerate(seq[:-1]):
            to = TORONTO in ids[k + 1:]; line = "" if to else end  # (all trains to Toronto are one line, the others go by where they end up)
            # not across the border, nor on another clock than the page's. (VIA has Niagara Falls, Ont. on New York's; the one over the river is "Niagara Falls Station")
            if closed or stops[s][3] != "America/Toronto" and stops[s][0] != "Niagara Falls": continue
            lines[line] = ["VIA", "#ffcb06"]
            add("V" + s, ("Union Station" if s == TORONTO else stops[s][0], *stops[s][1:3]), dates, t, line, to, "Union Station" if to and end == "Toronto" else end, onward(seq, k, "V"), no)
            if s == TORONTO:
                for d in dates: union[d, line][0] += 1
        if ids[-1] == TORONTO:
            for d in dates: union[shift(d, seq[-1][2])[0], ""][0] += 1  # (the day it gets in)
    return made, ""

def northlander(paths, first, last, add, lines, union):
    trips, calls, stops, made = load(paths[0], first, last)
    trips = {t: v for t, v in trips.items() if v[1]["route_long_name"].startswith("Northlander")}; lines["N"] = lines["S"] = ["Northlander", "#6fa8ff"]  # north, south
    # Since it began, the file has had northbound trains to 31 Dec 2026 only and southbound ones all year. The posted timetable has no end,
    # and a train that comes down has gone up: the direction that runs out first keeps its weekly pattern as far as the other goes.
    runs = collections.defaultdict(set); note = ""
    for dates, r, *_ in trips.values(): runs[r["route_id"]].update(dates)
    ends = {r: max(d) for r, d in runs.items()}; far = max(ends.values())
    for tid, (dates, r, *_) in list(trips.items()):
        e = ends[r["route_id"]]
        if dates[-1] != e or e >= day(far, -6): continue
        week = {(datetime.datetime.strptime(d, "%Y%m%d")).weekday() for d in runs[r["route_id"]] if d > day(e, -14)}; more, d = [], day(e, 1)
        while d <= far:
            if datetime.datetime.strptime(d, "%Y%m%d").weekday() in week: more.append(d)
            d = day(d, 1)
        trips[tid] = (dates + more, r); note = f", {r['route_long_name'].split()[-1].lower()} trains carried on past {e}"
    def name(s):
        n = stops[s][0]
        if "UNION STATION" in n: return "Union Station"
        if "SWASTIKA" in n: return "Kirkland Lake"
        for w in (" - TRAIN STATION", " - TRAIN DEPOT", " TRAIN DEPOT", " STATION", " DEPOT"): n = n.replace(w, "")
        return n.title()
    for tid, (dates, *_) in trips.items():
        seq = calls[tid]; names = [name(c[1]) for c in seq]
        for k, (_, s, t, closed, _) in enumerate(seq[:-1]):
            if closed: continue
            to = "Union Station" in names[k + 1:]; add("N" + s, (names[k], *stops[s][1:3]), dates, t, "S" if to else "N", to, names[-1], onward(seq, k, "N"))
        for d in dates: union[(d, "N") if names[0] == "Union Station" else (shift(d, seq[-1][2])[0], "S")][0] += 1
    return made, note

# how few would mean something's wrong: stations, lines, trains at Union over the coming week
RAIL = {"go": (go, 60, 8, 500), "via": (via, 50, 6, 160), "northlander": (northlander, 14, 2, 4)}

def main(which, *paths, out):
    today = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=8)).date()  # (never past Toronto's own service day)
    first, last = (f"{today + datetime.timedelta(days=d):%Y%m%d}" for d in (-1, DAYS))
    lines, places, board, union = {}, {}, collections.defaultdict(lambda: collections.defaultdict(lambda: (set(), set()))), collections.defaultdict(lambda: [0, 0])
    def add(s, place, dates, t, line, to, who, on=(), no="", bus=False):
        for d in dates:
            d, m = shift(d, t)
            if first <= d <= last:
                places.setdefault(s, place); nos, at = board[s, d, line, int(to), int(bus)][m, who]; nos.add(no); at.update(on)  # (two trains at one minute are one time)
    rail, few_stations, few_lines, few_trains = RAIL[which]
    made, note = rail(paths, f"{today - datetime.timedelta(days=LONG):%Y%m%d}", last, add, lines, union)
    # pack: many dates share a day's timetable, so each distinct one is written once
    def index(table, x):
        k = json.dumps(x); return table.setdefault(k, len(table))
    boards, counts, goes = {}, {}, {}  # goes: where trains go, each distinct [name, stations it still calls at]
    ran = sorted({k[1] for k in board}); dates = [first]
    while ran and dates[-1] < ran[-1]: dates.append(day(dates[-1], 1))
    order = {l: i for i, l in enumerate(sorted(lines, key=lambda l: (l == "UP", lines[l][0], l)))}; stations = {s: {} for s in sorted(places, key=lambda s: places[s][0])}; nth = {s: i for i, s in enumerate(stations)}
    for (s, d, line, to, bus), deps in sorted(board.items(), key=lambda kv: (order[kv[0][2]], kv[0][3], kv[0][4])):
        deps = sorted(deps.items(), key=lambda x: x[0]); ts = [t for (t, _), _ in deps]
        nos = ["/".join(sorted(n, key=lambda n: (len(n), n))) for _, (n, _) in deps]; who = [index(goes, [w, sorted(nth[x] for x in on if x in nth)]) for (_, w), (_, on) in deps]
        stations[s].setdefault(d, []).append([order[line], to, bus, [ts[0]] + [b - a for a, b in zip(ts, ts[1:])], who[0] if len(set(who)) == 1 else who] + ([nos] if any(nos) else []))
    data = {
        "made": f"{made[:4]}-{made[4:6]}-{made[6:]}", "got": f"{today:%Y-%m-%d}", "dates": dates, "lines": [lines[l] for l in order],
        "stations": [[s, places[s][0], round(places[s][1], 5), round(places[s][2], 5), [index(boards, stations[s].get(d, [])) for d in dates]] for s in stations],
        "union": [index(counts, [union[d, l] for l in order]) for d in dates],
    }
    goes = [json.loads(k) for k in goes]; data |= {"names": [w for w, _ in goes], "calls": [on for _, on in goes], "boards": [json.loads(k) for k in boards], "counts": [json.loads(k) for k in counts]}
    # is this a timetable?
    now = f"{today:%Y%m%d}"; trains = sum(n for (d, _), (n, _) in union.items() if now <= d < day(now, 7))
    if not (len(stations) >= few_stations and len(lines) >= few_lines and trains >= few_trains and len(dates) >= 15):
        sys.exit(f"doesn't look right, nothing written: {len(stations)} stations, {len(lines)} lines, {len(dates)} dates, {trains} trains at Union in the week from {now}")
    with open(out + ".tmp", "w") as f: json.dump(data, f, separators=(",", ":"), ensure_ascii=False)
    os.replace(out + ".tmp", out)
    print(f"{out}: {len(stations)} stations, {len(lines)} lines, {dates[0]}–{dates[-1]}, {len(boards)} distinct station days, {os.path.getsize(out) // 1024} KB; {trains} trains at Union in the next week{note}")

if __name__ == "__main__": main(*sys.argv[1:-1], out=sys.argv[-1])
