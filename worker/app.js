/* Sigma Parallel front end.
   One prompt goes to every agent in AGENTS (firebase-config.js). Replies stream back through the
   Worker proxy (providers.js) and are saved per user in Firestore (store.js).

   Load order (index.html): boot-guard.js, Firebase compat SDKs, firebase-config.js,
   providers.js, store.js, app.js. */
(function () {
  "use strict";

  /* ---------------- element map ---------------- */
  const dom = {};

  /* Bound at boot, not at parse time, so the map is complete even if this script is ever
     loaded before the markup it controls. */
  function bindDom() {
    const $ = (id) => document.getElementById(id);
    Object.assign(dom, {
      boot: $("boot"),
      gate: $("auth-gate"),
      app: $("app"),
      gateForm: $("gate-form"),
      gateEmail: $("gate-email"),
      gatePass: $("gate-pass"),
      gateEmailError: $("gate-email-error"),
      gatePassError: $("gate-pass-error"),
      gateFormError: $("gate-form-error"),
      gateSubmit: $("gate-submit"),
      gateSwitch: $("gate-switch"),
      userEmail: $("user-email"),
      suggestions: $("suggestions"),
      threadList: $("thread-list"),
      emptyState: $("empty-state"),
      sidebar: $("sidebar"),
      sidebarOpen: $("sidebar-open"),
      sidebarClose: $("sidebar-close"),
      scrim: $("scrim"),
      threadLoading: $("thread-loading"),
      convTitle: $("conv-title"),
      turns: $("turns"),
      main: $("main"),
      followupBar: $("followup-bar"),
      followupName: $("followup-name"),
      followupClear: $("followup-clear"),
      input: $("composer-input"),
      sendBtn: $("send-btn"),
      composer: $("composer"),
      composerError: $("composer-error"),
      keysBtn: $("keys-btn"),
      themeBtn: $("theme-btn"),
      signout: $("signout"),
      newThread: $("new-thread"),
      statusSheet: $("status-sheet"),
      statusClose: $("status-close"),
      statusList: $("status-list"),
      statusNote: $("status-note")
    });
  }

  /* ---------------- state ---------------- */
  const state = {
    user: null,
    authMode: "signin",
    threads: [],
    threadsLoaded: false,
    turns: [],
    currentThreadId: null,
    unsubThreads: null,
    unsubTurns: null,
    live: new Map(),        // "turnId:agentId" -> streaming snapshot (text, status, error, controller)
    saveTimers: new Map(),  // "turnId:agentId" -> pending debounced Firestore write
    target: null,           // agent id when replying to a single agent
    busy: false
  };

  /* ---------------- text helpers ---------------- */
  function escapeHtml(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, (c) => {
      switch (c) {
        case "&": return "&amp;";
        case "<": return "&lt;";
        case ">": return "&gt;";
        case '"': return "&quot;";
        default: return "&#39;";
      }
    });
  }

  /* Inline markdown on already-escaped text: `code`, **bold**, *italic*, [label](https://url).
     Everything is HTML-escaped first, so model output can never inject markup, and links are
     limited to http(s). Code spans are parked behind placeholders so their contents stay literal. */
  function inlineMarkdown(text) {
    const parked = [];
    let html = escapeHtml(String(text == null ? "" : text).replace(/\u0000/g, ""))
      .replace(/`([^`\n]+)`/g, (m, code) => {
        parked.push("<code>" + code + "</code>");
        return "\u0000" + (parked.length - 1) + "\u0000";
      });
    html = html
      .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*\s][^*\n]*?)\*(?!\*)/g, "$1<em>$2</em>")
      .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g,
        '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    return html.replace(/\u0000(\d+)\u0000/g, (m, n) => parked[Number(n)] || "");
  }

  /* Block markdown: fenced code, bullet and numbered lists, headings, paragraphs. A fence that is
     still open (a reply mid-stream) renders as code to the end of the text. */
  function renderMarkdown(text) {
    const lines = String(text == null ? "" : text).replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (/^```/.test(line.trim())) {
        const buf = [];
        i += 1;
        while (i < lines.length && !/^```/.test(lines[i].trim())) {
          buf.push(lines[i]);
          i += 1;
        }
        i += 1;
        out.push("<pre><code>" + escapeHtml(buf.join("\n")) + "</code></pre>");
        continue;
      }
      if (/^\s*[-*]\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
          items.push("<li>" + inlineMarkdown(lines[i].replace(/^\s*[-*]\s+/, "")) + "</li>");
          i += 1;
        }
        out.push("<ul>" + items.join("") + "</ul>");
        continue;
      }
      if (/^\s*\d+[.)]\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
          items.push("<li>" + inlineMarkdown(lines[i].replace(/^\s*\d+[.)]\s+/, "")) + "</li>");
          i += 1;
        }
        out.push("<ol>" + items.join("") + "</ol>");
        continue;
      }
      if (/^#{1,4}\s+/.test(line)) {
        out.push("<h4>" + inlineMarkdown(line.replace(/^#{1,4}\s+/, "")) + "</h4>");
        i += 1;
        continue;
      }
      if (!line.trim()) { i += 1; continue; }
      const para = [];
      while (i < lines.length && lines[i].trim() && !/^```/.test(lines[i].trim()) &&
             !/^\s*[-*]\s+/.test(lines[i]) && !/^\s*\d+[.)]\s+/.test(lines[i]) &&
             !/^#{1,4}\s+/.test(lines[i])) {
        para.push(inlineMarkdown(lines[i]));
        i += 1;
      }
      out.push("<p>" + para.join("<br>") + "</p>");
    }
    return out.join("");
  }

  function timeAgo(ms) {
    if (!ms) return "";
    const diff = Date.now() - ms;
    if (diff < 60000) return "just now";
    const mins = Math.floor(diff / 60000);
    if (mins < 60) return mins + (mins === 1 ? " min ago" : " mins ago");
    const hours = Math.floor(mins / 60);
    if (hours < 24) return hours + (hours === 1 ? " hour ago" : " hours ago");
    const days = Math.floor(hours / 24);
    if (days < 30) return days + (days === 1 ? " day ago" : " days ago");
    return new Date(ms).toLocaleDateString();
  }

  function agentMeta(id) {
    return Providers.agentById(id) || { id, name: id, model: "" };
  }

  function setError(node, message) {
    if (!message) {
      node.hidden = true;
      node.textContent = "";
      return;
    }
    node.hidden = false;
    node.textContent = message;
  }

  function autosize() {
    dom.input.style.height = "auto";
    dom.input.style.height = Math.min(dom.input.scrollHeight, window.innerHeight * 0.42) + "px";
  }

  /* ---------------- auth ---------------- */
  function wireAuth() {
    dom.gateSwitch.addEventListener("click", () => {
      state.authMode = state.authMode === "signin" ? "signup" : "signin";
      dom.gateSubmit.textContent = state.authMode === "signin" ? "Sign in" : "Create account";
      dom.gateSwitch.textContent = state.authMode === "signin"
        ? "No account yet? Create one"
        : "Already have an account? Sign in";
      dom.gatePass.setAttribute("autocomplete", state.authMode === "signin" ? "current-password" : "new-password");
      setError(dom.gateFormError, "");
    });

    dom.gateForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      setError(dom.gateEmailError, "");
      setError(dom.gatePassError, "");
      setError(dom.gateFormError, "");

      const email = dom.gateEmail.value.trim();
      const pass = dom.gatePass.value;
      let bad = false;

      if (!email) { setError(dom.gateEmailError, "Enter your email address."); bad = true; }
      else if (!/^[^@\s]+@[^@\s.]+\.[^@\s]+$/.test(email)) {
        setError(dom.gateEmailError, "That does not look like an email address.");
        bad = true;
      }
      if (!pass) { setError(dom.gatePassError, "Enter your password."); bad = true; }
      else if (pass.length < 8) { setError(dom.gatePassError, "Use at least 8 characters."); bad = true; }
      if (bad) return;

      dom.gateSubmit.disabled = true;
      dom.gateSubmit.textContent = state.authMode === "signin" ? "Signing in..." : "Creating account...";
      try {
        if (state.authMode === "signin") await Store.signIn(email, pass);
        else await Store.signUp(email, pass);
      } catch (err) {
        setError(dom.gateFormError, Store.authError(err));
      } finally {
        dom.gateSubmit.disabled = false;
        dom.gateSubmit.textContent = state.authMode === "signin" ? "Sign in" : "Create account";
      }
    });
  }

  function showGate() {
    dom.boot.hidden = true;
    dom.gate.hidden = false;
    dom.app.hidden = true;
    dom.gateEmail.focus();
  }

  function showApp(user) {
    dom.boot.hidden = true;
    dom.gate.hidden = true;
    dom.app.hidden = false;
    dom.userEmail.textContent = user.email || user.uid;
    state.threadsLoaded = false;
    subscribeThreads();   // restores the last open thread once the first snapshot arrives
    buildSuggestions();
    dom.input.focus();
  }

  /* ---------------- suggestions ---------------- */
  function buildSuggestions() {
    dom.suggestions.innerHTML = "";
    PROMPT_SUGGESTIONS.forEach((text) => {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "suggestion";
      btn.textContent = text;
      btn.addEventListener("click", () => {
        dom.input.value = text;
        autosize();
        dom.input.focus();
      });
      li.appendChild(btn);
      dom.suggestions.appendChild(li);
    });
  }

  /* ---------------- threads ---------------- */
  function subscribeThreads() {
    if (state.unsubThreads) state.unsubThreads();
    state.unsubThreads = Store.subscribeThreads(
      (rows) => {
        state.threads = rows;
        renderThreadList();
        if (!state.threadsLoaded) {
          state.threadsLoaded = true;
          restoreThread();
        }
      },
      (err) => {
        renderThreadList();
        dom.threadList.innerHTML = '<li class="threads-empty">Could not load threads: ' +
          escapeHtml(err.message || "unknown error") + "</li>";
        if (!state.threadsLoaded) {
          state.threadsLoaded = true;
          restoreThread();
        }
      }
    );
  }

  function renderThreadList() {
    dom.threadList.innerHTML = "";
    if (!state.threads.length) {
      const li = document.createElement("li");
      li.className = "threads-empty";
      li.textContent = "No threads yet. Send your first prompt to start one.";
      dom.threadList.appendChild(li);
      return;
    }
    state.threads.forEach((thread) => {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "thread-item";
      btn.setAttribute("aria-current", thread.id === state.currentThreadId ? "true" : "false");
      const title = document.createElement("span");
      title.className = "thread-item-title";
      title.textContent = thread.title || "Untitled thread";
      const meta = document.createElement("span");
      meta.className = "thread-item-meta";
      const count = thread.turnCount || 0;
      meta.textContent = count + (count === 1 ? " turn" : " turns") + " - " + timeAgo(thread.createdAtMs);
      btn.appendChild(title);
      btn.appendChild(meta);
      btn.addEventListener("click", () => openThread(thread.id));
      li.appendChild(btn);
      dom.threadList.appendChild(li);
    });
  }

  function persistThreadId() {
    try {
      if (state.currentThreadId) localStorage.setItem("sp.lastThread", state.currentThreadId);
      else localStorage.removeItem("sp.lastThread");
    } catch (err) { /* storage blocked, ignore */ }
  }

  function restoreThread() {
    // The user may already have opened or started a thread while the first snapshot was loading.
    if (state.currentThreadId) return;
    let last = null;
    try { last = localStorage.getItem("sp.lastThread"); } catch (err) { last = null; }
    if (last && state.threads.some((t) => t.id === last)) {
      openThread(last, { silent: true });
    } else {
      dom.emptyState.hidden = false;
    }
  }

  function closeSidebar() {
    dom.sidebar.setAttribute("data-open", "false");
    dom.sidebar.setAttribute("aria-hidden", "true");
    dom.sidebarOpen.setAttribute("aria-expanded", "false");
    dom.scrim.hidden = true;
  }

  function openSidebar() {
    dom.sidebar.setAttribute("data-open", "true");
    dom.sidebar.setAttribute("aria-hidden", "false");
    dom.sidebarOpen.setAttribute("aria-expanded", "true");
    dom.scrim.hidden = false;
  }

  function openThread(threadId, opts) {
    const options = opts || {};
    if (state.unsubTurns) state.unsubTurns();
    state.currentThreadId = threadId;
    state.turns = [];
    persistThreadId();
    dom.turns.innerHTML = "";
    dom.emptyState.hidden = true;
    dom.threadLoading.hidden = false;
    const known = state.threads.find((t) => t.id === threadId);
    dom.convTitle.textContent = known ? known.title : "Thread";
    renderThreadList();
    closeSidebar();

    let first = true;
    state.unsubTurns = Store.subscribeTurns(
      threadId,
      (rows) => {
        state.turns = rows;
        dom.threadLoading.hidden = true;
        renderTurns(first);
        if (first && !options.silent) scrollToBottom();
        first = false;
      },
      (err) => {
        dom.threadLoading.hidden = true;
        dom.turns.innerHTML = '<p class="field-error">Could not load this thread: ' +
          escapeHtml(err.message || "unknown error") + "</p>";
      }
    );
    Store.touchThread(threadId).catch(() => {});
  }

  function scrollToBottom() {
    dom.main.scrollTop = dom.main.scrollHeight;
  }

  /* ---------------- turn + card rendering ---------------- */
  function renderTurns(animate) {
    dom.turns.innerHTML = "";
    dom.emptyState.hidden = state.turns.length > 0;
    state.turns.forEach((turn) => {
      dom.turns.appendChild(buildTurn(turn));
    });
    if (animate) {
      const lastTurn = dom.turns.lastElementChild;
      if (lastTurn && window.agc) {
        agc.from(lastTurn, { opacity: 0, y: 10, duration: 0.28, ease: "power2.out" });
      }
    }
  }

  function buildTurn(turn) {
    const wrap = document.createElement("article");
    wrap.className = "turn";
    wrap.dataset.turnId = turn.id;

    const promptRow = document.createElement("div");
    promptRow.className = "prompt-row";
    const avatar = document.createElement("span");
    avatar.className = "prompt-avatar";
    avatar.setAttribute("aria-hidden", "true");
    avatar.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 20v-7M12 13L7 8M12 13l5-5"/></svg>';
    const promptBody = document.createElement("div");
    const promptText = document.createElement("p");
    promptText.className = "prompt-text";
    promptText.textContent = turn.prompt;
    const meta = document.createElement("p");
    meta.className = "prompt-meta";
    const targets = turn.targets || [];
    meta.textContent = targets.length === AGENTS.length
      ? "Sent to all " + AGENTS.length + " agents"
      : "Sent to " + targets.map((id) => agentMeta(id).name).join(", ");
    promptBody.appendChild(promptText);
    promptBody.appendChild(meta);
    promptRow.appendChild(avatar);
    promptRow.appendChild(promptBody);
    wrap.appendChild(promptRow);

    const grid = document.createElement("div");
    grid.className = "grid";
    const replies = turn.replies || {};
    targets.forEach((agentId) => {
      grid.appendChild(buildCard(turn, agentId, replies[agentId] || { text: "", status: "queued" }));
    });
    wrap.appendChild(grid);
    return wrap;
  }

  function buildCard(turn, agentId, reply) {
    const agent = agentMeta(agentId);
    const card = document.createElement("section");
    card.className = "agent-card";
    card.dataset.agent = agentId;
    card.dataset.turnId = turn.id;
    card.setAttribute("aria-label", agent.name + " reply");

    const live = state.live.get(turn.id + ":" + agentId);
    const status = live ? live.status : (reply.status || "queued");
    const text = live ? live.text : (reply.text || "");
    const err = live ? live.error : (reply.error ? { message: reply.error, status: reply.errorCode } : null);
    card.dataset.state = status;

    const head = document.createElement("div");
    head.className = "card-head";
    const dot = document.createElement("span");
    dot.className = "agent-dot";
    dot.setAttribute("aria-hidden", "true");
    const name = document.createElement("h3");
    name.className = "agent-name";
    name.textContent = agent.name;
    const model = document.createElement("span");
    model.className = "agent-model";
    model.textContent = agent.model;
    head.appendChild(dot);
    head.appendChild(name);
    head.appendChild(model);
    const stateLabel = document.createElement("span");
    stateLabel.className = "card-state";
    stateLabel.textContent = statusLabel(status);
    head.appendChild(stateLabel);
    card.appendChild(head);

    if (err) {
      const box = document.createElement("div");
      box.className = "card-error";
      const msg = document.createElement("p");
      msg.className = "card-error-text";
      msg.textContent = err.message || "This agent failed to answer.";
      const code = document.createElement("p");
      code.className = "card-error-code";
      code.textContent = err.status ? "status " + err.status : "no response";
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "retry-btn";
      retry.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 10-2.3 5.7M20 5v6h-6"/></svg>Retry ' + agent.name;
      retry.setAttribute("aria-label", "Retry " + agent.name + " for this prompt");
      retry.addEventListener("click", () => retryAgent(turn, agentId, retry));
      box.appendChild(msg);
      box.appendChild(code);
      box.appendChild(retry);
      card.appendChild(box);
    } else if (status === "queued" || status === "streaming") {
      const body = document.createElement("div");
      body.className = "card-body";
      if (text) {
        body.innerHTML = renderMarkdown(text) + '<span class="caret" aria-hidden="true"></span>';
      } else {
        body.innerHTML = '<div class="card-wait" aria-hidden="true">' +
          '<div class="sk-line"></div><div class="sk-line w-80"></div><div class="sk-line w-60"></div></div>';
        body.setAttribute("role", "status");
        body.setAttribute("aria-label", agent.name + " is writing");
      }
      card.appendChild(body);
    } else if (status === "done" || status === "saved") {
      const body = document.createElement("div");
      body.className = "card-body";
      body.innerHTML = text ? renderMarkdown(text) : "<p>No text returned.</p>";
      card.appendChild(body);
    } else if (status === "cancelled") {
      const body = document.createElement("div");
      body.className = "card-body";
      body.innerHTML = "<p>" + (text ? renderMarkdown(text) : "Stopped.") + "</p>";
      card.appendChild(body);
    }

    const foot = document.createElement("div");
    foot.className = "card-foot";
    const replyBtn = document.createElement("button");
    replyBtn.type = "button";
    replyBtn.className = "reply-btn";
    const selected = state.target === agentId;
    replyBtn.setAttribute("aria-pressed", selected ? "true" : "false");
    replyBtn.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 14l6-6M9 8h6v6"/></svg>' +
      (selected ? "Replying" : "Reply only");
    replyBtn.addEventListener("click", () => setTarget(selected ? null : agentId));
    foot.appendChild(replyBtn);

    if (reply.latencyMs) {
      const usage = document.createElement("p");
      usage.className = "card-usage";
      usage.textContent = (reply.latencyMs / 1000).toFixed(1) + "s - key " + (Number(reply.keyIndex) + 1);
      foot.appendChild(usage);
    }
    card.appendChild(foot);
    return card;
  }

  function statusLabel(status) {
    switch (status) {
      case "queued": return "queued";
      case "streaming": return "streaming";
      case "done":
      case "saved": return "done";
      case "error": return "failed";
      case "cancelled": return "stopped";
      default: return status || "";
    }
  }

  /* ---------------- target selection ---------------- */
  function setTarget(agentId) {
    state.target = agentId;
    const agent = agentId ? agentMeta(agentId) : null;
    if (agent) {
      dom.followupBar.hidden = false;
      dom.followupName.textContent = agent.name;
      dom.input.placeholder = "Follow up with " + agent.name + "...";
      dom.sendBtn.setAttribute("aria-label", "Send follow-up to " + agent.name);
      if (window.agc) agc.from(dom.followupBar, { opacity: 0, y: 6, duration: 0.2 });
    } else {
      dom.followupBar.hidden = true;
      dom.input.placeholder = "Ask all five agents...";
      dom.sendBtn.setAttribute("aria-label", "Send prompt to all agents");
    }
    document.querySelectorAll(".agent-card").forEach((card) => {
      const isSelected = card.dataset.agent === agentId;
      card.dataset.selected = isSelected ? "true" : "false";
      const btn = card.querySelector(".reply-btn");
      if (btn) {
        btn.setAttribute("aria-pressed", isSelected ? "true" : "false");
        btn.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 14l6-6M9 8h6v6"/></svg>' +
          (isSelected ? "Replying" : "Reply only");
      }
    });
    dom.input.focus();
    persistTarget();
  }

  function persistTarget() {
    try {
      if (state.target) localStorage.setItem("sp.target", state.target);
      else localStorage.removeItem("sp.target");
    } catch (err) { /* storage blocked, ignore */ }
  }

  function restoreTarget() {
    let saved = null;
    try { saved = localStorage.getItem("sp.target"); } catch (err) { saved = null; }
    if (saved && Providers.agentById(saved)) setTarget(saved);
  }

  /* ---------------- history building ---------------- */
  function historyFor(threadId, agentId, limitTurns) {
    const turns = state.turns.slice(0, limitTurns === undefined ? state.turns.length : limitTurns);
    const messages = [];
    turns.forEach((turn) => {
      const targets = turn.targets || [];
      if (targets.indexOf(agentId) === -1) return;
      messages.push({ role: "user", content: turn.prompt });
      const reply = (turn.replies || {})[agentId];
      if (reply && reply.text) messages.push({ role: "assistant", content: reply.text });
    });
    return messages;
  }

  /* The Worker rejects any message over 12000 characters, so clip below that, and keep the
     history to a size every provider accepts by dropping the oldest messages first. */
  const MAX_MESSAGE_CHARS = 11900;
  const MAX_HISTORY_CHARS = 40000;

  /* History for one agent plus the prompt being sent now. historyFor() only returns EARLIER
     turns, so without this the follow-up question itself was never sent. Consecutive messages
     with the same role (a failed earlier reply leaves two user messages in a row) are merged
     because providers expect alternating roles, and the conversation must open with a user turn. */
  function withPrompt(history, prompt) {
    const merged = [];
    history.concat([{ role: "user", content: prompt }]).forEach((m) => {
      const content = String(m.content || "").slice(0, MAX_MESSAGE_CHARS);
      const last = merged[merged.length - 1];
      if (last && last.role === m.role) last.content = (last.content + "\n\n" + content).slice(0, MAX_MESSAGE_CHARS);
      else merged.push({ role: m.role, content });
    });
    const total = () => merged.reduce((n, m) => n + m.content.length, 0);
    while (merged.length > 1 && (total() > MAX_HISTORY_CHARS || merged[0].role !== "user")) merged.shift();
    return merged;
  }

  /* ---------------- dispatch ---------------- */
  async function ensureThread(prompt) {
    if (state.currentThreadId) return state.currentThreadId;
    const id = await Store.createThread(prompt);
    state.currentThreadId = id;
    persistThreadId();
    const pending = Promise.resolve();
    await pending;
    openThread(id, { silent: true });
    return id;
  }

  function keyFor(turnId, agentId) {
    return turnId + ":" + agentId;
  }

  function scheduleSave(turnId, agentId) {
    const key = keyFor(turnId, agentId);
    const live = state.live.get(key);
    if (!live || !state.currentThreadId) return;
    if (state.saveTimers.has(key)) return;
    const timer = setTimeout(() => {
      state.saveTimers.delete(key);
      const snapshot = state.live.get(key);
      if (!snapshot) return;
      Store.setReply(state.currentThreadId, turnId, agentId, {
        text: snapshot.text,
        status: snapshot.status === "streaming" ? "streaming" : snapshot.status,
        latencyMs: snapshot.startedAt ? Date.now() - snapshot.startedAt : null
      }).catch(() => { /* transient write failure, next tick retries */ });
    }, 900);
    state.saveTimers.set(key, timer);
  }

  async function runAgent(threadId, turnId, agentId, messages, cardEl) {
    const key = keyFor(turnId, agentId);
    const controller = new AbortController();
    state.live.set(key, {
      status: "streaming",
      text: "",
      error: null,
      startedAt: Date.now(),
      controller,
      agentId,
      turnId
    });
    if (cardEl) updateCard(threadId, turnId, agentId);
    await Store.setReply(threadId, turnId, agentId, { status: "streaming", text: "", error: null, errorCode: null }).catch(() => {});

    await Providers.streamAgent(
      { agentId, messages, threadId, turnId, signal: controller.signal },
      {
        onDelta(text) {
          const live = state.live.get(key);
          if (!live) return;
          live.text += text;
          paintStreamingText(live, threadId, turnId, agentId);
          scheduleSave(turnId, agentId);
        },
        onMeta() {},
        onError(err) {
          const live = state.live.get(key) || {};
          live.status = "error";
          live.error = err;
          state.live.set(key, live);
          updateCard(threadId, turnId, agentId);
          Store.setReply(threadId, turnId, agentId, {
            status: "error",
            text: live.text || "",
            error: err.message || "The agent failed.",
            errorCode: err.status || 0
          }).catch(() => {});
        },
        onDone() {
          const live = state.live.get(key);
          if (!live) return;
          if (live.status === "error") return;
          live.status = "done";
          updateCard(threadId, turnId, agentId);
          Store.setReply(threadId, turnId, agentId, {
            status: "done",
            text: live.text,
            error: null,
            errorCode: null,
            latencyMs: live.startedAt ? Date.now() - live.startedAt : 0
          }).catch(() => {});
        }
      }
    );
  }

  function paintStreamingText(live, threadId, turnId, agentId) {
    const card = dom.turns.querySelector('.agent-card[data-turn-id="' + turnId + '"][data-agent="' + agentId + '"]');
    if (!card) { updateCard(threadId, turnId, agentId); return; }
    let body = card.querySelector(".card-body");
    if (!body) {
      updateCard(threadId, turnId, agentId);
      return;
    }
    body.innerHTML = renderMarkdown(live.text) + '<span class="caret" aria-hidden="true"></span>';
    card.dataset.state = "streaming";
  }

  function updateCard(threadId, turnId, agentId) {
    const card = dom.turns.querySelector('.agent-card[data-turn-id="' + turnId + '"][data-agent="' + agentId + '"]');
    if (!card) return;
    const turn = state.turns.find((t) => t.id === turnId);
    if (!turn) return;
    const reply = (turn.replies || {})[agentId] || { text: "", status: "queued" };
    const fresh = buildCard(turn, agentId, reply);
    card.replaceWith(fresh);
  }

  async function dispatch(prompt, targetId) {
    const threadId = await ensureThread(prompt);
    const index = state.turns.length;
    const targets = targetId ? [targetId] : AGENTS.map((a) => a.id);
    const turnId = await Store.createTurn(threadId, index, prompt, targets);

    const optimistic = {
      id: turnId,
      index,
      prompt,
      targets,
      replies: targets.reduce((acc, id) => {
        acc[id] = { text: "", status: "queued", error: null };
        return acc;
      }, {})
    };
    state.turns = state.turns.concat([optimistic]);
    renderTurns(true);
    dom.emptyState.hidden = true;
    scrollToBottom();

    const jobs = targets.map((agentId) => {
      // A broadcast asks every agent the same standalone question; a single-agent follow-up
      // carries that agent's earlier turns plus the new prompt.
      const messages = targetId
        ? withPrompt(historyFor(threadId, agentId, index), prompt)
        : [{ role: "user", content: prompt }];
      return runAgent(threadId, turnId, agentId, messages, null);
    });

    await Promise.all(jobs.map((p) => p.catch(() => {})));
  }

  async function retryAgent(turn, agentId, button) {
    const threadId = state.currentThreadId;
    if (!threadId) return;
    button.disabled = true;
    button.textContent = "Retrying...";
    const key = keyFor(turn.id, agentId);
    state.live.delete(key);
    // Same rule as dispatch(): only a single-agent follow-up carries history.
    const soloFollowUp = AGENTS.length > 1 && (turn.targets || []).length === 1;
    const messages = soloFollowUp
      ? withPrompt(historyFor(threadId, agentId, turn.index), turn.prompt)
      : [{ role: "user", content: turn.prompt }];
    const turnInState = state.turns.find((t) => t.id === turn.id);
    if (turnInState && turnInState.replies && turnInState.replies[agentId]) {
      turnInState.replies[agentId] = { text: "", status: "queued", error: null };
    }
    updateCard(threadId, turn.id, agentId);
    await Store.setReply(threadId, turn.id, agentId, {
      status: "queued", text: "", error: null, errorCode: null
    }).catch(() => {});
    await runAgent(threadId, turn.id, agentId, messages, null);
  }

  /* ---------------- composer ---------------- */
  function wireComposer() {
    dom.input.addEventListener("input", () => {
      autosize();
      setError(dom.composerError, "");
    });

    dom.input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && window.innerWidth >= 1100) {
        event.preventDefault();
        dom.composer.requestSubmit();
      }
    });

    dom.composer.addEventListener("submit", async (event) => {
      event.preventDefault();
      const prompt = dom.input.value.trim();
      if (!prompt) {
        setError(dom.composerError, "Type a prompt before sending.");
        dom.input.focus();
        return;
      }
      if (prompt.length > 4000) {
        setError(dom.composerError, "Keep the prompt under 4000 characters.");
        return;
      }
      if (state.busy) return;

      state.busy = true;
      dom.sendBtn.disabled = true;
      setError(dom.composerError, "");
      const wasTarget = state.target;
      dom.input.value = "";
      autosize();

      try {
        await dispatch(prompt, wasTarget);
      } catch (err) {
        setError(dom.composerError, "Could not send: " + (err.message || "unknown error"));
      } finally {
        state.busy = false;
        dom.sendBtn.disabled = false;
        dom.input.focus();
      }
    });

    dom.followupClear.addEventListener("click", () => setTarget(null));
  }

  /* ---------------- shell wiring ---------------- */
  function wireShell() {
    dom.sidebarOpen.addEventListener("click", openSidebar);
    dom.sidebarClose.addEventListener("click", closeSidebar);
    dom.scrim.addEventListener("click", closeSidebar);

    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      if (!dom.statusSheet.hidden) { closeStatus(); return; }
      if (dom.sidebar.getAttribute("data-open") === "true") closeSidebar();
    });

    dom.newThread.addEventListener("click", () => {
      if (state.unsubTurns) { state.unsubTurns(); state.unsubTurns = null; }
      state.currentThreadId = null;
      state.turns = [];
      state.live.clear();
      persistThreadId();
      dom.turns.innerHTML = "";
      dom.emptyState.hidden = false;
      dom.threadLoading.hidden = true;
      dom.convTitle.textContent = "New thread";
      setTarget(null);
      renderThreadList();
      closeSidebar();
      dom.input.focus();
    });

    dom.signout.addEventListener("click", async () => {
      try { await Store.signOut(); } catch (err) { /* ignore */ }
      if (state.unsubThreads) state.unsubThreads();
      if (state.unsubTurns) state.unsubTurns();
      state.threads = [];
      state.turns = [];
      state.live.clear();
      state.currentThreadId = null;
      showGate();
    });

    dom.keysBtn.addEventListener("click", () => {
      if (dom.statusSheet.hidden) openStatus();
      else closeStatus();
    });
    dom.statusClose.addEventListener("click", closeStatus);

    dom.themeBtn.addEventListener("click", () => {
      const high = document.documentElement.getAttribute("data-contrast") === "high";
      document.documentElement.setAttribute("data-contrast", high ? "normal" : "high");
      dom.themeBtn.setAttribute("aria-pressed", high ? "false" : "true");
      try { localStorage.setItem("sp.contrast", high ? "normal" : "high"); } catch (err) { /* ignore */ }
    });

    try {
      const saved = localStorage.getItem("sp.contrast");
      if (saved === "high") {
        document.documentElement.setAttribute("data-contrast", "high");
        dom.themeBtn.setAttribute("aria-pressed", "true");
      }
    } catch (err) { /* ignore */ }
  }

  /* ---------------- status sheet ---------------- */
  function skeletonStatus() {
    dom.statusList.innerHTML = "";
    AGENTS.forEach((agent) => {
      const li = document.createElement("li");
      li.className = "status-item";
      li.innerHTML = '<span class="sk-line w-40" aria-hidden="true"></span>';
      dom.statusList.appendChild(li);
    });
  }

  async function openStatus() {
    dom.statusSheet.hidden = false;
    dom.keysBtn.setAttribute("aria-expanded", "true");
    dom.statusNote.textContent = "";
    skeletonStatus();
    dom.statusClose.focus();
    try {
      const data = await Providers.poolStatus();
      renderStatus(data.providers || []);
      dom.statusNote.textContent = "Checked " + new Date(data.checkedAt).toLocaleTimeString();
    } catch (err) {
      dom.statusList.innerHTML = "";
      const li = document.createElement("li");
      li.className = "status-item";
      li.innerHTML = '<p class="card-error-text">' +
        escapeHtml(err.message || "Could not reach the proxy.") + "</p>";
      dom.statusList.appendChild(li);
      dom.statusNote.textContent = "Retry by closing and reopening this panel.";
    }
  }

  function renderStatus(providers) {
    dom.statusList.innerHTML = "";
    providers.forEach((p) => {
      const li = document.createElement("li");
      li.className = "status-item";
      const name = document.createElement("span");
      name.className = "status-name";
      name.textContent = p.label;
      const count = document.createElement("span");
      count.className = "status-count";
      if (p.state === "unconfigured") count.textContent = "no keys";
      else if (p.state === "cooling") count.textContent = p.keys + " keys cooling";
      else count.textContent = p.healthy + " of " + p.keys + " ready";
      const stateWord = document.createElement("span");
      stateWord.className = "card-state";
      stateWord.textContent = p.state === "ready" ? "ready" : p.state;
      li.appendChild(name);
      li.appendChild(count);
      li.appendChild(stateWord);
      dom.statusList.appendChild(li);
    });
    if (!providers.length) {
      const li = document.createElement("li");
      li.className = "status-item";
      li.textContent = "The proxy returned no provider rows.";
      dom.statusList.appendChild(li);
    }
  }

  function closeStatus() {
    dom.statusSheet.hidden = true;
    dom.keysBtn.setAttribute("aria-expanded", "false");
    dom.keysBtn.focus();
  }

  /* ---------------- boot ---------------- */
  function boot() {
    bindDom();
    Store.init();
    wireAuth();
    wireShell();
    wireComposer();
    restoreTarget();
    autosize();

    Store.onAuth((user) => {
      state.user = user;
      if (user) {
        showApp(user);
      } else {
        if (state.unsubThreads) { state.unsubThreads(); state.unsubThreads = null; }
        showGate();
      }
    });

    window.addEventListener("online", () => setError(dom.composerError, ""));
    setTimeout(() => {
      if (!dom.boot.hidden) {
        dom.boot.hidden = true;
        dom.gate.hidden = false;
      }
    }, 8000);
  }

  // scripts/smoke.mjs sets this hook to exercise the pure helpers outside a browser.
  if (typeof window.__sigmaTestHook === "function") {
    window.__sigmaTestHook({ escapeHtml, inlineMarkdown, renderMarkdown, historyFor, withPrompt, state });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();