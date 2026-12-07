#!/usr/bin/env node
/* Static checks for Sigma Parallel. Run: node scripts/verify.mjs
   Catches the failures that previously shipped: a truncated script, a missing element id,
   a stylesheet class that does not exist, a Worker that cannot be deployed. */
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const w = (p) => join(root, "worker", p);
const read = (p) => readFileSync(w(p), "utf8");
const failures = [];
const fail = (msg) => failures.push(msg);
let checks = 0;
const ok = (cond, msg) => { checks += 1; if (!cond) fail(msg); };

/* 1. Every JavaScript file parses. */
function jsFiles(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (name === "node_modules" || name.startsWith(".")) return [];
    return statSync(p).isDirectory() ? jsFiles(p) : /\.(js|mjs)$/.test(name) ? [p] : [];
  });
}
for (const f of [...jsFiles(join(root, "worker")), ...jsFiles(join(root, "scripts"))]) {
  const r = spawnSync(process.execPath, ["--check", f], { encoding: "utf8" });
  ok(r.status === 0, `syntax error in ${f.replace(root + "/", "")}:\n${(r.stderr || "").split("\n").slice(0, 4).join("\n")}`);
}

/* 2. index.html references only files that exist, and loads app.js last. */
const html = read("index.html");
const local = [...html.matchAll(/(?:src|href)="([^":#?]+\.(?:js|css|svg|png|webmanifest))"/g)].map((m) => m[1]);
local.forEach((f) => ok(existsSync(w(f)), `index.html references missing file ${f}`));
const scripts = [...html.matchAll(/<script[^>]*src="([^"]+)"/g)].map((m) => m[1]);
ok(scripts[scripts.length - 1] === "app.js", "app.js must be the last script in index.html");

/* 3. Every element app.js binds exists in the markup, and every dom.* it uses is bound. */
const app = read("app.js");
const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
const bound = new Map([...app.matchAll(/(\w+):\s*\$\("([^"]+)"\)/g)].map((m) => [m[1], m[2]]));
ok(bound.size > 0, "app.js does not bind any elements (bindDom missing?)");
for (const [key, id] of bound) ok(ids.has(id), `dom.${key} binds #${id}, which is not in index.html`);
for (const key of new Set([...app.matchAll(/\bdom\.(\w+)/g)].map((m) => m[1]))) ok(bound.has(key), `dom.${key} is used but never bound`);

/* 4. Classes that app.js creates are styled. */
const css = read("styles.css");
const cssClasses = new Set([...css.matchAll(/\.([A-Za-z_][\w-]*)/g)].map((m) => m[1]));
const used = new Set();
for (const m of app.matchAll(/className\s*=\s*"([^"]+)"/g)) m[1].split(/\s+/).forEach((c) => used.add(c));
for (const m of app.matchAll(/class="([^"]+)"/g)) m[1].split(/\s+/).forEach((c) => used.add(c));
for (const c of used) if (c) ok(cssClasses.has(c), `class "${c}" is used in app.js but has no rule in styles.css`);

/* 5. The static assets named by the Worker config are real and the bundle hides source. */
const toml = read("wrangler.toml");
const main = /^main\s*=\s*"([^"]+)"/m.exec(toml);
ok(Boolean(main) && existsSync(w(main[1])), "wrangler.toml: main is missing or points at a file that does not exist");
ok(/^\[assets\]/m.test(toml), "wrangler.toml: no [assets] section, so the Worker would not serve the app");
const ignore = read(".assetsignore").split("\n").map((l) => l.trim());
["src", "wrangler.toml", ".dev.vars"].forEach((e) => ok(ignore.includes(e), `.assetsignore must exclude ${e}`));

/* 6. WORKER_BASE cannot be an address that never resolves. */
const base = /const WORKER_BASE\s*=\s*"([^"]*)"/.exec(read("firebase-config.js"));
ok(Boolean(base), "firebase-config.js: WORKER_BASE is not defined");
if (base) ok(!/^https?:\/\/[^./]+\.workers\.dev\/?$/i.test(base[1]), `WORKER_BASE "${base[1]}" is a bare workers.dev host (needs name.account.workers.dev, or leave it empty)`);

/* 7. Worker routes the client calls exist. */
const worker = read("src/index.js");
["/api/chat", "/api/status", "/api/health"].forEach((r) => ok(worker.includes(`"${r}"`), `Worker has no ${r} route`));
const providers = read("providers.js");
["/api/chat", "/api/status"].forEach((r) => ok(providers.includes(r), `providers.js never calls ${r}`));

if (failures.length) {
  console.error(`FAILED ${failures.length} of ${checks} checks`);
  failures.forEach((f) => console.error(" - " + f));
  process.exit(1);
}
console.log(`verify: ${checks} checks passed`);
