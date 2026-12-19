// End-to-end tests of the built site (_site/) on an emulated iPhone, with TTC feeds replayed from fixtures.
// Run: npm test   (builds _site/ first)
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path");
const { chromium, serve, replay, phone, ready, tapEl, SITE } = require("./harness");
const scenarios = require("./scenarios");

let site, browser;
before(async () => { site = await serve(); browser = await chromium.launch(); });
after(async () => { await browser.close(); site.close(); });

const at = (name, extra = "&fixed") => `${site.url}?lat=${scenarios[name].lat}&lon=${scenarios[name].lon}${extra}`;

// opens the radar at a scenario and waits for the ping to land
async function open(name, opts = {}, url = at(name)) {
  const t = await phone(browser, opts);
  t.missing = await replay(t.page, name, opts.edit);
  await t.page.goto(url);
  if (opts.native) await t.page.evaluate(({ lat, lon }) => railNative.position(lat, lon, 8, Date.now()), scenarios[name]);
  await ready(t.page);
  await t.page.waitForTimeout(300);
  return t;
}
function done(t) {
  assert.deepEqual(t.errors, [], "page errors");
  assert.deepEqual(t.missing, [], "feed requests with no recorded fixture (run `npm run record`)");
  return t.ctx.close();
}
const sheetText = page => page.$eval("#sheet", el => el.hidden ? "" : el.textContent.replace(/\s+/g, " ").trim());

test("build is stamped and serves every web file", () => {
  const html = fs.readFileSync(path.join(SITE, "index.html"), "utf8");
  assert.match(html, /<meta name="build" content="[0-9a-f]{7} · \d{4}-\d{2}-\d{2}">/);
  assert.match(html, /src="rail-lines\.js\?v=[0-9a-f]{7}"/);
  for (const f of ["rail-lines.js", "manifest.webmanifest", "icon-180.png", "icon-512.png", "web/index.html"]) assert.ok(fs.existsSync(path.join(SITE, f)), f);
});

test("rail data covers Lines 1, 2, 4, 5 and 6", () => {
  const window = {};
  new Function("window", fs.readFileSync(path.join(SITE, "rail-lines.js"), "utf8"))(window);
  assert.deepEqual(Object.keys(window.RAIL_LINES).sort(), ["1", "2", "4", "5", "6"]);
  for (const L of Object.values(window.RAIL_LINES)) assert.ok(L.dirs.length === 2 && L.dirs.every(d => d.length > 1));
});

for (const name of Object.keys(scenarios)) {
  test(`${name}: pings the 5 nearest real streetcars/trains, never a replacement bus`, async () => {
    const t = await open(name);
    const r = await t.page.evaluate(() => ({
      top: last.top.map(v => ({ kind: v.kind, id: v.id, d: v.d })),
      blips: document.querySelectorAll(".blip[data-i]").length,
      geo: __t.geo,
    }));
    assert.equal(r.blips, 5);
    assert.equal(r.geo, 0, "launch position must not ask the browser for location");
    for (const v of r.top) {
      assert.ok(v.kind === "sc" || v.kind === "train", `unexpected ${v.kind}`);
      if (v.kind === "sc") assert.ok(+v.id >= 4400 && +v.id <= 4699, `vehicle ${v.id} isn't a streetcar`);
    }
    const ds = r.top.map(v => v.d);
    assert.deepEqual(ds, [...ds].sort((a, b) => a - b), "nearest first");
    await done(t);
  });
}

test("moving away is drawn hollow; coming toward you is solid", async () => {
  for (const name of Object.keys(scenarios)) {
    const t = await open(name);
    const r = await t.page.evaluate(() => last.top.map((v, i) => {
      const g = document.querySelector(`.blip[data-i="${i}"]`), dots = [...g.querySelectorAll(".vis circle")];
      const main = dots[dots.length - 1];
      return { approaching: v.approaching, beforeYou: !!(v.turn && v.turn.beforeYou), away: g.classList.contains("away"), fill: main.getAttribute("fill"),
        halo: !!g.querySelector(".halo"), label: g.getAttribute("aria-label") };
    }));
    for (const b of r) {
      if (b.approaching === false || b.beforeYou) {
        assert.ok(b.away && b.fill === "#06110d" && !b.halo, `away vehicle not hollow: ${JSON.stringify(b)}`);
        assert.match(b.label, b.beforeYou ? /turns back before reaching you/ : /moving away/);
      } else {
        assert.ok(!b.away && b.fill !== "#06110d", `vehicle not solid: ${JSON.stringify(b)}`);
        assert.equal(b.halo, b.approaching === true);
      }
    }
    assert.match(await t.page.textContent("#hint"), /coming.*moving away/);
    await done(t);
  }
});

test("an open vehicle card never covers PING or the dot it's about", async () => {
  for (const device of ["iPhone SE", "iPhone 13", "iPhone 15 Pro Max"]) for (const name of Object.keys(scenarios)) {
    const t = await open(name, { device });
    const n = await t.page.locator(".blip[data-i]").count();
    for (let i = 0; i < n; i++) {
      if (!(await t.page.$eval("#sheet", el => el.hidden))) await tapEl(t.page, "#sheet [data-close]");
      await tapEl(t.page, `.blip[data-i="${i}"]`);
      await t.page.waitForTimeout(250);
      const r = await t.page.evaluate(() => {
        const card = document.querySelector("#sheet"), ping = document.querySelector("#ping").getBoundingClientRect();
        const sel = document.querySelector(".selring"), sr = sel && sel.getBoundingClientRect();
        const hit = document.elementFromPoint(ping.x + ping.width / 2, ping.y + ping.height / 2);
        return { open: !card.hidden, cardTop: card.offsetTop, pingTop: ping.top, pingBottom: ping.bottom,
          pingHit: !!hit && !!hit.closest("#ping"), dotBottom: sr ? sr.bottom : null };
      });
      const where = `${device} ${name} dot ${i}`;
      assert.ok(r.open, `${where}: card didn't open`);
      assert.ok(r.pingBottom <= r.cardTop - 4, `${where}: card (top ${r.cardTop}) covers PING (bottom ${r.pingBottom})`);
      assert.ok(r.pingTop >= 0 && r.pingHit, `${where}: PING not tappable`);
      assert.ok(r.dotBottom != null && r.dotBottom <= r.cardTop, `${where}: selected dot (bottom ${r.dotBottom}) under the card (top ${r.cardTop})`);
    }
    // closing the card puts the radar back in the middle
    await tapEl(t.page, "#sheet [data-close]");
    await t.page.waitForTimeout(150);
    const mid = await t.page.evaluate(() => { const b = document.querySelector("#ping").getBoundingClientRect(); return Math.abs(b.top + b.height / 2 - innerHeight / 2); });
    assert.ok(mid < 1, `${device} ${name}: PING not re-centred`);
    await done(t);
  }
});

// Puts extra streetcars into a route's live feed (default: one on Spadina just south of Queen, heading south).
const addCars = (route, ...cars) => (url, j) => {
  if (!url.includes(`command=vehicleLocations&a=ttc&r=${route}&`)) return;
  j.vehicle = [].concat(j.vehicle || [], ...cars.map(c => ({ routeTag: route, lat: "43.6474", lon: "-79.3959", heading: "160",
    speedKmHr: "0", secsSinceReport: "3", predictable: "true", ...c })));
  return j;
};
const add510 = (id, dirTag) => addCars("510", { id, dirTag });
const blip = (page, id) => page.evaluate(id => {
  const i = last.top.findIndex(v => v.id === id), g = document.querySelector(`.blip[data-i="${i}"]`);
  return i < 0 ? null : { i, turn: last.top[i].turn, away: g.classList.contains("away"), ring: !!g.querySelector(".vis .st"),
    label: g.querySelector(".bliplbl").textContent, aria: g.getAttribute("aria-label"),
    hint: document.querySelector("#hint").textContent, hintFits: document.querySelector("#hint").scrollWidth <= innerWidth };
}, id);

test("a short-turning streetcar is marked ↩ and its card says where it turns back", async () => {
  const t = await open("king-spadina", { device: "iPhone SE", edit: add510("4690", "510_0_510B") }); // ends at Queens Quay, not Union
  const b = await blip(t.page, "4690");
  assert.ok(b, "short-turning car is among the 5 nearest");
  assert.deepEqual(b.turn, { at: "Queens Quay", usual: "Union Station", beforeYou: false });
  assert.ok(b.ring && !b.away, JSON.stringify(b));
  assert.match(b.label, /^510↩/);
  assert.match(b.aria, /short turn at Queens Quay, coming toward you/);
  assert.match(b.hint, /short turn/);
  assert.ok(b.hintFits, "legend fits on one line");
  if (!(await t.page.$eval("#sheet", el => el.hidden))) await tapEl(t.page, "#sheet [data-close]");
  await tapEl(t.page, `.blip[data-i="${b.i}"]`);
  await t.page.waitForTimeout(200);
  const s = await sheetText(t.page);
  assert.match(s, /↩︎? Short turn/);
  assert.match(s, /Turns back at Queens Quay\. Doesn't go on to Union Station\./);
  assert.match(s, /Walk to |You're at the /, "it still reaches you, so it says where to catch it");
  assert.deepEqual(t.errors, []);
  await t.ctx.close();
});

test("a short turn that ends before your stop is drawn hollow, with no walking directions", async () => {
  // you're one stop past King; this car's trip ends at King
  const t = await open("spadina-front", { edit: add510("4691", "510_0_510ki") });
  const b = await blip(t.page, "4691");
  assert.ok(b, "short-turning car is among the 5 nearest");
  assert.deepEqual(b.turn, { at: "King", usual: "Union Station", beforeYou: true });
  assert.ok(b.ring && b.away, JSON.stringify(b));
  assert.match(b.aria, /turns back before reaching you/);
  if (!(await t.page.$eval("#sheet", el => el.hidden))) await tapEl(t.page, "#sheet [data-close]");
  await tapEl(t.page, `.blip[data-i="${b.i}"]`);
  await t.page.waitForTimeout(200);
  const s = await sheetText(t.page);
  assert.match(s, /Turns back at King before reaching you/);
  assert.match(s, /Doesn't go on to Union Station/);
  assert.doesNotMatch(s, /Walk to|You're at the/);
  assert.deepEqual(t.errors, []);
  await t.ctx.close();
});

test("a streetcar TTC has on no trip is still shown, marked ?", async () => {
  // e.g. a 506 out on Carlton at 21 km/h with no trip in the feed: it used to be hidden, so the radar showed the next one
  const t = await open("king-spadina", { edit: addCars("510", { id: "4692", speedKmHr: "12", predictable: "false" }) });
  const b = await blip(t.page, "4692");
  assert.ok(b, "car with no trip is among the 5 nearest");
  assert.match(b.label, /^510\?/);
  assert.match(b.aria, /no trip in TTC's feed/);
  if (!(await t.page.$eval("#sheet", el => el.hidden))) await tapEl(t.page, "#sheet [data-close]");
  await tapEl(t.page, `.blip[data-i="${b.i}"]`);
  await t.page.waitForTimeout(200);
  const s = await sheetText(t.page);
  assert.match(s, /✓ Streetcar No trip car 4692/);
  assert.match(s, /no destination or arrival time/);
  assert.deepEqual(t.errors, []);
  await t.ctx.close();
});

test("left out: cars parked in a carhouse yard, and GPS reports over 3 minutes old", async () => {
  const t = await open("king-spadina", { edit: addCars("501",
    { id: "4693", lat: "43.6396", lon: "-79.4477", heading: "-4" },                 // standing in Roncesvalles carhouse, no trip
    { id: "4694", lat: "43.6411", lon: "-79.4470", speedKmHr: "15", heading: "90" },  // on Queen beside it, moving, no trip
    { id: "4695", lat: "43.6456", lon: "-79.3952", dirTag: "501_0_501Acon", secsSinceReport: "400" }) }); // 7 min old, "at" King & Spadina
  const ids = await t.page.evaluate(async () => (await streetcars(last.pos)).cars.map(c => c.id));
  assert.ok(!ids.includes("4693"), "parked in the yard");
  assert.ok(ids.includes("4694"), "moving on the street next to the yard");
  assert.ok(!ids.includes("4695"), "stale GPS");
  assert.ok(!(await t.page.evaluate(() => last.top.some(v => v.id === "4695"))));
  assert.deepEqual(t.errors, []);
  await t.ctx.close();
});

test("short turns are judged against where the route's cars are actually going", async () => {
  const t = await open("king-spadina");
  const r = await t.page.evaluate(async () => {
    const rc = await routeConfig("501"), pos = { lat: 43.6525, lon: -79.3793 }, dir = tag => rc.dirs.find(d => d.tag === tag);
    const fleet = (tag, n) => Array.from({ length: n }, () => ({ route: "501", dirTag: tag }));
    return {
      // 501 cars now run to Humber; the Long Branch pattern still exists, so "shorter than the longest" isn't enough
      humber: shortTurn(rc, "501", dir("501_1_501Acon"), fleet("501_1_501Acon", 12), pos),
      roncesvalles: shortTurn(rc, "501", dir("501_1_NERQ"), fleet("501_1_501Acon", 12), pos),
      full: shortTurn(rc, "501", dir("501_0_501Acon"), fleet("501_0_501Acon", 12), pos),
    };
  });
  assert.equal(r.humber, null);
  assert.equal(r.full, null);
  assert.deepEqual(r.roncesvalles, { at: "Roncesvalles", usual: "Humber", beforeYou: false });
  await done(t);
});

// For each marker: how far (degrees) the radar line was from it at the moment it started to appear (or fade).
// ---- distance and location: "a 506 passed 1–3 m from me and the radar had it about 1 km away, in the right direction" ----
// What the radar's rings say about each marker: its distance from PING's rim, in metres at the ring scale.
const radarRead = page => page.evaluate(() => {
  const rings = [...document.querySelectorAll("#radar circle.ring")].map(c => +c.getAttribute("r")).sort((a, b) => a - b);
  const lbl = document.querySelector(".ringlbl"); // the first ring's label, when there's room for one
  return { ring1: rings[0], m1: Math.round((rings[0] - R0) / view.s), lbl1: lbl && lbl.textContent, items: view.items.map(it => {
    const r = Math.hypot(it.x, it.y), txt = it.el.querySelector(".bliplbl").textContent;
    return { id: it.v.id, d: it.v.d, r, edge: it.edge, reads: (r - R0) / view.s, label: txt };
  }), btn: document.querySelector("#ping").getBoundingClientRect().width / 2 };
});

for (const device of ["iPhone 13", "iPhone SE"]) {
  test(`${device}: a streetcar passing right beside you is drawn at PING's edge, well inside the first ring`, async () => {
    const me = scenarios["king-spadina"];
    const t = await open("king-spadina", { device, edit: addCars("504",
      { id: "4696", dirTag: "504_0_504Acon", lat: String(me.lat + 3 / 110540), lon: String(me.lon), heading: "74" }) });
    for (const card of ["open", "closed"]) {
      if (card === "closed") { await tapEl(t.page, "#sheet [data-close]"); await t.page.waitForTimeout(300); }
      else assert.match(await sheetText(t.page), /car 4696.*<10 m N of you/, "its card opens by itself and gives the distance");
      const R = await radarRead(t.page), car = R.items.find(i => i.id === "4696");
      assert.ok(car && car.d < 5, `car is ${car && car.d} m away`);
      assert.ok(car.r > R.btn && car.r < R.btn + 30, `card ${card}: marker ${car.r.toFixed(0)} px out, button edge at ${R.btn} px`);
      assert.ok(car.reads < 15, `card ${card}: by the rings it reads ${car.reads.toFixed(0)} m`);
      assert.ok(R.m1 >= 50 && car.r < R.ring1 - 25, `card ${card}: marker at ${car.r.toFixed(0)} px, first ring (${R.m1} m) at ${R.ring1.toFixed(0)} px`);
      if (R.lbl1) assert.equal(parseFloat(R.lbl1) * (/km/.test(R.lbl1) ? 1000 : 1), R.m1, "the first ring's label is its real distance");
      assert.match(car.label, /^504<10 m$/);
      // and everything else reads true too: where a marker sits against the rings is how far away the vehicle is
      for (const it of R.items.filter(i => !i.edge))
        assert.ok(Math.abs(it.reads - it.d) < Math.max(8, it.d * 0.05), `card ${card}: ${it.id} is ${it.d.toFixed(0)} m away but reads ${it.reads.toFixed(0)} m`);
    }
    assert.deepEqual(t.errors, []);
    await t.ctx.close();
  });
}

test("every marker is labelled with its distance", async () => {
  const t = await open("queen-yonge");
  const r = await t.page.evaluate(() => view.items.map(it => [it.el.querySelector(".bliplbl .dl").textContent, (it.v.kind === "train" ? "~" : "") + fmtDist(it.v.d)]));
  assert.ok(r.length >= 5);
  for (const [shown, want] of r) assert.equal(shown, want);
  await done(t);
});

// A phone's first answer to "where am I" is often a rough Wi-Fi/cell guess that sharpens over a second or two.
const HERE = scenarios["king-spadina"], OFF = 0.008; // 0.008° of latitude ≈ 890 m
async function openLive(fixes) {
  const t = await phone(browser, { fixes });
  t.missing = await replay(t.page, "king-spadina");
  await t.page.goto(site.url);
  await t.page.waitForSelector("#ping");
  t.t0 = Date.now();
  await tapEl(t.page, "#ping");
  await ready(t.page);
  t.took = Date.now() - t.t0;
  return t;
}
const where = page => page.evaluate(() => ({ pos: last.pos, status: document.querySelector("#status").textContent,
  circle: [...document.querySelectorAll(".acclbl")].map(n => n.textContent).join(), asked: __t.geo,
  where: document.querySelector("#where").textContent.replace(/\s+/g, " ").trim() }));

test("ping waits for the phone's location to sharpen instead of using its first rough guess", async () => {
  const t = await openLive([[50, HERE.lat + OFF, HERE.lon, 900], [800, HERE.lat + 0.001, HERE.lon, 65],
    [1600, HERE.lat + 0.0003, HERE.lon, 35], [2400, HERE.lat, HERE.lon, 8]]);
  const r = await where(t.page);
  assert.deepEqual(r.pos, { lat: HERE.lat, lon: HERE.lon, acc: 8, live: true });
  assert.ok(t.took >= 2300, `ping landed after ${t.took} ms`);
  assert.equal(r.asked, 1, "one location request");
  assert.doesNotMatch(r.status, /only good to/);
  assert.equal(r.circle, "");
  assert.match(r.where, /^Radar centred on 43\.64\d+, -79\.39\d+ ±8 m, from your browser's location\. Check it in Maps/);
  // the watch is still running: a second ping is immediate and doesn't ask again
  await t.page.waitForTimeout(600);
  const t1 = Date.now();
  await tapEl(t.page, "#ping");
  await t.page.waitForFunction(() => !busy);
  assert.ok(Date.now() - t1 < 2000, `second ping took ${Date.now() - t1} ms`);
  assert.equal((await where(t.page)).asked, 1);
  await done(t);
});

test("a rough location is used only after a wait, says so, and is replaced when a sharp one comes in", async () => {
  const t = await openLive([[50, HERE.lat + OFF, HERE.lon, 900], [5500, HERE.lat, HERE.lon, 8]]);
  let r = await where(t.page);
  assert.equal(r.pos.acc, 900);
  assert.ok(t.took >= 1500, `gave the phone ${t.took} ms to do better`);
  assert.match(r.status, /your location is only good to ±900 m: is Precise Location off\? See ⓘ/);
  assert.ok(await t.page.$("#radar circle.acc"), "accuracy circle drawn");
  assert.match(r.where, /±900 m, from your browser's location\..*Precise Location is on\./);
  const far = await t.page.evaluate(() => last.top[0].d);
  // the sharp fix arrives: the radar redoes itself around it without another tap
  await t.page.waitForFunction(() => last.pos.acc === 8 && !busy, null, { timeout: 10000 });
  await t.page.waitForTimeout(300);
  r = await where(t.page);
  assert.equal(r.pos.lat, HERE.lat);
  assert.doesNotMatch(r.status, /only good to/);
  assert.equal(r.circle, "");
  assert.notEqual(await t.page.evaluate(() => last.top[0].d), far);
  assert.deepEqual(t.errors, []); // (no fixtures were recorded for the wrong spot 890 m north, so not done(t))
  await t.ctx.close();
});

test("a so-so location (±60 m) is shown as a circle on the radar", async () => {
  const t = await openLive([[50, HERE.lat, HERE.lon, 60]]);
  const r = await where(t.page);
  assert.equal(r.pos.acc, 60);
  assert.ok(t.took < 3500, `one fix and nothing more shouldn't hold the ping for the full wait: ${t.took} ms`);
  assert.match(r.status, /only good to ±60 m$/);
  assert.equal(r.circle, "you: ±60 m");
  const c = await t.page.evaluate(() => { const rings = [...document.querySelectorAll("#radar circle.ring")].map(c => +c.getAttribute("r")).sort((a, b) => a - b);
    return { acc: +document.querySelector("#radar circle.acc").getAttribute("r"), R0, ring1: rings[0] }; });
  assert.ok(c.acc > c.R0 && c.acc < c.ring1 * 3, JSON.stringify(c));
  await done(t);
});

const sweepMiss = (page, sel) => page.evaluate(sel => {
  const line = document.querySelector("#sweep").getAnimations()[0], P = line.effect.getTiming().duration;
  const b = document.querySelector("#ping").getBoundingClientRect(), cx = b.x + b.width / 2, cy = b.y + b.height / 2;
  return [...document.querySelectorAll(sel)].map(el => {
    const a = el.getAnimations()[0]; if (!a) return null; // already fully shown
    const T = a.startTime + a.effect.getTiming().delay;
    const lineAt = ((T - line.startTime) % P) / P * 360; // the line's angle then, clockwise from up
    const r = el.querySelector("circle").getBoundingClientRect(); // the marker's tap circle, centred on it
    const at = (Math.atan2(r.x + r.width / 2 - cx, cy - r.y - r.height / 2) * 180 / Math.PI + 360) % 360;
    return Math.abs(((lineAt - at + 540) % 360) - 180);
  }).filter(x => x != null);
}, sel);

test("ping: each dot appears as the radar line reaches it; the last ping's dots fade as it passes", async () => {
  const t = await phone(browser);
  t.missing = await replay(t.page, "king-spadina");
  await t.page.goto(at("king-spadina"));
  await ready(t.page);
  const fresh = await sweepMiss(t.page, ".blip[data-i],.blip[data-b]");
  assert.ok(fresh.length >= 3, `timed ${fresh.length} dots`);
  assert.ok(fresh.every(d => d < 2), `dots appear ${fresh.map(Math.round)}° from the line`);
  assert.equal(await t.page.$eval("#sweep", el => getComputedStyle(el).opacity), "1", "line visible while sweeping");
  // after one turn the line fades and everything is showing
  await t.page.waitForFunction(() => getComputedStyle(document.querySelector("#sweep")).opacity === "0", null, { timeout: 4000 });
  assert.ok(await t.page.$$eval(".blip", els => els.every(el => getComputedStyle(el).opacity === "1")));
  // ping again: what was on screen stays until the line passes over it
  await tapEl(t.page, "#ping");
  await t.page.waitForSelector("#ghosts > g", { state: "attached" });
  const old = await sweepMiss(t.page, "#ghosts > g");
  assert.ok(old.length >= 3 && old.every(d => d < 2), `old dots fade ${old.map(Math.round)}° from the line`);
  await t.page.waitForFunction(() => !document.querySelector("#ghosts"), null, { timeout: 4000 });
  await done(t);
});

test("ping with Reduce Motion on: no sweep, dots show at once", async () => {
  const t = await open("king-spadina", { reducedMotion: "reduce" });
  const r = await t.page.evaluate(() => ({ anims: [...document.querySelectorAll(".blip")].filter(el => el.getAnimations().length).length,
    sweep: getComputedStyle(document.querySelector("#sweep")).opacity }));
  assert.deepEqual(r, { anims: 0, sweep: "0" });
  await done(t);
});

test("launch coordinates are removed from the address after use", async () => {
  const t = await open("king-spadina", {}, at("king-spadina", ""));
  assert.equal(new URL(t.page.url()).search, "");
  await done(t);
});

test("tapping a dot opens its card: car number and where to walk", async () => {
  let t, i = -1;
  for (const name of Object.keys(scenarios)) { // whichever recording has a streetcar coming toward you
    t = await open(name);
    i = await t.page.evaluate(() => last.top.findIndex(v => v.kind === "sc" && v.approaching && v.stop));
    if (i >= 0) break;
    await done(t);
  }
  assert.ok(i >= 0, "a fixture has an approaching streetcar");
  await tapEl(t.page, `.blip[data-i="${i}"]`);
  await t.page.waitForTimeout(200);
  const s = await sheetText(t.page), id = await t.page.evaluate(i => last.top[i].id, i);
  assert.match(s, /✓ Streetcar/);
  assert.ok(s.includes(`car ${id}`), s);
  assert.match(s, /Walk to .+?\d[\d.]* k?m [NESW]{1,2}\b|You're at the /, s);
  await done(t);
});

test("trains point you to the station", async () => {
  const t = await open("queen-yonge");
  const i = await t.page.evaluate(() => last.top.findIndex(v => v.kind === "train" && v.approaching));
  assert.ok(i >= 0, "fixture has an approaching train");
  await tapEl(t.page, `.blip[data-i="${i}"]`);
  await t.page.waitForTimeout(200);
  assert.match(await sheetText(t.page), /Line \d.*(Walk to .+ Station|You're at the .+ Station)/);
  await done(t);
});

test("iOS Safari: first tap asks for the compass, then the radar turns with the phone", async () => {
  const t = await open("king-spadina", { ios: true });
  const p = t.page;
  assert.equal(await p.textContent("#hint"), "Tap anywhere to turn on the compass");
  await tapEl(p, ".blip[data-i='0']");
  assert.equal(await p.evaluate(() => __t.perm), 1, "permission requested on first tap");
  for (let k = 0; k < 30; k++) { await p.evaluate(() => __compass(100)); await p.waitForTimeout(20); } // magnetic 100° ≈ true 90° (east)
  await p.waitForTimeout(500);
  const r = await p.evaluate(() => ({
    headup: document.body.classList.contains("headup"), h: dispH,
    off: view.items.filter(it => !it.rim && !it.edge).map(it => {
      const want = norm(bearing(last.pos, it.v) - dispH), got = norm(Math.atan2(it.x, -it.y) / rad);
      return Math.min(Math.abs(want - got), 360 - Math.abs(want - got));
    }),
  }));
  assert.ok(r.headup);
  assert.ok(Math.abs(r.h - 89.9) < 1, `heading ${r.h}`);
  assert.ok(r.off.length && r.off.every(d => d < 1), `markers off their bearing by ${r.off}`);
  // compass button → north-up
  await tapEl(p, "#compassBtn");
  await p.waitForTimeout(800);
  assert.equal(await p.evaluate(() => dispH), 0);
  assert.ok(!(await p.evaluate(() => document.body.classList.contains("headup"))));
  await done(t);
});

test("iPhone app: location and compass come from the app, no prompts", async () => {
  const t = await open("king-spadina", { native: true, ios: true });
  const p = t.page;
  await p.evaluate(() => railNative.heading(200));
  await p.waitForTimeout(600);
  const r = await p.evaluate(() => ({ geo: __t.geo, perm: __t.perm, headup: document.body.classList.contains("headup"),
    h: dispH, hint: document.querySelector("#hint").textContent, build: document.querySelector("#build").textContent }));
  assert.equal(r.geo, 0); assert.equal(r.perm, 0);
  assert.ok(r.headup && Math.abs(r.h - 200) < 1, JSON.stringify(r));
  assert.notEqual(r.hint, "Tap anywhere to turn on the compass");
  assert.match(r.build, /iPhone app/);
  assert.match(await p.textContent("#where"), /±8 m, from the app's GPS/);
  await done(t);
});

test("iPhone app: location turned off says how to fix it", async () => {
  const t = await phone(browser, { native: true });
  t.missing = await replay(t.page, "king-spadina");
  await t.page.goto(site.url);
  await t.page.evaluate(() => railNative.denied());
  await t.page.waitForFunction(() => /Location is off/.test(document.querySelector("#status").textContent), null, { timeout: 10000 });
  await done(t);
});
