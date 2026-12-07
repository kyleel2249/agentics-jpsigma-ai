/* Connection settings plus a no-account data store with the same interface as Store (store.js).
   In no-account mode threads stay in this browser or app, and the Worker is called with the
   ACCESS_CODE secret. Nothing here ever holds a provider API key. */
const Session = (() => {
  const KEY = "sp.session";

  function read() {
    try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch (err) { return {}; }
  }

  /* https only (http is allowed for a Worker running on this machine). Empty means same origin. */
  function cleanUrl(value) {
    const url = String(value || "").trim().replace(/\/+$/, "");
    if (!url) return "";
    if (/^https:\/\/[^\s/]+(\/[^\s]*)?$/i.test(url) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(url)) return url;
    throw new Error("Enter the full server address, starting with https://");
  }

  function runtimeBase() {
    return typeof SIGMA_RUNTIME !== "undefined" && SIGMA_RUNTIME.workerBase ? SIGMA_RUNTIME.workerBase : "";
  }

  return {
    cleanUrl,
    isLocal: () => Boolean(read().accessCode),
    accessCode: () => read().accessCode || "",
    base: () => (read().serverUrl || runtimeBase() || (typeof WORKER_BASE === "string" ? WORKER_BASE : "")).replace(/\/+$/, ""),
    save(serverUrl, accessCode) {
      localStorage.setItem(KEY, JSON.stringify({ serverUrl: cleanUrl(serverUrl), accessCode: String(accessCode || "").trim() }));
    },
    clear() { try { localStorage.removeItem(KEY); } catch (err) { /* storage blocked */ } }
  };
})();

const LocalStore = (() => {
  const KEY = "sp.local";
  const listeners = new Set();

  function load() {
    try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch (err) { return {}; }
  }

  function write(mutate) {
    const data = load();
    mutate(data);
    try { localStorage.setItem(KEY, JSON.stringify(data)); }
    catch (err) { throw new Error("Device storage is full. Export and delete old threads."); }
    listeners.forEach((run) => run());
  }

  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const threadTitle = (prompt) => {
    const clean = prompt.replace(/\s+/g, " ").trim();
    return clean.length > 52 ? clean.slice(0, 52).trimEnd() + "..." : clean;
  };

  function subscribe(select, cb) {
    const run = () => cb(select(load()));
    listeners.add(run);
    const first = setTimeout(run, 0);
    return () => { clearTimeout(first); listeners.delete(run); };
  }

  function need(data, threadId) {
    if (!data[threadId]) throw new Error("That thread no longer exists.");
    return data[threadId];
  }

  return {
    threadTitle,
    init() { return {}; },
    onAuth(cb) {
      const t = setTimeout(() => cb({ uid: "local", email: "No-account mode (stored on this device)" }), 0);
      return () => clearTimeout(t);
    },
    async signOut() { Session.clear(); },
    authError: (err) => (err && err.message) || "Could not connect.",
    async createThread(prompt) {
      const id = newId();
      write((d) => { d[id] = { title: threadTitle(prompt), createdAtMs: Date.now(), turnCount: 0, turns: {} }; });
      return id;
    },
    subscribeThreads(cb) {
      return subscribe((d) => Object.entries(d)
        .map(([id, t]) => ({ id, title: t.title, createdAtMs: t.createdAtMs, turnCount: t.turnCount }))
        .sort((a, b) => b.createdAtMs - a.createdAtMs), cb);
    },
    subscribeTurns(threadId, cb) {
      return subscribe((d) => Object.entries((d[threadId] || {}).turns || {})
        .map(([id, t]) => ({ id, ...t }))
        .sort((a, b) => a.index - b.index), cb);
    },
    async createTurn(threadId, index, prompt, targets, extra) {
      const id = newId();
      write((d) => {
        const thread = need(d, threadId);
        const replies = {};
        targets.forEach((a) => { replies[a] = { text: "", status: "queued", error: null }; });
        thread.turns[id] = { index, prompt, targets, replies, createdAtMs: Date.now(), ...(extra || {}) };
        thread.turnCount += 1;
      });
      return id;
    },
    async setReply(threadId, turnId, agentId, patch) {
      write((d) => {
        const turn = need(d, threadId).turns[turnId];
        if (turn) turn.replies[agentId] = { ...turn.replies[agentId], ...patch };
      });
    },
    async renameThread(threadId, title) { write((d) => { need(d, threadId).title = title; }); },
    async deleteThread(threadId) { write((d) => { delete d[threadId]; }); },
    async touchThread() {}
  };
})();
