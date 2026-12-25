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

// a phone with a scenario's recorded feeds behind it; nothing opened yet
async function boot(name, opts = {}) {
  const t = await phone(browser, opts);
  return Object.assign(t, await replay(t.page, name, opts));
}
// opens the radar at a scenario and waits for the ping to land
async function open(name, opts = {}, url = at(name)) {
  const t = await boot(name, opts);
  // ttc: the app's bridge to TTC's GTFS-realtime vehicle feed answers with this (base64 protobuf)
  if (opts.ttc) await t.page.addInitScript(b64 => { window.__t.ttc = []; window.webkit.messageHandlers.ttc = {
    postMessage: async url => (window.__t.ttc.push(url), url === "https://bustime.ttc.ca/gtfsrt/vehicles" ? b64 : Promise.reject(new Error("not a TTC feed"))) }; }, opts.ttc);
  await t.page.goto(url);
  if (opts.native) await t.page.evaluate(({ lat, lon, acc }) => railNative.position(lat, lon, acc, Date.now()), { ...scenarios[name], acc: 8, ...opts.me }); // me: where you stand, how sure GPS is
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
const closeCard = async page => { if (!(await page.$eval("#sheet", el => el.hidden))) { await tapEl(page, "#sheet [data-close]"); await page.waitForTimeout(300); } };
// taps the i-th nearest marker and returns what its card says
async function cardOf(page, i) {
  await closeCard(page);
  await tapEl(page, `.blip[data-i="${i}"]`);
  await page.waitForTimeout(200);
  return sheetText(page);
}
// turns the phone to a compass heading (magnetic, as iOS Safari reports it) and lets the radar settle
async function face(page, h) {
  for (let k = 0; k < 25; k++) { await page.evaluate(h => __compass(h), h); await page.waitForTimeout(15); }
  await page.waitForTimeout(450);
}

test("build is stamped, carries the rail data in the page and serves every web file", () => {
  const html = fs.readFileSync(path.join(SITE, "index.html"), "utf8");
  assert.match(html, /<meta name="build" content="[0-9a-f]{7} · \d{4}-\d{2}-\d{2}">/);
  assert.match(html, /<script>window\.RAIL_LINES = \{"1":/);
  assert.doesNotMatch(html, /<script[^>]+src=/, "the page loads no other script");
  for (const f of ["manifest.webmanifest", "go-times.json", "via-times.json", "northlander-times.json", "map.json", "icon-180.png", "icon-512.png", "web/index.html"]) assert.ok(fs.existsSync(path.join(SITE, f)), f);
});

test("rail data covers Lines 1, 2, 4, 5 and 6", () => {
  const window = {};
  new Function("window", fs.readFileSync(path.join(__dirname, "..", "web", "rail-lines.js"), "utf8"))(window);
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

// opens a replacement bus's card by its number
const busCard = async (page, id) => {
  const i = await page.evaluate(id => last.close.findIndex(b => b.id === id), id);
  await closeCard(page); await page.locator(`.blip[data-b='${i}']`).dispatchEvent("click"); await page.waitForTimeout(200);
  return sheetText(page);
};
// opens a car's card by its number (tapping its marker, whatever lies over it)
const carCard = async (page, id) => {
  const b = await blip(page, id); assert.ok(b, `car ${id} is among the 5 nearest`);
  await closeCard(page); await page.locator(`.blip[data-i='${b.i}']`).dispatchEvent("click"); await page.waitForTimeout(200); // (another marker's label may lie over it)
  return sheetText(page);
};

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
  const s = await cardOf(t.page, b.i);
  assert.match(s, /↩︎? Short turn/);
  assert.match(s, /Turns back at Queens Quay\. Doesn't go on to Union Station\./);
  assert.match(s, /Nearest stop: .+ Streetcar: .+ You: /, "its card says where to catch it");
  assert.deepEqual(t.errors, []);
  await t.ctx.close();
});

test("a short turn that ends before your stop is drawn hollow, and its card says it turns back before the stop", async () => {
  // you're one stop past King; this car's trip ends at King
  const t = await open("spadina-front", { edit: add510("4691", "510_0_510ki") });
  const b = await blip(t.page, "4691");
  assert.ok(b, "short-turning car is among the 5 nearest");
  assert.deepEqual(b.turn, { at: "King", usual: "Union Station", beforeYou: true });
  assert.ok(b.ring && b.away, JSON.stringify(b));
  assert.match(b.aria, /turns back before reaching you/);
  const s = await cardOf(t.page, b.i);
  assert.match(s, /Turns back at King before reaching you/);
  assert.match(s, /Doesn't go on to Union Station/);
  assert.match(s, /Nearest stop: Spadina & Front stop #8123 Streetcar: \d+ m from the stop, turns back before it You: 20 m S/);
  // TTC's arrival predictions don't know about the turn: one for this car at your stop must not be believed
  const eta = await t.page.evaluate(async i => {
    const c = last.top[i], q = `command=predictionsForMultiStops&a=ttc&stops=${c.route}|${c.stop.tag}`;
    asked.set(q, Promise.resolve({ predictions: { routeTag: c.route, stopTag: c.stop.tag, direction: { prediction: { vehicle: c.id, minutes: "3" } } } }));
    return [await streetcarEtas([c]), c.eta];
  }, b.i);
  assert.deepEqual(eta, [false, undefined]);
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
  const s = await cardOf(t.page, b.i);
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
// The radar as drawn: every ring label (its text, and the radius it sits on), every marker (how far the vehicle
// really is, and the radius it sits on). Read from the screen, not from the app's own numbers.
const radarRead = page => page.evaluate(() => {
  const metres = t => parseFloat(t) * (/km/.test(t) ? 1000 : 1);
  const labels = [...document.querySelectorAll(".ringlbl")].filter(n => n.style.display !== "none").map(n => {
    const b = n.getBoundingClientRect(), c = document.querySelector("#ping").getBoundingClientRect();
    return { text: n.textContent, m: metres(n.textContent), r: Math.hypot(+n.getAttribute("x") - 5, +n.getAttribute("y") + 5),
      cx: b.x + b.width / 2 - (c.x + c.width / 2), cy: b.y + b.height / 2 - (c.y + c.height / 2) };
  }).sort((a, b) => a.r - b.r);
  const rings = [...document.querySelectorAll("#radar circle.ring")].map(c => +c.getAttribute("r")).sort((a, b) => a - b);
  const inv = r => Math.pow(Math.max(0, r - R0) / view.sc.S, 1 / view.sc.p); // radius → metres, by the rule the radar is drawn with
  return { p: view.sc.p, R0, rings, labels: labels.map(l => ({ ...l, reads: inv(l.r), onRing: rings.some(r => Math.abs(r - l.r) < 0.2) })),
    items: view.items.map(it => {
      const r = Math.hypot(it.x, it.y);
      return { id: it.v.id || it.v.line, d: meters(last.pos, it.v), r, x: it.x, y: it.y, edge: it.edge, rim: it.rim, reads: inv(r), label: it.el.querySelector(".bliplbl").textContent };
    }), btn: document.querySelector("#ping").getBoundingClientRect().width / 2 };
});
// No tolerance on ring labels: a label says exactly how far away anything on its ring is, and the first one is 0 m.
function ringsTrue(R, where, { crowded = false } = {}) {
  assert.equal(R.labels[0].text, "0 m", `${where}: the innermost ring (the button's) is 0 m`);
  assert.ok(Math.abs(R.labels[0].r - R.R0) < 0.2, `${where}: 0 m ring at ${R.labels[0].r} px`);
  for (const l of R.labels) {
    assert.ok(l.onRing, `${where}: label ${l.text} isn't on a ring`);
    assert.ok(Math.abs(l.reads - l.m) <= Math.max(0.5, l.m * 0.002), `${where}: ring labelled ${l.text} is where ${l.reads.toFixed(1)} m falls`);
    assert.match(l.text, /^\d+(\.\d+)? k?m$/);
  }
  for (const it of R.items) {
    assert.ok(Math.abs(it.reads - it.d) <= Math.max(1, it.d * 0.01), `${where}: ${it.id} is ${it.d.toFixed(0)} m away but sits where ${it.reads.toFixed(0)} m falls`);
    for (const l of R.labels) if (Math.abs(it.r - l.r) > 1) // and, without the radar's own arithmetic: inside a ring = nearer than its label
      assert.equal(it.r < l.r, it.d < l.m, `${where}: ${it.id} (${it.d.toFixed(0)} m) is on the wrong side of the ${l.text} ring`);
    if (!crowded) for (const l of R.labels) assert.ok(Math.hypot(it.x - l.cx, it.y - l.cy) > 12, `${where}: ring label ${l.text} is under marker ${it.id}`);
  }
}

for (const device of ["iPhone 13", "iPhone SE"]) {
  test(`${device}: a streetcar passing right beside you sits on the 0 m ring`, async () => {
    const me = scenarios["king-spadina"];
    const t = await open("king-spadina", { device, edit: addCars("504",
      { id: "4696", dirTag: "504_0_504Acon", lat: String(me.lat + 3 / 110540), lon: String(me.lon), heading: "74" }) });
    assert.equal(await sheetText(t.page), "", "no card opens by itself, even for the car right beside you");
    for (const card of ["open", "closed"]) {
      if (card === "closed") await closeCard(t.page);
      else assert.match(await carCard(t.page, "4696"), /car 4696 · the number on the one in front of you should match.*<10 m N of you/, "tapped: its card gives the distance, and says to check its number");
      const R = await radarRead(t.page), car = R.items.find(i => i.id === "4696");
      assert.ok(car && car.d < 5, `car is ${car && car.d} m away`);
      assert.ok(car.r > R.btn && Math.abs(car.r - R.R0) < 3, `card ${card}: marker ${car.r.toFixed(1)} px out, 0 m ring at ${R.R0} px, button edge at ${R.btn} px`);
      assert.match(car.label, /^504<10 m$/);
      ringsTrue(R, `${device}, card ${card}`);
    }
    assert.deepEqual(t.errors, []);
    await t.ctx.close();
  });
}

test("ring labels are exact on every screen, card open or closed, north-up or turning with the phone", async () => {
  for (const device of ["iPhone SE", "iPhone 13", "iPhone 15 Pro Max"]) for (const name of Object.keys(scenarios)) {
    const t = await open(name, { device, ios: true });
    await closeCard(t.page);
    const R = await radarRead(t.page);
    ringsTrue(R, `${device} ${name}`);
    assert.ok(R.labels.length >= 2, `${device} ${name}: only ${R.labels.map(l => l.text)} labelled`);
    await tapEl(t.page, ".blip[data-i='4']"); await t.page.waitForTimeout(300); // farthest of the five, card open
    ringsTrue(await radarRead(t.page), `${device} ${name}, card open`);
    for (const h of [100, 215, 330]) { // turn with the phone: markers swing round, some under the card
      await face(t.page, h);
      ringsTrue(await radarRead(t.page), `${device} ${name}, card open, facing ${h}°`);
    }
    await done(t);
  }
  const t = await open("king-spadina");
  assert.deepEqual(await t.page.evaluate(() => [0, 50, 750, 1000, 1250, 2500, 10000].map(ringText)), ["0 m", "50 m", "750 m", "1 km", "1.25 km", "2.5 km", "10 km"]);
  await t.ctx.close();
});

test("too little room (short screen, tall card): markers move round their own ring, never off it", async () => {
  let slid = 0;
  for (const name of Object.keys(scenarios)) {
    const t = await open(name, { device: "iPhone SE", viewport: { width: 320, height: 480 }, ios: true });
    const n = await t.page.locator(".blip[data-i]").count();
    for (const h of [null, 140]) { // north-up, then turning with the phone
      if (h != null) await face(t.page, h);
      for (let i = 0; i < n; i++) {
        await closeCard(t.page);
        await tapEl(t.page, `.blip[data-i="${i}"]`); await t.page.waitForTimeout(250);
        const R = await radarRead(t.page), where = `${name} dot ${i}${h == null ? "" : ` facing ${h}°`}`;
        ringsTrue(R, where, { crowded: true });
        slid += R.items.filter(it => it.edge).length;
        const box = await t.page.evaluate(() => { const c = document.querySelector("#ping").getBoundingClientRect(), s = document.querySelector("#sheet");
          return { open: !s.hidden, top: 50 - (c.y + c.height / 2), bottom: s.offsetTop - (c.y + c.height / 2), half: innerWidth / 2 }; });
        assert.ok(box.open, `${where}: card didn't open`);
        for (const it of R.items) assert.ok(Math.abs(it.x) <= box.half && it.y >= box.top && it.y <= box.bottom,
          `${where}: ${it.id} at ${it.x.toFixed(0)},${it.y.toFixed(0)} is off-screen or under the card (${JSON.stringify(box)})`);
      }
    }
    await done(t);
  }
  assert.ok(slid > 0, "this layout should force some markers off their true direction");
});

// When the five nearest are spread far apart (one at 80 m, the rest over a kilometre off), true scale would press
// the near one against the 0 m ring. The scale tightens with distance instead; the ring labels stay true.
const metresFrom = (me, v) => Math.hypot((v.lon - me.lon) * 111320 * Math.cos(me.lat * Math.PI / 180), (v.lat - me.lat) * 110540);
test("vehicles spread far apart: the scale tightens with distance, ring labels stay exact", async () => {
  const me = scenarios["king-spadina"];
  const edit = (url, j) => {
    if (!url.includes("command=vehicleLocations")) return;
    j.vehicle = [].concat(j.vehicle || []).filter(v => metresFrom(me, v) > 1100);
    if (url.includes("r=504&")) j.vehicle.push({ id: "4696", routeTag: "504", dirTag: "504_0_504Acon", lat: String(me.lat + 80 / 110540),
      lon: String(me.lon), heading: "74", speedKmHr: "0", secsSinceReport: "2", predictable: "true" });
    return j;
  };
  for (const device of ["iPhone 13", "iPhone SE"]) {
    const t = await open("king-spadina", { device, edit });
    await closeCard(t.page);
    const R = await radarRead(t.page), car = R.items.find(i => i.id === "4696"), farthest = Math.max(...R.items.map(i => i.d));
    ringsTrue(R, `${device} spread`);
    assert.ok(R.p < 1 && R.p >= 0.5, `scale exponent ${R.p}`);
    assert.ok(farthest > 900, `farthest of the five is ${farthest.toFixed(0)} m`);
    assert.ok(car.r - R.R0 >= 12, `the car 80 m away is drawn ${(car.r - R.R0).toFixed(1)} px off the 0 m ring`);
    const gaps = R.labels.slice(1).map((l, i) => (l.m - R.labels[i].m) / (l.r - R.labels[i].r)); // metres per px between rings: grows outward
    assert.ok(gaps.every((g, i) => !i || g > gaps[i - 1]), `metres per px between rings: ${gaps.map(g => g.toFixed(1))}`);
    assert.deepEqual(t.errors, []);
    await t.ctx.close();
  }
  // a normal spread stays true to scale
  const t = await open("queen-yonge");
  const R = await radarRead(t.page);
  assert.equal(R.p, 1);
  const gaps = R.rings.slice(1).map((r, i) => r - R.rings[i]);
  assert.ok(gaps.every(g => Math.abs(g - gaps[0]) < 0.3), `ring spacing ${gaps.map(g => g.toFixed(1))}`);
  await done(t);
});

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
  const t = await boot("king-spadina", { fixes });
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

test("ping waits for GPS instead of using the phone's first rough guesses", async () => {
  const t = await openLive([[50, HERE.lat + OFF, HERE.lon, 900], [800, HERE.lat + 0.002, HERE.lon, 400],
    [1600, HERE.lat + 0.001, HERE.lon, 200], [2400, HERE.lat, HERE.lon, 8]]);
  const r = await where(t.page);
  assert.deepEqual([r.pos.lat, r.pos.lon, r.pos.acc, r.pos.live], [HERE.lat, HERE.lon, 8, true]);
  assert.ok(t.took >= 2300, `ping landed after ${t.took} ms`);
  assert.equal(r.asked, 1, "one location request");
  assert.match(r.status, / · you ±8 m/);
  assert.doesNotMatch(r.status, /rough location/);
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

// While GPS settles, a fix that is already close gets a head start: the feeds are asked about that spot, and the
// ping proper (same stops, same stations, a moment later) finds the answers waiting.
const north = m => HERE.lat + m / 110540;
const nearest = page => page.evaluate(() => last.top.map(v => v.id || `line ${v.line}`).sort());
test("head start: by the time GPS locks everything has been asked, once, and the radar lands at once", async () => {
  const t = await openLive([[50, north(2), HERE.lon, 65], [1200, north(1), HERE.lon, 35], [2400, HERE.lat, HERE.lon, 8]]);
  const urls = t.asked.map(a => a.url), lastAsk = Math.max(...t.asked.map(a => a.t)) - t.t0;
  assert.equal((await where(t.page)).pos.acc, 8, "drawn from the GPS fix");
  for (const part of ["vehicleLocations", "ntas.ttc.ca", "routeConfig", "predictionsForMultiStops"]) assert.ok(urls.some(u => u.includes(part)), `asked ${part}`);
  assert.equal(new Set(urls).size, urls.length, "nothing asked twice");
  assert.ok(lastAsk < 1900, `last request ${lastAsk} ms in: before GPS locked`);
  assert.ok(t.took < 2400 + 400, `landed ${t.took} ms in, GPS locked at about 2400`);
  await t.page.waitForTimeout(300);
  const want = await nearest(t.page);
  await done(t);
  // a head start from the wrong spot (a Wi-Fi fix 110 m off) costs a few wasted requests, nothing else
  const u = await openLive([[50, north(110), HERE.lon, 65], [1500, HERE.lat, HERE.lon, 8]]);
  assert.equal((await where(u.page)).pos.acc, 8);
  assert.deepEqual(await nearest(u.page), want);
  assert.deepEqual(u.errors, []);
  await u.ctx.close();
});

test("no GPS after 5 s: the radar is drawn from the rough fix, says so, and redoes itself when GPS arrives", async () => {
  const t = await openLive([[50, HERE.lat + OFF, HERE.lon, 900], [8500, HERE.lat, HERE.lon, 8]]);
  let r = await where(t.page);
  assert.equal(r.pos.acc, 900);
  assert.ok(t.took >= 4800, `waited ${t.took} ms for GPS`);
  assert.match(r.status, /rough location: you ±900 m\. Is Precise Location off\? See ⓘ/);
  assert.ok(await t.page.$("#radar circle.acc"), "accuracy circle drawn");
  assert.match(r.where, /±900 m, from your browser's location\..*Precise Location is on\./);
  const far = await t.page.evaluate(() => last.top[0].d);
  // GPS arrives: the radar redoes itself around it without another tap
  await t.page.waitForFunction(() => last.pos.acc === 8 && !busy, null, { timeout: 12000 });
  await t.page.waitForTimeout(300);
  r = await where(t.page);
  assert.equal(r.pos.lat, HERE.lat);
  assert.match(r.status, / · you ±8 m/);
  assert.doesNotMatch(r.status, /rough location/);
  assert.equal(r.circle, "");
  assert.notEqual(await t.page.evaluate(() => last.top[0].d), far);
  assert.deepEqual(t.errors, []); // (no fixtures were recorded for the wrong spot 890 m north, so not done(t))
  await t.ctx.close();
});

test("Wi-Fi-grade location (±60 m) is not passed off as good: flagged, with a circle of that size on the radar", async () => {
  const t = await openLive([[50, HERE.lat, HERE.lon, 60]]);
  const r = await where(t.page);
  assert.equal(r.pos.acc, 60);
  assert.ok(t.took >= 4800, `a phone has GPS, so the ping waited for it: ${t.took} ms`);
  assert.match(r.status, /rough location: you ±60 m$/);
  assert.equal(r.circle, "you: ±60 m");
  const R = await radarRead(t.page);
  const c = await t.page.evaluate(() => ({ r: +document.querySelector("#radar circle.acc").getAttribute("r"), want: radiusOf(view.sc, 60) }));
  assert.ok(Math.abs(c.r - c.want) < 0.1 && c.r > R.R0, JSON.stringify(c));
  ringsTrue(R, "±60 m");
  await done(t);
});

test("a computer has no GPS: its one Wi-Fi fix is used without the long wait, still flagged", async () => {
  const t = await boot("king-spadina", { device: "Desktop Chrome", fixes: [[50, HERE.lat, HERE.lon, 60]] });
  await t.page.goto(site.url);
  const t0 = Date.now();
  await t.page.click("#ping");
  await ready(t.page);
  assert.ok(Date.now() - t0 < 3500, `ping took ${Date.now() - t0} ms`);
  assert.match((await where(t.page)).status, /rough location: you ±60 m$/);
  await done(t);
});

test("after a ping the radar follows the phone: sharper fixes and your own steps re-centre it, wobble doesn't", async () => {
  const t = await openLive([[50, HERE.lat, HERE.lon, 15], [1500, north(6), HERE.lon, 5], [3200, north(20), HERE.lon, 5],
    [4600, north(26), HERE.lon, 40]]); // last one: a rougher reading of about the same spot
  const state = () => t.page.evaluate(() => ({ pos: last.pos, pingedAt: lastPing, status: document.querySelector("#status").textContent,
    off: Math.max(...[...last.top, ...last.close].map(v => Math.abs(v.d - meters(last.pos, v)))),
    drawn: Math.max(...view.items.map(it => Math.abs(Math.hypot(it.x, it.y) - radiusOf(view.sc, meters(last.pos, it.v))))),
    where: document.querySelector("#where").textContent }));
  const first = await state();
  assert.equal(first.pos.acc, 15);
  assert.match(first.status, / · you ±15 m/);
  await t.page.waitForFunction(() => last.pos.acc === 5, null, { timeout: 5000 });
  let r = await state();
  assert.ok(Math.abs(r.pos.lat - north(6)) < 1e-9, "re-centred on the sharper fix");
  assert.match(r.status, / · you ±5 m/);
  await t.page.waitForFunction(lat => Math.abs(last.pos.lat - lat) < 1e-9, north(20), { timeout: 5000 });
  await t.page.waitForTimeout(1700); // past the rougher reading
  r = await state();
  assert.ok(Math.abs(r.pos.lat - north(20)) < 1e-9 && r.pos.acc === 5, `radar at ${JSON.stringify(r.pos)}`);
  assert.equal(r.pingedAt, first.pingedAt, "re-centred in place, no new ping");
  assert.ok(r.off < 0.01 && r.drawn < 0.1, `distances ${r.off} m and markers ${r.drawn} px off the new centre`);
  assert.match(r.where, new RegExp(`Radar centred on ${north(20).toFixed(5)}, `));
  ringsTrue(await radarRead(t.page), "re-centred");
  // and a ping now goes by the sharp fix the phone gave 2 s ago, not the rougher reading that came after it
  await tapEl(t.page, "#ping");
  await t.page.waitForFunction(at => lastPing > at && !busy, first.pingedAt);
  r = await state();
  assert.ok(Math.abs(r.pos.lat - north(20)) < 1e-9 && r.pos.acc === 5, `pinged from ${JSON.stringify(r.pos)}`);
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
  const t = await boot("king-spadina");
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

test("a trip TTC runs as a lettered branch says so on its dot and its card; the rest show the route number", async () => {
  // As recorded, TTC labels some 504 trip patterns as branches: 504a to Dundas West, 504c replacement buses
  const me = scenarios["king-spadina"], near = (n, e) => ({ lat: String(me.lat + n / 111132), lon: String(me.lon + e / 80500), heading: "253" });
  const t = await open("king-spadina", { edit: addCars("504", { id: "4697", dirTag: "504_1_BRDW", ...near(-40, 30) }, { id: "4698", dirTag: "504_1_504Acon", ...near(-40, 60) },
    { id: "8998", dirTag: "504_1_504Cbus", ...near(-45, 20) }) }), p = t.page;
  const lettered = await blip(p, "4697"), plain = await blip(p, "4698");
  assert.match(lettered.label, /^504A\d/); assert.match(lettered.aria, /^504A, /);
  assert.match(plain.label, /^504\d/);
  assert.match(await carCard(p, "4697"), /^504A King · Westbound/);
  assert.match(await carCard(p, "4698"), /^504 King · Westbound/);
  assert.match(await busCard(p, "8998"), /^504C King · Westbound.*✕ Replacement bus/);
  // a car on a pattern the layout doesn't have is placed on the nearest one, but doesn't take its branch name
  const stand = await p.evaluate(async () => { const c = { kind: "sc", id: "4699", route: "504", dirTag: "504_0_new", heading: 73, lat: last.pos.lat, lon: last.pos.lon };
    await describeStreetcars(last.pos, [c]); return [c.dirName, c.branch, (await routeConfig("504")).dirs.find(d => d.idx === "0" && !d.bus).branch]; });
  assert.deepEqual(stand, ["East", "", "504B"], "the stand-in is a 504B pattern; the car isn't called 504B for it");
  assert.deepEqual(t.errors, []); await t.ctx.close(); // (the added cars' stops ask TTC for arrivals the recording doesn't have)
});

// where a marker's dot is on screen
const dotAt = (page, id) => page.evaluate(id => {
  const it = view.items.find(it => it.v.id === id), m = document.querySelector("#radar").getScreenCTM(), q = new DOMPoint(it.x, it.y).matrixTransform(m);
  return { x: q.x, y: q.y };
}, id);
const openId = page => page.evaluate(() => sel && sel.id);
test("with a card open, tapping another dot opens its card instead, even where the nearer vehicle's touch area covers it", async () => {
  // two streetcars a few metres from you, their dots side by side on the 0 m ring
  const me = scenarios["king-spadina"], at = (m, deg) => ({ lat: String(me.lat + m * Math.cos(deg * Math.PI / 180) / 111132), lon: String(me.lon + m * Math.sin(deg * Math.PI / 180) / 80500) });
  const edit = addCars("504", { id: "4696", dirTag: "504_0_504Acon", heading: "74", ...at(3, 0) }, { id: "4697", dirTag: "504_0_504Acon", heading: "74", ...at(6, 25) });
  let t = await open("king-spadina", { edit }), p = t.page;
  const tap = async (id, off = [0, 0]) => { const q = await dotAt(p, id); await p.touchscreen.tap(q.x + off[0], q.y + off[1]); await p.waitForTimeout(250); };
  await tap("4696");
  assert.equal(await openId(p), "4696");
  const a = await dotAt(p, "4696"), b = await dotAt(p, "4697"), gap = Math.hypot(a.x - b.x, a.y - b.y);
  const top = await p.evaluate(({ x, y }) => { const g = document.elementFromPoint(x, y).closest(".blip"); return g && g.dataset.i; }, b);
  assert.ok(gap < 28 && top === await p.evaluate(() => String(last.top.findIndex(v => v.id === "4696"))), `the open car's touch area lies over the other dot (${gap.toFixed(0)} px apart)`);
  // a finger isn't exact: 8 px off the dot, square to the line between the two
  const side = [-(b.y - a.y) / gap * 8, (b.x - a.x) / gap * 8];
  await tap("4697", side);
  assert.equal(await openId(p), "4697", "tapping the other dot replaces the card");
  assert.match(await sheetText(p), /car 4697/);
  await tap("4696");
  assert.equal(await openId(p), "4696", "and back");

  // a tap that's under way when the radar is rebuilt (GPS moved you) still lands
  const cdp = await p.context().newCDPSession(p), q = await dotAt(p, "4697");
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: q.x, y: q.y }] });
  await p.evaluate(() => redraw()); await p.waitForTimeout(60);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); await p.waitForTimeout(250);
  assert.equal(await openId(p), "4697");

  // empty radar, away from every dot and label: the card closes
  const empty = await p.evaluate(() => {
    const top = document.querySelector("#sheet").getBoundingClientRect().top, ping = document.querySelector("#ping").getBoundingClientRect(), m = document.querySelector("#radar").getScreenCTM();
    for (let y = 90; y < top - 10; y += 6) for (let x = 20; x < innerWidth - 20; x += 6) {
      const el = document.elementFromPoint(x, y), q = new DOMPoint(x, y).matrixTransform(m.inverse());
      if (el && el.closest("svg#radar") && !el.closest(".blip") && Math.hypot(x - (ping.x + ping.width / 2), y - (ping.y + ping.height / 2)) > ping.width && view.items.every(it => Math.hypot(it.x - q.x, it.y - q.y) > 40)) return { x, y };
    }
  });
  assert.ok(empty, "there's empty radar above the card");
  await p.touchscreen.tap(empty.x, empty.y); await p.waitForTimeout(250);
  assert.equal(await openId(p), null); assert.equal(await sheetText(p), "");
  assert.deepEqual(t.errors, []); await t.ctx.close();

  // the smallest phone: the open card leaves so little room that the two dots are on the same spot. Tapping it again goes to the other one.
  t = await open("king-spadina", { device: "iPhone SE", edit }); p = t.page;
  await tap("4696"); assert.equal(await openId(p), "4696");
  const [x, y] = [await dotAt(p, "4696"), await dotAt(p, "4697")]; assert.ok(Math.hypot(x.x - y.x, x.y - y.y) < 4, "on the same spot");
  await tap("4696"); assert.equal(await openId(p), "4697");
  assert.deepEqual(t.errors, []); await t.ctx.close();
});

test("tapping a dot opens its card: car number, and the stop to catch it at", async () => {
  let t, i = -1;
  for (const name of Object.keys(scenarios)) { // whichever recording has a streetcar coming toward you
    t = await open(name);
    i = await t.page.evaluate(() => last.top.findIndex(v => v.kind === "sc" && v.approaching && v.stop));
    if (i >= 0) break;
    await done(t);
  }
  assert.ok(i >= 0, "a fixture has an approaching streetcar");
  const s = await cardOf(t.page, i), id = await t.page.evaluate(i => last.top[i].id, i);
  assert.match(s, /✓ Streetcar/);
  assert.ok(s.includes(`car ${id}`), s);
  assert.match(s, /Nearest stop: .+ Streetcar: (at the stop|\d[\d.]* k?m .*from the stop) You: (at the stop|\d[\d.]* k?m [NESW]{1,2}\b)/, s);
  await done(t);
});

// ---- the card's stop block: the vehicle's distance from the stop nearest you, yours from it, and an arrow to it ----
// What the card should say is worked out here from TTC's own stop coordinates in the recording, not by the page.
const gap = (a, b) => { // metres between two places (great circle)
  const f = Math.PI / 180, h = Math.sin((b.lat - a.lat) * f / 2) ** 2 + Math.cos(a.lat * f) * Math.cos(b.lat * f) * Math.sin((b.lon - a.lon) * f / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.sqrt(h));
};
const brg = (a, b) => { // compass bearing from a to b
  const f = Math.PI / 180, y = Math.sin((b.lon - a.lon) * f) * Math.cos(b.lat * f);
  return (Math.atan2(y, Math.cos(a.lat * f) * Math.sin(b.lat * f) - Math.sin(a.lat * f) * Math.cos(b.lat * f) * Math.cos((b.lon - a.lon) * f)) / f + 360) % 360;
};
const along = seq => seq.slice(1).reduce((m, s, i) => m + gap(seq[i], s), 0); // metres along places in order
const closest = (seq, p) => seq.reduce((b, s, i) => gap(p, s) < gap(p, seq[b]) ? i : b, 0);
function stopsOf(name, route, dirTag) { // one direction's stops in travel order, from the recorded route layout
  const fx = require(`./fixtures/${name}.json`), r = JSON.parse(fx[Object.keys(fx).find(u => u.includes(`command=routeConfig&a=ttc&r=${route}&`))].body).route;
  const at = new Map(r.stop.map(s => [s.tag, { lat: +s.lat, lon: +s.lon, title: s.title, id: s.stopId, tag: s.tag }]));
  return r.direction.find(d => d.tag === dirTag).stop.map(s => at.get(s.tag)).filter(Boolean);
}
// a distance as the card gives it ("230 m", "1.4 km") → metres; the card rounds to 10 m, or 100 m from 1 km
const shown = (s, re) => { const m = s.match(re); assert.ok(m, `${re} in: ${s}`); return { m: parseFloat(m[1]) * (m[2] === "km" ? 1000 : 1), rest: m[3] }; };
const reads = (got, want, s) => assert.ok(Math.abs(got - want) <= (want < 1000 ? 10 : 60), `card says ${got} m, it is ${want.toFixed(0)} m: ${s}`);
const arrowAt = page => page.$eval("#sheet .dirn .arw", el => +el.getAttribute("transform").match(/rotate\(([-\d.]+)\)/)[1]);
const turn = (a, b) => Math.abs(((a - b) % 360 + 540) % 360 - 180);

// a place n metres north and e metres east of p
const moved = (p, n, e) => ({ lat: p.lat + n / 111132, lon: p.lon + e / (111320 * Math.cos(p.lat * Math.PI / 180)) });
const eastNorth = (a, b) => ({ e: gap(a, { lat: a.lat, lon: b.lon }) * Math.sign(b.lon - a.lon), n: gap(a, { lat: b.lat, lon: a.lon }) * Math.sign(b.lat - a.lat) });
const spin = el => +el.getAttribute("transform").match(/rotate\(([-\d.]+)\)/)[1];
// The card's sketch of the stop, read back as metres east and north of you: where it draws the pole, the route,
// the poles to rule out and GPS's doubt; which way it says cars run; how far it's turned.
const sketchOf = page => page.$eval("#sheet .dirn .skw", w => {
  const sk = w.querySelector("svg"), range = parseFloat(w.dataset.range), k = 40 / range, m = ([x, y]) => ({ e: x / k, n: -y / k });
  const spin = el => +el.getAttribute("transform").match(/rotate\(([-\d.]+)\)/)[1], put = el => m(el.getAttribute("transform").match(/translate\(([-\d.]+),([-\d.]+)\)/).slice(1).map(Number));
  const pole = sk.querySelector(".pole"), acc = sk.querySelector(".gps");
  return { range, turned: spin(sk.querySelector(".turn")), pole: m([+pole.getAttribute("cx"), +pole.getAttribute("cy")]), acc: acc && +acc.getAttribute("r") / k,
    not: [...sk.querySelectorAll(".not")].map(el => ({ ...put(el), out: el.classList.contains("out") })), way: [...sk.querySelectorAll(".way")].map(el => ({ ...put(el), deg: spin(el) })),
    track: sk.querySelector(".trk").getAttribute("points").split(" ").map(p => m(p.split(",").map(Number))) };
});
const drawnAt = (got, want, what) => assert.ok(Math.hypot(got.e - want.e, got.n - want.n) < 1.5, `${what} is drawn ${got.e.toFixed(1)} m E, ${got.n.toFixed(1)} m N of you; it is ${want.e.toFixed(1)} m E, ${want.n.toFixed(1)} m N`);

test("a vehicle's card: the stop nearest you by number and corner, how far the vehicle and you are from it, and a true-to-scale sketch of it", async () => {
  // two northbound 510s on Spadina: one a stop before the stop nearest you, one a stop past it
  const stops = stopsOf("king-spadina", "510", "510_1_510A"), k = closest(stops, HERE), stop = stops[k];
  const car = (id, s) => ({ id, dirTag: "510_1_510A", heading: "350", lat: String(s.lat), lon: String(s.lon) });
  const t = await open("king-spadina", { native: true, ios: true, edit: addCars("510", car("4687", stops[k - 1]), car("4688", stops[k + 1])) }), p = t.page;
  const coming = await blip(p, "4687"), gone = await blip(p, "4688"), you = gap(HERE, stop), way = brg(HERE, stop);
  assert.ok(coming && gone && you > 30 && you < 100, "both are among the 5 nearest; the stop is near, and you're not standing at it");

  // which pole: TTC's number for it, and its corner. The recording agrees: it lies north of King's own stops, and the cars are heading north
  const king = stopsOf("king-spadina", "504", "504_1_504Cbus").find(s => /^King St West At Spadina Ave/.test(s.title));
  assert.ok(stop.lat > king.lat && stops[k + 1].lat > stop.lat && /^Spadina Ave At King St West North Side/.test(stop.title), stop.title);
  let s = await cardOf(p, coming.i);
  assert.ok(s.includes(`Nearest stop: Spadina & King stop #${stop.id} · north side of King, past the intersection Streetcar:`), s);
  reads(shown(s, /Streetcar: ([\d.]+) (k?m) from the stop You:/).m, gap(stops[k - 1], stop), s);
  // you: to the metre this near, with how sure GPS is
  const mine = shown(s, /You: ([\d.]+) (m) (\S+) · ±8 m/);
  assert.ok(Math.abs(mine.m - you) <= 1, `card says ${mine.m} m, it is ${you.toFixed(1)} m`);
  assert.equal(mine.rest, ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(way / 45) % 8], `north-up, the stop is named by compass point: ${s}`);
  assert.equal(await p.locator("#sheet .dirn a").count(), 0, "this near, the sketch is the directions: no Maps link");

  // the sketch: everything where it really is, to one scale
  let sk = await sketchOf(p);
  assert.ok(sk.range >= you && sk.range <= 2 * you, `the stop is ${you.toFixed(0)} m away; the ring is at ${sk.range} m`);
  assert.equal(await p.$eval("#sheet .skw", w => getComputedStyle(w, "::after").content), `"${sk.range} m"`, "the ring is labelled with its distance");
  drawnAt(sk.pole, eastNorth(HERE, stop), "the pole");
  assert.ok(Math.abs(sk.acc - 8) < 0.5, `GPS said ±8 m; the disc round you is ${sk.acc} m`);
  for (const j of [k - 1, k, k + 1]) assert.ok(sk.track.some(q => Math.hypot(q.e - eastNorth(HERE, stops[j]).e, q.n - eastNorth(HERE, stops[j]).n) < 1.5), `the route runs through ${stops[j].title}`);
  assert.ok(turn(sk.way[0].deg, brg(stops[k - 1], stop)) < 2 && turn(sk.way[1].deg, brg(stop, stops[k + 1])) < 2, `the arrowheads run the way the cars do: ${JSON.stringify(sk.way)}`);
  assert.equal(sk.turned, 0, "north-up");

  // turn so the stop is on your left: the sketch and the words follow the phone
  await p.evaluate(h => railNative.heading(h), (way + 90) % 360); await p.waitForTimeout(700);
  assert.ok(turn(-(await sketchOf(p)).turned, way + 90) < 3, `facing ${((way + 90) % 360).toFixed(0)}°, the sketch is turned to match`);
  assert.match(await sheetText(p), /You: \d+ m to your left · ±8 m/);
  await p.evaluate(h => railNative.heading(h), way); await p.waitForTimeout(700);
  assert.ok(turn(-(await sketchOf(p)).turned, way) < 3, "facing the stop, it's drawn straight up from you");
  assert.match(await sheetText(p), /You: \d+ m ahead · ±8 m/);

  s = await cardOf(p, gone.i);
  assert.match(s, /Moving away/);
  reads(shown(s, /Streetcar: ([\d.]+) (k?m) past the stop You:/).m, gap(stop, stops[k + 1]), s);

  // a stop too far to draw to scale is pointed at instead
  const far = await p.evaluate(() => { const i = last.top.findIndex(v => v.kind === "sc" && v.stop && meters(last.pos, v.stop) > 200); return { i, stop: { lat: last.top[i].stop.lat, lon: last.top[i].stop.lon } }; });
  s = await cardOf(p, far.i);
  assert.equal(await p.locator("#sheet .skw").count(), 0, "no sketch");
  reads(shown(s, /You: ([\d.]+) (k?m) ahead/).m, gap(HERE, far.stop), s);
  assert.match(s, /You: [\d.]+ k?m \S+( · \d+ min walk)? Maps/);
  assert.equal(await p.$eval("#sheet .dirn a", a => a.href), `https://maps.apple.com/?daddr=${far.stop.lat},${far.stop.lon}&dirflg=w`);
  assert.ok(turn(await arrowAt(p), brg(HERE, far.stop) - way) < 3, "the arrow points to it, allowing for the way you face");
  await p.evaluate(() => railNative.heading(0)); await p.waitForTimeout(700);
  assert.ok(turn(await arrowAt(p), brg(HERE, far.stop)) < 3, "facing north, it points along the stop's compass bearing");

  // a replacement bus you can see gets the same
  await closeCard(p); await p.locator(".blip[data-b='0']").dispatchEvent("click"); await p.waitForTimeout(200); // (another marker's label lies over it)
  assert.match(await sheetText(p), /✕ Replacement bus.*Nearest stop: .+ stop #\d+ .*Bus: .+ the stop You: /);
  assert.deepEqual(t.errors, []);
  await t.ctx.close();
});

test("\"at the stop\" means within 12 m of its pole: a stop across the intersection doesn't pass for it", async () => {
  const stops = stopsOf("king-spadina", "510", "510_1_510A"), k = closest(stops, HERE), stop = stops[k];
  const back = f => String(stop[f] + 0.4 * (stops[k - 1][f] - stop[f])); // a car partway from the stop before
  const car = { id: "4687", dirTag: "510_1_510A", heading: "350", lat: back("lat"), lon: back("lon") };
  const standing = async me => {
    const t = await open("king-spadina", { native: true, ios: true, edit: addCars("510", car), me });
    const s = await cardOf(t.page, (await blip(t.page, "4687")).i), sk = await sketchOf(t.page);
    assert.deepEqual(t.errors, []); await t.ctx.close();
    return { s, sk };
  };
  let r = await standing({ ...moved(stop, -6, 0), acc: 5 });
  assert.match(r.s, /You: ✓ at the stop · 6 m ±5 m/);
  assert.equal(r.sk.range, 15, "drawn at its closest scale");
  drawnAt(r.sk.pole, { e: 0, n: 6 }, "the pole");
  r = await standing({ ...moved(stop, 3, -20), acc: 5 }); // the far kerb
  assert.match(r.s, /You: 20 m E · ±5 m/);
  assert.doesNotMatch(r.s, /You: [^·]*at the stop/);
  r = await standing({ ...moved(stop, -6, 0), acc: 18 }); // near enough, but GPS can't vouch for it
  assert.match(r.s, /You: about at the stop · 6 m ±18 m/);
  assert.doesNotMatch(r.s, /✓ at the stop/);
});

test("the corner is worked out from TTC's name for the stop and the way cars pass it", async () => {
  const t = await open("king-spadina");
  const says = (title, arrive, leave = arrive) => t.page.evaluate(([title, arrive, leave]) => cornerOf({ title, arrive, leave }), [title, arrive, leave]);
  const E = 73.5, W = 253.5, N = 343.5; // Toronto's streets
  assert.equal(await says("King St West At Spadina Ave East Side", W), "east side of Spadina, before the intersection");
  assert.equal(await says("King St West At Spadina Ave East Side", E), "east side of Spadina, past the intersection");
  assert.equal(await says("King St West At Spadina Ave West Side", W), "west side of Spadina, past the intersection");
  assert.equal(await says("Spadina Ave At King St West North Side - King Station", W, N), "north side of King, past the intersection", "a car that has turned the corner onto Spadina");
  assert.equal(await says("King St West At Spadina Ave East Side", W, N), "east side of Spadina, before the intersection", "a car about to turn the corner");
  assert.equal(await says("Queen St East At Yonge St North Side", E), "north side of Yonge", "a side the direction of travel can't place is given as named");
  assert.equal(await says("King St West At Spadina Ave East Side", null, null), "east side of Spadina", "the end of a line, with no stop before or after");
  assert.equal(await says("Spadina Ave At Front St West", N), "", "TTC names no side");
  await done(t);
});

// ---- is this the right stop? What says so, and what says not ----
const partway = (a, b, f) => ({ lat: String(a.lat + f * (b.lat - a.lat)), lon: String(a.lon + f * (b.lon - a.lon)) }); // f of the way from a to b

test("a pole this trip doesn't use is called out, loudest when it's the one you're nearer", async () => {
  // As recorded: 504 streetcars turn up Spadina and board north of King (#7353); the replacement buses stay on King
  // and board at King's own stop west of Spadina (#15647). Neither stops at the other's pole.
  const cars = stopsOf("king-spadina", "504", "504_1_504Acon"), buses = stopsOf("king-spadina", "504", "504_1_504Cbus");
  const kings = buses.find(s => s.id === "15647"), k = closest(cars, kings), stop = cars[k], kb = buses.indexOf(kings), apart = gap(stop, kings);
  assert.ok(stop.id === "7353" && !cars.some(s => s.id === "15647") && !buses.some(s => s.id === "7353") && apart > 50 && apart < 150, `the two poles are ${apart.toFixed(0)} m apart`);
  const car = { id: "4687", dirTag: "504_1_504Acon", heading: "253", ...partway(stop, cars[k - 1], 0.5) }, bus = { id: "8999", dirTag: "504_1_504Cbus", heading: "253", ...partway(kings, buses[kb - 1], 80 / gap(kings, buses[kb - 1])) }; // 80 m short of it
  const me = { ...moved(kings, 2, 2), acc: 5 }, corner = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(brg(kings, stop) / 45) % 8];

  // you're waiting at King's own stop; a streetcar is coming along King
  let t = await open("king-spadina", { native: true, ios: true, edit: addCars("504", car, bus), me }), p = t.page;
  let s = await carCard(p, "4687");
  assert.ok(s.includes("Nearest stop: Spadina & King stop #7353 · north side of King, past the intersection"), s);
  reads(shown(s, /You: ([\d.]+) (m) \S+ · ±5 m/).m, gap(me, stop), s);
  assert.ok(s.includes("You're nearer stop #15647 (King & Spadina), 3 m away. This car doesn't stop there: replacement buses stop there."), s);
  assert.equal(await p.$eval("#sheet .ev", el => el.className), "ev warn");
  let sk = await sketchOf(p);
  drawnAt(sk.pole, eastNorth(me, stop), "the pole it does stop at");
  assert.equal(sk.not.length, 1); drawnAt(sk.not[0], eastNorth(me, kings), "the ✕ on the pole it doesn't"); assert.equal(sk.not[0].out, false);
  // this car comes along King and leaves up Spadina: one arrowhead on the way in, pointing in; one on the way out, pointing out
  const cameBy = brg(cars[k - 1], stop), goesBy = brg(stop, cars[k + 1]), dirOf = (a, b) => Math.atan2(b.e - a.e, b.n - a.n) * 180 / Math.PI;
  assert.ok(turn(cameBy, goesBy) > 45, `it turns the corner here: arrives heading ${cameBy.toFixed(0)}°, leaves heading ${goesBy.toFixed(0)}°`);
  assert.ok(turn(sk.way[0].deg, cameBy) < 2 && turn(dirOf(sk.way[0], sk.pole), cameBy) < 3, `the first arrowhead is short of the pole, pointing at it: ${JSON.stringify(sk.way)}`);
  assert.ok(turn(sk.way[1].deg, goesBy) < 2 && turn(dirOf(sk.pole, sk.way[1]), goesBy) < 3, "the second is beyond the pole, pointing on");
  // the bus's card, from the same spot: this is its stop, and the streetcars' pole is the one to rule out
  s = await busCard(p, "8999");
  assert.ok(s.includes("Nearest stop: King & Spadina stop #15647 · west side of Spadina, past the intersection"), s);
  assert.ok(s.includes(`You: ✓ at the stop · 3 m ±5 m ✕ Not stop #7353 (Spadina & King), ${Math.round(apart)} m ${corner} of it: 504s to Dundas West Station stop there.`), s);
  assert.equal(await p.$eval("#sheet .ev", el => el.className), "ev no");
  sk = await sketchOf(p);
  const edge = sk.not[0], off = eastNorth(me, stop); // that pole is outside what's drawn: its ✕ sits on the edge, in its direction
  assert.ok(sk.not.length === 1 && edge.out && sk.range < apart, JSON.stringify(sk.not));
  assert.ok(turn(Math.atan2(edge.e, edge.n) * 180 / Math.PI, Math.atan2(off.e, off.n) * 180 / Math.PI) < 2 && Math.hypot(edge.e, edge.n) > sk.range, "on the edge, the way the other pole lies");
  assert.deepEqual(t.errors, []); await t.ctx.close();

  // from halfway between the two poles, a touch nearer the streetcars': told apart, no alarm; the ✕ is on the sketch where King's pole is
  const between = { ...partway(stop, kings, 0.45), acc: 5 }; between.lat = +between.lat; between.lon = +between.lon;
  t = await open("king-spadina", { native: true, ios: true, edit: addCars("504", car), me: between }); p = t.page;
  s = await carCard(p, "4687");
  assert.ok(s.includes(`Not stop #15647 (King & Spadina), ${Math.round(apart)} m ${["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(brg(stop, kings) / 45) % 8]} of it: replacement buses stop there.`), s);
  assert.doesNotMatch(s, /You're nearer/);
  sk = await sketchOf(p); assert.equal(sk.not.length, 1); drawnAt(sk.not[0], eastNorth(between, kings), "the ✕"); assert.equal(sk.not[0].out, false);
  assert.deepEqual(t.errors, []); await t.ctx.close();

  // no streetcar is on a trip that uses the other pole (they've all been taken off): the bus's card says that instead
  const none = (url, j) => { const out = addCars("504", bus)(url, j); if (out) out.vehicle = out.vehicle.filter(v => !/^504_1_(504Acon|BRDW)/.test(v.dirTag)); return out; };
  t = await open("king-spadina", { native: true, ios: true, edit: none, me });
  s = await busCard(t.page, "8999");
  assert.ok(s.includes(`Not stop #7353 (Spadina & King), ${Math.round(apart)} m ${corner} of it: no 504 is on a trip that stops there right now.`), s);
  assert.deepEqual(t.errors, []); await t.ctx.close();
});

test("TTC's own arrivals for the stop are checked for the car: expected there, or not", async () => {
  const mine = stopsOf("spadina-front", "510", "510_1_510A"), tag = mine[closest(mine, scenarios["spadina-front"])].tag;
  const card = async (change, id = "4652") => {
    const edit = change === undefined ? undefined : (url, j) => { if (!url.includes("predictionsForMultiStops")) return; if (!change) return null; [].concat(j.predictions).filter(p => p.stopTag === tag).forEach(change); return j; };
    const t = await open("spadina-front", { edit });
    await t.page.waitForTimeout(500); // (arrivals are asked for once the radar is up)
    const v = await t.page.evaluate(id => { const i = last.top.findIndex(v => v.id === id), v = last.top[i]; return { i, go: v.toStop, tag: v.stop.tag }; }, id);
    const s = await cardOf(t.page, v.i);
    assert.deepEqual(t.errors, []); await t.ctx.close();
    return { ...v, s };
  };
  const others = mins => p => { p.direction = { title: "North", prediction: mins.map((m, n) => ({ vehicle: String(4401 + n), minutes: String(m), dirTag: "510_1_510A" })) }; };
  const YES = /✓ TTC expects this car at this stop\./, NO = /TTC's arrivals for this stop don't include this car\. It may not stop here\./;

  let r = await card();
  assert.ok(r.tag === tag && r.go > 100 && r.go < 500, "recorded: car 4652 is a few hundred metres short of your stop");
  assert.match(r.s, YES); assert.match(r.s, /Reaches Spadina & Front in \d+ min/);
  // TTC lists other cars for the stop, with room to spare, and not this one
  r = await card(p => { for (const d of [].concat(p.direction)) d.prediction = [].concat(d.prediction).filter(x => x.vehicle !== "4652"); });
  assert.match(r.s, NO); assert.doesNotMatch(r.s, YES); assert.match(r.s, /Coming toward you/);
  r = await card(p => { delete p.direction; p.dirTitleBecauseNoPredictions = "North - 510 Spadina towards Spadina Station"; }); // nothing at all is expected there
  assert.match(r.s, NO);
  // its 5 places are taken by cars due sooner than this one could be: says nothing about this one
  r = await card(others([1, 1, 2, 2, 3]));
  assert.doesNotMatch(r.s, NO); assert.doesNotMatch(r.s, YES);
  r = await card(others([1, 2, 3, 4, 20])); // the list runs on to 20 min; this car is two minutes away and not on it
  assert.match(r.s, NO);
  r = await card(null); // TTC can't be asked
  assert.doesNotMatch(r.s, NO); assert.doesNotMatch(r.s, YES);
  r = await card(undefined, "4423"); // a car that has passed the stop is not expected at it, and that's no warning
  assert.ok(r.go < 0); assert.doesNotMatch(r.s, NO); assert.doesNotMatch(r.s, YES);
  r = await card(p => { [].concat(p.direction)[0].prediction.push({ vehicle: "4423", minutes: "45", dirTag: "510_1_510A" }); }, "4423"); // nor is it by being listed for its next time round
  assert.doesNotMatch(r.s, YES);

  // a card that's already open when TTC answers picks the warning up
  const drop = (url, j) => { if (!url.includes("predictionsForMultiStops")) return; for (const p of [].concat(j.predictions)) for (const d of [].concat(p.direction || [])) d.prediction = [].concat(d.prediction).filter(x => x.vehicle !== "4652"); return j; };
  const t = await open("spadina-front", { edit: drop, slow: url => url.includes("predictionsForMultiStops") && 2000 });
  assert.doesNotMatch(await carCard(t.page, "4652"), NO, "TTC hasn't answered yet");
  await t.page.waitForFunction(() => /don't include this car/.test(document.querySelector("#sheet").textContent), null, { timeout: 6000 });
  await done(t);
});

test("a car well off its route is called out on its card and on those of the cars behind it; rounding a corner between stops is not off route", async () => {
  // two northbound 510s: one on Spadina short of your stop, one 200 m east of Spadina, where no 510 runs
  const stops = stopsOf("king-spadina", "510", "510_1_510A"), k = closest(stops, HERE), stop = stops[k];
  const lost = moved(HERE, -60, 200), car = (id, at) => ({ id, dirTag: "510_1_510A", heading: "350", lat: String(at.lat), lon: String(at.lon) });
  const t = await open("king-spadina", { edit: addCars("510", { id: "4687", dirTag: "510_1_510A", heading: "350", ...partway(stop, stops[k - 1], 0.4) }, car("4688", lost)) }), p = t.page;
  let s = await carCard(p, "4688");
  assert.match(s, /This car is off its route right now\. It may be on a diversion and miss this stop\./);
  reads(shown(s, /Streetcar: ([\d.]+) (k?m) from the stop You:/).m, gap(lost, stop), s);
  s = await carCard(p, "4687");
  reads(shown(s, /Car 4688 on this route is off its route, ([\d.]+) (k?m) from this stop\. There may be a diversion\./).m, gap(lost, stop), s);
  assert.doesNotMatch(s, /This car is off its route/);
  assert.deepEqual(t.errors, []); await t.ctx.close();
  // not evidence about your stop: a car astray on the way back the other way, or one 2 km up the line
  const far = moved(stop, 2000, 300), v = await open("king-spadina", { edit: addCars("510", { id: "4687", dirTag: "510_1_510A", heading: "350", ...partway(stop, stops[k - 1], 0.4) },
    { ...car("4688", lost), dirTag: "510_0_510A" }, car("4689", far)) });
  assert.match(await carCard(v.page, "4688"), /This car is off its route right now/);
  assert.equal(await v.page.evaluate(async far => alongTo((await routeConfig("510")).dirs.find(d => d.tag === "510_1_510A").all, far, 0), far), null, "the far one is off the route too");
  assert.doesNotMatch(await carCard(v.page, "4687"), /off its route/);
  assert.deepEqual(v.errors, []); await v.ctx.close();

  // As recorded: 501s divert by Adelaide and Church. Car 4559 is at that corner, 170 m from the straight line
  // between the stops either side of it (390 m apart), and exactly on its route.
  const u = await open("queen-yonge"), div = stopsOf("queen-yonge", "501", "501_0_501Acon");
  const c = await u.page.evaluate(() => { const i = last.top.findIndex(v => v.id === "4559"), v = last.top[i]; return { i, lat: v.lat, lon: v.lon, go: v.toStop, off: v.offRoute }; });
  const a = div.findIndex(s => /^Adelaide St West At Yonge/.test(s.title));
  assert.ok(/^Church St At Queen/.test(div[a + 1].title) && gap(div[a], div[a + 1]) > 350 && gap(c, div[a]) > 200 && gap(c, div[a + 1]) > 200, "it is between the two stops, far from both");
  assert.ok(c.go != null && c.off === false, JSON.stringify(c));
  s = await cardOf(u.page, c.i);
  assert.doesNotMatch(s, /off its route/);
  assert.match(s, /Streetcar: \d+ m past the stop/);
  // on a straight stretch there is no corner to allow for: a street 130 m over is off the route
  const j = div.findIndex(s => /^Queen St East At Jarvis/.test(s.title)), mid = partway(div[j], div[j + 1], 0.5), q = { lat: +mid.lat, lon: +mid.lon };
  const togo = pts => u.page.evaluate(async pts => {
    const seq = (await routeConfig("501")).dirs.find(d => d.tag === "501_0_501Acon").all, i = seq.findIndex(s => /^Queen St East At Jarvis/.test(s.title));
    return pts.map(p => alongTo(seq, p, i + 1));
  }, pts);
  const south = m => moved(q, -m * Math.cos(16.5 * Math.PI / 180), m * Math.sin(16.5 * Math.PI / 180)); // square to Queen
  const [onQueen, kerb, richmond] = await togo([q, south(60), south(130)]);
  assert.ok(Math.abs(onQueen - gap(q, div[j + 1])) < 5 && kerb != null, `on Queen: ${onQueen} m to go; 60 m off it still counts`);
  assert.equal(richmond, null, "130 m off a straight stretch is off the route");
  await done(u);
});

test("a car on a trip pattern the saved route layout doesn't have: the layout is fetched afresh, once", async () => {
  const t = await open("king-spadina"), asks = () => t.asked.filter(a => a.url.includes("command=routeConfig&a=ttc&r=510&")).length;
  const describe = dirTag => t.page.evaluate(async dirTag => {
    const c = { kind: "sc", id: "4687", route: "510", dirTag, heading: 350, lat: last.pos.lat, lon: last.pos.lon };
    await describeStreetcars(last.pos, [c]); return c.stop ? c.stop.id : null;
  }, dirTag);
  const n = asks();
  assert.equal(n, 1, "the ping asked for the 510's layout");
  await t.page.evaluate(() => rcAt.clear()); // as when the layout is a copy saved on an earlier visit
  assert.ok(await describe("510_1_510A")); assert.equal(asks(), n, "a pattern the saved copy has: nothing to fetch");
  assert.ok(await describe("510_1_diversion"), "the car is still placed, on the nearest thing to its pattern");
  assert.equal(asks(), n + 1, "TTC has a pattern this copy lacks: fetched again");
  assert.ok(await describe("510_1_diversion")); assert.equal(asks(), n + 1, "but not over and over for a pattern TTC doesn't publish");
  await done(t);
});

test("the vehicle's distance to your stop is along the track, not as the crow flies", async () => {
  // a 510 on Queens Quay coming round the corner to Spadina & Front
  const stops = stopsOf("spadina-front", "510", "510_1_510A"), me = scenarios["spadina-front"], k = closest(stops, me);
  const j = stops.findIndex(s => /Harbourfront Centre/.test(s.title));
  assert.ok(j >= 0 && j < k, "the recorded route has a stop at Harbourfront Centre before yours");
  const t = await open("spadina-front"), text = "html => Object.assign(document.createElement('div'), { innerHTML: html }).textContent.replace(/\\s+/g, ' ')";
  const car = await t.page.evaluate(async ([at, text]) => {
    const c = { kind: "sc", route: "510", dirTag: "510_1_510A", heading: 260, lat: at.lat, lon: at.lon };
    await describeStreetcars(last.pos, [c]);
    return { go: c.toStop, crow: meters(c, c.stop), says: eval(text)(stopHTML(c)) };
  }, [stops[j], text]);
  const track = along(stops.slice(j, k + 1));
  assert.ok(track > 1.25 * car.crow, `${track.toFixed(0)} m of track, ${car.crow.toFixed(0)} m in a straight line`);
  assert.ok(Math.abs(car.go - track) < 0.02 * track, `${car.go.toFixed(0)} m, the stops along the way add up to ${track.toFixed(0)} m`);
  reads(shown(car.says, /Streetcar: ([\d.]+) (k?m) along the route from the stop/).m, track, car.says);
  await done(t);

  // Line 1 is a U: a train on the University side, bound for Finch, reaches Queen by way of Union
  const later = (url, j) => { if (!url.includes("ntas.ttc.ca")) return; for (const e of j) if (e.nextTrains) e.nextTrains += ", 9"; return j; }; // + a train 9 min out
  const u = await open("queen-yonge", { edit: later });
  const tr = await u.page.evaluate(async text => {
    const L = LINES.find(l => l.line === "1"), at = (seq, n) => seq.findIndex(s => s.name.replace(/ Station$/, "") === n);
    const seq = L.dirs.find(d => at(d, "Osgoode") < at(d, "Queen")), a = at(seq, "Osgoode"), b = at(seq, "Queen");
    const far = (await trainsOn(last.pos, L, seq)).sort((x, y) => y.toStop - x.toStop)[0];
    return { seq: seq.map(s => ({ name: s.name.replace(/ Station$/, ""), lat: s.lat, lon: s.lon })), a, b, go: alongTo(seq, seq[a], b), back: alongTo(seq, seq[b], a),
      off: alongTo(seq, { lat: seq[a].lat + 0.01, lon: seq[a].lon - 0.01 }, b), far: { lat: far.lat, lon: far.lon, go: far.toStop, stop: far.stop.title, says: eval(text)(stopHTML(far)) } };
  }, text);
  const way = tr.seq.slice(tr.a, tr.b + 1), round = along(way), straight = gap(way[0], way[way.length - 1]);
  assert.deepEqual(way.map(s => s.name), ["Osgoode", "St Andrew", "Union", "King", "Queen"]);
  assert.ok(round > 2.5 * straight, `${round.toFixed(0)} m by track, ${straight.toFixed(0)} m apart`);
  assert.ok(Math.abs(tr.go - round) < 0.01 * round, `${tr.go.toFixed(0)} m, the stations add up to ${round.toFixed(0)} m`);
  assert.ok(Math.abs(tr.back + round) < 0.01 * round, "from Queen, Osgoode is that far behind");
  assert.equal(tr.off, null, "a place off the line has no distance along it");
  // the train TTC has 9 minutes out: between two stations on the far side; its card measures round by Union too
  const i = tr.seq.findIndex((s, i) => i < tr.b && gap(s, tr.far) + gap(tr.far, tr.seq[i + 1]) - gap(s, tr.seq[i + 1]) < 1);
  const left = gap(tr.far, tr.seq[i + 1]) + along(tr.seq.slice(i + 1, tr.b + 1));
  assert.ok(i >= 0 && i < tr.a + 2 && left > 1.5 * gap(tr.far, tr.seq[tr.b]), `it is between ${tr.seq[i] && tr.seq[i].name} and the next station`);
  assert.ok(Math.abs(tr.far.go - left) < 0.01 * left, `${tr.far.go.toFixed(0)} m, by the stations ${left.toFixed(0)} m`);
  reads(shown(tr.far.says, /Nearest station: Queen northbound platform Train: ~([\d.]+) (k?m) along the line from the station/).m, left, tr.far.says);
  await done(u);
});

test("trains point you to the station, and a train due now is at it", async () => {
  const t = await open("queen-yonge");
  const trains = await t.page.evaluate(() => last.top.flatMap((v, i) => v.kind === "train" ? [{ i, coming: v.approaching, eta: v.eta }] : []));
  assert.ok(trains.some(v => v.coming && v.eta > 0) && trains.some(v => v.eta === 0), "the recording has a train on its way and one at the platform");
  for (const v of trains) {
    const s = await cardOf(t.page, v.i);
    assert.match(s, /Line \d · (\w+)bound.*Nearest station: .+ \1bound platform Train: (at the station|~\d[\d.]* k?m .*(from|past) the station) You: (at the station|\d[\d.]* k?m [NESW]{1,2}\b)/i);
    assert.equal(/At .+ now/.test(s), /Train: at the station/.test(s), `the headline and the distance agree: ${s}`);
  }
  await done(t);
});

test("the radar is drawn without waiting for arrival times; they fill in when TTC answers", async () => {
  const slow = url => url.includes("predictionsForMultiStops") && 2500;
  const etaIn = page => page.waitForFunction(() => last.top.some(v => v.kind === "sc" && v.eta != null), null, { timeout: 8000 });
  let t = await open("spadina-front", { slow });
  const i = await t.page.evaluate(() => last.top.findIndex(v => v.kind === "sc" && v.approaching && v.stop));
  assert.ok(i >= 0, "fixture has a streetcar coming toward you");
  assert.match(await cardOf(t.page, i), /Coming toward you/, "drawn, card open, no arrival time yet");
  await etaIn(t.page); await t.page.waitForTimeout(100);
  assert.match(await sheetText(t.page), /Reaches .+ in \d+ min|At .+ now/, "the open card picks up the arrival time");
  await done(t);
  // a car the route's layout had as past your stop, which TTC then predicts at it, turns from hollow to solid
  t = await open("queen-yonge", { slow });
  const away = () => t.page.evaluate(() => Object.fromEntries(last.top.filter(v => v.kind === "sc").map(v =>
    [v.id, document.querySelector(`.blip[data-i="${last.top.indexOf(v)}"]`).classList.contains("away")])));
  const before = await away();
  await etaIn(t.page); await t.page.waitForTimeout(100);
  const after = await away(), due = await t.page.evaluate(() => last.top.filter(v => v.kind === "sc" && v.eta != null).map(v => v.id));
  for (const id of due) assert.equal(after[id], false, `${id} is due at your stop, so it's drawn solid`);
  assert.ok(due.some(id => before[id]), `fixture has a car that changes: ${JSON.stringify({ before, after, due })}`);
  await done(t);
});

test("a feed that can't be reached is named in the status line; the rest still shows", async () => {
  const down = part => (url => url.includes(part) ? null : undefined);
  // (requests for stops and stations that only matter without the missing feed aren't recorded, so not done(t))
  let t = await open("queen-yonge", { edit: down("ntas.ttc.ca") });
  let r = await t.page.evaluate(() => ({ status: document.querySelector("#status").textContent, kinds: last.top.map(v => v.kind) }));
  assert.match(r.status, /train feed down/);
  assert.deepEqual(r.kinds, ["sc", "sc", "sc", "sc", "sc"]);
  assert.deepEqual(t.errors, []); await t.ctx.close();
  t = await open("queen-yonge", { edit: down("command=vehicleLocations") });
  r = await t.page.evaluate(() => ({ status: document.querySelector("#status").textContent, kinds: last.top.map(v => v.kind) }));
  assert.match(r.status, /streetcar feed down/);
  assert.ok(r.kinds.length && r.kinds.every(k => k === "train"), `${r.kinds}`);
  assert.deepEqual(t.errors, []); await t.ctx.close();
});

test("streetcars don't wait for TTC's route list: the routes are built in, and checked against the list", async () => {
  let t = await open("king-spadina");
  const r = await t.page.evaluate(async () => ({ ours: [...ROUTES].sort(), ttc: [...await streetcarRoutes()].sort() }));
  assert.deepEqual(r.ours, r.ttc, "ROUTES in web/index.html no longer matches TTC's route list");
  const want = await nearest(t.page);
  await done(t);
  t = await open("king-spadina", { edit: url => url.includes("command=routeList") ? null : undefined });
  assert.deepEqual(await nearest(t.page), want, "same radar with the route list unreachable");
  assert.doesNotMatch(await t.page.textContent("#status"), /feed down/);
  assert.deepEqual(t.errors, []); await t.ctx.close();
  const t0 = Date.now();
  t = await open("king-spadina", { slow: url => url.includes("command=routeList") && 5000 });
  assert.ok(Date.now() - t0 < 3000, `with the route list 5 s late the ping took ${Date.now() - t0} ms`);
  assert.deepEqual(await nearest(t.page), want);
  await done(t);
});

test("iOS Safari: first tap asks for the compass, then the radar turns with the phone", async () => {
  const t = await open("king-spadina", { ios: true });
  const p = t.page;
  assert.equal(await p.textContent("#hint"), "Tap anywhere to turn on the compass");
  await tapEl(p, ".blip[data-i='0']");
  assert.equal(await p.evaluate(() => __t.perm), 1, "permission requested on first tap");
  await face(p, 100); // magnetic 100° ≈ true 90° (east)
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

const aim = p => p.evaluate(() => ({ h: Math.round(dispH), up: document.body.classList.contains("headup"), hint: document.querySelector("#hint").textContent, warn: !!document.querySelector("#hint .warn"), where: document.querySelector("#where").textContent }));
const hold = async (p, ms, ...a) => { await p.evaluate(([ms, a]) => new Promise(ok => { const t0 = Date.now(), k = setInterval(() => { __compass(...a); if (Date.now() - t0 > ms) { clearInterval(k); ok(); } }, 50); }), [ms, a]); await p.waitForTimeout(500); }; // the phone held so, for a while
test("compass: no reading isn't north, an unsure one puts north up and says what to do, and it turns with you again once it's sure", async () => {
  const t = await open("king-spadina", { ios: true }), p = t.page; await tapEl(p, "#ping"); await settled(p);
  await hold(p, 300, 0, -1); assert.equal(await p.evaluate(() => heading), null, "0 ±−1 is no reading");
  await hold(p, 300, 100, 12); let a = await aim(p); assert.deepEqual([a.up, a.h, a.warn], [true, 90, false]); await p.evaluate(() => showWhere()); assert.match((await aim(p)).where, /Compass sure to ±12°/);
  await hold(p, 500, 250, 80); assert.equal((await aim(p)).up, true, "half a second of that is nothing"); await hold(p, 300, 100, 12);
  await hold(p, 1900, 250, 80); a = await aim(p); assert.deepEqual([a.up, a.h, a.warn, a.hint], [false, 0, true, "Compass unsure: wave your phone in a figure 8"]); assert.match(a.where, /Compass unsure: wave/); assert.equal(await p.$eval("#compassBtn", e => e.classList.contains("unsure")), true); assert.equal(await p.evaluate(() => getComputedStyle(document.querySelector("#hint .warn")).color === getComputedStyle(document.querySelector("#compassBtn .n")).fill), true, "both amber");
  await hold(p, 1900, 100, 35); assert.equal((await aim(p)).up, false, "not yet"); await hold(p, 1900, 100, 20); a = await aim(p); assert.deepEqual([a.up, a.h, a.warn], [true, 90, false]);
  await hold(p, 1900, 0, -1); a = await aim(p); assert.deepEqual([a.up, a.warn], [false, true]); await tapEl(p, "#compassBtn"); a = await aim(p); assert.deepEqual([a.up, a.warn], [false, false], "a tap keeps north up, and that's the end of it");
  await hold(p, 1900, 100, 10); assert.equal((await aim(p)).up, false); await tapEl(p, "#compassBtn"); await p.waitForTimeout(500); assert.equal((await aim(p)).h, 90); await done(t);
});

// A walk, all at once on a clock of its own: legs of [the way you go, s], the compass off by some or stuck, GPS ±acc m, jolted m/s²
const walks = (p, o) => p.evaluate(o => {
  const { legs, off = 0, stuck = null, acc = 5, shake: jolt = 1.5, sure = 15, sway = 0, speed = 1.4, twist = 0, api = "swing" } = o, real = Date.now, w = window.__walk ||= { t: real() - 400e3, lat: 43.6455, lon: -79.3953 }; Date.now = () => w.t;
  try { for (const [deg, secs] of legs) for (let i = 0; i < secs * 10; i++) { w.t += 100; const top = deg + twist + sway * Math.sin(i / 7); w.lat += speed / 10 * Math.cos(deg * rad) / 111130; w.lon += speed / 10 * Math.sin(deg * rad) / 80420;
    const h = stuck ?? top + off; if (api === "old") railNative.heading(h); else railNative.heading(h, sure, 33 + top, jolt); if (i % 10 === 0) { moved({ lat: w.lat, lon: w.lon, acc, t: w.t }); checkCompass(); } w.top = top; } showWhere(); } finally { Date.now = real; }
  return { err: Math.round(Math.abs(turn180(heading - w.top))), way: !!way, says: document.querySelector("#where").textContent.match(/Compass.*/)?.[0], up: headingMode() };
}, o);
const strolls = async () => { const t = await open("king-spadina", { native: true, ios: true }); await t.page.evaluate(() => { look = () => {}; trace = []; }); return t; }; // (the walk is in the recent past)
test("compass: when it's wrong, the way you walk puts it right, and the gyro keeps it so as you turn", async () => {
  const t = await strolls(), p = t.page; let r = await walks(p, { legs: [[70, 25]], off: 90 }); assert.deepEqual([r.err, r.way], [90, false], "not on a hunch");
  r = await walks(p, { legs: [[70, 20]], off: 90 }); assert.ok(r.way && r.err <= 3, JSON.stringify(r)); assert.equal(r.says, "Compass 90° off: going by the way you walked.");
  r = await walks(p, { legs: [[160, 8], [250, 8]], stuck: 160 }); assert.ok(r.way && r.err <= 3, `round two corners with the compass stuck: ${JSON.stringify(r)}`);
  r = await walks(p, { legs: [[250, 50]] }); assert.deepEqual([r.err, r.way], [0, false], "right again, so it's used again"); assert.equal(r.says, "Compass sure to ±15°.");
  r = await walks(p, { legs: [[250, 50]], off: -100, sure: 70 }); assert.ok(r.way && r.err <= 3 && r.up, "unsure, but the radar still turns with you"); assert.equal(r.says, "Compass unsure: going by the way you walked.");
  r = await walks(p, { legs: [[250, 3]], sure: 10 }); assert.deepEqual([r.way, r.err], [false, 0], "sure again"); r = await walks(p, { legs: [[250, 11]], sure: 10, acc: 10 }); assert.deepEqual([r.way, r.err], [false, 0], "what it said while unsure isn't held against it");
  await walks(p, { legs: [[250, 50]], off: 120 }); r = await walks(p, { legs: [[250, 280]], off: 120, speed: 0 }); assert.equal(r.way, true); r = await walks(p, { legs: [[250, 60]], off: 120, speed: 0 }); assert.deepEqual([r.way, r.err], [false, 120], "the gyro drifts: 5 minutes at most");
  await walks(p, { legs: [[250, 50]], off: 120 }); assert.equal(await p.evaluate(() => { __walk.t += 5000; const real = Date.now; Date.now = () => __walk.t; railNative.heading(10, 15, 200, 1); Date.now = real; return !!way; }), false, "after a break the gyro has started over"); await done(t);
});

test("compass: a right one is never overruled by GPS wandering, a phone turned in your hand, or a streetcar at walking pace", async () => {
  for (const [why, o] of Object.entries({ "it's right": {}, "held 40° off": { twist: 40 }, "standing still while GPS drifts off": { off: 90, shake: 0.25 }, "GPS too rough for so short a walk": { off: 90, acc: 40 }, "swinging about": { off: 90, sway: 60 }, "at a run or on wheels": { off: 90, speed: 3.4 }, "the app from before this": { off: 90, api: "old" } })) {
    const t = await strolls(), r = await walks(t.page, { legs: [[70, 80]], ...o }); assert.equal(r.way, false, why); assert.equal(r.up, true); await done(t); }
  const c = await strolls(); assert.equal((await walks(c.page, { legs: [[70, 80]], off: 90 })).way, true, "(each of those is all that held it back)"); await done(c);
  const t = await strolls(), p = t.page; await p.evaluate(() => { lookUntil = Date.now() + 1e9; }); assert.equal((await walks(p, { legs: [[70, 80]], off: 90 })).way, false, "just been on something"); await done(t);
});

test("compass: iOS Safari's own events carry all of it: how sure, the gyro, the steps", async () => {
  const t = await open("king-spadina", { ios: true }), p = t.page; await tapEl(p, "#ping"); await settled(p); const r = await p.evaluate(() => {
    const jolt = v => { const e = new Event("devicemotion"); Object.defineProperty(e, "acceleration", { value: { x: v, y: 0, z: 0 } }); dispatchEvent(e); }, real = Date.now; let T = real(); Date.now = () => T; const out = [];
    try { for (const v of [0.1, 2]) { for (let i = 0; i < 60; i++) { T += 100; jolt(i % 2 ? v : -v); __compass(100, 15, 350 - i / 10); } out.push([+shake.toFixed(1), Math.round(norm(swung)), swings[swings.length - 1].afoot]); }
      const e = new Event("deviceorientation"); Object.defineProperty(e, "alpha", { value: 20 }); T += 100; dispatchEvent(e); out.push([Math.round(swung), Math.round(heading)]); // Android: the gyro alone
      const a = new Event("deviceorientationabsolute"); Object.defineProperty(a, "alpha", { value: 260 }); Object.defineProperty(a, "absolute", { value: true }); T += 100; dispatchEvent(a); out.push([Math.round(swung), Math.round(heading), unsure]); } finally { Date.now = real; } return out; });
  assert.deepEqual(r, [[0.1, 16, false], [2, 16, true], [340, 90], [340, 90, false]]); await done(t);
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

test("iPhone app: location turned off says how to fix it, with the error haptic", async () => {
  const t = await boot("king-spadina", { native: true });
  await t.page.goto(site.url);
  await t.page.evaluate(() => railNative.denied());
  await t.page.waitForFunction(() => /Location is off/.test(document.querySelector("#status").textContent), null, { timeout: 10000 });
  assert.deepEqual(await played(t.page), [{ notify: "error" }]);
  await done(t);
});

// ---- direction when the feed has none: "all the streetcars say direction unknown today" ----
// During a disruption cars on a diversion, or held in a queue, come with no trip and heading −4 (none) from UmoIQ.
// A GTFS-realtime VehiclePosition feed (protobuf), as TTC's bustime.ttc.ca serves it, for the app's bridge to return.
function gtfsFeed(vehicles) { // [{ id, lat, lon, bearing, ago (s) }]
  const varint = n => { const o = []; do { const b = n % 128; n = Math.floor(n / 128); o.push(n ? b | 128 : b); } while (n); return o; };
  const key = (f, w) => varint(f * 8 + w), vint = (f, n) => [...key(f, 0), ...varint(n)];
  const len = (f, b) => [...key(f, 2), ...varint(b.length), ...b], str = (f, x) => len(f, [...Buffer.from(x)]);
  const f32 = (f, x) => { const b = Buffer.alloc(4); b.writeFloatLE(x); return [...key(f, 5), ...b]; };
  const f64 = (f, x) => { const b = Buffer.alloc(8); b.writeDoubleLE(x); return [...key(f, 1), ...b]; };
  const now = Math.floor(Date.now() / 1000);
  return Buffer.from([...len(1, [...str(1, "2.0"), ...vint(3, now)]), ...vehicles.flatMap(v => len(2, [...str(1, "e" + v.id), ...len(4, [
    ...len(1, [...str(1, "trip-" + v.id), ...str(5, "510")]),
    ...len(2, [...f32(1, v.lat), ...f32(2, v.lon), ...f32(3, v.bearing), ...f64(4, 12345.5), ...f32(5, 0)]),
    ...vint(5, now - (v.ago || 5)), ...len(8, [...str(1, v.id), ...str(2, v.id)])])]))]).toString("base64");
}
// three cars on Spadina with no trip and no heading: north of you, south of you, and one more north
const lost = { lat: "43.6474", lon: "-79.3959", heading: "-4", dirTag: undefined, predictable: "false" };
const lostCars = (south = {}) => addCars("510", { ...lost, id: "4698" }, { ...lost, id: "4699", lat: "43.6440", lon: "-79.3946", ...south },
  { ...lost, id: "4697", lat: "43.6466", lon: "-79.3956" });
const ariaOf = (page, id) => blip(page, id).then(b => b && b.aria.replace(/^510, (no trip in TTC's feed, )?/, "").replace(/: details$/, ""));

test("a car with no trip and no heading: the app takes its bearing from TTC's GTFS feed; the website says why it can't tell", async () => {
  const gtfs = gtfsFeed([
    { id: "4698", lat: 43.64741, lon: -79.39592, bearing: 160 },  // north of you, heading south: coming
    { id: "4699", lat: 43.64398, lon: -79.39461, bearing: 165 },  // south of you, heading south: going
    { id: "4697", lat: 43.6436, lon: -79.3990, bearing: 160 },    // 400 m from where UmoIQ has it: not trusted
    { id: "4466", lat: 43.6, lon: -79.4, bearing: 10, ago: 600 },  // some other car, 10 min old
  ]);
  let t = await open("king-spadina", { native: true, ios: true, ttc: gtfs, edit: lostCars() }), p = t.page;
  assert.deepEqual(await p.evaluate(() => __t.ttc), ["https://bustime.ttc.ca/gtfsrt/vehicles"], "asked once per ping");
  assert.equal(await ariaOf(p, "4698"), "coming toward you");
  assert.equal(await ariaOf(p, "4699"), "moving away");
  assert.equal(await ariaOf(p, "4697"), "direction unknown");
  assert.equal(await p.evaluate(() => last.top.find(v => v.id === "4698").heading), 160);
  let s = await carCard(p, "4697");
  assert.match(s, /Direction unknown ?TTC's feed has this car on no trip.+No heading from TTC either \(often a diversion, or cars held in a queue\)\. Ping again once it moves\./);
  s = await carCard(p, "4698");
  assert.match(s, /Coming toward you/); assert.doesNotMatch(s, /No heading from TTC/);
  assert.deepEqual(t.errors, []); await t.ctx.close();

  // GTFS that's minutes old isn't believed either
  t = await open("king-spadina", { native: true, ios: true, edit: lostCars(),
    ttc: gtfsFeed([{ id: "4697", lat: 43.6466, lon: -79.3956, bearing: 160, ago: 240 }, { id: "4698", lat: 43.6474, lon: -79.3959, bearing: 160, ago: 100 }]) }); p = t.page;
  assert.equal(await ariaOf(p, "4697"), "direction unknown");
  assert.equal(await ariaOf(p, "4698"), "coming toward you");
  assert.deepEqual(t.errors, []); await t.ctx.close();

  // the website (no bridge), and an app built before the bridge: no GTFS, so no direction for any of them yet
  for (const opts of [{}, { native: true, ios: true }]) {
    t = await open("king-spadina", { ...opts, edit: lostCars() }); p = t.page;
    for (const id of ["4698", "4699", "4697"]) assert.equal(await ariaOf(p, id), "direction unknown", `${id} ${JSON.stringify(opts)}`);
    assert.deepEqual(t.errors, []); await t.ctx.close();
  }
});

test("a car with no heading that has moved on since an earlier ping is going that way", async () => {
  let at4699 = { lat: "43.6440", lon: "-79.3946" }; // south of you on Spadina
  const t = await open("king-spadina", { edit: (url, j) => lostCars(at4699)(url, j) }), p = t.page;
  assert.equal(await ariaOf(p, "4699"), "direction unknown");
  at4699 = { lat: "43.6434", lon: "-79.3943" }; // 70 m further south, reported a few seconds later
  await p.waitForTimeout(3500); await p.evaluate(() => ping()); await p.waitForTimeout(300);
  assert.equal(await ariaOf(p, "4699"), "moving away");
  const h = await p.evaluate(() => last.top.find(v => v.id === "4699"));
  assert.ok(h.heading > 150 && h.heading < 180 && h.headingFrom === "moved", JSON.stringify(h));
  assert.equal(await ariaOf(p, "4698"), "direction unknown", "a car that hasn't moved still can't be told");
  // what it was seen doing is kept for a few minutes: a reload (iOS dropping the tab) still knows
  await p.reload(); await ready(p); await p.waitForTimeout(300);
  assert.equal(await ariaOf(p, "4699"), "moving away");
  assert.deepEqual(t.errors, []); await t.ctx.close();
});

test("a car that comes with no route number in the feed is drawn under the route it was asked for, and the ping doesn't fail", async () => {
  // seen live during a disruption: {"id":"4487", no routeTag, no dirTag, …} in route 504's list → "undefined is not an object (evaluating 'it.base.length')"
  const t = await open("king-spadina", { edit: addCars("510", { ...lost, id: "4698", routeTag: undefined }) }), p = t.page;
  const b = await blip(p, "4698");
  assert.ok(b, "drawn among the 5 nearest"); assert.match(b.label, /^510\?/);
  assert.match(await carCard(p, "4698"), /^510 Spadina/);
  assert.doesNotMatch(await p.textContent("#status"), /undefined|not an object|Cannot read/);
  assert.equal(await p.evaluate(() => labelOf({ kind: "sc", id: "4400" })), "car", "a label is never missing");
  assert.deepEqual(t.errors, []); await t.ctx.close();
});

// ---- the last hour at the stop: how often this line has really come, from where its cars are now ----
const freqOf = page => page.waitForFunction(() => { const f = document.querySelector("#sheet .freq"); return f && !/working it out/.test(f.textContent); }, null, { timeout: 8000 })
  .then(() => page.evaluate(() => ({ text: document.querySelector("#sheet .freq").textContent.replace(/\s+/g, " ").trim(), bars: document.querySelectorAll("#sheet .freq .bar i").length })));
// the 510's cars, exactly these: [id, dirTag, stop title (part), its direction's pattern]. Stopped at that stop.
const only510 = (cars, stops) => (url, j) => {
  if (!url.includes("command=vehicleLocations&a=ttc&r=510&")) return;
  j.vehicle = cars.map(([id, dirTag, tag]) => ({ routeTag: "510", id, dirTag, lat: String(stops[tag].lat), lon: String(stops[tag].lon), heading: "160", speedKmHr: "0", secsSinceReport: "3", predictable: "true" }));
  return j;
};
const cfg510 = JSON.parse(JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "king-spadina.json"), "utf8"))["https://retro.umoiq.com/service/publicJSONFeed?command=routeConfig&a=ttc&r=510&terse&verbose"].body).route;
const at510 = Object.fromEntries(cfg510.stop.map(s => [s.tag, s])), run510 = tag => cfg510.direction.find(d => d.tag === tag).stop.map(s => s.tag);

test("a streetcar's card says how many really came to that stop in the last hour, from where they are now and TTC's live travel times", async () => {
  const down = run510("510_0_510A"), up = run510("510_1_510A"), king = down.findIndex(t => /King/.test(at510[t].title));
  const cars = [
    ["4401", "510_0_510A", down[king - 1]],              // the one tapped, a stop short of yours: last here a whole round trip ago
    ["4402", "510_0_510A", down[king + 2]],              // two stops past yours
    ["4403", "510_1_510A", up[2]],                       // back on its way north
    ["8404", "510_0_510A", down[king + 1]],              // a replacement bus: never counted
    ["4405", "510_0_KGUS", run510("510_0_KGUS")[2]],     // its trip began past your stop, so it never came by it… unless it began at it
    ["4406", "", down[king + 1]],                        // on no trip: can't be said to have come
  ];
  // TTC's predictions: one car due at every stop asked about, 2 min from each to the next, all the way round
  const answer = url => {
    const asked = [...url.matchAll(/stops=510\|([^&]+)/g)].map(m => m[1]); if (asked.length <= 5) return;
    const way = [...down.slice(king), ...up, ...down.slice(0, king)], t0 = 1.8e12;
    return { predictions: asked.map(tag => ({ routeTag: "510", stopTag: tag, direction: { prediction: [{ vehicle: "4499", minutes: "1", epochTime: String(t0 + way.indexOf(tag) * 120e3) }] } })) };
  };
  const t = await open("king-spadina", { edit: only510(cars, at510), answer }), p = t.page;
  assert.match(await carCard(p, "4401"), /Last hour here:/);
  const f = await freqOf(p), agos = await p.evaluate(() => freqs.get(freqKey(sel)).agos);
  const steps = [2, down.length - king + 2, down.length - king + up.length + king - 1].map(n => n * 2); // stops gone since yours × 2 min
  const SLOW = 1.15, want = steps.map(m => m * SLOW).filter(m => m <= 60); // (TTC's travel times are that much too short)
  if (/King/.test(at510[run510("510_0_KGUS")[0]].title)) want.push(4 * SLOW); // (its first stop is yours: it did leave from it)
  want.sort((a, b) => a - b);
  assert.equal(agos.length, want.length, `${agos} vs ${want}`);
  agos.forEach((a, i) => assert.ok(Math.abs(a - want[i]) <= 1.5, `${agos} vs ${want}`));
  assert.equal(f.bars, want.length);
  const gap = Math.max(...agos.map((a, i) => a - (i ? agos[i - 1] : 0)), 60 - agos[agos.length - 1]);
  assert.equal(f.text, `Last hour here: ~${want.length} streetcars one every ~${Math.round(60 / want.length)} min · longest gap ~${Math.round(gap)} min 1 h agonow`);
  // asked about once: closing and reopening the card within a minute doesn't ask again
  const n = t.asked.length; await carCard(p, "4401"); await p.waitForTimeout(300); assert.equal(t.asked.length, n);
  assert.deepEqual(t.errors, []); await t.ctx.close();
});

test("the last hour leaves out cars that turned back before reaching the stop, and says so when none has come", async () => {
  // you're at Front, one stop past King, where these two turned back north
  const up = run510("510_1_kg510"), cars = [["4401", "510_1_kg510", up[1]], ["4402", "510_1_kg510", up[4]], ["4403", "510_0_510A", run510("510_0_510A")[8]]];
  const far = cars.slice(0, 2), t = await open("spadina-front", { edit: only510(cars, at510) }), p = t.page;
  const agos = await p.evaluate(async far => {
    const rc = await routeConfig("510"), P = tag => rc.dirs.find(d => d.tag === tag), F = P("510_0_510A"), stop = F.stops.find(s => /Front/.test(s.title));
    const trip = roundTrip(F, P("510_1_510A"), stop); timeTrip(trip, []);
    const at = ([id, dirTag, tag]) => ({ id, dirTag, ...F.all.concat(...rc.dirs.map(d => d.all)).find(s => s.tag === tag) });
    const back = P("510_1_510A").all[3];
    return [passedAgo(trip, rc, far.map(at)), passedAgo(trip, rc, [{ id: "1", dirTag: "510_1_510A", lat: back.lat, lon: back.lon }]).length];
  }, far);
  assert.deepEqual(agos, [[], 1], "turned back at King: never at Front; the one from the end of the line was");
  await p.evaluate(() => { const v = last.top.find(v => v.stop && v.kind === "sc"); freqs.set(freqKey(v), { t: Date.now(), agos: [] }); select(v); });
  assert.match((await freqOf(p)).text, /^Last hour here: no streetcars None of those running now has passed it\./);
  assert.deepEqual(t.errors, []); await t.ctx.close();
});

test("a train's card says how many trains came to that station in the last hour: each is as far down the line as it is long ago", async () => {
  // Line 1 both ways, a train every 5 min of run time all along it, by what every platform says is next: 6¼ real minutes (trainSlow), so 9 or 10 an hour. TTC's minutes are whole, so one either way
  const rail = {}; new Function("window", fs.readFileSync(path.join(__dirname, "..", "web", "rail-lines.js"), "utf8"))(rail);
  const due = {}; for (const seq of rail.RAIL_LINES["1"].dirs) { let t = 0; for (const [code, , , , m] of seq) { t += m; due[code] = [0, 1, 2].map(k => Math.floor(t % 5 + 5 * k)).filter(m => t - m >= 0); } }
  const answer = url => { const c = url.split("/").pop(); return due[c] && [{ line: "1", direction: "0", nextTrains: due[c].join(", "), directionText: "Northbound to Finch", stopCode: c }]; };
  const t = await open("queen-yonge", { answer }), p = t.page;
  const i = await p.evaluate(() => last.top.findIndex(v => v.kind === "train" && v.line === "1")); assert.ok(i >= 0);
  await p.evaluate(i => select(last.top[i]), i);
  const f = await freqOf(p); assert.match(f.text, /^Last hour here: ~(8|9|10|11) trains one every ~[5-8] min · longest gap ~([6-9]|1[0-2]) min/);
  assert.ok(Math.abs(f.bars - 9.6) < 2, f.text);
  assert.deepEqual(t.errors, []); await t.ctx.close();
});

test("the last hour isn't guessed at when TTC has the route's cars on no trip, or they're going round the stop another way", async () => {
  const down = run510("510_0_510A"), up = run510("510_1_510A"), king = down.findIndex(t => /King/.test(at510[t].title));
  const base = [["4401", "510_0_510A", down[king - 1]], ["4402", "510_0_510A", down[king + 6]], ["4403", "510_1_510A", up[2]]];
  let t = await open("king-spadina", { edit: only510([...base, ["4405", "", down[king + 4]], ["4406", "", up[4]]], at510) }), p = t.page;
  await carCard(p, "4401"); let f = await freqOf(p);
  assert.match(f.text, /^Last hour here: can't tell\. TTC has 2 of the 510's 5 cars on no trip right now/); assert.equal(f.bars, 0);
  assert.deepEqual(t.errors, []); await t.ctx.close();
  // one goes by on a street 400 m to the west, and none is on Spadina near the stop
  const cars = [["4401", "510_0_510A", down[king - 1]], ...base.slice(1)], s = at510[down[king]];
  const edit = near => (url, j) => { const r = only510(cars, at510)(url, j); if (!r) return; const v = r.vehicle;
    v.push({ ...v[0], id: "4407", lat: String(+s.lat + 0.001), lon: String(+s.lon - 0.005) });
    if (!near) v[0] = { ...v[0], lat: String(+s.lat + 0.0045), lon: String(+s.lon - 0.0017) }; return r; };
  for (const near of [false, true]) {
    t = await open("king-spadina", { edit: edit(near) }); p = t.page;
    await carCard(p, "4401"); f = await freqOf(p);
    if (near) assert.match(f.text, /^Last hour here: (~\d|no )/, "one that's still coming to the stop: it isn't cut off");
    else assert.match(f.text, /^Last hour here: can't tell\. A 510 is off the route around here right now, and none is on it\./);
    assert.deepEqual(t.errors, []); await t.ctx.close();
  }
});

test("the last hour: the card keeps its size while it's worked out, says when it can't be, and a replacement bus's card has none", async () => {
  let down = true; const many = url => (url.match(/stops=/g) || []).length > 5;
  const t = await open("king-spadina", { device: "iPhone SE", slow: url => many(url) ? 500 : 0, answer: url => many(url) && down ? null : undefined }), p = t.page;
  const id = await p.evaluate(() => last.top.find(v => v.kind === "sc" && v.stop).id), size = () => p.$eval("#sheet", el => el.scrollHeight);
  assert.match(await carCard(p, id), /Last hour here: working it out…/); const h = await size();
  assert.match((await freqOf(p)).text, /TTC didn't answer Tap the dot to try again\./); assert.equal(await size(), h);
  down = false; assert.match(await carCard(p, id), /working it out|streetcar/);
  await p.waitForFunction(() => /~\d+ streetcar|no streetcars/.test(document.querySelector("#sheet .freq").textContent), null, { timeout: 8000 });
  assert.equal(await size(), h, "same height with the answer in");
  const bus = await p.evaluate(() => last.close.length && last.close[0].id);
  if (bus) assert.doesNotMatch(await busCard(p, bus), /Last hour/);
  assert.deepEqual(t.errors, []); await t.ctx.close();
});

// ---- GO and UP Express: the published timetable ----
// A small one: Friday 8 and Saturday 9 January 2027. Departures in minutes past midnight, as gaps from the one before.
const DEP = (l, to, bus, times, who) => [l, to, bus, times.map((t, i) => i ? t - times[i - 1] : t), who], hm = (h, m = 0) => h * 60 + m;
const GO = {
  made: "2027-01-07", got: "2027-01-08", dates: ["20270108", "20270109"], names: ["Union Station", "Milton", "West Harbour", "21", "Oshawa"],
  lines: [["Lakeshore East", "#ff0d00"], ["Lakeshore West", "#98002e"], ["Milton", "#f57f25"], ["UP Express", "#0075d2"]],
  stations: [["UN", "Union Station", 43.645195, -79.3806, [0, 1]], ["EX", "Exhibition GO", 43.635549, -79.418927, [2, 3]], ["KP", "Kipling GO", 43.636955, -79.536287, [4, 5]]],
  boards: [
    [DEP(0, 0, 0, [hm(10), hm(11)], 4), DEP(1, 0, 0, [hm(10, 5), hm(24, 40)], 2), DEP(2, 0, 0, [hm(16, 10)], 1), DEP(2, 0, 1, [hm(9, 45), hm(10, 15)], 3)],  // Union, Friday
    [DEP(0, 0, 0, [hm(10), hm(11)], 4), DEP(1, 0, 0, [hm(10, 47)], 2), DEP(2, 0, 1, [hm(10, 35), hm(10, 55), hm(11, 35)], 3)],                             // Union, Saturday: no Milton trains
    [DEP(1, 1, 0, [hm(9, 55), hm(10, 25)], 0)], [DEP(1, 1, 0, [hm(10, 25), hm(10, 55), hm(12, 5), hm(12, 35)], 0)],
    [DEP(2, 1, 0, [hm(7, 10)], 0)], []],
  counts: [[2, 0, 2, 0, 1, 2, 0, 0], [2, 0, 1, 0, 0, 3, 0, 0]].map(c => [[c[0], c[1]], [c[2], c[3]], [c[4], c[5]], [c[6], c[7]]]), union: [0, 1],
};
const SAT = "2027-01-09T10:20:00-05:00";
const goRows = page => page.$$eval("#sheet .gorow", els => els.map(e => e.textContent.replace(/\s+/g, " ").trim()));
const cardAt = p => p.evaluate(() => select(last.stns[0])); // as a tap on the nearest station's square does
const strip = page => page.$eval("#go", e => e.hidden ? "" : e.textContent.replace(/\s+/g, " ").trim());

test("GO: with streetcars around and nowhere set to go, nothing about trains but squares: no strip, no word of a timetable that failed", async () => {
  const text = p => p.evaluate(() => document.querySelector("#status").textContent + document.querySelector("#hint").textContent);
  for (const [opts, n] of [[{ go: GO }, 5], [{ go: null }, 5], [{ ...ALL, via: null }, 5], [{ go: GO, cars: [] }, 0]]) { // (last: TTC's feeds have nothing, which isn't being out of town)
    const t = await (opts.cars ? bound : o => open("king-spadina", o))({ ...opts, now: SAT }), p = t.page; assert.equal(await strip(p), ""); assert.doesNotMatch(await text(p), /GO|VIA|timetable/); assert.equal(await p.$eval("body", b => b.classList.contains("going")), false);
    if (n) { await p.evaluate(() => { last.meta.away = true; drawGo(); }); assert.equal(await strip(p), "", "nor over 15 km from the subway with streetcars nearer than that"); }
    assert.equal(await p.evaluate(() => last.top.length), n); await done(t);
  }
});

test("GO: a station's card lists trains only, saying which lines are on buses", async () => {
  const t = await open("king-spadina", { go: GO, now: SAT }), p = t.page; await cardAt(p); await p.waitForTimeout(200);
  const rows = await goRows(p), card = await sheetText(p);
  assert.match(card, /^GO ?Union Station.*Timetable, not live.*You: 1\.2 km E · 19 min walk Maps/);
  assert.match(rows[0], /^11:00 am Lakeshore East → Oshawa$/, "the 10:00 has gone");
  assert.match(rows[1], /^10:47 am Lakeshore West → West Harbour$/);
  assert.match(rows[2], /Milton → outbound No trains today\. ✕ Buses instead: 10:35 am, 10:55 \(route 21\)\./);
  assert.equal(rows.length, 3);
  assert.match(card, /From GO's timetable of Jan 7\. Delays, cancellations and last-minute buses don't show here\./);
  await p.clock.setFixedTime(new Date("2027-01-09T10:50:00-05:00")); await p.evaluate(() => redraw()); // the page left open
  assert.match((await goRows(p))[1], /^Lakeshore West → outbound No more trains today\.$/);
  await done(t);
});

test("GO: a nearer station with no train soon is passed over, and the card says so", async () => {
  const t = await away([44.608, -79.42], { go: { ...OUT, stations: [...OUT.stations, ["OR", "Orillia GO", 44.6, -79.42, [5, 5]]] } }), p = t.page;
  assert.match(await strip(p), /^GO ?Allandale ~45 min drive · sched\. 11:20 → Union$/, "you'd miss the 10:40; Orillia's is nearer but sees no trains");
  await tapEl(p, "#go"); assert.match(await sheetText(p), /about 45 min drive.*Orillia GO is nearer \(890 m\), but has no trains this week\. Trains from 11:03 am, when you could be there\./); await done(t);
});

test("GO: after midnight the night's last trains are still there; a weekday line on buses at midday says when its train is", async () => {
  const to = await bound({ go: { ...OUT, ...CALLS }, now: "2027-01-09T00:15:00-05:00", cars: [] }, YOU, TO_EX); assert.match(await strip(to.page), /^GO ?Union 1\.2 km · sched\. 12:40 → West Harbour$/); await done(to);
  const t = await open("king-spadina", { go: GO, now: "2027-01-09T00:15:00-05:00" }), p = t.page; await cardAt(p); let rows = await goRows(p);
  assert.match(rows[0], /^10:00 am Lakeshore East → Oshawa No more trains tonight\.$/); assert.match(rows[1], /^12:40 am Lakeshore West → West Harbour$/);
  await p.clock.setFixedTime(new Date("2027-01-08T09:30:00-05:00")); await p.evaluate(() => redraw()); rows = await goRows(p);
  assert.match(rows[2], /^4:10 pm Milton → Milton ✕ Buses instead: 9:45 am, 10:15 \(route 21\)\. Mostly buses today: 1 train and 2 buses from Union\.$/);
  await done(t);
});

test("GO: a station in view is a green square on the radar: it opens the timetable, is never one of the 5 and has no tap of its own", async () => {
  const near = JSON.parse(JSON.stringify(GO)); near.stations[1][2] = 43.6464; near.stations[1][3] = -79.3963; // put one 130 m away
  const t = await open("king-spadina", { go: near, now: SAT, native: true }), p = t.page;
  const at = await p.evaluate(() => { const it = view.items.find(i => i.v.kind === "go"); return { n: view.items.filter(i => i.v.kind === "go").length, r: Math.hypot(it.x, it.y), want: radiusOf(view.sc, it.v.d), top: last.top.length }; });
  assert.equal(at.n, 1, "Union, off the edge, isn't drawn"); assert.equal(at.top, 5); assert.equal(await strip(p), "", "the square is all there is until it's tapped"); assert.ok(Math.abs(at.r - at.want) < 0.5, "on the ring for its distance");
  assert.deepEqual(await p.evaluate(() => { __t.haptics = []; const was = feel, sent = []; feelReveal = items => sent.push(...items.map(it => it.v.kind)); show({ ...last }); return sent.filter(k => k === "go"); }), [], "no tap for a station");
  await p.evaluate(() => select(last.stns[0])); assert.match(await sheetText(p), /^GO ?Exhibition GO/); await closeCard(p);
  await p.$eval('.blip[data-s="0"]', el => el.dispatchEvent(new MouseEvent("click", { bubbles: true }))); await p.waitForTimeout(200);
  assert.match(await sheetText(p), /^GO ?Exhibition GO.*Lakeshore West → Union/);
  const { ping, card } = await p.evaluate(() => ({ ping: document.querySelector("#ping").getBoundingClientRect().bottom, card: document.querySelector("#sheet").offsetTop })); assert.ok(ping < card);
  await done(t);
});

test("GO: a timetable that won't load, has run out or is old says so, and the radar works regardless", async () => {
  const status = p => p.$eval("#status", e => e.textContent), down = await bound({ go: null }, YOU, OAK);
  assert.match(await status(down.page), /GO timetable didn't load/); assert.equal(await strip(down.page), ""); assert.equal(await down.page.$$eval(".blip[data-i]", n => n.length), 3); await done(down);
  const out = await bound({ go: GO, now: "2027-03-01T10:00:00-05:00" }, YOU, OAK);
  assert.match(await status(out.page), /GO timetable out of date/); assert.equal(await strip(out.page), ""); await done(out);
  const old = await open("king-spadina", { go: { ...GO, made: "2026-12-01", got: "2026-12-02" }, now: SAT });
  await cardAt(old.page); assert.match(await sheetText(old.page), /timetable of Dec 1\..*This copy is old: GO may have changed it since\./); await done(old);
  const quiet = await open("king-spadina", { go: { ...GO, made: "2026-12-01" }, now: SAT }); // (unchanged for weeks, but fetched yesterday)
  await cardAt(quiet.page); assert.doesNotMatch(await sheetText(quiet.page), /old/); await done(quiet);
});

// Out of town: what's worth showing is what you could get to. (Orillia, 34 km from Allandale Waterfront; the streetcars are 100 km off.)
const OUT = { ...GO, stations: [...GO.stations, ["AD", "Allandale Waterfront GO", 44.374, -79.688, [6, 6]], ["OS", "Durham College Oshawa GO", 43.8708, -78.8848, [2, 3]]],
  boards: [...GO.boards, [DEP(0, 1, 0, [hm(10, 40), hm(11, 20), hm(12, 20)], 0), DEP(0, 0, 0, [hm(11, 5)], 4)]] };
const away = async (at, opts = {}) => { const t = await phone(browser, { go: OUT, now: SAT, ...opts }); Object.assign(t, await replay(t.page, "king-spadina")); await t.page.goto(`${site.url}?lat=${at[0]}&lon=${at[1]}&fixed`);
  await t.page.waitForFunction(() => last && last.stns && !document.body.classList.contains("sweeping"), null, { timeout: 20000 }); return t; };
const drawn = page => page.evaluate(() => ({ kinds: view.items.map(i => i.v.kind), off: view.items.map(i => Math.abs(Math.hypot(i.x, i.y) - radiusOf(view.sc, i.v.d))), r: view.items.map(i => Math.hypot(i.x, i.y)),
  in: view.items.every(i => Math.abs(i.x) <= view.G.w / 2 - 13 && -i.y <= view.G.hTop + 5 && i.y <= view.G.yb + 1), rings: [...document.querySelectorAll("#radar .ring")].map(e => +e.dataset.m), hint: document.querySelector("#hint").textContent, status: document.querySelector("#status").textContent }));

test("out of town: only the GO station is on the radar, at a scale that fits it, with the next train to Toronto you could reach by car", async () => {
  const t = await away([44.608, -79.42], { ios: true }), p = t.page, a = await drawn(p);
  assert.deepEqual(a.kinds, ["go"], "no streetcars from 100 km away, no second station behind the first");
  assert.ok(a.in && a.off[0] < 0.5 && a.r[0] > 150, `on its ring, using the screen: ${a.r[0]}`);
  assert.ok(Math.max(...a.rings) <= 60000 && a.rings.length >= 3, `rings stop at the edge of what's worth showing: ${a.rings}`);
  assert.equal(a.hint, "No streetcar or subway within 15 km"); assert.doesNotMatch(a.status, /replacement/);
  assert.match(await strip(p), /^GO ?Allandale ~45 min drive · sched\. 11:20 → Union$/, "not the 10:40, which you'd miss, nor the 11:05, which goes the other way");
  await tapEl(p, "#go"); const card = await sheetText(p);
  assert.match(card, /Allandale Waterfront GO.*You: 34 km SW · about 45 min drive Maps.*Trains from 11:03 am, when you could be there\..*11:20 am · 12:20 pm Lakeshore East → Union/);
  assert.match(await p.$eval("#sheet .dirn a", x => x.href), /dirflg=d/); await closeCard(p);
  await p.evaluate(() => setHeading(200)); await p.waitForTimeout(700); const b = await drawn(p); assert.ok(b.in && b.off[0] < 0.5, "and so when the radar turns"); assert.equal(Math.max(...b.rings), 60000, `zoomed out, with room for more rings: ${b.rings}`);
  await done(t);
});

test("out of town: a station further than an hour's drive, or across the lake, isn't offered", async () => {
  const none = await away([45.4215, -75.6972]), a = await drawn(none.page);
  assert.deepEqual(a.kinds, []); assert.equal(a.hint, "No train within about an hour's drive"); assert.equal(await strip(none.page), ""); await done(none);
  const lake = await away([43.255, -79.072]); // Niagara-on-the-Lake: Union is 50 km away over the water, 1 h 40 by road
  assert.deepEqual(await lake.page.evaluate(() => last.stns.map(s => s.id)), []);
  const min = await lake.page.evaluate(() => { const at = (lat, lon) => ({ lat, lon }), U = at(43.645, -79.381); return [driveMin(at(43.255, -79.072), U), driveMin(at(43.62, -79.38), U), driveMin(at(43.31, -79.8), U), driveMin(at(43.86, -78.83), U), driveMin(at(44.431, -79.153), at(44.374, -79.688))].map(Math.round); });
  assert.ok(min[0] > 90, `round the lake: ${min[0]}`); assert.ok(min[1] < 15, "the islands aren't across it"); assert.ok(min[2] < 65 && min[3] < 65, `nor are Burlington and Oshawa: ${min}`); assert.ok(min[4] > 65, "Beaverton to Barrie goes round Lake Simcoe");
  await done(lake);
});

test("far off, streetcars that would be drawn on top of one another are one marker that says how many more, and none is over 15 km away", async () => {
  const t = await away([43.551, -79.585]), p = t.page; // Port Credit: the 507s are 6 to 10 km off
  const m = await p.evaluate(() => { const it = view.items; let gap = Infinity; it.forEach((a, i) => it.slice(0, i).forEach(b => { gap = Math.min(gap, Math.hypot(a.x0 - b.x0, a.y0 - b.y0)); }));
    return { gap, top: last.top.length, shown: it.filter(i => i.v.kind === "sc").length, more: it.reduce((s, i) => s + (i.more || 0), 0), said: it.filter(i => i.more).every(i => i.txt.textContent.endsWith(` +${i.more}`)) }; });
  assert.ok(m.gap >= 24, `markers apart: ${m.gap}`); assert.ok(m.more > 0 && m.said); assert.equal(m.shown + m.more, m.top, "each of the nearest is counted"); t.missing = []; await done(t); // (their arrivals aren't in the recording)
  const far = await away([43.513, -79.633]); // Clarkson: some 507s are within 15 km, most aren't
  const d = await far.page.evaluate(() => last.top.map(v => v.d)); assert.ok(d.length && d.length < 5 && Math.max(...d) <= 15000, `${d}`); far.missing = []; await done(far);
  const city = await open("king-spadina"); assert.ok(await city.page.evaluate(() => view.items.filter(i => i.v.kind === "sc").length === 5 && !view.items.some(i => i.more)), "within a walk, every one of the 5 is its own marker");
  assert.equal(await city.page.$$eval("#rot circle", n => n.length), 0, "no unlabelled dots");
  await city.page.evaluate(() => { const [a, b] = last.top; Object.assign(b, { lat: a.lat + 0.00005, lon: a.lon }); b.d = meters(last.pos, b); render(false); });
  assert.equal(await city.page.evaluate(() => view.items.filter(i => i.v.kind === "sc").length), 5, "even with two nose to tail"); await done(city);
});

test("the strip never cuts off the time, on the smallest phone with the longest names", async () => {
  const long = JSON.parse(JSON.stringify(OUT)); long.stations[3][1] = "Mount Pleasant Innovation District West GO"; long.boards[6] = [DEP(0, 1, 0, [hm(6, 37)], 0)]; long.names[0] = "Allandale Waterfront"; long.dates[1] = "20270110";
  const t = await away([44.608, -79.42], { go: long, now: "2027-01-08T12:20:00-05:00", viewport: { width: 320, height: 568 } });
  const b = await t.page.evaluate(() => { const g = document.querySelector("#go").getBoundingClientRect(), n = document.querySelector("#go .gn"), r = n.getBoundingClientRect(); return { in: r.left > g.left && r.right <= g.right, cut: n.scrollWidth - n.clientWidth, text: n.textContent }; });
  assert.ok(b.in && b.cut <= 1, JSON.stringify(b)); assert.match(b.text, /^sched\. Sun 6:37 am/); await done(t);
});

test("opened from the Home Screen on an iPhone that leaves the page short: the strip it can't draw in isn't black, and nothing keeps clear of it twice", async () => {
  const pad = async (standalone, height) => { const t = await phone(browser, { viewport: { width: 402, height } }), p = t.page; Object.assign(t, await replay(p, "king-spadina"));
    await p.addInitScript(s => { Object.defineProperty(navigator, "standalone", { value: s }); Object.defineProperty(screen, "height", { value: 874 }); }, standalone);
    const c = await t.ctx.newCDPSession(p); await c.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 62, bottom: 34 } }); await p.goto(site.url);
    const r = await p.evaluate(() => ({ sb: getComputedStyle(safeEl).paddingBottom, bg: getComputedStyle(document.documentElement).backgroundColor })); await done(t); return r; };
  const [short, full, tab] = await Promise.all([pad(true, 812), pad(true, 874), pad(false, 740)]);
  assert.equal(short.bg, "rgb(6, 17, 13)"); assert.deepEqual([short.sb, full.sb, tab.sb], ["4px", "34px", "34px"]);
});

// VIA and the Northlander beside GO: Friday 8 and Saturday 9 January 2027. The Northlander goes south that Saturday, north on the Friday.
const VIA = { made: "2026-11-20", got: "2027-01-08", dates: GO.dates, names: ["Union Station", "Montréal", "Vancouver", "Ottawa"], lines: [["VIA", "#ffcb06"], ["VIA", "#ffcb06"], ["VIA", "#ffcb06"], ["VIA", "#ffcb06"]],
  stations: [["V119", "Union Station", 43.6448, -79.38, [0, 1]], ["V5", "Cobourg", 43.9681, -78.1716, [2, 2]], ["V6", "Trenton Junction", 44.115, -77.599, [3, 3]], ["V7", "Oshawa", 43.8706, -78.885, [4, 4]]],
  boards: [[DEP(2, 0, 0, [hm(9, 55)], 2)], [[...DEP(1, 0, 0, [hm(11, 38), hm(15, 23)], 1), ["64/664", "66"]], DEP(3, 0, 0, [hm(10, 38), hm(13, 23)], 3)], [DEP(0, 1, 0, [hm(12, 40)], 0), DEP(1, 0, 0, [hm(12, 55)], 1)], [DEP(0, 1, 0, [hm(12, 10)], 0)], [DEP(0, 1, 0, [hm(13, 20)], 0), DEP(1, 0, 0, [hm(12, 19)], 1)]],
  counts: [[[1, 0], [0, 0], [1, 0], [0, 0]], [[1, 0], [2, 0], [0, 0], [2, 0]]], union: [0, 1] };
const NORTH = { made: "2026-12-21", got: "2027-01-08", dates: GO.dates, names: ["Cochrane", "Union Station"], lines: [["Northlander", "#6fa8ff"], ["Northlander", "#6fa8ff"]],
  stations: [["N1", "Union Station", 43.6449, -79.3805, [0, 1]], ["N2", "Gravenhurst", 44.9214, -79.3708, [2, 3]], ["N3", "Cochrane", 49.06, -81.0233, [4, 1]]],
  boards: [[DEP(0, 0, 0, [hm(18, 30)], 0)], [], [DEP(0, 0, 0, [hm(21, 18)], 0)], [DEP(1, 1, 0, [hm(8, 2)], 1)], [DEP(1, 1, 0, [hm(20, 50)], 1)]], counts: [[[1, 0], [0, 0]], [[0, 0], [1, 0]]], union: [0, 1] };
const ALL = { go: OUT, via: VIA, north: NORTH };
// …with where their trains call, for a trip to Oshawa, where both stop
const OSH = VIA.stations.findIndex(s => /Oshawa/.test(s[1])), BOTH = { go: { ...OUT, calls: [[0], [2], [1], [], [4]] }, via: { ...VIA, calls: VIA.names.map(n => n === "Union Station" ? [0] : n === "Vancouver" ? [] : [OSH]) }, north: { ...NORTH, calls: [[], []] } }, OSHAWA = { name: "Oshawa", lat: 43.8708, lon: -78.8848 };

test("Union is one station for GO, VIA and the Northlander: one marker, one card, each train under its own railway's name", async () => {
  const t = await open("king-spadina", { ...ALL, now: SAT }), p = t.page;
  assert.equal(await p.evaluate(() => last.stns.filter(s => /Union/.test(s.name)).length), 1);
  await cardAt(p); const card = await sheetText(p), rows = await goRows(p);
  assert.match(card, /^GO ?VIA ?ONR ?Union Station/); assert.deepEqual(rows.map(r => r.replace(/^[\d:]+ [ap]m( · [\d:]+( pm)?)* /, "").split(" →")[0]), ["Lakeshore East", "Lakeshore West", "Milton", "VIA", "VIA"]);
  assert.match(rows[3], /^10:38 am · 1:23 pm VIA → Ottawa$/, "VIA's by which goes next"); assert.match(rows[4], /^11:38 am · 3:23 pm VIA → Montréal Trains 64\/664 · 66$/, "by the numbers VIA's tracker goes by");
  assert.match(card, /From GO's timetable of Jan 7, VIA's of Nov 20 and the Northlander's of Dec 21\..*VIA and Northlander tickets are for one particular train\./); assert.doesNotMatch(card, /old/, "VIA's hasn't changed since November; the copy is from yesterday");
  await p.clock.setFixedTime(new Date("2027-01-08T09:50:00-05:00")); await p.evaluate(() => redraw()); const fri = await goRows(p);
  assert.ok(fri.some(r => /^9:55 am VIA → Vancouver$/.test(r)), fri.join("\n")); assert.ok(fri.some(r => /^6:30 pm Northlander → Cochrane$/.test(r)));
  assert.ok(fri.some(r => /^tomorrow 11:38 am VIA → Montréal Train 64\/664 No trains today\.$/.test(r)), "a train that isn't daily says so"); await done(t);
  const o = await bound({ ...BOTH, now: SAT, cars: [] }, YOU, OSHAWA), q = o.page; assert.match(await strip(q), /^VIA ?Union 1\.2 km · sched\. 10:38 → Ottawa$/, "on the way somewhere both go: the next train, whoever runs it");
  await q.clock.setFixedTime(new Date("2027-01-09T10:46:00-05:00")); await q.evaluate(() => redraw()); assert.match(await strip(q), /^GO ?Union 1\.2 km · sched\. 11:00 → Oshawa$/); await done(o);
});

test("a station's card links to each railway's own live page there, in a new window", async () => {
  const links = p => p.$$eval("#sheet .golive a", as => as.map(a => [a.textContent, a.href, a.target, a.offsetHeight >= 34])), GOS = "https://www.gotransit.com/en/find-a-station-or-stop/";
  const go = JSON.parse(JSON.stringify(OUT)); go.stations.push(["PA", "Pearson Airport", 43.6776, -79.6246, [7, 7]]); go.boards[0].push(DEP(3, 0, 0, [hm(10, 30)], 5)); go.boards[1].push(DEP(3, 0, 0, [hm(10, 30)], 5)); go.boards.push([DEP(3, 1, 0, [hm(10, 30)], 0)]); go.names.push("Pearson Airport");
  const VIAS = ["VIA live ↗", "https://tsimobile.viarail.ca/", "_blank", true], UPS = ["UP live ↗", "https://www.upexpress.com/en?tab=departures", "_blank", true];
  const t = await open("king-spadina", { ...ALL, go, now: SAT }), p = t.page; await cardAt(p);
  assert.deepEqual(await links(p), [["GO live ↗", GOS + "un/routes-departures", "_blank", true], UPS, VIAS, ["Northlander updates ↗", "https://www.ontarionorthland.ca/en/travel/service-updates", "_blank", true]]);
  assert.match(await sheetText(p), /To confirm a Northlander, call 1-800-461-8558\./); assert.equal(await p.$eval('#sheet a[href^="tel:"]', a => a.href), "tel:18004618558");
  for (const [name, want] of [["Kipling GO", [["GO live ↗", GOS + "kp/routes-departures", "_blank", true]]], ["Pearson Airport", [UPS]], ["Oshawa", [["GO live ↗", GOS + "os/routes-departures", "_blank", true], VIAS]]]) {
    await p.evaluate(n => { const all = last.stns, st = all.find(s => s.name.includes(n)); select(st); }, name); assert.deepEqual(await links(p), want, name); assert.doesNotMatch(await sheetText(p), /461-8558/); }
  await done(t);
});

test("one railway's timetable failing or running out leaves the others up, and the top line names it", async () => {
  const status = p => p.$eval("#status", e => e.textContent), t = await bound({ ...BOTH, via: null, now: SAT, cars: [] }, YOU, OSHAWA);
  assert.match(await status(t.page), /· VIA timetable didn't load/); assert.match(await strip(t.page), /^GO ?Union/); await tapEl(t.page, "#go"); assert.doesNotMatch(await sheetText(t.page), /VIA/); await done(t);
  const two = await bound({ ...BOTH, go: { ...GO, dates: ["20261201", "20261202"] }, north: { ...NORTH, dates: ["20261201", "20261202"] }, now: SAT, cars: [] }, YOU, OSHAWA);
  assert.match(await status(two.page), /· GO and Northlander timetables out of date/); assert.match(await strip(two.page), /^VIA ?Union/); await done(two);
});

test("out of town: VIA's and the Northlander's own stations are offered, and the one that gets you to Toronto soonest without a long drive", async () => {
  const c = await away([43.9593, -78.1677], ALL), p = c.page, a = await drawn(p); // Cobourg: the 12:10 from Trenton Junction, 50 km the wrong way, is the train that calls here at 12:40
  assert.match(await strip(p), /^VIA ?Cobourg 1\.0 km · sched\. 12:40 → Union$/); assert.deepEqual(a.kinds, ["go"]); assert.ok(a.in);
  assert.deepEqual(await p.$eval(".blip.go", g => { const r = g.querySelector("rect").getBBox(), l = g.querySelector(".golbl").getBBox(), m = g.querySelector(".gomark").getBBox(); return { via: g.classList.contains("via"), says: g.querySelector(".gomark").textContent, fits: m.width < r.width - 4, clear: l.x >= r.x + r.width + 2 || l.x + l.width <= r.x - 2 }; }), { via: true, says: "VIA", fits: true, clear: true });
  await tapEl(p, "#go"); let card = await sheetText(p); assert.match(card, /^VIA ?Cobourg/); assert.match(card, /12:40 pm VIA → Union ?12:55 pm VIA → Montréal From VIA's timetable of Nov 20\./); await done(c);
  const mid = await away([44.0416, -77.885], ALL); // halfway between the two: the same train, so the station nearer Toronto, though it calls there later
  assert.match(await strip(mid.page), /^VIA ?Cobourg ~35 min drive · sched\. 12:40/); await done(mid);
  const far = await away([43.93, -78.6], ALL); // Bowmanville way: Oshawa has GO at 11 and Cobourg, a little further, VIA after noon
  assert.match(await strip(far.page), /^GO ?Oshawa ~\d+ min drive · sched\. 11:20 → Union$|^GO ?Oshawa/); await done(far);
  const g = await away([44.918, -79.373], { ...ALL, now: "2027-01-09T07:20:00-05:00" });
  assert.match(await strip(g.page), /^ONR ?Gravenhurst 420 m · sched\. 8:02 → Union$/); await tapEl(g.page, "#go"); let rows = await goRows(g.page);
  assert.match(rows[0], /^8:02 am Northlander → Union$/, "southbound days count as days it runs"); await g.page.clock.setFixedTime(new Date("2027-01-09T08:10:00-05:00")); await g.page.evaluate(() => redraw());
  assert.match((await goRows(g.page))[0], /^Northlander → Union No more trains today\.$/);
  assert.ok(await g.page.$eval(".blip.onr", e => e.querySelector(".gomark").getBBox().width < e.querySelector("rect").getBBox().width - 4), "the widest badge fits its box"); await done(g);
  const n = await away([49.06, -81.02], { ...ALL, now: "2027-01-08T19:00:00-05:00" }); await tapEl(n.page, "#go"); // the train that gets to Toronto tomorrow, on a day none does
  assert.deepEqual(await goRows(n.page), ["8:50 pm Northlander → Union"]); await done(n);
});

test("out of town: a station that sees a train a day is passed over for one down the road, and the card says when its train is", async () => {
  const via = { ...VIA, stations: [["V9", "Grimsby", 43.196, -79.558, [0, 0]]], boards: [[DEP(0, 1, 0, [hm(17, 55)], 0)]] }, go = { ...OUT, stations: [...OUT.stations, ["BU", "Burlington GO", 43.3409, -79.8093, [7, 7]]], boards: [...OUT.boards, [DEP(1, 1, 0, [hm(11, 20), hm(15, 50)], 0)]] };
  const t = await away([43.2, -79.56], { go, via, now: SAT }), p = t.page; assert.match(await strip(p), /^GO ?Burlington ~40 min drive · sched\. 11:20 → Union$/);
  await tapEl(p, "#go"); assert.match(await sheetText(p), /Grimsby is nearer \(470 m\), but its next train to Toronto is 5:55 pm\./); await closeCard(p);
  await p.clock.setFixedTime(new Date("2027-01-09T15:00:00-05:00")); await p.evaluate(() => redraw()); assert.match(await strip(p), /^VIA ?Grimsby 470 m · sched\. 5:55 → Union$/, "by mid-afternoon it beats a 40 min drive for the 3:50"); await done(t);
});

test("the timetable that ships for VIA and the Northlander: Toronto's trains only, their stations in Canada, and Union's where GO's is", () => {
  const read = f => JSON.parse(fs.readFileSync(path.join(SITE, f), "utf8")), union = read("go-times.json").stations.find(s => s[0] === "UN");
  for (const [f, lines, stations, ends] of [["via-times.json", 6, ["Union Station", "Ottawa", "Kingston", "Cobourg", "London", "Windsor", "Niagara Falls", "Dorval"], ["Montréal", "Ottawa", "Windsor", "New York", "Vancouver"]],
    ["northlander-times.json", 2, ["Union Station", "Langstaff", "Gravenhurst", "North Bay", "Timmins-Porcupine", "Cochrane"], ["Cochrane"]]]) {
    const T = read(f), names = T.stations.map(s => s[1]); assert.ok(T.lines.length >= lines && T.dates.length >= 14 && /^\d{4}-\d\d-\d\d$/.test(T.made) && /^\d{4}-\d\d-\d\d$/.test(T.got) && T.made > "2026", f);
    for (const n of stations) assert.ok(names.includes(n), `${f}: ${n}`); for (const n of ["New York", "Buffalo (Depew)", "Vancouver", "Halifax", "Moosonee", "Québec"]) assert.ok(!names.includes(n), `${f}: ${n}`);
    for (const n of ends) assert.ok(T.names.includes(n), `${f} → ${n}`); assert.equal(new Set(names).size, names.length, "each station once");
    const u = T.stations.find(s => s[1] === "Union Station"); assert.ok(Math.hypot(u[2] - union[2], (u[3] - union[3]) * 0.72) * 111195 < 200); assert.ok(u[4].every(d => T.boards[d].every(b => !b[1])), "nothing leaves Union for Union");
    for (const [, n, , , days] of T.stations) { assert.equal(days.length, T.dates.length, n); assert.ok(days.every(d => T.boards[d])); }
    for (const b of T.boards) for (const [l, , bus, gaps, who, nos] of b) { if (f === "via-times.json") assert.ok(nos.length === gaps.length && nos.every(n => /^\d{1,3}(\/\d{1,3})*$/.test(n)), `VIA's train numbers: ${nos}`); assert.ok(T.lines[l] && !bus && gaps[0] >= 240 && gaps.every((g, i) => g >= 0 || !i) && gaps.reduce((a, g) => a + g) < 1680, "inside its service day"); assert.ok([].concat(who).every(k => T.names[k])); }
    assert.ok(T.union.every(u => T.counts[u].length === T.lines.length));
  }
});

// A tiny schedule file per railway, packed by the real builder (its "is this a timetable" floor lowered), read back as { station: { date: ["HH:MM who", …] } } counted from today
const packed = (which, files) => {
  const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "rail-")), r = require("child_process").spawnSync("python3", ["-c", `
import sys, json, zipfile, datetime
sys.path.insert(0, "tools"); sys.dont_write_bytecode = True; import build_times as b
d, which, files = sys.argv[1], sys.argv[2], json.loads(sys.argv[3]); today = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=8)).date()
at = lambda k: f"{today + datetime.timedelta(days=k):%Y%m%d}"
with zipfile.ZipFile(d + "/f.zip", "w") as z:
    for n, rows in files.items(): z.writestr(n + ".txt", chr(10).join(",".join(at(int(c[1:])) if c.startswith("@") else c for c in r.split(",")) for r in rows))
b.RAIL[which] = (b.RAIL[which][0], 1, 1, 1); b.main(which, d + "/f.zip", out=d + "/o.json"); T = json.load(open(d + "/o.json")); out = {}; on = {}
assert all(len({b[1] for x in T["boards"] for b in x if b[0] == l}) == 1 for l in range(len(T["lines"]))), "a line goes one way: its trains are counted by the day"
for _, name, lat, lon, days in T["stations"]:
    for i, x in enumerate(days):
        for l, to, bus, gaps, who, *nos in T["boards"][x]:
            t = 0
            for n, g in enumerate(gaps):
                t += g; k = (datetime.datetime.strptime(T["dates"][i], "%Y%m%d").date() - today).days; out.setdefault(name, {}).setdefault(str(k), []).append(f"{t // 60}:{t % 60:02d} {'to' if to else 'from'} {T['names'][who if isinstance(who, int) else who[n]]}{' #' + nos[0][n] if nos else ''}"); on.setdefault(name, {})[f"{t // 60}:{t % 60:02d}"] = [T["stations"][x][1] for x in T["calls"][who if isinstance(who, int) else who[n]]]
print(json.dumps({"out": out, "on": on, "counts": {str((datetime.datetime.strptime(x, "%Y%m%d").date() - today).days): [c[0] for c in T["counts"][T["union"][i]]] for i, x in enumerate(T["dates"])}}))`, dir, which, JSON.stringify(files)], { cwd: path.join(__dirname, ".."), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout.trim().split("\n").pop());
};
const STOPT = "trip_id,arrival_time,departure_time,stop_id,stop_sequence,pickup_type", TRIPS = "route_id,service_id,trip_id,trip_headsign", STOPS = "stop_id,stop_name,stop_lat,stop_lon,stop_timezone", ROUTES = "route_id,route_short_name,route_long_name,route_type,route_color", CAL = "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date", EXC = "service_id,date,exception_type";

test("VIA's builder: weekly calendars with their exceptions, trains days on the road, and only boardable stops in Canada of trains that call at Toronto", () => {
  const { out, on, counts } = packed("via", { feed_info: ["feed_lang,feed_end_date", "en,@40"], routes: [ROUTES, "r,VIA Rail,Montréal - Toronto,2,FFCB06", "b,VIA Rail,Air Connect,3,FFCB06"],
    stops: [STOPS, "1,Toronto,43.645,-79.38,America/Toronto", "2,Cobourg,43.968,-78.172,America/Toronto", "3,Montréal,45.5,-73.566,America/Toronto", "4,New York,40.75,-73.99,America/New_York", "7,Niagara Falls Station,43.1097,-79.0548,America/New_York", "8,Niagara Falls,43.1089,-79.0633,America/New_York", "5,Vancouver,49.27,-123.1,America/Vancouver", "6,Capreol,46.7,-80.9,America/Toronto"],
    calendar: [CAL, "daily,1,1,1,1,1,1,1,@-30,@30", "once,0,0,0,0,0,0,0,@-30,@30"], calendar_dates: [EXC, "daily,@2,2", "once,@-3,1"],
    trips: [TRIPS + ",trip_short_name", "r,daily,twin,Montréal,64", "r,daily,east,Montréal,664", "r,daily,west,Toronto,69", "r,daily,ny,Toronto,98-63", "r,once,long,Toronto,2", "r,daily,other,Montréal,24", "r,daily,limited,Montréal,60", "b,daily,bus,Montréal,9"],
    stop_times: [STOPT + ",drop_off_type", "limited,7:00:00,7:00:00,1,1,0,1", "limited,8:00:00,8:00:00,2,2,0,1", "limited,12:00:00,12:00:00,3,3,0,0", "east,10:00:00,10:00:00,1,1,0", "east,11:10:00,11:10:00,2,2,0", "east,15:00:00,15:00:00,3,3,0", "twin,10:00:00,10:00:00,1,1,0", "twin,15:00:00,15:00:00,3,2,0", "west,18:00:00,18:00:00,3,1,0", "west,23:59:00,24:05:00,2,2,0", "west,25:15:00,25:15:00,1,3,0",
      "ny,7:00:00,7:00:00,4,1,0", "ny,16:42:00,16:50:00,7,2,0", "ny,17:05:00,17:45:00,8,3,0", "ny,18:00:00,18:00:00,2,4,1", "ny,19:43:00,19:43:00,1,5,0", "long,17:00:00,17:00:00,5,1,0", "long,88:30:00,89:00:00,6,2,0", "long,96:00:00,96:00:00,1,3,0",
      "other,6:00:00,6:00:00,2,1,0", "other,,,6,2,0", "other,10:00:00,10:00:00,3,3,0", "bus,12:00:00,12:00:00,1,1,0", "bus,13:00:00,13:00:00,3,2,0"] });
  assert.deepEqual(Object.keys(out).sort(), ["Capreol", "Cobourg", "Montréal", "Niagara Falls", "Union Station"]); assert.deepEqual(out["Niagara Falls"]["0"], ["17:45 to Union Station #98"], "Ontario's, by VIA's number, not Amtrak's"); assert.deepEqual(out["Union Station"]["0"], ["7:00 from Montréal #60", "10:00 from Montréal #64/664"], "two trains at one minute are one time; not the bus");
  assert.deepEqual(out.Cobourg["0"], ["24:05 to Union Station #69", "8:00 from Montréal #60", "11:10 from Montréal #664"], "nor the train that lets off only, nor the one that never sees Toronto; after midnight is still last night's service"); assert.equal(out.Cobourg["2"], undefined, "a holiday");
  assert.deepEqual(out.Capreol, { 0: ["17:00 to Union Station #2"] }, "three days after it set out"); assert.deepEqual(counts["0"], [3, 3], "in, out: the one from three days ago gets in tonight"); assert.deepEqual(counts["2"], [0, 0]);
  assert.equal(Object.keys(out.Cobourg).length, 31, "yesterday to the calendar's end, less the holiday");
  assert.deepEqual(on["Union Station"], { "7:00": ["Montréal"], "10:00": ["Cobourg", "Montréal"] }, "where each lets you off: not where it only picks up, and either half of a joint train"); assert.deepEqual([on.Cobourg["24:05"], on.Montréal["18:00"], on["Niagara Falls"]["17:45"]], [["Union Station"], ["Cobourg", "Union Station"], ["Cobourg", "Union Station"]], "only what's still ahead");
});

test("the Northlander's builder: only the train out of a file that calls everything a bus, overnight stops on the right day, and northbound carried on past where the file leaves off", () => {
  const days = (id, on, to) => { const out = []; for (let k = -9; k <= to; k++) if (on.includes(((k % 7) + 7) % 7)) out.push(`${id},@${k},1`); return out; };
  const { out, counts } = packed("northlander", { feed_info: ["feed_version", "1/20261221 21:44:22"], routes: [ROUTES, "91,ONTC,Northlander Northbound,3,00214D", "90,ONTC,Northlander Southbound,3,00214D", "101,ONTC,Toronto - North Bay,3,00214D"],
    stops: [STOPS, "1,TORONTO - UNION STATION TRAIN,43.6448,-79.3804,", "2,GRAVENHURST - TRAIN STATION,44.9213,-79.3708,", "3,SWASTIKA DEPOT,48.1084,-80.1054,", "4,COCHRANE,49.06,-81.0233,"],
    calendar_dates: [EXC, ...days("n", [0, 3], 10), ...days("s", [1, 4], 60), ...days("bus", [0, 1, 2, 3, 4, 5, 6], 60)], trips: [TRIPS, "91,n,north,COCHRANE", "90,s,south,TORONTO", "101,bus,coach,NORTH BAY"],
    stop_times: [STOPT, "north,18:30:00,18:30:00,1,1,0", "north,21:18:00,21:18:00,2,2,0", "north,28:13:00,28:13:00,3,3,0", "north,32:22:00,32:22:00,4,4,0", "south,20:50:00,20:50:00,4,1,0", "south,24:35:00,24:35:00,3,2,0", "south,32:02:00,32:02:00,2,3,0", "south,34:55:00,34:55:00,1,4,0", "coach,9:00:00,9:00:00,1,1,0", "coach,13:00:00,13:00:00,2,2,0"] });
  assert.deepEqual(Object.keys(out).sort(), ["Cochrane", "Gravenhurst", "Kirkland Lake", "Union Station"]);
  assert.deepEqual([0, 1, 2, 3, 7, 10, 14, 17].map(k => (out["Union Station"][k] || []).join()), ["18:30 from Cochrane", "", "", "18:30 from Cochrane", "18:30 from Cochrane", "18:30 from Cochrane", "18:30 from Cochrane", "18:30 from Cochrane"], "the 14th and 17th day aren't in the file");
  assert.deepEqual(out.Gravenhurst["2"], ["8:02 to Union Station"], "the morning after it left Cochrane"); assert.deepEqual(out["Kirkland Lake"]["1"], ["4:13 from Cochrane", "24:35 to Union Station"], "4:13 a.m. is the day that's starting; 12:35 a.m. is the night before");
  assert.deepEqual([counts["0"], counts["2"], counts["6"]], [[1, 0], [0, 1], [0, 0]]); assert.ok(Math.max(...Object.keys(out["Union Station"]).map(Number)) >= 55, "as far as the southbound goes");
});

test("GO: the timetable that ships covers every station and line, and nothing in it points nowhere", () => {
  const T = JSON.parse(fs.readFileSync(path.join(SITE, "go-times.json"), "utf8"));
  assert.ok(T.stations.length >= 60 && T.lines.length === 8 && T.dates.length >= 14);
  for (const id of ["UN", "EX", "BL", "DA", "KP", "PA", "AD", "HA", "KI", "OS", "NI"]) assert.ok(T.stations.some(s => s[0] === id), id);
  for (const [, , lat, lon, days] of T.stations) { assert.ok(lat > 43 && lat < 44.5 && lon > -81.1 && lon < -78.8); assert.equal(days.length, T.dates.length); assert.ok(days.every(d => T.boards[d])); }
  for (const b of T.boards) for (const [l, , bus, gaps, who] of b) {
    assert.ok(T.lines[l] && gaps.length && gaps.every((g, i) => g >= 0 || !i)); const w = [].concat(who); assert.ok(w.every(k => T.names[k]) && (w.length === 1 || w.length === gaps.length));
    if (bus) assert.ok(w.every(k => /^\d+$/.test(T.names[k])), "a bus goes by its route number"); else assert.ok(w.every(k => !/^\d+$/.test(T.names[k])));
  }
  assert.ok(T.union.every(u => T.counts[u].length === 8));
});

test("the timetables that ship say where each train calls: past where it leaves, as far as where it's going, and expresses skip stops", () => {
  for (const f of ["go", "via", "northlander"]) {
    const T = JSON.parse(fs.readFileSync(path.join(SITE, `${f}-times.json`), "utf8")), short = s => s.replace(/ (GO|Station|Airport)$|^Durham College /g, ""); assert.equal(T.calls.length, T.names.length); let ends = 0, all = 0;
    for (const c of T.calls) assert.ok(c.every((x, i) => T.stations[x] && (!i || x > c[i - 1])));
    T.stations.forEach(([id], me) => { for (const b of new Set(T.stations[me][4])) for (const [, to, bus, , who] of T.boards[b]) for (const w of [].concat(who)) {
      if (bus) { assert.equal(T.calls[w].length, 0); continue; }
      const at = T.calls[w].map(x => T.stations[x]); assert.ok(!T.calls[w].includes(me), `${f} ${id}`); assert.ok(!to || at.some(s => /^Union/.test(s[1])), `${f} ${id}: toward Union calls there`); all++; if (at.some(s => short(s[1]) === short(T.names[w]))) ends++;
    } });
    assert.ok(ends > all * (f === "via" ? 0.6 : 0.95), `${f}: ${ends} of ${all} end where they say`); // (VIA's go on to Vancouver and New York)
    if (f === "go") { const un = T.stations.findIndex(s => s[0] === "UN"), by = {}; for (const b of new Set(T.stations[un][4])) for (const [l, , bus, , who] of T.boards[b]) if (!bus) for (const w of [].concat(who)) (by[T.lines[l][0]] ||= new Set()).add(T.calls[w].length); assert.ok(by["Lakeshore West"].size > 3 && by["UP Express"].size >= 1, "not every train calls everywhere"); }
  }
});

test("GO: the timetable builder refuses a feed that doesn't look right and keeps the old file", () => {
  const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "go-")), out = path.join(dir, "out.json"); fs.writeFileSync(out, "old");
  const r = require("child_process").spawnSync("python3", ["-c", `
import sys, zipfile, runpy, datetime
d = sys.argv[1]; day = datetime.date.today().strftime("%Y%m%d")
files = {"routes": "route_id,route_short_name,route_long_name,route_type,route_color\\nr,LW,Lakeshore West,2,98002e", "stops": "stop_id,stop_name,stop_lat,stop_lon\\nUN,Union Station GO,43.645,-79.38\\nEX,Exhibition GO,43.6355,-79.4189",
  "calendar_dates": f"service_id,date,exception_type\\ns,{day},1", "trips": "route_id,service_id,trip_id,trip_headsign\\nr,s,t,LW - Aldershot GO", "feed_info": "feed_version\\n20270101000000",
  "stop_times": "trip_id,departure_time,stop_id,stop_sequence,pickup_type\\nt,10:00:00,UN,1,0\\nt,10:07:00,EX,2,0"}
with zipfile.ZipFile(d + "/f.zip", "w") as z:
    for n, t in files.items(): z.writestr(n + ".txt", t)
sys.argv = ["x", "go", d + "/f.zip", d + "/f.zip", d + "/out.json"]; runpy.run_path("tools/build_times.py", run_name="__main__")`, dir], { cwd: path.join(__dirname, ".."), encoding: "utf8" });
  assert.equal(r.status, 1, r.stderr); assert.match(r.stderr, /doesn't look right, nothing written: 1 stations/); assert.equal(fs.readFileSync(out, "utf8"), "old");
  fs.rmSync(dir, { recursive: true });
});

// ---- haptics: the app plays what the page asks its bridge for (recorded by the harness, with when) ----
const played = async (page, withTimes = false) => (await page.evaluate(() => __t.haptics)).filter(m => !m.prepare)
  .map(({ at, ...m }) => withTimes ? { ...m, at } : m);
// Opens the app at a scenario and returns its markers as the ping lands: what each is, and the moment the radar
// line reaches it (when its fade-in starts, on the same clock the harness stamps haptics with).
async function openApp(name, opts = {}) {
  const t = await boot(name, { native: true, ...opts });
  await t.page.goto(site.url);
  await t.page.evaluate(({ lat, lon }) => railNative.position(lat, lon, 8, Date.now()), scenarios[name]);
  t.marks = await marksOf(t.page);
  return t;
}
// the markers of the ping that lands after `since` (on the page's animation clock)
const marksOf = async (page, since = -1) => (await page.waitForFunction(since => document.querySelector(".blip[data-i]") && (reveal ? reveal.t > since : since < 0)
  && view.items.map(it => {
    const a = it.el.getAnimations()[0];
    return { id: it.v.id || `line ${it.v.line}`, kind: it.v.kind, d: it.v.d, hollow: it.el.classList.contains("away"),
      at: a ? a.startTime + a.effect.getTiming().delay : null };
  }), since, { timeout: 15000 })).jsonValue();
const LATE = 60; // ms a tap may trail the line (timers in a busy test browser; on a phone it's a few ms)

test("iPhone app: each marker taps as the radar line reaches it: crisp if coming, soft if moving away, harder if nearer", async () => {
  for (const name of Object.keys(scenarios)) {
    const t = await openApp(name), p = t.page;
    assert.ok(t.marks.length >= 5 && t.marks.every(m => m.at != null), "every marker has a moment the line reaches it");
    await p.waitForTimeout(2100); // the line's one turn
    const taps = await played(p, true);
    assert.ok(taps.length >= 2 && taps.length <= t.marks.length, `${name}: ${taps.length} taps for ${t.marks.length} markers`);
    for (const [i, tap] of taps.entries()) {
      assert.ok(tap.impact && tap.intensity >= 0.35 && tap.intensity <= 1, `${name}: ${JSON.stringify(tap)}`);
      assert.ok(t.marks.some(m => tap.at - m.at > -5 && tap.at - m.at < LATE), `${name}: a tap at ${tap.at.toFixed(0)} with the line at no marker`);
      if (i) assert.ok(tap.at - taps[i - 1].at > 45, `${name}: taps ${(tap.at - taps[i - 1].at).toFixed(0)} ms apart blur together`);
    }
    for (const m of t.marks) { // markers the line reaches together share a tap, played when it reaches the first of them
      assert.ok(taps.some(tap => tap.at - m.at > -75 && tap.at - m.at < LATE), `${name}: no tap for ${m.id}`);
      if (t.marks.some(o => o !== m && Math.abs(o.at - m.at) < 150)) continue;
      const mine = taps.filter(tap => Math.abs(tap.at - m.at) < 75); // on its own: its tap says what it is
      assert.equal(mine.length, 1, `${name}: ${m.id}`);
      assert.equal(mine[0].impact, m.kind === "bus" ? "light" : m.hollow ? "soft" : "rigid", `${name}: ${m.id} ${JSON.stringify(m)}`);
      if (m.kind !== "bus") assert.ok(Math.abs(mine[0].intensity - (1 - 0.3 * Math.log10(m.d / 20))) < 0.011, `${name}: ${m.id} at ${m.d.toFixed(0)} m taps at ${mine[0].intensity}`);
    }
    // nothing more is played by what follows a ping: arrival times filling in, turning the phone, the radar re-centring
    await p.evaluate(() => railNative.heading(120));
    await p.evaluate(({ lat, lon }) => railNative.position(lat + 0.00005, lon, 5, Date.now()), scenarios[name]);
    await p.waitForTimeout(1200);
    assert.equal((await played(p)).length, taps.length, `${name}: taps after the sweep`);
    assert.deepEqual(t.errors, []);
    await t.ctx.close();
  }
  const t = await open("king-spadina", { native: true });
  assert.deepEqual(await t.page.evaluate(() => [3, 20, 200, 2000, 9000].map(nearness)), [1, 1, 0.7, 0.4, 0.35]);
  assert.ok(await t.page.$eval("#feel", el => !el.hidden), "ⓘ explains the taps in the app");
  await done(t);
});

test("iPhone app: when two markers are reached together the one coming toward you is the tap", async () => {
  // two cars side by side 300 m up Spadina, one coming and one going: the line reaches them in the same instant
  const car = (id, dirTag, heading) => ({ id, dirTag, heading, lat: String(scenarios["king-spadina"].lat + 300 / 110540), lon: String(scenarios["king-spadina"].lon) });
  const t = await openApp("king-spadina", { edit: addCars("510", car("4697", "510_0_510A", "170"), car("4698", "510_1_510A", "350")) });
  const pair = t.marks.filter(m => m.id === "4697" || m.id === "4698");
  assert.equal(pair.length, 2);
  assert.ok(Math.abs(pair[0].at - pair[1].at) < 20 && pair[0].hollow !== pair[1].hollow, JSON.stringify(pair));
  await t.page.waitForTimeout(2100);
  const taps = (await played(t.page, true)).filter(tap => Math.abs(tap.at - pair[0].at) < 75);
  assert.equal(taps.length, 1);
  assert.equal(taps[0].impact, "rigid", JSON.stringify(taps));
  assert.deepEqual(t.errors, []);
  await t.ctx.close();
});

test("iPhone app: the vehicle right beside you has its own pattern: success for a streetcar, warning for a replacement bus", async () => {
  const me = scenarios["king-spadina"], beside = { dirTag: "504_0_504Acon", lat: String(me.lat + 3 / 110540), lon: String(me.lon), heading: "74" };
  for (const [id, want] of [["4696", "success"], ["8999", "warning"]]) {
    const t = await openApp("king-spadina", { edit: addCars("504", { id, ...beside }) });
    const m = t.marks.find(m => m.id === id);
    assert.ok(m && m.d < 5, `${id} is beside you`);
    assert.equal(await sheetText(t.page), "", "the taps say it's there; no card opens by itself");
    await t.page.waitForTimeout(2100);
    const taps = await played(t.page, true), special = taps.filter(tap => tap.notify);
    assert.deepEqual(special.map(tap => tap.notify), [want], JSON.stringify(taps));
    assert.ok(special[0].at - m.at > -75 && special[0].at - m.at < LATE, `played ${(special[0].at - m.at).toFixed(0)} ms from the line reaching it`);
    assert.deepEqual(t.errors, []);
    await t.ctx.close();
  }
});

test("iPhone app: pressing PING, opening a card and the compass button each give their own tap", async () => {
  const t = await openApp("king-spadina"), p = t.page;
  await p.waitForTimeout(2100);
  const before = (await played(p)).length;
  await tapEl(p, ".blip[data-i='1']"); await p.waitForTimeout(150);
  await tapEl(p, "#sheet [data-close]"); await p.waitForTimeout(150); // closing is silent
  await p.evaluate(() => railNative.heading(90)); await p.waitForTimeout(100);
  await tapEl(p, "#compassBtn"); await p.waitForTimeout(100);
  assert.deepEqual((await played(p)).slice(before), [{ selection: true }, { selection: true }]);
  await tapEl(p, "#ping");
  await p.waitForFunction(n => __t.haptics.filter(m => !m.prepare).length > n, before + 2);
  assert.deepEqual((await played(p))[before + 2], { impact: "medium", intensity: 0.8 }, "the press itself, before any marker");
  assert.ok((await p.evaluate(() => __t.haptics)).some(m => m.prepare), "the Taptic Engine is woken ahead of the taps");
  assert.deepEqual(t.errors, []);
  await t.ctx.close();
});

test("iPhone app: taps still to come are dropped when you leave the app or ping again; a press during a ping adds none", async () => {
  // leaving mid-sweep (iOS holds a hidden page's timers and would play the rest in a burst when you come back)
  let t = await openApp("king-spadina"), p = t.page;
  const left = await p.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    return document.timeline.currentTime;
  });
  assert.ok(t.marks.filter(m => m.at > left + 100).length >= 2, "the line had markers still to reach");
  await p.waitForTimeout(2100);
  assert.deepEqual((await played(p, true)).filter(tap => tap.at > left + 5), []);
  assert.deepEqual(t.errors, []);
  await t.ctx.close();

  // pinging again mid-sweep: the line carries on round, and each marker gets one tap, not the last ping's as well
  t = await openApp("king-spadina"); p = t.page;
  const t1 = await p.evaluate(() => reveal.t);
  await p.waitForTimeout(150);
  await tapEl(p, "#ping"); await tapEl(p, "#ping"); // the second press lands while the ping is running
  const again = await marksOf(p, t1), t2 = await p.evaluate(() => reveal.t);
  assert.ok(t2 > t1 && t2 - t1 < 1500, `pinged again ${(t2 - t1).toFixed(0)} ms into the sweep`);
  await p.waitForTimeout(2100);
  const all = await played(p, true), second = all.filter(tap => tap.at > t2 + 1);
  assert.equal(all.filter(tap => tap.impact === "medium").length, 1, "one tap for the press that started a ping");
  assert.ok(second.length >= 2 && second.length <= again.length, `${second.length} taps for ${again.length} markers`);
  for (const [i, tap] of second.entries()) {
    assert.ok(again.some(m => tap.at - m.at > -75 && tap.at - m.at < LATE), `a tap at ${tap.at.toFixed(0)} with the line at no marker`);
    if (i) assert.ok(tap.at - second[i - 1].at > 45, `taps ${(tap.at - second[i - 1].at).toFixed(0)} ms apart: the last ping's are still playing`);
  }
  assert.deepEqual(t.errors, []);
  await t.ctx.close();
});

test("iPhone app with Reduce Motion: no line to follow, so one tap for the nearest", async () => {
  const t = await openApp("king-spadina", { reducedMotion: "reduce" });
  await t.page.waitForTimeout(600);
  const taps = await played(t.page), nearest = [...t.marks].filter(m => m.kind !== "bus").sort((a, b) => a.d - b.d)[0];
  assert.equal(taps.length, 1, JSON.stringify(taps));
  assert.equal(taps[0].impact, nearest.hollow ? "soft" : "rigid");
  assert.deepEqual(t.errors, []);
  await t.ctx.close();
});

test("haptics are the app's only: the website never asks, and an app build without the bridge still works", async () => {
  let t = await open("king-spadina", { taptic: true }); // a bridge is there, but this is not the app
  await tapEl(t.page, ".blip[data-i='0']"); await t.page.waitForTimeout(100);
  await tapEl(t.page, "#ping"); await t.page.waitForFunction(() => !busy); await t.page.waitForTimeout(1800);
  assert.deepEqual(await t.page.evaluate(() => __t.haptics), []);
  assert.ok(await t.page.$eval("#feel", el => el.hidden));
  await done(t);
  t = await open("king-spadina", { native: true, taptic: false }); // the app as installed before haptics
  assert.equal(await t.page.locator(".blip[data-i]").count(), 5);
  assert.ok(await t.page.$eval("#feel", el => el.hidden));
  await tapEl(t.page, ".blip[data-i='0']"); await t.page.waitForTimeout(100);
  await done(t);
});

// ---- a destination: only what takes you there ----
// A small made-up city: the 504 runs along King, a stop every 403 m from Alder (0) to Quince (16); the 510 along Spadina, across it at Gum (6), where you are.
const STREETS = ["Alder", "Birch", "Cedar", "Dogwood", "Elm", "Fir", "Gum", "Hazel", "Iris", "Jack", "Kauri", "Larch", "Maple", "Nutmeg", "Oak", "Pine", "Quince"];
const YOU = [43.6455, -79.3953], kingAt = i => ({ lat: YOU[0], lon: YOU[1] + (i - 6) * 0.005 }), spadinaAt = i => ({ lat: YOU[0] + (i - 3) * 0.0036, lon: YOU[1] });
const layout = (route, name, stops, dirs) => ({ route: { tag: route, title: `${route}-${name}`, stop: stops.map((s, i) => ({ tag: `${route}s${i}`, stopId: String(9000 + i), ...s })),
  direction: dirs.map(([tag, dirName, dest, seq]) => ({ tag, name: dirName, title: `${dirName} - ${route} ${name} towards ${dest}`, useForUI: "true", branch: route, stop: seq.map(i => ({ tag: `${route}s${i}` })) })) } });
const upTo = (a, b) => Array.from({ length: Math.abs(b - a) + 1 }, (_, i) => a + Math.sign(b - a) * i);
const CITY = {
  504: layout("504", "King", STREETS.map((n, i) => ({ ...kingAt(i), title: `King St West At ${n} St` })), [["504_0_504", "East", "Quince", upTo(0, 16)], ["504_1_504", "West", "Alder", upTo(16, 0)], ["504_0_504S", "East", "Jack", upTo(0, 9)]]),
  510: layout("510", "Spadina", upTo(0, 6).map(i => ({ ...spadinaAt(i), title: `Spadina Ave At ${["Queens Quay", "Front", "Wellington", "King", "Queen", "Dundas", "College"][i]} St` })), [["510_1_510", "North", "College", upTo(0, 6)], ["510_0_510", "South", "Queens Quay", upTo(6, 0)]]),
};
const car = (id, route, dirTag, p, more = {}) => ({ id: String(id), routeTag: String(route), dirTag, lat: String(p.lat), lon: String(p.lon), secsSinceReport: "5", speedKmHr: "0", heading: "90", ...more });
const FLEET = [car(4401, 504, "504_0_504", kingAt(4)), car(4402, 504, "504_0_504", kingAt(7.5)), car(4403, 504, "504_1_504", kingAt(7)), car(4404, 504, "504_0_504S", kingAt(5)), car(4405, 510, "510_1_510", spadinaAt(2)),
  car(4406, 504, "504_0_504", kingAt(1)), car(4407, 504, undefined, kingAt(5.5)), car(4408, 504, "504_0_504", kingAt(6.1))];
const city = (cars = FLEET, ntas = {}) => url => {
  const q = new URL(url), r = q.searchParams.get("r"), cmd = q.searchParams.get("command");
  if (q.host === "ntas.ttc.ca") { const code = q.pathname.split("/").pop(); return ntas[code] ? [{ stopCode: code, ...ntas[code] }] : []; }
  return cmd === "routeList" ? { route: Object.keys(CITY).map(tag => ({ tag })) } : cmd === "vehicleLocations" ? { vehicle: cars.filter(c => c.routeTag === r) } : cmd === "routeConfig" ? CITY[r] || null : {};
};
const bound = async (opts = {}, me = YOU, to = null) => {
  const t = await phone(browser, opts); Object.assign(t, await replay(t.page, "king-spadina", { answer: city(opts.cars, opts.ntas) }));
  if (to) await t.page.addInitScript(d => { if (!localStorage.getItem("railsonar.dest")) localStorage.setItem("railsonar.dest", JSON.stringify({ t: Date.now(), ...d })); }, to);
  await t.page.goto(`${site.url}?lat=${me[0]}&lon=${me[1]}&fixed`); await settled(t.page); return t;
};
const settled = p => p.waitForFunction(() => last && !busy && !reveal, null, { timeout: 20000 });
const seen = p => p.evaluate(() => last.top.map(v => +v.id || `${v.line} ${v.dest}`));
const OAK = { name: "King & Oak", ...kingAt(14) }, hintOf = p => p.$eval("#hint", e => e.textContent), statusOf = p => p.$eval("#status", e => e.textContent);
const mapped = p => p.waitForFunction(() => mapShown() && atlas.roads.length && laid.size > 1 && !chart.move && !chart.frame && !document.querySelector("#map").getAnimations().length, null, { timeout: 15000 });
const spot = (p, at) => p.evaluate(({ lat, lon }) => { const [x, y] = toFlat({ lat, lon }); return [innerWidth / 2 + (x - chart.x) * chart.s, innerHeight / 2 - (y - chart.y) * chart.s]; }, at); // where a place is on the screen
const tapMap = async (p, at) => { await p.touchscreen.tap(...await spot(p, at)); await p.waitForTimeout(450); await mapped(p); };
const words = p => p.evaluate(() => ["mapName", "mapSay", "mapFind", "mapClear", "mapOnly"].map(id => { const e = document.getElementById(id); return e.offsetWidth ? e.innerText : ""; }));

test("destination: tap the honeycomb, tap roughly where, and only the streetcars that take you there are left; Clear brings the rest back", async () => {
  const t = await bound(), p = t.page, asked = []; p.on("request", r => asked.push(r.url())); assert.equal((await seen(p)).length, 5); assert.equal(await p.$eval("#to", e => e.hidden), true, "nothing but a button until one is set");
  await tapEl(p, "#toBtn"); await mapped(p); assert.deepEqual(await words(p), ["Where to?", "Tap roughly where. Pinch to zoom.", "Search for a place", "", ""]); assert.equal(await p.evaluate(() => chart.pick), null, "nothing lit");
  const [x, y] = await spot(p, { lat: YOU[0], lon: YOU[1] }), size = p.viewportSize(); assert.ok(Math.abs(x - size.width / 2) < 2 && y > size.height * 0.5 && y < size.height * 0.7, "round you, with more to the north than of the lake"); assert.ok(await p.evaluate(() => innerWidth / chart.s) >= 10e3, "a big area");
  await tapMap(p, OAK); const [name, say, find, clear, only] = await words(p); assert.equal(name, "Near King & Oak"); assert.equal(say, "504 goes there"); assert.deepEqual([find, clear, only], ["", "Clear", "Only what goes there"], "one main button, a quiet Clear, and the search down to its icon");
  assert.equal((await seen(p)).length, 5, "nothing changes until you go back"); await tapEl(p, "#mapOnly"); await p.waitForFunction(() => last.to); await settled(p); assert.equal(await p.$eval("#map", e => e.hidden), true);
  // gone: 4402 (450 m past you) · 4403 (the other way) · 4404 (turns back at Jack) · 4405 (another street) · 4407 (on no trip). 4408 is 40 m past the stop: maybe still at it
  assert.deepEqual(await seen(p), [4408, 4401, 4406]); assert.match(await statusOf(p), /left out 1 car on no trip/); assert.equal(await p.$eval("#toName", e => e.textContent), "Near King & Oak");
  assert.equal(await p.$eval("#toBtn", e => e.hidden), true); assert.match(await cardOf(p, 1), /Get off at King & (Nutmeg|Oak|Pine)( · ~[1-4] min walk to where you tapped)? /);
  assert.equal(await p.$eval("#toClear", e => e.textContent), "Clear"); await tapEl(p, "#toClear"); await p.waitForFunction(() => !last.to); await settled(p);
  assert.equal((await seen(p)).length, 5); assert.equal(await p.$eval("#to", e => e.hidden), true);
  assert.deepEqual([...new Set(asked.map(u => new URL(u).host))].filter(h => !/umoiq|ttc\.ca|127\.0\.0\.1/.test(h)), [], "no map service, no address search"); assert.equal(asked.filter(u => /map\.json/.test(u)).length, 1); await done(t);
});

test("destination: what's lit is what's set, whichever way the map is closed, and a look at the map changes nothing", async () => {
  const t = await bound({}, YOU, OAK), p = t.page, cell = () => p.evaluate(() => chart.pick && fromFlat(...cellXY(chart.pick))), pings = () => p.evaluate(() => lastPing), reopen = async () => { await tapEl(p, "#toName"); await mapped(p); };
  await reopen(); const lit = await cell(); assert.ok(Math.hypot((lit.lat - OAK.lat) * 111130, (lit.lon - OAK.lon) * 80650) < 243, "opens with it lit"); const [x, y] = await spot(p, OAK), you = await spot(p, { lat: YOU[0], lon: YOU[1] }); for (const [a, b] of [[x, y], you]) assert.ok(a > 20 && a < 370 && b > 84 && b < 580, "both in view");
  await tapEl(p, "#mapOnly"); await p.waitForFunction(() => !mapShown()); await settled(p); const at = await pings();
  for (const close of [".mtop .x", "#mapOnly", "Escape"]) { await reopen(); if (close === "Escape") await p.keyboard.press(close); else await tapEl(p, close); assert.equal(await p.evaluate(() => mapShown() || busy), false); } assert.equal(await pings(), at, "no new ping for a look");
  await reopen(); await tapMap(p, { ...kingAt(1), name: "" }); await tapEl(p, ".mtop .x"); await p.waitForFunction(() => /Birch|Alder|Cedar/.test(last.to.name)); await settled(p); assert.deepEqual(await seen(p), [4403], "moved: the other way now");
  const cleared = async () => { await tapEl(p, "#mapClear"); await mapped(p); assert.deepEqual(await p.evaluate(() => [chart.pick, mapShown(), busy]), [null, true, false], "Clear only puts the light out"); };
  await reopen(); await cleared(); assert.deepEqual(await words(p), ["Where to?", "Tap roughly where. Pinch to zoom.", "", "", "Show everything"], "then the main button says what it will do"); assert.ok(await p.evaluate(() => goingTo()), "nothing has changed yet");
  await tapMap(p, OAK); assert.equal((await words(p))[4], "Only what goes there"); await cleared(); await tapEl(p, "#mapOnly"); await p.waitForFunction(() => !last.to); await settled(p); assert.equal((await seen(p)).length, 5);
  await tapEl(p, "#toBtn"); await mapped(p); await tapMap(p, OAK); await cleared(); assert.deepEqual((await words(p)).slice(2), ["Search for a place", "", ""], "nothing was set, so nothing to do"); await tapEl(p, ".mtop .x"); assert.equal(await p.evaluate(() => busy || mapShown()), false); assert.equal(await p.evaluate(() => localStorage.getItem("railsonar.dest")), "null"); await done(t);
});

test("destination: the lit cells cover the ground of a 15 min walk, true to scale, and a tap lights the cell under it", async () => {
  const t = await bound(), p = t.page, r = await p.evaluate(() => {
    const area = LIT.length * CELL * CELL * Math.sqrt(3) / 2, out = { n: LIT.length, area: area / (Math.PI * WALK_M ** 2), off: 0, back: 0, wrong: 0, far: 0 }, near = { lat: 43.7, lon: -79.4 };
    for (let i = 0; i < 400; i++) { const a = { lat: 43.58 + (i * 0.618 % 1) * 0.3, lon: -79.65 + (i * 0.377 % 1) * 0.55 }, b = { lat: a.lat + 0.01, lon: a.lon - 0.012 }, [ax, ay] = toFlat(a), [bx, by] = toFlat(b), z = fromFlat(ax, ay);
      out.off = Math.max(out.off, Math.abs(Math.hypot(ax - bx, ay - by) / meters(a, b) - 1)); out.back = Math.max(out.back, meters(a, z)); const c = cellAt(ax, ay), d = q => { const [x, y] = cellXY(q); return Math.hypot(x - ax, y - ay); };
      if (LIT.some(([q, r]) => d([c[0] + q, c[1] + r]) < d(c) - 1e-6)) out.wrong++; out.far = Math.max(out.far, d(c)); }
    return out; });
  assert.equal(r.n, 19); assert.ok(Math.abs(r.area - 1) < 1e-9); assert.ok(r.off < 0.006, `distances off by ${r.off}`); assert.ok(r.back < 0.01); assert.equal(r.wrong, 0); assert.ok(r.far < 243, "never more than 242 m, 4 min on foot, from where you tapped");
  const OSH = { lat: 43.8708, lon: -78.8848 }; await p.evaluate(at => { dest = { name: "Oshawa", ...at, t: Date.now() }; openMap(); }, OSH); const [x, y] = await spot(p, OSH), v = p.viewportSize(); assert.ok(Math.abs(x - v.width / 2) < 2 && Math.abs(y - v.height / 2) < 2 && await p.evaluate(() => CELL * chart.s >= 12), "somewhere far opens on it, near enough to see what's lit");
  const EAST = { lat: 43.6700, lon: -79.3000 }; await p.evaluate(at => { closeMap(); dest = { name: "East", ...at, t: Date.now() }; openMap(); }, EAST); for (const at of [EAST, { lat: YOU[0], lon: YOU[1] }]) { const [x, y] = await spot(p, at); assert.ok(x > 30 && x < v.width - 30 && y > 100 && y < v.height - 100, `nearer, it opens wide enough for both: ${x}, ${y}`); } await done(t);
});

test("destination: a wobbly tap is a tap; dragging moves the map and pinching zooms it about your fingers, and neither picks a place", async () => {
  const t = await bound(), p = t.page, cdp = await p.context().newCDPSession(p), touch = (type, ...pts) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: pts.map(([x, y], id) => ({ x, y, id })) }), look = () => p.evaluate(() => ({ x: chart.x, y: chart.y, s: chart.s, pick: chart.pick }));
  await tapEl(p, "#toBtn"); await mapped(p); const a = await look();
  await touch("touchStart", [200, 300]); for (let i = 1; i <= 8; i++) await touch("touchMove", [200 - i * 10, 300 + i * 5]); await p.waitForTimeout(120); await touch("touchEnd"); await p.waitForTimeout(100); await mapped(p);
  const b = await look(); assert.equal(b.pick, null); assert.equal(b.s, a.s); assert.ok(Math.abs((b.x - a.x) * a.s - 80) < 3 && Math.abs((b.y - a.y) * a.s - 40) < 3, `the map stays under your finger: ${(b.x - a.x) * a.s}, ${(b.y - a.y) * a.s}`);
  const under = (v, x, y) => [v.x + (x - 195) / v.s, v.y + (332 - y) / v.s]; // (390 × 664)
  assert.deepEqual(p.viewportSize(), { width: 390, height: 664 }); await touch("touchStart", [150, 300]); await touch("touchStart", [150, 300], [250, 300]); for (let i = 1; i <= 10; i++) await touch("touchMove", [150 - i * 5, 300], [250 + i * 5, 300]); await touch("touchEnd"); await p.waitForTimeout(100); await mapped(p);
  const c = await look(), [ux, uy] = under(b, 200, 300), [vx, vy] = under(c, 200, 300); assert.equal(c.pick, null, "not a tap"); assert.ok(Math.abs(c.s / b.s - 2) < 0.02, `fingers twice as far apart: ${c.s / b.s}`); assert.ok(Math.hypot(ux - vx, uy - vy) * c.s < 3, "what was between them still is");
  await touch("touchStart", [180, 250]); await touch("touchMove", [186, 257]); await touch("touchEnd"); await p.waitForTimeout(100); await mapped(p); assert.ok((await look()).pick, "a clumsy tap counts");
  for (const [k, end] of [[1e-9, 1 / 1900], [1e9, 1 / 4]]) { await p.evaluate(k => mapZoom(k, 100, 100), k); const at = await look(); assert.ok(Math.abs(at.s - end) < 1e-9); await p.evaluate(k => mapZoom(k, 100, 100), k); assert.deepEqual(await look(), at, "at the limit it stays put"); }
  await p.evaluate(() => { light(null); mapFit(); mapZoom(0.1, 195, 332); }); await p.touchscreen.tap(195, 560); await p.waitForTimeout(500); await mapped(p); const d = await p.evaluate(() => { const [x, y] = cellXY(chart.pick); return { cell: CELL * chart.s, y: innerHeight / 2 - (y - chart.y) * chart.s, low: document.querySelector("#mapOnly").getBoundingClientRect().top }; });
  assert.ok(d.cell >= 12, "from far out it goes in until you can see what's lit"); assert.ok(d.y + 2.5 * d.cell < d.low, "clear of the buttons"); await done(t);
});

test("destination: the map says what goes there from where you are, and the radar then agrees", async () => {
  const t = await bound({ go: { ...OUT, ...CALLS }, now: SAT }), p = t.page, tell = at => p.evaluate(at => { const [x, y] = toFlat(at); light(fromFlat(...cellXY(cellAt(x, y)))); mapWords(); const e = document.querySelector("#mapSay"); return [e.textContent, e.className, document.querySelector("#mapOnly").className]; }, at);
  await tapEl(p, "#toBtn"); await mapped(p); const TH = { lat: 43.704648, lon: -79.39889 };
  
  // bright: from your stop on, what runs by you. The 504, the 510 and Line 1 (880 m); not Line 2, 2.5 km off
  const bright = () => p.evaluate(() => atlas.tracks.filter(k => k.on).map(k => k.color)); const one = await p.evaluate(() => LINES.find(l => l.line === "1").color); assert.deepEqual((await bright()).sort(), ["#e8392f", one].sort());
  assert.deepEqual(await tell(kingAt(14)), ["504 goes there", "ok", ""]); assert.deepEqual(await tell(spadinaAt(6)), ["510 goes there", "ok", ""]); assert.deepEqual(await tell({ lat: 43.7065, lon: -79.5 }), ["Nothing goes straight there from near you", "warn", "dull"]); assert.deepEqual(await bright(), [], "so no line is bright");
  assert.deepEqual(await tell(TH), ["Line 1 goes there", "ok", ""], "880 m to walk, but nothing nearer goes to Eglinton"); assert.deepEqual(await bright(), [one], "and it's the one that's bright");
  const ride = await p.evaluate(at => waysTo(at).map(o => [o.name, o.off.ride.length > 5, shortStop(o.off.ride[0].title), shortStop(o.off.ride[o.off.ride.length - 1].title) === o.off.name]), kingAt(14)); assert.equal(ride.length, 1); assert.equal(ride[0][0], "504"); assert.deepEqual([ride[0][1], ride[0][3]], [true, true], "bright from your stop to where you get off");
  assert.match((await tell({ lat: YOU[0] + 0.002, lon: YOU[1] }))[0], /^A [2-8] min walk from you$/); assert.deepEqual((await tell({ lat: 43.8708, lon: -78.8848 })).slice(0, 2), ["GO goes there from Union", "ok"]);
  const near = await p.evaluate(ys => ys.map(([lat, lon]) => nameOf({ lat, lon })), [[43.6455, -79.3553], [43.60, -79.37], [43.5510, -79.5860], [44.3743, -79.6897]]); assert.deepEqual(near.slice(0, 2), ["Near King & Oak", "Out on the water"]); assert.match(near[2], /^Near /); assert.match(near[3], /^Near (Barrie|Allandale)/);
  for (const at of [kingAt(14), spadinaAt(6), TH]) { const said = (await tell(at))[0]; await p.evaluate(() => closeMap()); await p.waitForFunction(() => last.to); await settled(p); const top = [...new Set(await p.evaluate(() => last.top.map(labelOf)))], hint = await p.$eval("#hint", e => e.textContent); if (at === TH) assert.deepEqual([top, hint], [[], "Line 1 goes there, but none is coming now"], "no train in this feed: the radar doesn't take back what the map said"); else assert.equal(`${top.join()} goes there`, said); await tapEl(p, "#toName"); await mapped(p); }
  await done(t);
});

test("destination: the map works without its map file, and opens where you are even if you're found a moment later", async () => {
  const t = await phone(browser); Object.assign(t, await replay(t.page, "king-spadina", { answer: city() })); await t.page.route("**/map.json", r => r.fulfill({ status: 500, body: "" })); await t.page.goto(`${site.url}?lat=${YOU[0]}&lon=${YOU[1]}&fixed`); await settled(t.page); const p = t.page;
  await p.evaluate(() => { window.kept = last; last = null; openMap(); }); const at = await p.evaluate(() => [chart.x, chart.y, chart.blind]); assert.equal(at[2], true); await p.evaluate(() => { last = kept; redraw(); }); const you = await spot(p, { lat: YOU[0], lon: YOU[1] }); assert.ok(Math.abs(you[0] - p.viewportSize().width / 2) < 2, "round you now"); assert.notEqual(await p.evaluate(() => chart.x), at[0]);
  await p.waitForFunction(() => laid.size > 1); await p.touchscreen.tap(...await spot(p, OAK)); await p.waitForTimeout(400); assert.equal((await words(p))[1], "504 goes there"); await tapEl(p, "#mapOnly"); await p.waitForFunction(() => last.to); await settled(p); assert.deepEqual(await seen(p), [4408, 4401, 4406]);
  assert.deepEqual(t.errors, []); await t.ctx.close();
});

test("the map that ships has the water where it is, and the streets and towns people know", async () => {
  const file = path.join(SITE, "map.json"), M = JSON.parse(fs.readFileSync(file, "utf8")), zipped = require("zlib").gzipSync(fs.readFileSync(file)).length; assert.ok(zipped < 170e3, `${zipped} bytes on the wire`);
  for (const n of ["Queen", "King", "Dundas", "Bloor", "Yonge", "Spadina", "Bathurst", "Eglinton", "Gardiner", "401", "Avenue Road"]) assert.ok(M.roads.some(r => r[0] === n), n);
  for (const n of ["Toronto", "Oshawa", "Hamilton", "Barrie", "Guelph", "Kingston", "Parkdale", "Riverdale", "Cabbagetown", "The Beaches"]) assert.ok(M.names.some(r => r[0] === n), n);
  const inside = ([lat, lon], ring) => { let x = 0, y = 0, odd = false, was = null; const pts = []; for (let i = 0; i < ring.length; i += 2) { x += ring[i]; y += ring[i + 1]; pts.push([x / M.k, y / M.k]); } was = pts[pts.length - 1]; for (const q of pts) { if ((q[1] > lat) !== (was[1] > lat) && lon < (was[0] - q[0]) * (lat - q[1]) / (was[1] - q[1]) + q[0]) odd = !odd; was = q; } return odd; };
  const wet = at => M.water.some(rings => rings.reduce((odd, r) => odd !== inside(at, r), false));
  for (const [what, at, want] of [["Union", [43.6452, -79.3806], false], ["the harbour", [43.632, -79.378], true], ["Ward's Island", [43.6305, -79.3565], false], ["Hamilton Harbour", [43.29, -79.84], true], ["mid-lake", [43.45, -78.6], true], ["the American side", [43.40, -77.6], true], ["Rochester", [43.15, -77.61], false], ["Lake Simcoe", [44.43, -79.35], true], ["Barrie", [44.38, -79.70], false], ["Kitchener", [43.45, -80.49], false], ["Lake Erie", [42.4, -80.6], true], ["Georgian Bay", [45.0, -80.7], true]]) assert.equal(wet(at), want, what);
});

test("destination: a stop counts up to a 15 minute walk away, only past yours, and only if the ride saves you walking", async () => {
  const t = await bound(), p = t.page, north = (i, m) => ({ lat: kingAt(i).lat + m / 111130, lon: kingAt(i).lon });
  const off = (to, dir = "504_0_504", from = kingAt(6)) => p.evaluate(async ([to, dir, from]) => { const d = (await routeConfig("504")).dirs.find(d => d.tag === dir), o = getOff(d.all, from, to, d.stops); return o && [o.name, Math.round(o.m)]; }, [to, dir, from]);
  assert.deepEqual(await off(north(14, 955)), ["King & Oak", 955]); assert.equal(await off(north(14, 965)), null, "15 min is 960 m as the crow flies, at the pace the walking times use");
  assert.equal(await off(north(3, 0)), null, "behind you"); assert.deepEqual(await off(north(3, 0), "504_1_504"), ["King & Dogwood", 0]);
  assert.deepEqual(await off(north(12, 0), "504_0_504S"), null, "a short turn that ends 1.2 km before it"); assert.deepEqual(await off(north(10, 0), "504_0_504S"), ["King & Jack", 403], "one that ends a 6 min walk from it will do");
  assert.equal(await off(north(6, 700)), null, "abreast of you: every stop on takes you further from it"); assert.equal(await off(north(7, 300), "504_0_504", north(6, 300)), null, "300 m to the stop and 300 m from the next is no less than the 400 m straight there");
  const kept = await p.evaluate(() => [[100, 900, 1000], [1000, 1400, 1600], [2500, 3100], [4000]].map(l => handy(l.map(on => ({ off: { on } }))).map(v => v.off.on)));
  assert.deepEqual(kept, [[100, 900], [1000, 1400], [2500], []], "a stop much further from you than another, or beyond walking, isn't offered"); await done(t);
});

test("destination: at the end of a line, what's coming in to turn round counts, and the card says so", async () => {
  const cars = [car(4411, 504, "504_1_504", kingAt(2)), car(4412, 504, "504_0_504", kingAt(0)), car(4413, 504, "504_0_504", kingAt(1.5))];
  const t = await bound({ cars }, [kingAt(0).lat, kingAt(0).lon], OAK), p = t.page; assert.deepEqual(await seen(p), [4412, 4411]);
  assert.match(await cardOf(p, 1), /Turns round at King & Alder\. Then get off at King & Oak/); assert.match(await cardOf(p, 0), /(?<!Then g)Get off at King & Oak/); await done(t);
  // Finch, the top of Line 1: a southbound train at the platform, one gone, two northbound on their way in
  const L = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "web", "rail-lines.js"), "utf8").match(/RAIL_LINES = (.*);/)[1])[1], south = L.dirs.find(d => d[0][1] === "Finch"), north = L.dirs.find(d => d !== south), end = north[north.length - 1];
  const ntas = { [south[0][0]]: { nextTrains: "0,9", directionText: "Southbound to Vaughan Metropolitan Centre" }, [south[1][0]]: { nextTrains: "1", directionText: "Southbound to Vaughan Metropolitan Centre" }, [end[0]]: { nextTrains: "2,7", directionText: "Northbound to Finch" } };
  const f = await bound({ cars: [], ntas }, [south[0][2], south[0][3]], { name: "Union", lat: 43.645549, lon: -79.381488 });
  const got = await f.page.evaluate(() => last.top.map(v => [v.dirName, v.off.name, v.off.turns || "", v.eta])); assert.ok(got.length >= 3, JSON.stringify(got));
  assert.deepEqual(got[0].slice(0, 3), ["Southbound", "Union", ""]); assert.ok(got.filter(g => g[0] === "Northbound").length === 2 && got.every(g => g[0] === "Southbound" || g[2] === "Finch"), JSON.stringify(got));
  assert.match(await cardOf(f.page, got.findIndex(g => g[2])), /Turns round at Finch\. Then get off at Union/); assert.deepEqual(f.errors, []); await f.ctx.close();
});

test("destination: when nothing goes there it says why, and what's kept is forgotten after 3 hours", async () => {
  const says = async (to, me) => { const t = await bound({}, me, to), p = t.page; await p.waitForFunction(() => known.length > 80); await p.waitForTimeout(100); const r = [await seen(p), await hintOf(p), await p.$eval("#toName", e => e.textContent)]; await done(t); return r; };
  const far = { name: "Humber College", lat: 43.7299, lon: -79.6015 }, [a, b, c, d] = await Promise.all([says({ name: "Eglinton", lat: 43.704648, lon: -79.39889 }), says({ name: "Out there", lat: 43.6455, lon: -79.20 }), says({ name: "Round the corner", lat: YOU[0] + 0.0005, lon: YOU[1] + 0.001 }), says(far)]);
  assert.deepEqual(a.slice(0, 2), [[], "Line 1 goes there, but none is coming now"]); assert.deepEqual(d.slice(0, 2), [[], "Nothing near you goes there without a transfer"]); assert.deepEqual(b.slice(0, 2), [[], "Nothing stops within a 15 min walk of there"]);
  assert.deepEqual(c, [[], "Nothing gets you nearer: you're a short walk away", "Round the corner"]);
  const t = await bound({}, YOU, { ...OAK, t: Date.now() - 2.9 * 3600e3 }), p = t.page; assert.equal((await seen(p)).length, 3, "still set after a reload");
  await p.evaluate(() => { dest.t -= 0.2 * 3600e3; }); await tapEl(p, "#ping"); await p.waitForFunction(() => !last.to); await settled(p); assert.equal((await seen(p)).length, 5); assert.equal(await p.$eval("#to", e => e.hidden), true); await done(t);
});

const listed = p => p.$$eval("#places button:not(.look)", l => l.map(b => b.innerText.replace("\n", " | ")));
test("destination: search lists what's on the phone as you type, and the one you pick is lit, named and set exactly there", async () => {
  const t = await bound({ go: { ...OUT, ...CALLS }, now: SAT }), p = t.page, type = async text => { await p.fill("#q", text); return listed(p); };
  await tapEl(p, "#toBtn"); await mapped(p); await tapEl(p, "#mapFind"); assert.deepEqual(await listed(p), []);
  assert.deepEqual(await type("oak king"), ["King & Oak | 504 stop"], "in any order"); assert.match((await type("spad"))[0], /^Spadina \| Line [12] station$/); assert.match((await type("parkd"))[0], /^Parkdale \| Neighbourhood/); assert.match((await type("kingston"))[0], /^Kingston \| /);
  assert.deepEqual((await type("oshawa")).slice(0, 2), ["Durham College Oshawa | GO station", "Oshawa | Town or city · no stop within 15 min walk"], "first the one you can get to"); assert.equal((await type("leaside")).filter(x => /^Leaside \|/.test(x)).length, 1, "a neighbourhood isn't listed beside its own station"); assert.deepEqual(await type(""), []); assert.deepEqual(t.searched, [], "nothing asked of anyone yet");
  assert.deepEqual(await p.evaluate(() => ["#places", "#mapc"].map(q => document.querySelector(q).dispatchEvent(new Event("touchmove", { bubbles: true, cancelable: true })))), [true, false], "a long list scrolls under your finger; the page doesn't");
  await type("king oak"); await tapEl(p, "#places button"); await p.waitForTimeout(450); await mapped(p); assert.equal(await p.$eval("#find", e => e.hidden), true); assert.deepEqual((await words(p)).slice(0, 2), ["King & Oak", "504 goes there"], "its own name, not “Near”");
  const [x, y] = await spot(p, OAK), v = p.viewportSize(); assert.ok(x > 40 && x < v.width - 40 && y > 110 && y < v.height - 110, "in view");
  await tapEl(p, "#mapOnly"); await p.waitForFunction(() => last.to); await settled(p); assert.deepEqual(await seen(p), [4408, 4401, 4406]); assert.ok(await p.evaluate(o => meters(last.to, o) < 30 && last.to.found, OAK), "the stop itself, not the middle of its cell");
  await tapEl(p, "#toName"); await mapped(p); assert.equal((await words(p))[0], "King & Oak"); await tapEl(p, "#mapFind"); assert.deepEqual(await listed(p), ["King & Oak | 504 stop"], "offered again next time");
  await p.keyboard.press("Escape"); assert.deepEqual(await p.evaluate(() => [document.querySelector("#find").hidden, mapShown()]), [true, true], "out of the search first, then the map");
  await tapEl(p, "#mapFind"); await type("oshawa"); await tapEl(p, "#places button"); await p.waitForTimeout(450); await mapped(p); assert.deepEqual((await words(p)).slice(0, 2), ["Durham College Oshawa", "GO goes there from Union"]); assert.ok(await p.evaluate(() => CELL * chart.s >= 12 && Math.abs(toFlat(chart.at)[0] - chart.x) * chart.s < 2), "far away: the map goes there");
  await tapMap(p, { lat: 43.8800, lon: -78.8848 }); assert.match((await words(p))[0], /^Near /, "a tap after that is only a tap"); assert.equal(await p.evaluate(() => !!chart.at.found), false); await done(t);
});

test("destination: Search asks the government's address service for the typed words only, and keeps what fits", async () => {
  const R = (key, name, lat, lng, category = "", tag = [], province = "Ontario") => ({ key, name, lat, lng, category, tag, province });
  const places = q => /offline/.test(q) ? null : /ago/i.test(q) ? [R("nominatim", "Art <b>Gallery</b> of Ontario, 317, Dundas Street West", 43.6536, -79.3928, "Tourism", ["tourism"]), R("locate", "Toronto Lake, Muskoka, Ontario (Lake)", 45.1, -79.75, "Lake", ["LOCATION"])]
    : /oak/.test(q) ? [R("nominatim", "20, Oak Street, Gumtown", 43.6455, -79.3553, "Place", ["place"]), R("locate", "20 Oak Street, City Of Toronto, Ontario", 43.6457, -79.3553, "Street", ["INTERPOLATED_POSITION"]), R("locate", "Oak Street, City Of Toronto, Ontario", 43.65, -79.36, "Street", ["INTERPOLATED_CENTROID"]),
      R("locate", "Lane North Oak & 20 Oak Street, City Of Toronto, Ontario", 43.65, -79.36, "Intersection", ["LOCATION"]), R("locate", "Oak 20 E Ramp & Oak Street, City Of Toronto, Ontario", 43.65, -79.36, "Intersection", ["LOCATION"]), R("nominatim", "20, Oak Street, Winnipeg", 49.88, -97.1, "Place", ["place"], "Manitoba"), R("nominatim", "20, Oak Street, Thunder Bay", 48.4, -89.2, "Place", ["place"])] : [];
  const t = await bound({ places }), p = t.page; await tapEl(p, "#toBtn"); await mapped(p); await tapEl(p, "#mapFind");
  const find = async text => { await p.fill("#q", text); await p.press("#q", "Enter"); await p.waitForFunction(() => !/Searching/.test(document.querySelector("#places").textContent)); return listed(p); };
  assert.deepEqual(await find("20 oak"), ["20 Oak Street | Gumtown"], "the one address: no lanes, ramps, whole streets, other provinces or towns out of reach");
  assert.deepEqual(t.searched, ["https://geolocator.api.geo.ca/?lang=en&keys=nominatim,locate&q=20%20oak%2C%20Toronto"], "one question, with nothing in it but what was typed");
  assert.match(await p.$eval("#places p", e => e.textContent), /Natural Resources Canada · © OpenStreetMap contributors/); await p.evaluate(() => mapNews()); assert.deepEqual(await listed(p), ["20 Oak Street | Gumtown"], "a list that's an answer stays, whatever loads");
  assert.deepEqual(await find("AGO"), ["Art <b>Gallery</b> of Ontario | 317 Dundas Street West"], "a nickname only the search knows, and names are never taken as markup");
  assert.deepEqual(await find("zzz"), []); assert.match(await p.$eval("#places", e => e.textContent), /Nothing found for “zzz”/); assert.deepEqual(t.searched.slice(-2).map(u => new URL(u).searchParams.get("q")), ["zzz, Toronto", "zzz"]);
  assert.deepEqual(await find("offline"), []); assert.match(await p.$eval("#places", e => e.textContent), /didn't answer/);
  await p.fill("#q", "20 oak"); await tapEl(p, "#places .look"); await p.waitForFunction(() => /Gumtown/.test(document.querySelector("#places").textContent)); await tapEl(p, "#places button"); await p.waitForTimeout(450); await mapped(p); await tapEl(p, "#mapOnly"); await p.waitForFunction(() => last.to); await settled(p);
  assert.deepEqual(await seen(p), [4408, 4401, 4406]); assert.equal(await p.$eval("#toName", e => e.textContent), "20 Oak Street"); const asked = t.searched.length; await tapEl(p, "#toName"); await mapped(p); await tapMap(p, kingAt(1)); await tapEl(p, "#mapOnly"); await p.waitForFunction(() => last.to.name !== "20 Oak Street"); assert.equal(t.searched.length, asked, "a tap is never sent"); await done(t);
});

test("destination: on a small phone nothing covers the PING button, the line at the top stays in view, and the map's buttons fit", async () => {
  for (const viewport of [{ width: 320, height: 568 }, { width: 390, height: 664 }]) {
    const t = await bound({ viewport }, YOU, { ...OAK, name: "The Very Long Name Of A Place To Go To, Toronto" }), p = t.page; await tapEl(p, '.blip[data-i="0"]'); await p.waitForTimeout(400);
    const r = await p.evaluate(() => { const b = s => document.querySelector(s).getBoundingClientRect(); return { ping: b("#ping"), to: b("#to"), x: b("#toClear"), info: b("#compassBtn").width ? b("#compassBtn") : b("#infoBtn"), sheet: b("#sheet"), dots: view.items.map(i => i.y + view.G.cy) }; });
    assert.ok(r.to.bottom <= r.ping.top, `the line ends ${r.to.bottom}, PING starts ${r.ping.top}`); assert.ok(r.ping.bottom <= r.sheet.top, `PING ends ${r.ping.bottom}, the card starts ${r.sheet.top}`);
    assert.ok(r.to.right <= r.info.left && r.x.width >= 36 && r.x.right <= r.to.right + 1, `a long name is cut, not its Clear: ${JSON.stringify([r.to, r.x, r.info])}`); assert.ok(r.dots.every(y => y > r.to.bottom), "no dot under the line");
    await tapEl(p, "#sheet [data-close]"); await p.waitForTimeout(400); // with no card, dots due north, near and far, stay clear of the status line, a line lower than usual
    const top = await p.evaluate(() => [16, 40, 900, 5000].map(d => { last.top = [{ ...last.top[0], d, brg: 0, lat: last.pos.lat + d / 111130, lon: last.pos.lon }]; redraw(); return view.items[0].y + view.G.cy - 13 - document.querySelector("#status").getBoundingClientRect().bottom; }));
    assert.ok(top.every(y => y >= 0), `clear of the status line by ${top}`);
    await tapEl(p, "#toName"); await mapped(p); const f = await p.evaluate(() => { const b = s => document.querySelector(s).getBoundingClientRect(), find = b("#mapFind"), all = b("#mapClear"), only = b("#mapOnly"), x = b(".mtop .x"), n = b("#mapName"); return { w: innerWidth, h: innerHeight, find, all, only, x, n, cut: ["#mapFind", "#mapClear", "#mapOnly"].map(s => { const e = document.querySelector(s); return e.scrollWidth - e.clientWidth; }) }; });
    assert.ok(f.find.left >= 8 && f.find.right <= f.all.left && f.all.width >= 44 && f.all.right < f.only.left && f.only.width > 1.9 * f.all.width && f.only.right <= f.w - 8 && f.only.bottom <= f.h - 8 && f.only.height >= 44, JSON.stringify(f)); assert.deepEqual(f.cut, [0, 0, 0]); assert.ok(f.n.right <= f.x.left && f.x.width >= 40 && f.x.right <= f.w);
    await tapEl(p, "#mapFind"); assert.deepEqual(await p.evaluate(() => { const q = document.querySelector("#q"), c = getComputedStyle(q); return [c.userSelect, parseFloat(c.fontSize) >= 16, document.activeElement === q]; }), ["text", true, true], "iOS neither blocks typing nor zooms in, and the keyboard is up"); await done(t);
  }
});

test("destination: changed while a ping is out, the radar is done again for the new one", async () => {
  const t = await bound(), p = t.page; await p.waitForFunction(() => known.length > 0 || knowPlaces().then(() => true));
  const during = o => p.evaluate(async o => { ping(); await new Promise(r => setTimeout(r, 120)); const out = busy; setDest(o); return out; }, o);
  assert.equal(await during(OAK), true, "the ping was still out"); await p.waitForFunction(() => last.to && !busy && !reveal, null, { timeout: 10000 }); assert.deepEqual(await seen(p), [4408, 4401, 4406]);
  assert.equal(await during(null), true); await p.waitForFunction(() => !last.to && !busy && !reveal, null, { timeout: 10000 }); assert.equal((await seen(p)).length, 5); await done(t);
});

const CALLS = { calls: [[0], [2], [1], [], [4]] }, TO_EX = { name: "Exhibition", lat: 43.6357, lon: -79.4190 };
test("destination: stations stay only if a train from there goes, with just the lines that do; express trains that skip it don't count", async () => {
  const go = { ...OUT, ...CALLS }, UN = [43.6458, -79.379], t = await bound({ go, now: SAT, cars: [] }, UN, TO_EX), p = t.page;
  assert.match(await strip(p), /^GO ?Union 150 m · sched\. 10:47 → West Harbour$/); await tapEl(p, "#go"); const rows = await goRows(p); assert.equal(rows.length, 1); assert.match(rows[0], /Lakeshore West → West Harbour/);
  assert.match(await sheetText(p), /Get off at Exhibition GO/); assert.deepEqual(await p.$$eval("#sheet .golive a", as => as.map(a => a.textContent)), ["GO live ↗"], "nor UP's link"); assert.equal(await hintOf(p), "No streetcar or subway goes straight there");
  await done(t);
  const skip = await bound({ go: { ...go, calls: [[0], [2], [], [], [4]] }, now: SAT, cars: [] }, UN, TO_EX); assert.equal(await strip(skip.page), "", "a train to West Harbour that doesn't call at Exhibition"); assert.equal(await skip.page.evaluate(() => last.stns.length), 0); await done(skip);
  // a station by car is for when nothing else goes there: here the 504 does, until there are none
  const far = { ...go, stations: go.stations.map(s => s[0] === "UN" ? ["UN", s[1], 43.6905, -79.3953, s[4]] : s) }, by = { name: "The Bandshell", lat: 43.640, lon: -79.4195 }, by504 = [car(4421, 504, "504_1_504", kingAt(8))];
  const w = await bound({ go: far, now: SAT, cars: by504 }, YOU, by); assert.deepEqual([await seen(w.page), await strip(w.page)], [[4421], ""]); await done(w);
  // …and one on foot only if it's no further than you'd walk for the streetcar: Union is 1.2 km off, the 504's stop right here
  const walk = await bound({ go, now: SAT, cars: by504 }, YOU, by); assert.deepEqual([await seen(walk.page), await strip(walk.page)], [[4421], ""]); await done(walk);
  const close = { ...go, stations: go.stations.map(s => s[0] === "UN" ? ["UN", s[1], 43.6500, -79.3953, s[4]] : s) }, c = await bound({ go: close, now: SAT, cars: by504 }, YOU, by);
  assert.deepEqual(await seen(c.page), [4421]); assert.match(await strip(c.page), /^GO ?Union 500 m · sched\. 10:47 → West Harbour$/, "both, when both are handy"); await done(c);
  const n = await bound({ go: far, now: SAT, cars: [] }, YOU, by); assert.match(await strip(n.page), /^GO ?Union ~\d+ min drive/); await done(n);
  // from Orillia, to Union: only Allandale, by its Toronto train, not Oshawa's; to Oshawa: no train goes there from up here
  const o = await bound({ go, now: SAT, cars: [] }, [44.608, -79.42], { name: "Union", lat: 43.6455, lon: -79.381 }); assert.match(await strip(o.page), /^GO ?Allandale ~45 min drive · sched\. 11:20 → Union$/); await done(o);
});
