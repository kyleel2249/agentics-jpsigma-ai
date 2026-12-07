/**
 * Sigma Parallel Worker: holds the provider keys, serves the API (and the web app as assets).
 *
 *   OPTIONS *            preflight
 *   GET  /api/health     liveness, no auth
 *   GET  /api/status     models and key pool health per provider (auth)
 *   POST /api/chat       one agent call, streamed as normalised SSE (auth)
 *
 * Auth is a Firebase ID token, or the ACCESS_CODE secret (16+ characters) for no-account mode.
 * Provider keys are comma separated Worker secrets and never leave the Worker.
 */
import { PROVIDERS } from "./providers.js";
import { PROMPT_VERSION, systemPrompt } from "./prompts.js";

const ORDER = Object.keys(PROVIDERS);
const APK_ORIGIN = "https://appassets.androidplatform.net";
const MAX_MESSAGE = 12000;
const MAX_TOTAL = 80000;
const MAX_MESSAGES = 60;

const list = (value) => String(value || "").split(",").map((s) => s.trim()).filter(Boolean);
const modelsFor = (env, id) => {
  const custom = list(env[PROVIDERS[id].modelsEnv]);
  return custom.length ? custom : PROVIDERS[id].models;
};

/* ---------- key pool (per Worker isolate) ---------- */
const pools = new Map();

function poolFor(env, id) {
  const raw = env[PROVIDERS[id].env] || "";
  let pool = pools.get(id);
  if (!pool || pool.raw !== raw) {
    pool = { raw, entries: list(raw).map((key, index) => ({ index, key, cooldownUntil: 0, failures: 0, lastUsedAt: 0 })) };
    pools.set(id, pool);
  }
  return pool;
}

function pickKey(pool, tried) {
  const now = Date.now();
  return pool.entries
    .filter((e) => e.cooldownUntil <= now && !tried.has(e.index))
    .sort((a, b) => a.failures - b.failures || a.lastUsedAt - b.lastUsedAt)[0] || null;
}

function coolDown(entry, status) {
  entry.failures += 1;
  const base = status === 429 ? 30000 : status === 401 || status === 403 ? 60000 : 15000;
  entry.cooldownUntil = Date.now() + base * Math.min(entry.failures, 4);
}

/* Only these mean "try another key". A 400 or 404 is the request's fault, not the key's. */
const keyFault = (status) => [401, 402, 403, 408, 429].includes(status) || status >= 500;

/* ---------- rate limiting (per isolate; add a Cloudflare rate limit rule for a global cap) ---------- */
const hits = new Map();

function allow(bucket, limit) {
  const now = Date.now();
  const recent = (hits.get(bucket) || []).filter((t) => now - t < 60000);
  if (recent.length >= limit) { hits.set(bucket, recent); return false; }
  recent.push(now);
  hits.set(bucket, recent);
  if (hits.size > 5000) hits.clear();
  return true;
}

/* ---------- auth ---------- */
const sessions = new Map();

async function digest(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

async function sameSecret(a, b) {
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function authenticate(request, env) {
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return { status: 401, message: "Missing auth token." };
  const code = String(env.ACCESS_CODE || "");
  if (code.length >= 16 && (await sameSecret(token, code))) return { uid: "access-code" };

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const rejected = () => allow("fail:" + ip, 20)
    ? { status: 401, message: "Sign-in or access code was not accepted." }
    : { status: 429, message: "Too many failed attempts. Wait a minute." };

  if (token.split(".").length !== 3) return rejected();
  if (!env.FIREBASE_PROJECT_ID || !env.FIREBASE_WEB_API_KEY) {
    return { status: 500, message: "Worker is missing FIREBASE_PROJECT_ID or FIREBASE_WEB_API_KEY." };
  }
  const cacheKey = (await digest(token)).join(".");
  const cached = sessions.get(cacheKey);
  if (cached && cached.until > Date.now()) return { uid: cached.uid };
  try {
    // accounts:lookup only accepts tokens issued for the project that owns this API key.
    const res = await fetch(
      "https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + encodeURIComponent(env.FIREBASE_WEB_API_KEY),
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idToken: token }) }
    );
    const user = res.ok ? ((await res.json()).users || [])[0] : null;
    if (!user || user.disabled) return rejected();
    if (sessions.size > 2000) sessions.clear();
    sessions.set(cacheKey, { uid: user.localId, until: Date.now() + 120000 });
    return { uid: user.localId };
  } catch (err) {
    return { status: 502, message: "Could not verify the session." };
  }
}

/* ---------- responses ---------- */
function corsHeaders(env, request) {
  const origin = request.headers.get("Origin") || "";
  const allowed = [new URL(request.url).origin, APK_ORIGIN, ...list(env.ALLOWED_ORIGINS)];
  if (env.FIREBASE_PROJECT_ID) {
    allowed.push(`https://${env.FIREBASE_PROJECT_ID}.web.app`, `https://${env.FIREBASE_PROJECT_ID}.firebaseapp.com`);
  }
  const headers = {
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    "X-Content-Type-Options": "nosniff",
    Vary: "Origin"
  };
  if (allowed.includes(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

const reply = (data, status, headers) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...headers, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });

const frame = (event, data) => new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

/* Turns the upstream SSE stream into meta / delta / done / error frames. */
function relay(upstream, provider, info) {
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  const usage = {};
  const sources = new Map();
  let buffer = "";
  let sawText = false;
  let failure = null;

  function handle(block, controller) {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
    if (!data || data === "[DONE]") return;
    let event;
    try { event = JSON.parse(data); } catch (err) { return; }
    const out = provider.parse(event) || {};
    if (out.error) failure = String(out.error).slice(0, 240);
    if (out.text) { sawText = true; controller.enqueue(frame("delta", { text: out.text })); }
    Object.entries(out.usage || {}).forEach(([k, v]) => { if (typeof v === "number") usage[k] = v; });
    (out.sources || []).forEach((s) => { if (sources.size < 20) sources.set(s.url, s); });
  }

  return new ReadableStream({
    start(controller) { controller.enqueue(frame("meta", info)); },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        buffer += done ? "\n\n" : decoder.decode(value, { stream: true });
        const blocks = buffer.split(/\r?\n\r?\n/);
        buffer = blocks.pop();
        blocks.forEach((b) => handle(b, controller));
        if (!done && !failure) return;
        if (failure || !sawText) {
          controller.enqueue(frame("error", { status: 502, message: failure || "The provider returned no text." }));
        } else {
          controller.enqueue(frame("done", { ...info, usage, sources: [...sources.values()] }));
        }
        reader.cancel().catch(() => {});
        controller.close();
      } catch (err) {
        controller.enqueue(frame("error", { status: 599, message: "The provider stream broke mid-reply." }));
        controller.close();
      }
    },
    cancel() { return reader.cancel(); }
  });
}

/* ---------- /api/chat ---------- */
function validate(body, env) {
  if (!body || !Object.hasOwn(PROVIDERS, body.agent)) return [400, "Unknown agent."];
  if (body.model && !modelsFor(env, body.agent).includes(body.model)) return [400, "That model is not enabled for this agent."];
  const messages = body.messages;
  if (!Array.isArray(messages) || !messages.length || messages.length > MAX_MESSAGES) return [400, "Messages array is required (60 at most)."];
  let total = 0;
  for (const m of messages) {
    if (!m || typeof m.content !== "string" || !["user", "assistant", "system"].includes(m.role)) {
      return [400, "Each message needs a role and string content."];
    }
    if (m.content.length > MAX_MESSAGE) return [413, "A message is longer than the 12000 character limit."];
    total += m.content.length;
  }
  if (total > MAX_TOTAL) return [413, "The conversation is too long to send."];
  if (!messages.some((m) => m.role === "user")) return [400, "A user message is required."];
  return null;
}

async function chat(request, env, cors) {
  if (Number(request.headers.get("content-length") || 0) > 400000) return reply({ message: "Request is too large." }, 413, cors);
  let body;
  try { body = await request.json(); } catch (err) { return reply({ message: "Request body must be JSON." }, 400, cors); }
  const problem = validate(body, env);
  if (problem) return reply({ message: problem[1] }, problem[0], cors);

  const id = body.agent;
  const provider = PROVIDERS[id];
  const pool = poolFor(env, id);
  if (!pool.entries.length) {
    return reply({ status: "unconfigured", message: `No keys are configured for ${provider.label}. Add ${provider.env} to the Worker secrets.` }, 503, cors);
  }

  const model = body.model || modelsFor(env, id)[0];
  const extra = body.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
  const system = systemPrompt(body.role, body.length, extra);
  const messages = body.messages.filter((m) => m.role !== "system").map((m) => ({ role: m.role, content: m.content }));
  const maxTokens = Math.min(Number(env.MAX_OUTPUT_TOKENS) || 8192, 32000);

  const tried = new Set();
  let last = { status: 429, message: `All ${provider.label} keys are cooling down. Try again shortly.` };
  let entry;
  while ((entry = pickKey(pool, tried))) {
    tried.add(entry.index);
    entry.lastUsedAt = Date.now();
    const req = provider.request(model, system, messages, entry.key, maxTokens);
    let upstream;
    try {
      upstream = await fetch(req.url, { method: "POST", headers: req.headers, body: JSON.stringify(req.body), signal: request.signal });
    } catch (err) {
      coolDown(entry, 599);
      last = { status: 502, message: "Upstream unreachable." };
      continue;
    }
    if (upstream.ok && upstream.body) {
      entry.failures = 0;
      const info = { agent: id, model, keyIndex: entry.index, promptVersion: PROMPT_VERSION };
      return new Response(relay(upstream, provider, info), {
        status: 200,
        headers: { ...cors, "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform" }
      });
    }
    let detail = "";
    try {
      const parsed = JSON.parse(await upstream.text());
      detail = String((parsed.error && (parsed.error.message || parsed.error)) || parsed.message || "").slice(0, 240);
    } catch (err) { /* not JSON */ }
    // Never echo a key back, even if a provider quotes it in an error.
    detail = detail.split(entry.key).join("[key]");
    last = { status: upstream.status, message: detail || `Provider returned HTTP ${upstream.status}.` };
    console.warn(JSON.stringify({ event: "provider_error", provider: id, model, status: upstream.status, keyIndex: entry.index }));
    if (!keyFault(upstream.status)) break;
    coolDown(entry, upstream.status);
  }
  // A provider's 401 must not look like the user's own session expiring.
  const status = last.status === 401 || last.status === 403 ? 502 : last.status;
  return reply({ status: "failed", message: last.message, attemptedKeys: tried.size }, status, cors);
}

function status(env, cors) {
  const now = Date.now();
  const providers = ORDER.map((id) => {
    const pool = poolFor(env, id);
    const models = modelsFor(env, id);
    const keys = pool.entries.length;
    const healthy = pool.entries.filter((e) => e.cooldownUntil <= now).length;
    return {
      id, label: PROVIDERS[id].label, model: models[0], models, keys, healthy, cooling: keys - healthy,
      state: keys === 0 ? "unconfigured" : healthy === 0 ? "cooling" : "ready"
    };
  });
  return reply({ checkedAt: now, promptVersion: PROMPT_VERSION, providers }, 200, cors);
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const cors = corsHeaders(env, request);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    if (pathname === "/api/health") {
      return reply({ ok: true, providers: ORDER.map((id) => ({ id, keys: poolFor(env, id).entries.length })) }, 200, cors);
    }
    const isChat = request.method === "POST" && pathname === "/api/chat";
    const isStatus = request.method === "GET" && pathname === "/api/status";
    if (!isChat && !isStatus) return reply({ message: "Not found." }, 404, cors);

    const auth = await authenticate(request, env);
    if (!auth.uid) return reply({ message: auth.message }, auth.status, cors);
    if (!allow("user:" + auth.uid, Number(env.RATE_LIMIT_PER_MIN) || 90)) {
      return reply({ message: "Rate limit reached. Wait a minute and try again." }, 429, cors);
    }
    return isChat ? chat(request, env, cors) : status(env, cors);
  }
};
