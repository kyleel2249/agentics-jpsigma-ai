/**
 * Cloudflare Worker proxy for Sigma Parallel.
 *
 * Routes
 *   OPTIONS *                     preflight
 *   GET  /api/health              liveness, no auth
 *   GET  /api/status              per-provider key pool health (auth)
 *   POST /api/chat                fan one agent call out, stream normalised SSE (auth)
 *
 * Provider keys live only in Worker secrets (CLAUDE_KEYS, GROK_KEYS, OPENAI_KEYS,
 * GEMINI_KEYS, PERPLEXITY_KEYS), each a comma separated list. The client only
 * ever receives reply text and coarse health, never a key.
 */

const PROVIDER_ORDER = ["claude", "grok", "openai", "gemini", "perplexity"];

const PROVIDER_DEFS = {
  claude: {
    label: "Claude",
    env: "CLAUDE_KEYS",
    model: "claude-sonnet-4-20250514",
    url: "https://api.anthropic.com/v1/messages",
    buildHeaders: (key) => ({
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
      "accept": "text/event-stream"
    }),
    buildBody: (model, messages) => ({
      model,
      max_tokens: 2048,
      stream: true,
      system: systemOf(messages),
      messages: stripSystem(messages).map((m) => ({ role: m.role, content: m.content }))
    }),
    parseEvent: parseClaudeEvent
  },
  grok: {
    label: "Grok",
    env: "GROK_KEYS",
    model: "grok-3",
    url: "https://api.x.ai/v1/chat/completions",
    buildHeaders: (key) => ({
      "authorization": "Bearer " + key,
      "content-type": "application/json",
      "accept": "text/event-stream"
    }),
    buildBody: (model, messages) => openAiBody(model, messages),
    parseEvent: parseOpenAiEvent
  },
  openai: {
    label: "ChatGPT",
    env: "OPENAI_KEYS",
    model: "gpt-4.1",
    url: "https://api.openai.com/v1/chat/completions",
    buildHeaders: (key) => ({
      "authorization": "Bearer " + key,
      "content-type": "application/json",
      "accept": "text/event-stream"
    }),
    buildBody: (model, messages) => openAiBody(model, messages),
    parseEvent: parseOpenAiEvent
  },
  gemini: {
    label: "Gemini",
    env: "GEMINI_KEYS",
    model: "gemini-2.5-flash",
    url: (model, key) =>
      "https://generativelanguage.googleapis.com/v1beta/models/" +
      encodeURIComponent(model) +
      ":streamGenerateContent?alt=sse&key=" +
      encodeURIComponent(key),
    buildHeaders: () => ({
      "content-type": "application/json",
      "accept": "text/event-stream"
    }),
    buildBody: (model, messages) => ({
      systemInstruction: systemOf(messages)
        ? { parts: [{ text: systemOf(messages) }] }
        : undefined,
      contents: stripSystem(messages).map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }]
      }))
    }),
    parseEvent: parseGeminiEvent
  },
  perplexity: {
    label: "Perplexity",
    env: "PERPLEXITY_KEYS",
    model: "sonar-pro",
    url: "https://api.perplexity.ai/chat/completions",
    buildHeaders: (key) => ({
      "authorization": "Bearer " + key,
      "content-type": "application/json",
      "accept": "text/event-stream"
    }),
    buildBody: (model, messages) => openAiBody(model, messages),
    parseEvent: parseOpenAiEvent
  }
};

const SYSTEM_PROMPT =
  "You are one of five assistants answering the same prompt in parallel. " +
  "Answer directly and in your own voice. Keep the reply under 220 words unless the prompt demands code.";

function systemOf(messages) {
  const found = messages.find((m) => m.role === "system");
  return found ? found.content : SYSTEM_PROMPT;
}

function stripSystem(messages) {
  const rest = messages.filter((m) => m.role !== "system");
  return rest.length ? rest : [{ role: "user", content: "" }];
}

function openAiBody(model, messages) {
  const all = messages.some((m) => m.role === "system")
    ? messages
    : [{ role: "system", content: SYSTEM_PROMPT }].concat(messages);
  return { model, messages: all, stream: true, max_tokens: 2048 };
}

/* ---------- provider stream parsers: return { text, done } ---------- */
function parseClaudeEvent(payload) {
  const type = payload.type;
  if (type === "content_block_delta" && payload.delta && payload.delta.text) {
    return { text: payload.delta.text, done: false };
  }
  if (type === "message_stop") return { text: "", done: true };
  return null;
}

function parseOpenAiEvent(payload) {
  const choice = payload.choices && payload.choices[0];
  if (!choice) return null;
  const text = (choice.delta && choice.delta.content) || "";
  return { text, done: choice.finish_reason === "stop" };
}

function parseGeminiEvent(payload) {
  const candidate = payload.candidates && payload.candidates[0];
  if (!candidate) return null;
  const parts = (candidate.content && candidate.content.parts) || [];
  const text = parts.map((p) => p.text || "").join("");
  return { text, done: Boolean(candidate.finishReason) };
}

/* ---------- key pool ---------- */
const pools = new Map();

function nowMs() {
  return Date.now();
}

function loadPool(env, providerId) {
  const def = PROVIDER_DEFS[providerId];
  const raw = env[def.env] || "";
  const keys = raw.split(",").map((k) => k.trim()).filter(Boolean);
  const existing = pools.get(providerId);
  if (existing && existing.raw === raw) return existing;
  const pool = {
    raw,
    entries: keys.map((key, index) => ({
      index,
      key,
      cooldownUntil: 0,
      failures: 0,
      successes: 0,
      lastUsedAt: 0,
      lastError: null
    })),
    cursor: existing ? existing.cursor : 0
  };
  pools.set(providerId, pool);
  return pool;
}

function pickEntry(pool) {
  const t = nowMs();
  const usable = pool.entries.filter((e) => e.cooldownUntil <= t);
  if (!usable.length) return null;
  usable.sort((a, b) => {
    if (a.failures !== b.failures) return a.failures - b.failures;
    return a.lastUsedAt - b.lastUsedAt;
  });
  return usable[0];
}

function markFailure(entry, status, message) {
  entry.failures += 1;
  entry.lastError = message || ("HTTP " + status);
  const backoff = status === 429 ? 30000 : status >= 500 ? 15000 : 5000;
  entry.cooldownUntil = nowMs() + backoff * Math.min(entry.failures, 4);
}

function markSuccess(entry) {
  entry.successes += 1;
  entry.failures = 0;
  entry.cooldownUntil = 0;
  entry.lastUsedAt = nowMs();
  entry.lastError = null;
}

/* ---------- auth ---------- */
async function verifyRequest(request, env) {
  const header = request.headers.get("Authorization") || "";
  const token = header.replace(/^Bearer\s+/i, "").trim();
  if (!token) return { ok: false, status: 401, message: "Missing auth token." };
  if (!env.FIREBASE_PROJECT_ID) return { ok: false, status: 500, message: "Worker is missing FIREBASE_PROJECT_ID." };
  try {
    const res = await fetch(
      "https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" +
        encodeURIComponent(env.FIREBASE_WEB_API_KEY || ""),
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ idToken: token })
      }
    );
    if (!res.ok) return { ok: false, status: 401, message: "Session expired. Sign in again." };
    const data = await res.json();
    const user = data && data.users && data.users[0];
    if (!user) return { ok: false, status: 401, message: "Session expired. Sign in again." };
    return { ok: true, uid: user.localId, email: user.email || null };
  } catch (err) {
    return { ok: false, status: 502, message: "Could not verify the session." };
  }
}

/* ---------- CORS ---------- */
function corsHeaders(env, request) {
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  const allow = allowed.length === 0 || allowed.indexOf(origin) !== -1 ? origin : allowed[0];
  return {
    "Access-Control-Allow-Origin": allow || "*",
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function json(data, status, extra) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: Object.assign({ "content-type": "application/json; charset=utf-8" }, extra || {})
  });
}

/* ---------- streaming helpers ---------- */
function sseFrame(event, data) {
  return "event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n";
}

async function readProviderStream(body, parseEvent, emit) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let sawDone = false;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let split;
    while ((split = buffer.indexOf("\n\n")) !== -1) {
      const block = buffer.slice(0, split);
      buffer = buffer.slice(split + 2);
      const frames = extractData(block);
      for (const payload of frames) {
        if (payload === "[DONE]") {
          sawDone = true;
          continue;
        }
        let parsed;
        try { parsed = JSON.parse(payload); } catch (err) { continue; }
        const out = parseEvent(parsed);
        if (!out) continue;
        if (out.text) emit(out.text);
        if (out.done) sawDone = true;
      }
    }
  }
  return sawDone;
}

function extractData(block) {
  const lines = block.split("\n");
  const datas = [];
  let eventName = "";
  for (const line of lines) {
    if (line.startsWith("event:")) eventName = line.slice(6).trim();
    if (line.startsWith("data:")) datas.push(line.slice(5).trim());
  }
  if (!datas.length) return [];
  if (eventName === "ping" || eventName === "message_stop") {
    return datas;
  }
  return datas;
}

/* ---------- route: /api/chat ---------- */
async function handleChat(request, env, cors) {
  let body;
  try { body = await request.json(); } catch (err) {
    return json({ message: "Request body must be JSON." }, 400, cors);
  }

  const providerId = body.agent;
  const messages = body.messages;
  if (!PROVIDER_DEFS[providerId]) {
    return json({ message: "Unknown agent: " + String(providerId) }, 400, cors);
  }
  if (!Array.isArray(messages) || !messages.length) {
    return json({ message: "Messages array is required." }, 400, cors);
  }
  for (const m of messages) {
    if (!m || typeof m.content !== "string" || ["user", "assistant", "system"].indexOf(m.role) === -1) {
      return json({ message: "Each message needs a role and string content." }, 400, cors);
    }
    if (m.content.length > 12000) {
      return json({ message: "A message is longer than the 12000 character limit." }, 413, cors);
    }
  }

  const pool = loadPool(env, providerId);
  if (!pool.entries.length) {
    return json({
      status: "unconfigured",
      message: "No keys are configured for " + PROVIDER_DEFS[providerId].label + ". Add them to the Worker secrets."
    }, 503, cors);
  }

  const def = PROVIDER_DEFS[providerId];
  const attempted = [];
  let lastError = null;

  for (let attempt = 0; attempt < pool.entries.length; attempt += 1) {
    const entry = pickEntry(pool);
    if (!entry) break;
    entry.lastUsedAt = nowMs();
    attempted.push(entry.index);

    const url = typeof def.url === "function" ? def.url(def.model, entry.key) : def.url;
    let upstream;
    try {
      upstream = await fetch(url, {
        method: "POST",
        headers: def.buildHeaders(entry.key),
        body: JSON.stringify(def.buildBody(def.model, messages))
      });
    } catch (err) {
      markFailure(entry, 599, "Upstream unreachable.");
      lastError = { status: 599, message: "Upstream unreachable." };
      continue;
    }

    if (!upstream.ok || !upstream.body) {
      let detail = "";
      try {
        const text = await upstream.text();
        const parsed = JSON.parse(text);
        detail =
          (parsed && parsed.error && (parsed.error.message || parsed.error)) ||
          (parsed && parsed.message) || "";
        detail = String(detail).slice(0, 240);
      } catch (err) { detail = ""; }
      const status = upstream.status;
      markFailure(entry, status, detail || "HTTP " + status);
      lastError = {
        status,
        message: detail || ("Provider returned HTTP " + status + ".")
      };
      continue;
    }

    markSuccess(entry);

    const stream = new ReadableStream({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(enc.encode(sseFrame("meta", {
          agent: providerId,
          model: def.model,
          keyIndex: entry.index
        })));

        readProviderStream(upstream.body, def.parseEvent, (text) => {
          controller.enqueue(enc.encode(sseFrame("delta", { text })));
        })
          .then(() => {
            controller.enqueue(enc.encode(sseFrame("done", {
              agent: providerId,
              model: def.model,
              keyIndex: entry.index
            })));
            controller.close();
          })
          .catch((err) => {
            markFailure(entry, 599, String(err && err.message ? err.message : err));
            try {
              controller.enqueue(enc.encode(sseFrame("error", {
                status: 599,
                message: "The provider stream broke mid-reply."
              })));
            } catch (e) { /* controller already closed */ }
            try { controller.close(); } catch (e) { /* already closed */ }
          });
      }
    });

    return new Response(stream, {
      status: 200,
      headers: Object.assign({
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no"
      }, cors)
    });
  }

  const detail = lastError || { status: 503, message: "No healthy key available." };
  return json({
    status: "failed",
    message: detail.message,
    attemptedKeys: attempted.length
  }, detail.status >= 400 && detail.status < 600 ? detail.status : 502, cors);
}

/* ---------- route: /api/status ---------- */
function handleStatus(env, cors) {
  const t = nowMs();
  const providers = PROVIDER_ORDER.map((id) => {
    const pool = loadPool(env, id);
    const total = pool.entries.length;
    const healthy = pool.entries.filter((e) => e.cooldownUntil <= t).length;
    return {
      id,
      label: PROVIDER_DEFS[id].label,
      model: PROVIDER_DEFS[id].model,
      keys: total,
      healthy,
      cooling: total - healthy,
      state: total === 0 ? "unconfigured" : healthy === 0 ? "cooling" : "ready"
    };
  });
  return json({ checkedAt: t, providers }, 200, cors);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(env, request);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    if (url.pathname === "/api/health") {
      return json({
        ok: true,
        providers: PROVIDER_ORDER.map((id) => ({
          id,
          keys: loadPool(env, id).entries.length
        }))
      }, 200, cors);
    }

    if (request.method === "POST" && url.pathname === "/api/chat") {
      const auth = await verifyRequest(request, env);
      if (!auth.ok) return json({ message: auth.message }, auth.status, cors);
      return handleChat(request, env, cors);
    }

    if (request.method === "GET" && url.pathname === "/api/status") {
      const auth = await verifyRequest(request, env);
      if (!auth.ok) return json({ message: auth.message }, auth.status, cors);
      return handleStatus(env, cors);
    }

    return json({ message: "Not found." }, 404, cors);
  }
};
