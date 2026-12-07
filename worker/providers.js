/* Streaming client for the Worker proxy.
   The browser never sees a provider key: it posts the thread to the Worker,
   which picks a healthy key from the pool, calls the provider and pipes the
   normalised SSE stream straight back. */
const Providers = (() => {
  const encoder = new TextEncoder();

  async function idToken() {
    const user = firebase.auth().currentUser;
    if (!user) throw new Error("Not signed in.");
    return user.getIdToken();
  }

  function agentById(id) {
    return AGENTS.find((a) => a.id === id) || null;
  }

  function normaliseError(status, payload) {
    const message =
      (payload && (payload.message || payload.error)) ||
      (status === 429 ? "All keys for this provider are cooling down." : "The provider did not answer.");
    return { status, message: String(message) };
  }

  function parseFrame(block) {
    let event = "message";
    const dataLines = [];
    block.split("\n").forEach((line) => {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    });
    if (!dataLines.length) return null;
    const raw = dataLines.join("\n");
    if (raw === "[DONE]") return { event: "done", data: {} };
    try {
      return { event, data: JSON.parse(raw) };
    } catch (err) {
      return { event: "delta", data: { text: raw } };
    }
  }

  /**
   * Stream one agent reply.
   * @param {object} opts { agentId, messages, threadId, turnId, signal }
   * @param {object} handlers { onDelta(text), onMeta(info), onError(err), onDone(info) }
   */
  async function streamAgent(opts, handlers) {
    const token = await idToken();
    const headers = {
      "Content-Type": "application/json",
      "Authorization": "Bearer " + token
    };
    const body = {
      agent: opts.agentId,
      messages: opts.messages,
      threadId: opts.threadId || null,
      turnId: opts.turnId || null
    };

    let response;
    try {
      response = await fetch(WORKER_BASE.replace(/\/$/, "") + "/api/chat", {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: opts.signal
      });
    } catch (err) {
      if (err && err.name === "AbortError") return;
      handlers.onError({ status: 0, message: "Network request failed. Check your connection." });
      return;
    }

    if (!response.ok) {
      let payload = null;
      try { payload = await response.json(); } catch (err) { payload = null; }
      handlers.onError(normaliseError(response.status, payload));
      return;
    }

    if (!response.body || !response.body.getReader) {
      // Fallback for browsers without ReadableStream: read the whole body.
      const text = await response.text();
      const trimmed = text.trim();
      if (trimmed) handlers.onDelta(trimmed);
      handlers.onDone({ model: null, keyIndex: null });
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let finished = false;

    function handleBlock(block) {
      const frame = parseFrame(block);
      if (!frame) return;
      const data = frame.data || {};
      if (frame.event === "delta" && data.text) {
        handlers.onDelta(data.text);
      } else if (frame.event === "meta") {
        handlers.onMeta(data);
      } else if (frame.event === "error") {
        handlers.onError(normaliseError(data.status || response.status, data));
      } else if (frame.event === "done") {
        finished = true;
        handlers.onDone(data);
      }
    }

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let split;
        while ((split = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);
          if (block.trim()) handleBlock(block);
        }
      }
      if (buffer.trim()) handleBlock(buffer);
    } catch (err) {
      if (!(err && err.name === "AbortError")) {
        handlers.onError({ status: 0, message: "The stream ended unexpectedly." });
        return;
      }
    }

    if (!finished) handlers.onDone({ model: null, keyIndex: null });
  }

  /** Health of the key pool, used by the status sheet. */
  async function poolStatus() {
    const token = await idToken();
    const response = await fetch(WORKER_BASE.replace(/\/$/, "") + "/api/status", {
      headers: { Authorization: "Bearer " + token }
    });
    if (!response.ok) {
      let payload = null;
      try { payload = await response.json(); } catch (err) { payload = null; }
      throw new Error((payload && payload.message) || "Status unavailable.");
    }
    return response.json();
  }

  return { streamAgent, poolStatus, agentById, encoder };
})();