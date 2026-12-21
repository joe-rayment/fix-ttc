#!/usr/bin/env node
// Builds the site that GitHub Pages serves (and the iPhone app loads): copies web/ to _site/, stamps the build
// (commit · date) into the page and puts the rail data (rail-lines.js) inside it, so the page is one request.
const fs = require("fs"), path = require("path"), { execSync } = require("child_process");
const root = path.join(__dirname, ".."), src = path.join(root, "web"), out = path.join(root, "_site");
let sha = process.env.GITHUB_SHA || "";
if (!sha) { try { sha = execSync("git rev-parse HEAD", { cwd: root }).toString().trim(); } catch { sha = "dev"; } }
sha = sha.slice(0, 7);
const date = new Date().toLocaleDateString("en-CA", { timeZone: "America/Toronto" });

fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(src, out, { recursive: true });
const file = path.join(out, "index.html"), railFile = path.join(out, "rail-lines.js");
const rail = fs.readFileSync(railFile, "utf8").replace(/^\/\/.*\n/gm, "").trim();
const html = fs.readFileSync(file, "utf8");
const built = html
  .replace(/<meta name="build" content="[^"]*">/, `<meta name="build" content="${sha} · ${date}">`)
  .replace('<script src="rail-lines.js"></script>', () => `<script>${rail}</script>`);
if (!built.includes(`content="${sha} · `) || !built.includes(rail) || rail.includes("</script")) throw new Error("build markers not found in web/index.html");
fs.writeFileSync(file, built);
fs.rmSync(railFile);
// the site briefly lived at /web/; send old bookmarks and Home Screen icons to the root
fs.mkdirSync(path.join(out, "web"));
fs.writeFileSync(path.join(out, "web", "index.html"), `<!doctype html><meta charset="utf-8"><title>Where's my friggin' streetcar</title>
<script>location.replace("../" + location.search + location.hash)</script><a href="../">Where's my friggin' streetcar</a>\n`);
console.log(`_site/ built: ${fs.readdirSync(out).join(", ")} (build ${sha} · ${date})`);
