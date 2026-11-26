# TTC Rail Near Me

One-tap iPhone home-screen button: nearest TTC **subway / LRT** trains and **streetcars**, with replacement buses filtered out.

## How "no replacement buses" works
- **Streetcars** (UmoIQ/NextBus feed): TTC runs replacement buses under streetcar route numbers (501, 504, 506…). Every prediction carries a vehicle number; only TTC's streetcar fleet (#4400–4699, Flexity) is shown. Rows say how many buses were hidden, or "Buses only" when no real streetcar is coming.
- **Subway & LRT** (Lines 1, 2, 4, 5, 6): TTC's Next Train Arrival System (`ntas.ttc.ca`), which tracks trains; shuttle buses never appear in it.

Static page, no server, no API keys. Both feeds allow browser access (CORS).

## Install on iPhone
1. Enable GitHub Pages: repo **Settings → Pages → Build and deployment → Deploy from a branch →** pick the branch, `/ (root)` → Save.
2. Open the Pages URL in **Safari** → Share → **Add to Home Screen**. Allow location.
3. Optional: Shortcuts app → new shortcut → *Open URLs* (the Pages URL) → assign to the Action Button / Lock Screen / Control Center.

Test any location: `?lat=43.6455&lon=-79.3953`.

## Updating station data
Subway/LRT platforms come from TTC GTFS (`rail-stations.js`). When stations change:
```
curl -L -o gtfs.zip https://ckan0.cf.opendata.inter.prod-toronto.ca/dataset/7795b45e-e65a-4465-81fc-c36b9dfff169/resource/cfb6b2b8-6191-41e3-bda1-b175c51148cb/download/opendata_ttc_schedules.zip
unzip gtfs.zip -d gtfs && python3 tools/build_rail_stations.py gtfs > rail-stations.js
```
Streetcar stops are fetched live and cached for 6 h.
