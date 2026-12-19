#!/usr/bin/env node
// Builds the site that GitHub Pages serves (and the iPhone app loads): copies web/ to _site/ and stamps
// the build (commit · date) into the page, with a cache-busting version on rail-lines.js.
const fs = require("fs"), path = require("path"), { execSync } = require("child_process");
const root = path.join(__dirname, ".."), src = path.join(root, "web"), out = path.join(root, "_site");
let sha = process.env.GITHUB_SHA || "";
if (!sha) { try { sha = execSync("git rev-parse HEAD", { cwd: root }).toString().trim(); } catch { sha = "dev"; } }
sha = sha.slice(0, 7);
const date = new Date().toLocaleDateString("en-CA", { timeZone: "America/Toronto" });

fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(src, out, { recursive: true });
const file = path.join(out, "index.html");
const html = fs.readFileSync(file, "utf8");
const stamped = html
  .replace(/<meta name="build" content="[^"]*">/, `<meta name="build" content="${sha} · ${date}">`)
  .replace(/src="rail-lines\.js"/, `src="rail-lines.js?v=${sha}"`);
if (!stamped.includes(`content="${sha} · `) || !stamped.includes(`rail-lines.js?v=${sha}`)) throw new Error("build stamp markers not found in web/index.html");
fs.writeFileSync(file, stamped);
// the site briefly lived at /web/; send old bookmarks and Home Screen icons to the root
fs.mkdirSync(path.join(out, "web"));
fs.writeFileSync(path.join(out, "web", "index.html"), `<!doctype html><meta charset="utf-8"><title>Rail Sonar</title>
<script>location.replace("../" + location.search + location.hash)</script><a href="../">Rail Sonar</a>\n`);
console.log(`_site/ built: ${fs.readdirSync(out).join(", ")} (build ${sha} · ${date})`);
