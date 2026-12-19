#!/usr/bin/env node
// Records live TTC feed responses for each scenario into tests/fixtures/. Run: npm run record
const fs = require("fs");
const { chromium, serve, record, phone, ready, fixtureFile } = require("./harness");
const scenarios = require("./scenarios");

(async () => {
  const site = await serve(), browser = await chromium.launch();
  for (const [name, { lat, lon }] of Object.entries(scenarios)) {
    const store = {}, { ctx, page } = await phone(browser);
    await record(page, store);
    await page.goto(`${site.url}?lat=${lat}&lon=${lon}&fixed`);
    await ready(page);
    await page.waitForTimeout(1500);
    fs.writeFileSync(fixtureFile(name), JSON.stringify(store));
    console.log(`${name}: ${Object.keys(store).length} responses, ${(fs.statSync(fixtureFile(name)).size / 1024).toFixed(0)} KB`);
    await ctx.close();
  }
  await browser.close(); site.close();
})().catch(e => { console.error(e); process.exit(1); });
