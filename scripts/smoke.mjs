#!/usr/bin/env node
/* Behavioural smoke test for Sigma Parallel. Run: node scripts/smoke.mjs
   Loads the real firebase-config.js, providers.js, store.js and app.js into a sandbox with a
   fake DOM, an in-memory Firestore and a mocked streaming /api/chat, then drives the app the way
   a user would: boot, sign-in state, broadcast prompt, single-agent follow-up, markdown safety. */
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import assert from "node:assert/strict";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "worker");
const src = (f) => readFileSync(join(root, f), "utf8");
const html = src("index.html");
const hiddenAtStart = new Set([...html.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)].filter((m) => /\shidden(\s|>|=)/.test(m[0])).map((m) => m[1]));
const allIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const test = async (name, fn) => { try { await fn(); results.push([true, name]); } catch (e) { results.push([false, name, e]); } };

/* ---------- fake DOM ---------- */
class FakeEl {
  constructor(id = "") {
    this.id = id; this.hidden = hiddenAtStart.has(id); this.children = []; this.handlers = {}; this.attrs = {};
    this.style = {}; this.dataset = {}; this.value = ""; this.textContent = ""; this.className = ""; this._html = "";
    this.scrollTop = 0; this.scrollHeight = 0; this.disabled = false;
    this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  }
  get innerHTML() { return this._html; }
  set innerHTML(v) { this._html = v; if (v === "") this.children = []; }
  get lastElementChild() { return this.children[this.children.length - 1] || null; }
  appendChild(c) { this.children.push(c); return c; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(t, fn) { (this.handlers[t] ||= []).push(fn); }
  async fire(t, ev = {}) { for (const fn of this.handlers[t] || []) await fn({ preventDefault() {}, key: "", ...ev }); }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  focus() {} blur() {} replaceWith() {} requestSubmit() {} remove() {}
}

function makeSandbox({ withFirebase = true, fetchImpl } = {}) {
  const els = new Map();
  const getEl = (id) => { if (!allIds.has(id)) return null; if (!els.has(id)) els.set(id, new FakeEl(id)); return els.get(id); };
  const store = new Map();
  const listeners = [];
  const fetchCalls = [];
  let autoId = 0;

  /* in-memory Firestore: collections of docs, onSnapshot listeners, dotted-path updates */
  const docs = new Map(); // "users/u1/threads/t1" -> data
  const ts = () => Date.now();
  const setPath = (obj, path, val) => { const k = path.split("."); let o = obj; k.slice(0, -1).forEach((p) => { o = (o[p] ||= {}); }); o[k[k.length - 1]] = val; };
  const getPath = (obj, path) => path.split(".").reduce((o, p) => (o == null ? o : o[p]), obj);
  const applyVal = (cur, v) => (v && v.__inc !== undefined ? (cur || 0) + v.__inc : v);
  const notify = () => listeners.forEach((l) => l.run());
  const query = (path, order = null, lim = Infinity) => ({
    orderBy: (f, d = "asc") => query(path, [f, d], lim),
    limit: (n) => query(path, order, n),
    onSnapshot(cb) {
      const run = () => {
        let rows = [...docs.entries()].filter(([p]) => p.startsWith(path + "/") && !p.slice(path.length + 1).includes("/"));
        if (order) rows.sort((a, b) => ((a[1][order[0]] ?? 0) - (b[1][order[0]] ?? 0)) * (order[1] === "desc" ? -1 : 1));
        cb({ docs: rows.slice(0, lim).map(([p, d]) => ({ id: p.split("/").pop(), data: () => JSON.parse(JSON.stringify(d)), ref: docRef(p) })) });
      };
      const l = { run }; listeners.push(l); setTimeout(run, 0);
      return () => listeners.splice(listeners.indexOf(l), 1);
    },
    async get() { let out; query(path, order, lim).onSnapshot((s) => { out = s; })(); await sleep(1); return out; }
  });
  const docRef = (p) => ({
    id: p.split("/").pop(),
    collection: (n) => collRef(p + "/" + n),
    async set(data, opts) { const cur = opts && opts.merge ? docs.get(p) || {} : {}; Object.keys(data).forEach((k) => { cur[k] = applyVal(cur[k], data[k]); }); docs.set(p, cur); notify(); },
    async update(patch) { const cur = docs.get(p); if (!cur) throw new Error("update on missing doc " + p); Object.keys(patch).forEach((k) => setPath(cur, k, applyVal(getPath(cur, k), patch[k]))); notify(); }
  });
  const collRef = (p) => ({ ...query(p), doc: (id) => docRef(p + "/" + (id || "auto" + ++autoId)) });
  const firestore = () => ({ collection: (n) => collRef(n), batch: () => ({ delete() {}, async commit() {} }) });
  firestore.FieldValue = { serverTimestamp: ts, increment: (n) => ({ __inc: n }) };

  const user = { uid: "u1", email: "tester@example.com", getIdToken: async () => "test-token" };
  const authState = { currentUser: null, cb: null };
  const auth = () => ({
    get currentUser() { return authState.currentUser; },
    setPersistence: async () => {},
    onAuthStateChanged(cb) { authState.cb = cb; setTimeout(() => cb(authState.currentUser), 0); return () => {}; },
    signInWithEmailAndPassword: async () => { authState.currentUser = user; authState.cb && authState.cb(user); return { user }; },
    signOut: async () => { authState.currentUser = null; authState.cb && authState.cb(null); }
  });
  auth.Auth = { Persistence: { LOCAL: "local" } };

  const sse = (parts) => new Response(new ReadableStream({
    start(c) { const e = new TextEncoder(); parts.forEach((p) => c.enqueue(e.encode(p))); c.close(); }
  }), { status: 200, headers: { "content-type": "text/event-stream" } });

  const defaultFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    return sse([
      `event: meta\ndata: ${JSON.stringify({ agent: body.agent, keyIndex: 0 })}\n\n`,
      `event: delta\ndata: ${JSON.stringify({ text: "Answer from " + body.agent })}\n\n`,
      `event: done\ndata: ${JSON.stringify({ agent: body.agent })}\n\n`
    ]);
  };

  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, Promise, JSON, Date, Math, Map, Set, Response, ReadableStream,
    TextEncoder, TextDecoder, AbortController, Error,
    fetch: async (url, init) => { fetchCalls.push({ url, body: init && init.body ? JSON.parse(init.body) : null }); return (fetchImpl || defaultFetch)(url, init); },
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    document: {
      readyState: "complete",
      getElementById: getEl,
      createElement: () => new FakeEl(),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      head: new FakeEl(),
      documentElement: new FakeEl()
    },
    innerHeight: 900, innerWidth: 1400, addEventListener() {}
  };
  if (withFirebase) sandbox.firebase = { apps: [], initializeApp() { this.apps.push({}); }, firestore, auth };
  sandbox.window = sandbox;
  return { sandbox, getEl, fetchCalls, docs };
}

function loadApp(opts) {
  const env = makeSandbox(opts);
  let hook = null;
  env.sandbox.__sigmaTestHook = (h) => { hook = h; };
  vm.createContext(env.sandbox);
  /* The committed config holds placeholders on purpose (the app then refuses to sign in with a
     readable message). Tests that need a signed-in user swap in realistic dummy values. */
  const realistic = (code) => code
    .replace("AIzaSyDc4WgSAMPLEKEYREPLACEME0000000000", "AIzaSyTestKeyForSmokeTestsOnly1234567890")
    .replace('messagingSenderId: "000000000000"', 'messagingSenderId: "123456789012"')
    .replace("1:000000000000:web:0000000000000000000000", "1:123456789012:web:abcdef0123456789abcdef");
  for (const f of ["firebase-config.js", "providers.js", "store.js", "app.js"]) {
    const code = f === "firebase-config.js" && !(opts && opts.placeholders) ? realistic(src(f)) : src(f);
    vm.runInContext(code, env.sandbox, { filename: f });
  }
  return { ...env, hook };
}

/* ---------- tests ---------- */
await test("every script loads without a syntax or reference error", async () => {
  const { hook } = loadApp();
  assert.ok(hook, "app.js did not run to the end of its IIFE");
});

await test("WORKER_BASE is same-origin so requests go to /api/*", async () => {
  const { sandbox } = loadApp();
  assert.equal(vm.runInContext("WORKER_BASE", sandbox), "");
});

await test("boot with no Firebase SDK shows the sign-in gate, not a frozen boot screen", async () => {
  const { getEl } = loadApp({ withFirebase: false });
  await sleep(30);
  assert.equal(getEl("boot").hidden, true);
  assert.equal(getEl("auth-gate").hidden, false);
});

await test("placeholder Firebase config is refused with a readable message instead of a crash", async () => {
  const { getEl } = loadApp({ placeholders: true });
  await sleep(30);
  getEl("gate-email").value = "tester@example.com";
  getEl("gate-pass").value = "correct horse battery";
  await getEl("gate-form").fire("submit");
  await sleep(30);
  assert.match(getEl("gate-form-error").textContent, /not configured/i);
  assert.equal(getEl("app").hidden, true);
});

await test("boot with Firebase and no session shows the gate", async () => {
  const { getEl } = loadApp();
  await sleep(30);
  assert.equal(getEl("boot").hidden, true);
  assert.equal(getEl("auth-gate").hidden, false);
  assert.equal(getEl("app").hidden, true);
});

await test("markdown output cannot inject markup", async () => {
  const { hook } = loadApp();
  const bad = hook.renderMarkdown('<img src=x onerror=alert(1)> **bold** `<b>` [x](javascript:alert(1)) [ok](https://example.com?a=1&b=2)');
  assert.ok(!/<img/i.test(bad), bad);
  assert.ok(!/href="javascript/i.test(bad), bad);
  assert.match(bad, /<strong>bold<\/strong>/);
  assert.match(bad, /<code>&lt;b&gt;<\/code>/);
  assert.match(bad, /href="https:\/\/example\.com\?a=1&amp;b=2"/);
  assert.match(bad, /rel="noopener noreferrer"/);
});

await test("markdown renders fences, lists, headings, and an unfinished fence mid-stream", async () => {
  const { hook } = loadApp();
  assert.match(hook.renderMarkdown("```js\nlet a = 1 < 2;\n```"), /<pre><code>let a = 1 &lt; 2;<\/code><\/pre>/);
  assert.match(hook.renderMarkdown("- a\n- b"), /<ul><li>a<\/li><li>b<\/li><\/ul>/);
  assert.match(hook.renderMarkdown("1. a\n2) b"), /<ol><li>a<\/li><li>b<\/li><\/ol>/);
  assert.match(hook.renderMarkdown("## Title"), /<h4>Title<\/h4>/);
  assert.match(hook.renderMarkdown("```\nstill typing"), /<pre><code>still typing<\/code><\/pre>/);
  assert.equal(hook.renderMarkdown(""), "");
});

await test("withPrompt appends the new prompt, merges repeated roles, and starts on a user turn", async () => {
  const { hook } = loadApp();
  const m = hook.withPrompt([{ role: "user", content: "a" }, { role: "user", content: "b" }, { role: "assistant", content: "c" }], "d");
  assert.deepEqual(JSON.parse(JSON.stringify(m)), [{ role: "user", content: "a\n\nb" }, { role: "assistant", content: "c" }, { role: "user", content: "d" }]);
  const clipped = hook.withPrompt([{ role: "assistant", content: "x".repeat(30000) }, { role: "user", content: "y".repeat(30000) }], "z");
  assert.equal(clipped[0].role, "user");
  assert.ok(clipped.every((x) => x.content.length <= 11900));
});

await test("end to end: broadcast, then a single-agent follow-up that includes the new prompt", async () => {
  const { sandbox, getEl, hook, fetchCalls } = loadApp();
  await sleep(30);
  await getEl("gate-form").fire("submit"); // empty form is rejected client side, no network call
  assert.equal(fetchCalls.length, 0);
  getEl("gate-email").value = "tester@example.com";
  getEl("gate-pass").value = "correct horse battery";
  await getEl("gate-form").fire("submit");
  await sleep(60);
  assert.equal(getEl("app").hidden, false, "signing in should open the app");
  assert.equal(getEl("empty-state").hidden, false, "no threads yet, so the empty state shows");

  getEl("composer-input").value = "First question";
  await getEl("composer").fire("submit");
  await sleep(1300);
  assert.equal(fetchCalls.length, 5, "one call per agent");
  assert.ok(fetchCalls.every((c) => c.url === "/api/chat"), "calls must be same-origin /api/chat: " + fetchCalls.map((c) => c.url));
  assert.deepEqual(fetchCalls.map((c) => c.body.agent).sort(), ["claude", "gemini", "grok", "openai", "perplexity"]);
  assert.ok(fetchCalls.every((c) => c.body.messages.length === 1 && c.body.messages[0].content === "First question"));
  assert.equal(hook.state.turns.length, 1);
  assert.equal(hook.state.turns[0].replies.claude.text, "Answer from claude");
  assert.equal(hook.state.turns[0].replies.claude.status, "done");

  fetchCalls.length = 0;
  hook.state.target = "claude";
  getEl("composer-input").value = "Second question";
  await getEl("composer").fire("submit");
  await sleep(1300);
  assert.equal(fetchCalls.length, 1, "a follow-up goes to one agent");
  assert.deepEqual(fetchCalls[0].body.messages, [
    { role: "user", content: "First question" },
    { role: "assistant", content: "Answer from claude" },
    { role: "user", content: "Second question" }
  ]);
  assert.equal(hook.state.turns.length, 2);
  void sandbox;
});

await test("a failing provider surfaces a readable error with a retry, and the other agents still answer", async () => {
  const failing = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.agent === "grok") return new Response(JSON.stringify({ message: "All keys cooling" }), { status: 429, headers: { "content-type": "application/json" } });
    return new Response(`event: delta\ndata: ${JSON.stringify({ text: "ok " + body.agent })}\n\nevent: done\ndata: {}\n\n`, { status: 200 });
  };
  const { getEl, hook } = loadApp({ fetchImpl: failing });
  await sleep(30);
  getEl("gate-email").value = "tester@example.com";
  getEl("gate-pass").value = "correct horse battery";
  await getEl("gate-form").fire("submit");
  await sleep(60);
  getEl("composer-input").value = "Hello";
  await getEl("composer").fire("submit");
  await sleep(1300);
  const r = hook.state.turns[0].replies;
  assert.equal(r.grok.status, "error");
  assert.equal(r.grok.error, "All keys cooling");
  assert.equal(r.grok.errorCode, 429);
  assert.equal(r.claude.status, "done");
});

const failed = results.filter((r) => !r[0]);
results.forEach(([pass, name, err]) => console.log(`${pass ? "PASS" : "FAIL"}  ${name}${pass ? "" : "\n      " + String(err && err.stack || err).split("\n").slice(0, 6).join("\n      ")}`));
console.log(`\nsmoke: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
