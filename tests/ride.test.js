// On board: which vehicle are you on, and is it going where you think? The built page on a sped-up clock, riding made-up
// cars along TTC's real 504 King track (from a recorded routeConfig), with TTC's feed as it really behaves: every
// position changes at once, twice a minute, and is some seconds old by then.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { chromium, serve, phone, loadFixtures } = require("./harness");

let site, browser;
before(async () => { site = await serve(); browser = await chromium.launch(); });
after(async () => { await browser.close(); site.close(); });

const fx = loadFixtures("king-spadina"), UMO = "https://retro.umoiq.com/service/publicJSONFeed?command=";
const rc504 = JSON.parse(fx[`${UMO}routeConfig&a=ttc&r=504&terse&verbose`].body).route, stops = Object.fromEntries(rc504.stop.map(s => [s.tag, { lat: +s.lat, lon: +s.lon, title: s.title }]));
const line = tag => rc504.direction.find(d => d.tag === tag).stop.map(s => stops[s.tag]);
const EAST = line("504_0_504Acon"), WEST = line("504_1_504Acon"), KING_WEST = line("504_1_504Cbus"); // the regular trips (by Queen between Spadina and Shaw) · the replacement buses' stay on King
const M = 111132, K = 80500, dist = (a, b) => Math.hypot((b.lat - a.lat) * M, (b.lon - a.lon) * K);
const to = (all, name) => { let m = 0; for (let i = 0; i < all.length; i++) { if (i) m += dist(all[i - 1], all[i]); if (name.test(all[i].title)) return m; } throw new Error("no stop " + name); };
function along(all, m) { // the point m metres along
  for (let i = 1; i < all.length; i++) { const d = dist(all[i - 1], all[i]); if (m <= d) { const f = Math.max(0, m) / d, a = all[i - 1], b = all[i]; return { lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f }; } m -= d; }
  return all[all.length - 1];
}
// a car on a path: from m0 metres along it at speed v (m/s), standing there until it leaves (s)
const car = (id, dirTag, all, m0, { v = 8, leaves = 0, route = "504" } = {}) => ({ id, route, dirTag, at: s => along(all, m0 + v * Math.max(0, s - leaves)) });
const off = (p, e, n) => ({ lat: p.lat + n / M, lon: p.lon + e / K });

// alerts as TTC's GTFS-realtime feed has them: [[route, text]]
function alertsFeed(list) {
  const varint = n => { const o = []; do { const b = n % 128; n = Math.floor(n / 128); o.push(n ? b | 128 : b); } while (n); return o; };
  const len = (f, b) => [...varint(f * 8 + 2), ...varint(b.length), ...b], str = (f, x) => len(f, [...Buffer.from(x)]), words = (f, x) => len(f, len(1, [...str(1, x), ...str(2, "en")]));
  return Buffer.from([...len(1, str(1, "2.0")), ...list.flatMap(([route, text], i) => len(2, [...str(1, "a" + i), ...len(5, [...len(5, [...str(1, "1"), ...str(2, route)]), ...words(10, text.slice(0, 30)), ...words(11, text)])]))]).toString("base64");
}

// me(s): where you are, s seconds in. cars: what TTC's feed has (more(url) may answer other requests).
async function aboard({ me, cars, alerts, more, native = true, device }) {
  const t = await phone(browser, { native, device }), p = t.page, T0 = 1.79e12;
  let s = 0; const asked = [];
  const feed = pick => { const batch = Math.floor(s / 30) * 30, now = typeof cars === "function" ? cars(batch) : cars; // (its last half-minute update)
    return now.filter(pick).map(c => { const p = c.at(Math.max(0, batch - 6)), q = c.at(Math.max(0, batch - 5)), going = dist(p, q) > 0.5;
      return { id: c.id, routeTag: c.route, ...(c.dirTag ? { dirTag: c.dirTag } : {}), lat: String(p.lat), lon: String(p.lon), secsSinceReport: String(s - batch), speedKmHr: going ? "28" : "0",
        heading: going ? String(Math.round((Math.atan2((q.lon - p.lon) * K, (q.lat - p.lat) * M) / Math.PI * 180 + 360) % 360)) : "-4", predictable: "true" }; }); };
  await p.route(/^https:\/\/(retro\.umoiq\.com|webservices\.umoiq\.com|ntas\.ttc\.ca)\//, route => {
    const url = route.request().url(), q = new URL(url).searchParams; asked.push({ s, url });
    let j = more && more(url);
    if (j === undefined) j = q.get("command") === "vehicleLocations" ? { vehicle: feed(c => q.get("r") ? c.route === q.get("r") : c.dirTag) } // (the list of all vehicles leaves out those on no trip)
      : q.get("command") === "vehicleLocation" ? { vehicle: feed(c => c.id === q.get("v"))[0] } : fx[url] ? JSON.parse(fx[url].body) : {};
    return route.fulfill({ status: 200, body: JSON.stringify(j), headers: { "content-type": "application/json", "access-control-allow-origin": "*" } });
  });
  if (alerts) await p.addInitScript(b64 => { window.webkit.messageHandlers.ttc = { postMessage: async url => url.endsWith("/alerts") ? b64 : Promise.reject(new Error("down")) }; }, alertsFeed(alerts));
  if (!native) await p.addInitScript(() => { navigator.geolocation.watchPosition = ok => { window.__fix = ok; return 1; }; });
  await p.clock.install({ time: T0 - 1000 }); await p.clock.pauseAt(T0); // from here time only passes in run()
  await p.goto(site.url);
  const strip = () => p.evaluate(() => { const el = document.querySelector("#ride"); return el.hidden ? "" : el.innerText.replace(/\s+/g, " ").trim(); });
  const fix = () => { const { lat, lon } = off(me(s), 5 * Math.sin(s / 7), 5 * Math.cos(s / 11)); // (GPS wanders)
    return p.evaluate(([lat, lon, t, native]) => native ? railNative.position(lat, lon, 8, t) : window.__fix && __fix({ coords: { latitude: lat, longitude: lon, accuracy: 8 }, timestamp: t }), [lat, lon, T0 + s * 1000, native]); };
  await fix();
  // lets n seconds pass; → every different thing the strip said, with when
  const run = async n => { const said = []; for (const end = s + n; s < end;) { s++; await p.clock.runFor(1000); await fix(); const x = (await strip()); if (!said.length || said[said.length - 1].x !== x) said.push({ s, x }); } return said; };
  const felt = () => p.evaluate(() => __t.haptics.filter(h => h.notify).map(h => h.notify));
  return Object.assign(t, { run, strip, felt, asked, done: async () => { assert.deepEqual(t.errors, [], "page errors"); await t.ctx.close(); } });
}
const vehicles = asked => asked.filter(a => /vehicleLocation/.test(a.url));
const SPADINA = to(WEST, /Spadina Ave At King/), JOHN = to(WEST, /King St West At John/);

test("on board: standing and walking are left alone; at vehicle speed it names the car you're on, not the one behind or coming the other way", async () => {
  const m0 = to(EAST, /King St West At John/), mine = car("4501", "504_0_504Acon", EAST, m0, { leaves: 80 });
  const cars = [mine, car("4502", "504_0_504Acon", EAST, m0 - 160, { leaves: 80 }), car("4503", "504_1_504Acon", WEST, 3000), car("8300", "504_0_504Cbus", EAST, m0 + 200, { leaves: 60 })];
  const walk = s => along(EAST, m0 - 60 + 1.5 * Math.min(40, Math.max(0, s - 20))); // stands, then walks 60 m to the stop
  const t = await aboard({ native: false, cars, me: s => s < 80 ? walk(s) : mine.at(s) });
  await t.run(1); const pings = vehicles(t.asked).length;
  assert.deepEqual((await t.run(78)).map(x => x.x), [""], "on foot"); assert.equal(vehicles(t.asked).length, pings, "nothing more asked of TTC meanwhile");
  const said = await t.run(110);
  assert.match(said[1].x, /^You're on the move Working out what you're on…$/); assert.ok(said[1].s <= 95, `noticed at ${said[1].s} s`);
  assert.match(said[2].x, /^504 You're on car 4501 → Broadview Station ✓ Goes all the way: King → Queen → Broadview$/); assert.ok(said[2].s <= 155, `known at ${said[2].s} s`);
  assert.ok(said.every(x => !/450[23]|8300/.test(x.x)), JSON.stringify(said));
  assert.ok(vehicles(t.asked).filter(a => a.s > said[2].s + 1).every(a => /r=504&/.test(a.url)), "then only its own route is asked for");
  await t.done();
});

test("on board: when TTC turns your car back early you're told at once, with a warning buzz; the card says where it ends", async () => {
  const mine = car("4501", "504_0_504Acon", EAST, to(EAST, /King St West At John/));
  const t = await aboard({ device: "iPhone SE", me: mine.at, cars: s => [{ ...mine, dirTag: s >= 240 ? "" : s >= 120 ? "504_0_DWBR" : "504_0_504Acon" }, car("4502", "504_0_504Acon", EAST, 500), car("4503", "504_0_504Acon", EAST, 1500)] });
  await t.run(110); assert.match(await t.strip(), /4501 → Broadview Station ✓/);
  const before = await t.felt(); assert.equal(before[before.length - 1], "success");
  await t.run(35); assert.match(await t.strip(), /^504 You're on car 4501 → Broadview and Queen ↩\uFE0E Turns back at Broadview and Queen, \d+ stops from here$/);
  assert.deepEqual((await t.felt()).slice(before.length), ["warning"]);
  await t.run(60); assert.equal((await t.felt()).length, before.length + 1, "felt once, not at every update");
  // PING stays uncovered, by the strip and by the card
  const clear = sel => t.page.evaluate(sel => { const a = document.querySelector("#ping").getBoundingClientRect(), b = document.querySelector(sel).getBoundingClientRect(); return b.height > 0 && a.bottom <= b.top; }, sel);
  assert.ok(await clear("#ride"));
  await t.page.locator("#ride").tap(); await t.page.clock.runFor(400);
  const card = await t.page.$eval("#sheet", el => el.innerText.replace(/\s+/g, " "));
  assert.match(card, /King · Eastbound → Broadview and Queen .*You're on car 4501 ↩\uFE0E Turns back at Broadview and Queen, \d+ stops? from here Doesn't go on to Broadview Station\. Still to come King → Queen Next: /);
  assert.ok(await clear("#sheet"));
  await t.run(31); assert.match(await t.page.$eval("#sheet", el => el.innerText), /You're on/, "the card stays, up to date");
  await t.page.locator("#sheet [data-close]").tap(); assert.match(await t.strip(), /You're on car 4501/);
  await t.run(20); assert.match(await t.strip(), /4501 → Broadview and Queen ↩\uFE0E Turns back at/, "remembered when TTC then drops its trip");
  await t.done();
});

test("on board: a car that leaves its route says which street it's on instead, and keeps saying it when TTC drops its trip; TTC's own detour notice is added", async () => {
  // westbound on King: TTC has 504s turn up Spadina to Queen; this one goes straight on along King
  const west = [...WEST.slice(0, WEST.findIndex(s => /Spadina Ave At King/.test(s.title))), ...KING_WEST.slice(KING_WEST.findIndex(s => /King St West At Spadina/.test(s.title)))];
  const mine = car("4501", "504_1_504Acon", west, JOHN - 500);
  const notice = "504 King: Detour westbound via King St W and Shaw St due to construction.";
  const t = await aboard({ me: mine.at, cars: s => [{ ...mine, dirTag: s >= 180 ? "" : "504_1_504Acon" }, car("4502", "504_1_504Acon", WEST, 500), car("4503", "504_0_504Acon", EAST, 1500)],
    alerts: [["504", "504 King: Detour eastbound via Dufferin St due to a fire."], ["504", "504 King: Detour westbound via River St due to a collision."], ["501", "501 Queen: Detour westbound via Bay St."], ["504", "Please hold on."], ["504", notice]] });
  await t.run(80); assert.match(await t.strip(), /^504 You're on car 4501 → Dundas West Station TTC: Detour westbound via King St W and Shaw St due to construction\.$/, "warned before it gets there; not of the other direction's, another route's, or one already behind");
  const said = await t.run(180), first = said.find(x => /Off its route/.test(x.x)), last = said[said.length - 1].x;
  assert.match(first.x, /^504 You're on car 4501 → Dundas West Station Off its route: on King, not (Spadina|Queen)$/);
  assert.match(last, /^504 You're on car 4501 → Dundas West Station Off its route: on King, not Queen$/, "still known once it's on no trip");
  await t.page.locator("#ride").tap(); await t.page.clock.runFor(400);
  assert.match(await t.page.$eval("#sheet", el => el.innerText.replace(/\s+/g, " ")), /Off its route: on King, not Queen TTC: Detour westbound via King St W and Shaw St due to construction\. TTC's route from here Queen → Roncesvalles → Dundas/);
  await t.done();
});

test("on board: when TTC's published route is wrong and all the route's cars go the other way, that's said plainly, without alarm; not if some keep to it", async () => {
  // as on 22 Dec 2026: TTC had the 504 on Queen between Spadina and Shaw, every car ran on King
  const west = [...WEST.slice(0, WEST.findIndex(s => /Spadina Ave At King/.test(s.title))), ...KING_WEST.slice(KING_WEST.findIndex(s => /King St West At Spadina/.test(s.title)))];
  const on = (s, c, len) => ({ ...c, dirTag: len(s) > SPADINA + 150 ? "" : "504_1_504Acon" });
  const mine = car("4501", "504_1_504Acon", west, JOHN - 500), cars = s => [on(s, mine, s => JOHN - 500 + 8 * s), ...[["4504", 300], ["4505", 900]].map(([id, m]) => on(s, car(id, "504_1_504Acon", west, SPADINA + m, { v: 2 }), s => SPADINA + m + 2 * s)), car("4503", "504_0_504Acon", EAST, 1500)];
  let t = await aboard({ me: mine.at, cars, alerts: [["504", "Line 2 Bloor-Danforth: Bypass at Broadview station due to a security incident."]] });
  const said = await t.run(230), x = said.map(y => y.x);
  assert.ok(x.some(y => /504s are running on King, not (Spadina|Queen), near .+\. Expect yours to as well$/.test(y)), "before you get there: " + JSON.stringify(said));
  assert.match(x[x.length - 1], /^504 You're on car 4501 → Dundas West Station Running on King, not Queen as TTC's route has it\. So are 2 other 504s$/);
  assert.ok(!x.some(y => /Off its route|no trip|Line 2/.test(y)), JSON.stringify(x));
  assert.equal((await t.felt()).filter(f => f === "warning").length, 0);
  assert.equal(await t.page.$eval("#ride", el => el.classList.contains("bad")), false);
  await t.done();
  // another on King too, but two others where TTC has them, on Queen
  const queen = to(WEST, /Queen St West At Augusta/);
  t = await aboard({ me: mine.at, cars: s => [...cars(s).slice(0, 2), car("4506", "504_1_504Acon", WEST, queen, { v: 1 }), car("4507", "504_1_504Acon", WEST, queen + 300, { v: 1 })] });
  await t.run(215); assert.match(await t.strip(), /Off its route: on King, not Queen\. Other 504s are on it$/); await t.done();
  // back on Queen past Shaw: TTC takes minutes to give it its trip back, which is no news
  const shaw = KING_WEST.findIndex(s => /King St West At Shaw/.test(s.title)), back = [...KING_WEST.slice(shaw - 3, shaw + 1), ...WEST.slice(WEST.findIndex(s => /Queen St West At Shaw/.test(s.title)))];
  const late = car("4501", "", back, 0);
  t = await aboard({ me: late.at, cars: [late, car("4504", "", KING_WEST.slice(shaw - 4), 0, { v: 1 }), car("4503", "504_0_504Acon", EAST, 1500), car("4502", "504_1_504Acon", WEST, 500)] });
  const home = (await t.run(230)).map(y => y.x);
  assert.ok(home.some(y => /Running on King, not Queen/.test(y)) && /You're on car 4501.*✓/.test(home[home.length - 1]) && !home.some(y => /no trip/.test(y)), JSON.stringify(home));
  await t.done();
});

test("on board: a car ahead that has left the route is a warning yours may too; a switch to another route is said", async () => {
  const mine = car("4501", "504_1_504Acon", WEST, 3000), king = KING_WEST.findIndex(s => /King St West At Spadina/.test(s.title));
  const ahead = { ...car("4504", "", KING_WEST.slice(king + 1), 100, { v: 1 }) }; // on King past Spadina, on no trip, creeping west
  const rest = [car("4502", "504_1_504Acon", WEST, 500), car("4503", "504_0_504Acon", EAST, 1500)];
  const t = await aboard({ me: mine.at, cars: s => [{ ...mine, ...(s >= 150 ? { route: "501", dirTag: "501_1_501Acon" } : {}) }, ahead, ...rest] });
  await t.run(110); assert.match(await t.strip(), /^504 You're on car 4501 → Dundas West Station A car ahead is on King, not (Spadina|Queen), near .+\. Yours may go that way too$/);
  await t.run(70); assert.match(await t.strip(), /^501 You're on car 4501 .*Now on route 501, no longer the 504$/);
  assert.ok(vehicles(t.asked).some(a => /command=vehicleLocation&a=ttc&v=4501/.test(a.url)), "it's asked for by its number once it's off the 504's list");
  await t.done();
});

test("on board: once you've got off, it stops saying so; and driving in something that isn't TTC's never says it", async () => {
  const mine = car("4501", "504_0_504Acon", EAST, to(EAST, /King St West At John/)), offAt = 130;
  let t = await aboard({ me: s => mine.at(Math.min(s, offAt)), cars: [mine, car("4502", "504_0_504Acon", EAST, 200)] });
  await t.run(offAt - 5); assert.match(await t.strip(), /You're on car 4501/);
  const said = await t.run(110), end = said.find(x => !/You're on car/.test(x.x)); assert.ok(end && end.s - offAt <= 95, JSON.stringify(said));
  assert.equal(await t.strip(), ""); await t.done();
  // in a car on the next street over, 250 m north of the track, faster than the streetcars
  const drive = car("x", "", EAST, 2000, { v: 12 });
  t = await aboard({ me: s => off(drive.at(s), 0, 250), cars: [mine, car("4502", "504_0_504Acon", EAST, 1900)] });
  const x = await t.run(150); assert.ok(x.every(y => !/You're on (car|bus|replacement)/.test(y.x)), JSON.stringify(x)); assert.equal(await t.strip(), "", "it gives up quietly");
  await t.done();
  // …which then pulls up beside a streetcar standing at its stop
  const park = 60, there = drive.at(park);
  t = await aboard({ me: s => drive.at(Math.min(s, park)), cars: [{ ...mine, at: () => there }, car("4502", "504_0_504Acon", EAST, 200)] });
  const y = await t.run(170); assert.ok(y.every(z => !/You're on (car|bus|replacement)/.test(z.x)), JSON.stringify(y)); await t.done();
});

test("on board: two cars nose to tail are both named; a regular bus is recognized too", async () => {
  const m0 = to(EAST, /King St West At John/), mine = car("4501", "504_0_504Acon", EAST, m0);
  let t = await aboard({ me: s => mine.at(s - 1.5), cars: [mine, car("4502", "504_0_504Acon", EAST, m0 - 28)] }); // you're at the back of the first
  await t.run(140); assert.match(await t.strip(), /You're on car (4501 or 4502|4502 or 4501) → Broadview Station/); await t.done();
  // a bus up Spadina's street grid, on a route with no streetcars
  const north = Array.from({ length: 12 }, (_, i) => off(stops[Object.keys(stops)[0]], 0, 0) && off(along(EAST, m0), -80 * i, 270 * i)).map((s, i) => ({ ...s, title: `Dufferin St At Street ${i}` }));
  const bus = car("3456", "29_1_29A", north, 0, { route: "29" });
  t = await aboard({ me: bus.at, cars: [bus, mine], more: url => /routeConfig&a=ttc&r=29&/.test(url) ? { route: { tag: "29", title: "29-Dufferin", stop: north.map((s, i) => ({ tag: "d" + i, title: s.title, lat: String(s.lat), lon: String(s.lon), stopId: String(i) })),
    direction: { tag: "29_1_29A", name: "North", title: "North - 29a Dufferin towards Wilson Station", branch: "29A", useForUI: "true", stop: north.map((s, i) => ({ tag: "d" + i })) } } } : undefined });
  await t.run(170); assert.match(await t.strip(), /^29A You're on bus 3456 → Wilson Station On its route$/); await t.done();
});
