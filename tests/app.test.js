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
  t.missing = await replay(t.page, name);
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
  for (const f of ["rail-lines.js", "manifest.webmanifest", "icon-180.png", "icon-512.png"]) assert.ok(fs.existsSync(path.join(SITE, f)), f);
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
      return { approaching: v.approaching, away: g.classList.contains("away"), fill: main.getAttribute("fill"),
        halo: !!g.querySelector(".halo"), label: g.getAttribute("aria-label") };
    }));
    for (const b of r) {
      if (b.approaching === false) {
        assert.ok(b.away && b.fill === "#06110d" && !b.halo, `away vehicle not hollow: ${JSON.stringify(b)}`);
        assert.match(b.label, /moving away/);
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
          pingHit: !!hit && !!hit.closest("#ping"), dotY: sr ? sr.top + sr.height / 2 : null };
      });
      const where = `${device} ${name} dot ${i}`;
      assert.ok(r.open, `${where}: card didn't open`);
      assert.ok(r.pingBottom <= r.cardTop - 4, `${where}: card (top ${r.cardTop}) covers PING (bottom ${r.pingBottom})`);
      assert.ok(r.pingTop >= 0 && r.pingHit, `${where}: PING not tappable`);
      assert.ok(r.dotY != null && r.dotY < r.cardTop, `${where}: selected dot hidden under the card`);
    }
    // closing the card puts the radar back in the middle
    await tapEl(t.page, "#sheet [data-close]");
    await t.page.waitForTimeout(150);
    const mid = await t.page.evaluate(() => { const b = document.querySelector("#ping").getBoundingClientRect(); return Math.abs(b.top + b.height / 2 - innerHeight / 2); });
    assert.ok(mid < 1, `${device} ${name}: PING not re-centred`);
    await done(t);
  }
});

test("launch coordinates are removed from the address after use", async () => {
  const t = await open("king-spadina", {}, at("king-spadina", ""));
  assert.equal(new URL(t.page.url()).search, "");
  await done(t);
});

test("tapping a dot opens its card: car number and where to walk", async () => {
  const t = await open("king-spadina");
  const i = await t.page.evaluate(() => last.top.findIndex(v => v.kind === "sc" && v.approaching && v.stop));
  assert.ok(i >= 0, "fixture has an approaching streetcar");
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
