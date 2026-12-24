#!/usr/bin/env python3
"""Packs the map you tap to say where you're going into web/map.json: water, rivers, main streets and place names in Ontario, in detail
around railway stations and roughly elsewhere. Run by hand (needs shapely); the result is committed and nothing asks a map service for anything.

  python3 tools/build_map.py DIR   DIR has: roads.zip   CanVec 250K transport, Ontario (Natural Resources Canada)
                                            names.zip   Canadian geographical names, Ontario (Natural Resources Canada)
                                            near.json   Ontario Hydro Network 100K waterbodies round Toronto, GeoJSON (Ontario)
                                            south.json  …200K, southern Ontario      wide.json  …1M, all of it
                                            rivers.json …100K watercourses, by name
                                            lakes.zip   Natural Earth 1:10m lakes, for the far shores
                                            states.zip  …states and provinces, for which shores those are
Contains information licensed under the Open Government Licence – Canada and the Open Government Licence – Ontario."""
import csv, gzip, io, json, math, struct, sys, zipfile
import shapely
from shapely.geometry import LineString, Point, box, shape
from shapely.ops import linemerge, unary_union

K = 20000                                     # coordinates are whole numbers of 1/20000° (4–6 m), each point as its step from the last
FINE, SHORE, ROUGH = 0.00018, 0.0003, 0.004   # degrees a line may be off by: streets, and water, near a station; anything elsewhere
NEAR = 0.075                                  # degrees from a station (8 km) that count as near it
WEB = __file__.rsplit("/", 2)[0] + "/web/"

def dbf(b):
    n, h, r = struct.unpack("<IHH", b[4:12]); fields = []; o = 32
    while b[o] != 13: fields.append((b[o:o + 11].split(b"\0")[0].decode(), b[o + 16])); o += 32
    for i in range(n):
        p = h + i * r + 1; d = {}
        for k, l in fields: d[k] = b[p:p + l].decode("utf-8", "replace").strip(" \0"); p += l
        yield d
def shp(b):  # each record's parts, as lists of points
    o = 100
    while o < len(b):
        n = struct.unpack(">I", b[o + 4:o + 8])[0] * 2; c = b[o + 8:o + 8 + n]; o += 8 + n
        if struct.unpack("<I", c[:4])[0] == 0: yield []; continue
        np, npt = struct.unpack("<II", c[36:44]); at = struct.unpack(f"<{np}I", c[44:44 + 4 * np]) + (npt,); q = 44 + 4 * np
        xy = struct.unpack(f"<{2 * npt}d", c[q:q + 16 * npt]); yield [[(xy[2 * i], xy[2 * i + 1]) for i in range(at[k], at[k + 1])] for k in range(np)]
def shapes(path, name=""):
    z = zipfile.ZipFile(path); f = next(n for n in z.namelist() if n.endswith(".shp") and name in n)
    return zip(dbf(z.read(f[:-3] + "dbf")), shp(z.read(f)))
def areas(parts):  # a shapefile's rings: outer ones run clockwise
    outer, holes = [], []
    for r in parts: (outer if sum((b[0] - a[0]) * (b[1] + a[1]) for a, b in zip(r, r[1:])) > 0 else holes).append(shape({"type": "Polygon", "coordinates": [r]}).buffer(0))
    return unary_union(outer).difference(unary_union(holes)) if holes else unary_union(outer)

def main(src):
    stops = sorted({(s[3], s[2]) for f in ("go", "via", "northlander") for s in json.load(open(f"{WEB}{f}-times.json"))["stations"] if s[3] > -84.5 and s[2] < 49.5})
    rail = json.loads(open(WEB + "rail-lines.js").read().split("RAIL_LINES = ")[1].rsplit(";", 1)[0]); stops += [(s[3], s[2]) for L in rail.values() for s in L["dirs"][0]]
    near = unary_union([Point(p).buffer(NEAR, 8) for p in stops]).simplify(0.002); shapely.prepare(near)
    def thin(line, fine=FINE):  # detail near stations, roughly elsewhere
        if near.contains(line): return [line.simplify(fine)]
        if not near.intersects(line): return [line.simplify(ROUGH)]
        cut = [(g, fine) for g in parts(line.intersection(near))] + [(g, ROUGH) for g in parts(line.difference(near))]
        out = [list(g.simplify(tol).coords) for g, tol in cut if g.length > 0]
        got = linemerge([LineString(c) for c in out if len(c) > 1]); return parts(got)
    def parts(g): return [x for x in getattr(g, "geoms", [g]) if x.geom_type == "LineString" and not x.is_empty]
    def pack(coords):
        out, x0, y0 = [], 0, 0
        for x, y in coords:
            x, y = round(x * K), round(y * K)
            if out and x == x0 and y == y0: continue
            out += [x - x0, y - y0]; x0, y0 = x, y
        return out
    def ring(r):
        ls = thin(LineString(r.coords), SHORE); c = list(max(ls, key=lambda l: l.length).coords) if ls else []; return pack(c) if len(c) > 3 else None

    # water: Ontario's own files up to the border, the far shores from Natural Earth
    read = lambda n: [g if g.is_valid else g.buffer(0) for g in (shape(f["geometry"]) for f in json.load(open(f"{src}/{n}.json")))]
    home, south = box(-80.8, 42.75, -77.9, 45.0), box(-83.3, 41.6, -74.2, 46.0)
    states = unary_union([areas(g) for r, g in shapes(src + "/states.zip") if r["admin"] == "United States of America" and r["postal"] in ("MI", "OH", "PA", "NY", "MN", "WI", "VT")])
    far = unary_union([areas(g) for r, g in shapes(src + "/lakes.zip") if r["name"] in ("Lake Ontario", "Lake Erie", "Lake Huron", "Lake Superior", "Lake Michigan", "Lake Saint Clair", "Lake St. Clair")]).intersection(states.buffer(0.012))
    water = unary_union([g.intersection(home) for g in read("near")] + [g.intersection(south).difference(home.buffer(-0.002)) for g in read("south")] + [g.difference(south.buffer(-0.002)) for g in read("wide")] + [far]) # (each overlaps the next a little, so no slit shows)
    polys = []
    for g in water.geoms:
        close = g.intersects(near)
        if g.area < (0.0001 if close else 0.012): continue
        rings = [ring(g.exterior)] + [ring(h) for h in g.interiors if h.is_valid and shape({"type": "Polygon", "coordinates": [h.coords]}).area > (0.000008 if near.intersects(h) else 0.01)]
        if rings[0]: polys.append([r for r in rings if r])
    rivers = [pack(l.coords) for l in parts(linemerge([l for f in json.load(open(src + "/rivers.json")) for l in parts(shape(f["geometry"]))]).difference(water)) for l in [l.simplify(FINE * 2)] if l.length > 0.01]

    # streets: main ones near a station, highways everywhere. [name, 1 a highway / 0 a street, line]
    by = {}
    for r, g in shapes(src + "/roads.zip", "road_segment"):
        c = r["rdcls_en"]
        if c not in ("Arterial", "Freeway", "Expressway-Highway") or r["pd_en"] != "Ontario": continue
        for l in g:
            if len(l) > 1 and l[0][1] < 49.6 and l[0][0] > -84.6 and (c != "Arterial" or near.intersects(LineString(l))): by.setdefault((street(r["rdsegnamen"]), int(c != "Arterial")), []).append(LineString(l))
    roads = []
    for (name, big), ls in sorted(by.items()):
        g = linemerge(ls) if len(ls) > 1 else ls[0]
        if big: found = [x for l in parts(g) for x in thin(l)]
        else: found = [l.simplify(FINE) for l in parts(g)] # (whole blocks: a street needn't stop dead at 8 km)
        roads += [[name, big, pack(l.coords)] for l in found if l.length > (0.05 if big and not l.intersects(near) else 0.004)]

    # names: towns, and neighbourhoods near a station. [name, x, y, how big a town (0 a neighbourhood)]
    z = zipfile.ZipFile(src + "/names.zip"); names, seen = [], []
    for r in csv.DictReader(io.TextIOWrapper(z.open(z.namelist()[0]), "utf-8-sig")):
        if r["Generic Category"] != "Populated Place" or r["Generic Term"] in ("Railway Point", "Locality", "Dispersed Rural Community") or r["Geographical Name"].endswith((" Station", " Corners", " Heights Station")): continue
        p = (float(r["Longitude"]), float(r["Latitude"])); size = int(r["Relevance at Scale"] or 0); town = r["Concise Code"] in ("CITY", "TOWN")
        if p[1] > 49.5 or p[0] < -84.5 or not (town or size >= 2000000 or near.contains(Point(p))): continue
        names.append([r["Geographical Name"], p, (size if town else size // 4 if size >= 250000 else 0)])
    names.sort(key=lambda n: -n[2]); out = []
    for n, p, size in names:
        if any(o[0] == n and math.hypot(o[1][0] - p[0], o[1][1] - p[1]) < 0.2 for o in out): continue
        out.append((n, p, size))
    data = {"k": K, "water": polys, "rivers": rivers, "roads": roads, "names": [[n, round(p[0] * K), round(p[1] * K), size // 1000] for n, p, size in out]}
    text = json.dumps(data, ensure_ascii=False, separators=(",", ":")); open(WEB + "map.json", "w").write(text)
    pts = lambda ls: sum(len(l) for l in ls) // 2
    print(f"{len(text) // 1024} KB, {len(gzip.compress(text.encode())) // 1024} KB compressed · water {len(polys)}, {pts([r for p in polys for r in p])} points · rivers {pts(rivers)} · roads {len(roads)}, {pts([r[2] for r in roads])} · names {len(out)}")

KINDS = {"Street", "Avenue", "Road", "Boulevard", "Drive", "Parkway", "Line", "Expressway", "Crescent", "Lane", "Way", "Court", "Place", "Circle", "Trail"}
def street(n):  # as people say it: "Queen", not "Queen Street East"
    w = n.split()
    if len(w) > 1 and w[-1] in ("East", "West", "North", "South"): w.pop()
    if len(w) > 1 and w[0] == "Highway": return w[1].upper()
    if len(w) > 1 and w[-1] in KINDS and n not in ("Avenue Road", "Browns Line", "Don Valley Parkway") and not w[0][0].isdigit(): w.pop()
    return {"F G Gardiner": "Gardiner", "Queen Elizabeth": "QEW", "Don Valley Parkway": "DVP", "Queens Park": "Queen's Park"}.get(" ".join(w), " ".join(w))

if __name__ == "__main__": main(sys.argv[1])
