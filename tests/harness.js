// Test harness: serves _site/ locally and answers every TTC feed request from recorded fixtures, so tests
// are fast, offline and repeatable. Re-record with `npm run record` when the feeds or request patterns change.
const http = require("http"), fs = require("fs"), path = require("path");
const { chromium, devices } = require("playwright");

const SITE = path.join(__dirname, "..", "_site");
const FIXTURES = path.join(__dirname, "fixtures");
const FEEDS = /^https:\/\/(retro\.umoiq\.com|webservices\.umoiq\.com|ntas\.ttc\.ca)\//;
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "application/javascript", ".png": "image/png",
  ".webmanifest": "application/manifest+json" };

function serve(root = SITE) {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
      if (p.endsWith("/")) p += "index.html";
      const file = path.join(root, path.normalize(p).replace(/^(\.\.[\\/])+/, ""));
      fs.readFile(file, (err, data) => {
        if (err) { res.writeHead(404); return res.end("not found"); }
        res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" }); res.end(data);
      });
    });
    srv.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${srv.address().port}/`, close: () => srv.close() }));
  });
}

const fixtureFile = name => path.join(FIXTURES, `${name}.json`);
const loadFixtures = name => JSON.parse(fs.readFileSync(fixtureFile(name), "utf8"));

// Replays recorded feed responses. Returns { asked, missing }: every feed request the page made ({ url, t }, in
// order), and the ones with no recording (those fail).
// edit(url, json) may change a response before the page sees it (e.g. to put a car on a short-turn trip), or
// return null to have that request fail as if the feed were down. slow(url) may return ms to hold a response back.
// answer(url) may supply a response itself (a value, sent as JSON); undefined leaves it to the recording.
// What an open card asks to work out the last hour (predictions all along the route, platforms down the line) isn't in the
// recordings: unless answer() has it, TTC knows of nothing there.
const forLastHour = url => (url.match(/stops=/g) || []).length > 5 || url.includes("/get-next-train-time/");
async function replay(page, name, { edit, slow, answer } = {}) {
  const fx = loadFixtures(name), asked = [], missing = [];
  const fail = (route, status) => route.fulfill({ status, body: "{}", headers: { "access-control-allow-origin": "*" } });
  await page.route(FEEDS, async route => {
    const url = route.request().url(), said = answer && answer(url);
    const hit = said !== undefined ? { status: said === null ? 503 : 200, body: JSON.stringify(said) } : fx[url] || (forLastHour(url) ? { status: 200, body: "[]" } : null);
    asked.push({ url, t: Date.now() });
    if (!hit) { missing.push(url); return fail(route, 404); }
    const ms = slow && slow(url); if (ms) await new Promise(r => setTimeout(r, ms));
    let body = hit.body;
    if (edit && hit === fx[url]) { const out = edit(url, JSON.parse(body)); if (out === null) return fail(route, 503); if (out !== undefined) body = JSON.stringify(out); }
    return route.fulfill({ status: hit.status, body,
      headers: { "content-type": "application/json", "access-control-allow-origin": "*" } });
  });
  return { asked, missing };
}

// Records live feed responses for a scenario (used by tests/record.js).
async function record(page, store) {
  await page.route(FEEDS, async route => {
    const res = await route.fetch();
    store[route.request().url()] = { status: res.status(), body: await res.text() };
    return route.fulfill({ response: res });
  });
}

// GO's timetable changes daily and what it shows depends on the clock, so tests see none unless they bring their own (go: the
// timetable, or null for one that won't load; now: what time it is).
const NO_GO = { made: "2026-12-21", got: "2026-12-21", dates: [], lines: [], stations: [], union: [], names: [], boards: [], counts: [] };

// A phone with optional iOS-style compass permission and/or the iPhone app bridge.
// taptic: the app's haptic bridge exists, and what the page asks it to play is recorded in __t.haptics, each with the
// moment it was asked (on the page's animation clock). Defaults to on in the app; can be forced on to show a plain
// web page never uses it.
// fixes: what the phone's location watch reports, as [msAfterAsked, lat, lon, accuracyM, ageMs?] (omit = any ask counts as a prompt)
async function phone(browser, { ios = false, native = false, taptic = native, device = "iPhone 13", reducedMotion = "no-preference", fixes = null, viewport = null, go = NO_GO, via = NO_GO, north = NO_GO, now = null, places = () => [] } = {}) {
  const ctx = await browser.newContext({ ...devices[device], reducedMotion, ...(viewport ? { viewport } : {}) });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  for (const [file, T] of [["go", go], ["via", via], ["northlander", north]])
    await page.route(`**/${file}-times.json`, route => T ? route.fulfill({ json: T }) : route.fulfill({ status: 503, body: "" }));
  const searched = []; // what the page asked the address search, in order; places(text) answers (null: it's down)
  await page.route("https://geolocator.api.geo.ca/**", route => { const u = new URL(route.request().url()), said = places(u.searchParams.get("q")); searched.push(u.href);
    return route.fulfill(said ? { json: said, headers: { "access-control-allow-origin": "*" } } : { status: 503, body: "", headers: { "access-control-allow-origin": "*" } }); });
  if (now) await page.clock.setFixedTime(new Date(now));
  await page.addInitScript(({ ios, native, taptic, fixes }) => {
    window.__t = { geo: 0, perm: 0, haptics: [] };
    if (taptic) window.webkit = { messageHandlers: { haptic: { postMessage: m => window.__t.haptics.push({ ...m, at: document.timeline.currentTime }) } } };
    const g = navigator.geolocation;
    if (g) g.getCurrentPosition = () => { window.__t.geo++; }; // a call here = a browser location prompt
    if (g) g.watchPosition = ok => {
      window.__t.geo++;
      for (const [ms, latitude, longitude, accuracy, age = 0] of fixes || [])
        setTimeout(() => ok({ coords: { latitude, longitude, accuracy }, timestamp: Date.now() - age }), ms);
      return window.__t.geo;
    };
    if (g) g.clearWatch = () => {};
    if (ios) DeviceOrientationEvent.requestPermission = () => { window.__t.perm++; return Promise.resolve("granted"); };
    else delete DeviceOrientationEvent.requestPermission;
    if (native) window.RAIL_NATIVE = true;
    window.__compass = (h, acc, alpha) => { // an iOS Safari deviceorientation event with a magnetic compass heading (± acc) and the gyro's angle
      const e = new Event("deviceorientation");
      Object.defineProperty(e, "webkitCompassHeading", { value: h }); if (acc != null) Object.defineProperty(e, "webkitCompassAccuracy", { value: acc }); if (alpha != null) Object.defineProperty(e, "alpha", { value: alpha });
      dispatchEvent(e);
    };
  }, { ios, native, taptic, fixes });
  return { ctx, page, errors, searched };
}

const ready = page => page.waitForFunction(() => document.querySelectorAll(".blip[data-i]").length > 0, null, { timeout: 15000 });
async function tapEl(page, selector) {
  let el = page.locator(selector).first();
  // a radar marker: tap the dot (its touch target is the first circle), not the middle of dot + label, which can be empty space
  if (await el.evaluate(n => n.matches(".blip"))) el = el.locator("circle").first();
  const b = await el.boundingBox();
  await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
}

module.exports = { chromium, serve, replay, loadFixtures, record, phone, ready, tapEl, fixtureFile, SITE };
