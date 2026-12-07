/* Provider adapters. Each one builds an upstream request and turns one SSE JSON event into
   { text, done, error, usage: {input, output, cached}, sources: [{title, url}] }.
   The first model in a list is the default. Override a list with the CLAUDE_MODELS,
   GROK_MODELS, OPENAI_MODELS, GEMINI_MODELS or PERPLEXITY_MODELS variable (comma separated). */

const json = { "content-type": "application/json", accept: "text/event-stream" };
const bearer = (key) => ({ ...json, authorization: "Bearer " + key });

function chatCompletions(url, limitField) {
  return {
    request(model, system, messages, key, maxTokens) {
      return {
        url,
        headers: bearer(key),
        body: {
          model,
          messages: [{ role: "system", content: system }, ...messages],
          stream: true,
          stream_options: { include_usage: true },
          [limitField]: maxTokens
        }
      };
    },
    parse(e) {
      if (e.error) return { error: e.error.message || String(e.error) };
      const out = {};
      const choice = e.choices && e.choices[0];
      if (choice) {
        out.text = (choice.delta && choice.delta.content) || "";
        if (choice.finish_reason) out.done = true;
      }
      if (e.usage) {
        out.usage = {
          input: e.usage.prompt_tokens,
          output: e.usage.completion_tokens,
          cached: e.usage.prompt_tokens_details && e.usage.prompt_tokens_details.cached_tokens
        };
      }
      if (Array.isArray(e.citations)) out.sources = e.citations.map((u) => ({ url: u, title: u }));
      return out;
    }
  };
}

function findSources(node, found = [], depth = 0) {
  if (!node || typeof node !== "object" || depth > 6) return found;
  if (typeof node.url === "string" && /^https?:\/\//.test(node.url)) {
    found.push({ url: node.url, title: String(node.title || node.url) });
  }
  Object.values(node).forEach((v) => findSources(v, found, depth + 1));
  return found;
}

export const PROVIDERS = {
  claude: {
    label: "Claude",
    env: "CLAUDE_KEYS",
    modelsEnv: "CLAUDE_MODELS",
    models: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "claude-fable-5-2"],
    request(model, system, messages, key, maxTokens) {
      return {
        url: "https://api.anthropic.com/v1/messages",
        headers: { ...json, "x-api-key": key, "anthropic-version": "2023-06-01" },
        body: { model, system, messages, stream: true, max_tokens: maxTokens, cache_control: { type: "ephemeral" } }
      };
    },
    parse(e) {
      if (e.type === "error") return { error: (e.error && e.error.message) || "Claude stream error." };
      if (e.type === "content_block_delta") return { text: (e.delta && e.delta.text) || "" };
      if (e.type === "message_start") {
        const u = (e.message && e.message.usage) || {};
        const cached = u.cache_read_input_tokens || 0;
        return { usage: { input: (u.input_tokens || 0) + cached + (u.cache_creation_input_tokens || 0), cached } };
      }
      if (e.type === "message_delta") return { usage: { output: e.usage && e.usage.output_tokens } };
      if (e.type === "message_stop") return { done: true };
      return {};
    }
  },
  grok: {
    label: "Grok",
    env: "GROK_KEYS",
    modelsEnv: "GROK_MODELS",
    models: ["grok-4.7", "grok-4.6"],
    ...chatCompletions("https://api.x.ai/v1/chat/completions", "max_tokens")
  },
  openai: {
    label: "ChatGPT",
    env: "OPENAI_KEYS",
    modelsEnv: "OPENAI_MODELS",
    models: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6-luna"],
    ...chatCompletions("https://api.openai.com/v1/chat/completions", "max_completion_tokens")
  },
  gemini: {
    label: "Gemini",
    env: "GEMINI_KEYS",
    modelsEnv: "GEMINI_MODELS",
    models: ["gemini-3.8-flash", "gemini-4-argon", "gemini-3.5-flash-lite"],
    request(model, system, messages, key, maxTokens) {
      return {
        url: "https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(model) + ":streamGenerateContent?alt=sse",
        headers: { ...json, "x-goog-api-key": key },
        body: {
          systemInstruction: { parts: [{ text: system }] },
          contents: messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] })),
          generationConfig: { maxOutputTokens: maxTokens }
        }
      };
    },
    parse(e) {
      if (e.error) return { error: e.error.message || "Gemini stream error." };
      const out = {};
      const c = e.candidates && e.candidates[0];
      if (c) {
        out.text = ((c.content && c.content.parts) || []).filter((p) => !p.thought).map((p) => p.text || "").join("");
        if (c.finishReason) out.done = true;
      }
      const u = e.usageMetadata;
      if (u) {
        out.usage = {
          input: u.promptTokenCount,
          output: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0),
          cached: u.cachedContentTokenCount
        };
      }
      return out;
    }
  },
  perplexity: {
    label: "Perplexity",
    env: "PERPLEXITY_KEYS",
    modelsEnv: "PERPLEXITY_MODELS",
    // The Agent API takes an effort level in place of the retired Sonar model names.
    models: ["fast", "low", "medium", "high"],
    request(effort, system, messages, key, maxTokens) {
      return {
        url: "https://api.perplexity.ai/v1/agent",
        headers: bearer(key),
        body: {
          effort,
          instructions: system,
          input: messages.map((m) => ({ type: "message", role: m.role, content: m.content })),
          stream: true,
          max_output_tokens: maxTokens
        }
      };
    },
    parse(e) {
      const type = String(e.type || "");
      if (type === "error" || type === "response.failed") {
        const err = e.error || (e.response && e.response.error) || {};
        return { error: err.message || e.message || "Perplexity stream error." };
      }
      if (type === "response.output_text.delta") return { text: e.delta || "" };
      const out = {};
      if (type.includes("search_results") || (e.item && e.item.type === "search_results")) {
        out.sources = findSources(e.item || e);
      }
      if (type === "response.completed") {
        const r = e.response || {};
        out.done = true;
        out.sources = findSources((r.output || []).filter((i) => i.type === "search_results"));
        if (r.usage) out.usage = { input: r.usage.input_tokens, output: r.usage.output_tokens };
      }
      return out;
    }
  }
};
