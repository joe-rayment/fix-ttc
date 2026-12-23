#!/usr/bin/env python3
"""Build web/go-times.json, the GO Transit and UP Express timetable for stations in and just outside Toronto.

Usage: python3 tools/build_go_times.py GO-GTFS.zip UP-GTFS.zip web/go-times.json

From Metrolinx's published schedule (GTFS): for each date, when trains leave each station, and when GO's buses that
do the same job leave from beside it. GO's rail routes hold real trains only; a trip run by bus is on a bus route.
Which line a bus stands in for isn't in the data (the 65 is "Newmarket / Toronto", the 31 "Guelph / Toronto"), so it's
worked out: a bus that calls at Union belongs to the rail line whose other stations it stops beside the most.

Downloads and terms: https://www.gotransit.com/en/partner-with-us/software-developers
.github/workflows/web.yml runs this before every deploy and once a day; the copy in the repository is the fallback.
Refuses to write (exit 1) when the result doesn't look like a timetable.
"""
import collections, csv, datetime, io, json, math, os, sys, zipfile

BOX = (43.58, 43.855, -79.64, -79.115)  # Toronto, with the stations just past its edge
BESIDE_M = 350                          # a bus stop this near a station is that station's
UNION = "UN"
DAYS = 70                               # how far ahead to go

def rows(z, name):
    with z.open(name + ".txt") as f:
        yield from csv.DictReader(io.TextIOWrapper(f, "utf-8-sig"))

def mins(t):
    h, m, _ = t.split(":"); return int(h) * 60 + int(m)  # past 24:00 = after midnight, still that service day

def meters(a, b):
    return math.hypot((a[0] - b[0]) * 111130, (a[1] - b[1]) * 111320 * math.cos(math.radians(43.7)))

def tidy(headsign):  # "LW - West Harbour GO" → "West Harbour", "UP Express Pearson Airport" → "Pearson Airport"
    h = headsign.split(" - ", 1)[-1].replace("UP Express ", "").replace("Durham College Oshawa", "Oshawa")
    return h[:-3] if h.endswith(" GO") else h

def load(path, first, last):
    """trips by id (with date, route, whether it's a train), their calls in order, and the stops, for those dates"""
    z = zipfile.ZipFile(path)
    routes = {r["route_id"]: r for r in rows(z, "routes")}
    stops = {s["stop_id"]: (s["stop_name"], float(s["stop_lat"]), float(s["stop_lon"])) for s in rows(z, "stops")}
    dates = collections.defaultdict(list)
    for c in rows(z, "calendar_dates"):
        if c["exception_type"] == "1" and first <= c["date"] <= last: dates[c["service_id"]].append(c["date"])
    trips = {t["trip_id"]: (dates[t["service_id"]], routes[t["route_id"]], t["trip_headsign"]) for t in rows(z, "trips") if t["service_id"] in dates}
    calls = collections.defaultdict(list)
    for x in rows(z, "stop_times"):
        if x["trip_id"] in trips: calls[x["trip_id"]].append((int(x["stop_sequence"]), x["stop_id"], mins(x["departure_time"]), x.get("pickup_type") == "1"))
    for c in calls.values(): c.sort()
    return trips, calls, stops, next(rows(z, "feed_info"))["feed_version"][:8]

def main(go, up, out):
    today = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=8)).date()  # (never past Toronto's own service day)
    first, last = (f"{today + datetime.timedelta(days=d):%Y%m%d}" for d in (-1, DAYS))
    lines, places, serves, board, union = {}, {}, collections.defaultdict(set), collections.defaultdict(list), collections.defaultdict(lambda: [0, 0])
    made = None; feeds = [load(p, first, last) for p in (go, up)]
    # trains
    for trips, calls, stops, version in feeds:
        made = made or version
        for tid, (dates, r, head) in trips.items():
            if r["route_type"] != "2": continue
            line, seq = r["route_short_name"], calls[tid]; ids = [c[1] for c in seq]
            lines[line] = ["UP Express" if line == "UP" else r["route_long_name"], "#" + r["route_color"].lower()]
            for k, (_, s, t, closed) in enumerate(seq):
                places.setdefault(s, stops[s]); serves[line].add(s)
                if k == len(seq) - 1 or closed: continue  # it ends here: nothing to board
                for d in dates:
                    board[s, d, line, int(UNION in ids[k + 1:]), ""].append((t, tidy(head)))
                    if s == UNION: union[d, line][0] += 1
    # buses that call at Union and do a rail line's job
    trips, calls, stops, _ = feeds[0]
    beside = {b: next((s for s in sorted(places, key=lambda s: meters(places[s][1:], stops[b][1:])) if meters(places[s][1:], stops[b][1:]) < BESIDE_M), None) for b in stops}
    buses = {tid: [beside[c[1]] for c in calls[tid]] for tid, (_, r, _) in trips.items() if r["route_type"] != "2"}
    buses = {tid: at for tid, at in buses.items() if UNION in at}
    reach = collections.defaultdict(set)
    for tid, at in buses.items(): reach[trips[tid][1]["route_short_name"]] |= {s for s in at if s and s != UNION}
    stands = {n: max((l for l in lines if l != "UP"), key=lambda l: len(got & serves[l])) for n, got in reach.items() if got}
    for tid, at in buses.items():
        dates, r, _ = trips[tid]; n = r["route_short_name"]; line = stands.get(n)
        if not line: continue
        u = at.index(UNION)
        for k, (_, _, t, closed) in enumerate(calls[tid]):
            s = at[k]
            if s is None or s not in serves[line] or k == len(at) - 1 or closed or (s == UNION and k != max(i for i, x in enumerate(at) if x == UNION)): continue
            for d in dates:
                board[s, d, line, int(k < u), "bus"].append((t, n))
                if s == UNION: union[d, line][1] += 1
    # pack: many dates share a day's timetable, so each distinct one is written once
    def index(table, x):
        k = json.dumps(x); return table.setdefault(k, len(table))
    names, boards, days, counts = {}, {}, {}, {}
    near = sorted((s for s, p in places.items() if BOX[0] <= p[1] <= BOX[1] and BOX[2] <= p[2] <= BOX[3]), key=lambda s: places[s][0])
    dates = sorted({k[1] for k in board}); order = {l: i for i, l in enumerate(sorted(lines, key=lambda l: (l == "UP", lines[l][0])))}
    stations = {s: {} for s in near}
    for (s, d, line, to, bus), deps in sorted(board.items(), key=lambda kv: (order[kv[0][2]], kv[0][3], kv[0][4])):
        if s not in stations: continue
        deps = sorted(set(deps)); ts = [t for t, _ in deps]; who = [index(names, w) for _, w in deps]
        stations[s].setdefault(d, []).append([order[line], to, 1 if bus else 0, [ts[0]] + [b - a for a, b in zip(ts, ts[1:])], who[0] if len(set(who)) == 1 else who])
    data = {
        "made": f"{made[:4]}-{made[4:6]}-{made[6:]}", "dates": dates, "lines": [lines[l] for l in order],
        "stations": [[s, places[s][0].replace(" GO/UP", " GO").replace("Union Station GO", "Union Station").replace("UP Express ", ""), round(places[s][1], 5), round(places[s][2], 5),
                      [index(boards, stations[s].get(d, [])) for d in dates]] for s in near],
        "union": [index(counts, [union[d, l] for l in order]) for d in dates],
    }
    data |= {"names": [json.loads(k) for k in names], "boards": [json.loads(k) for k in boards], "counts": [json.loads(k) for k in counts]}
    # is this a timetable?
    now = f"{today:%Y%m%d}"; trains = sum(n for (d, _), (n, _) in union.items() if d == now)
    if not (len(near) >= 25 and len(lines) >= 8 and now in dates and trains >= 60 and len(dates) >= 14):
        sys.exit(f"doesn't look right, nothing written: {len(near)} stations, {len(lines)} lines, {len(dates)} dates, {trains} trains from Union on {now}")
    with open(out + ".tmp", "w") as f: json.dump(data, f, separators=(",", ":"), ensure_ascii=False)
    os.replace(out + ".tmp", out)
    print(f"{out}: {len(near)} stations, {len(lines)} lines, {dates[0]}–{dates[-1]}, {len(boards)} distinct station days, {os.path.getsize(out) // 1024} KB; "
          f"{trains} trains from Union today; buses standing in: " + ", ".join(f"{n} for {l}" for n, l in sorted(stands.items())))

if __name__ == "__main__": main(*sys.argv[1:])
