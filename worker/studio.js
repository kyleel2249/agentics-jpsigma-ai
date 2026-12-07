/* Agent settings panel: which agents run, their model and role, reply length, judge, shared
   memory, measured token usage, install button and service worker registration. */
const Studio = (() => {
  const KEY = "sp.studio";
  const USAGE = "sp.usage";
  let models = {};
  let onChange = () => {};
  let installEvent = null;
  const $ = (id) => document.getElementById(id);

  function readJson(key) {
    try { return JSON.parse(localStorage.getItem(key)) || {}; } catch (err) { return {}; }
  }
  function writeJson(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (err) { /* storage blocked */ }
  }

  function settings() {
    const s = readJson(KEY);
    return { agents: s.agents || {}, length: s.length || "brief", judge: s.judge || "claude", memory: Boolean(s.memory), mode: s.mode || "parallel" };
  }

  function update(mutate) {
    const s = settings();
    mutate(s);
    writeJson(KEY, s);
    onChange();
  }

  const config = (id) => ({ enabled: true, model: "", role: "general", ...settings().agents[id] });
  const active = () => AGENTS.filter((a) => config(a.id).enabled);
  const setAgent = (id, patch) => update((s) => { s.agents[id] = { ...config(id), ...patch }; });

  function record(agentId, usage, saved) {
    const all = readJson(USAGE);
    const row = all[agentId] || { calls: 0, input: 0, output: 0, cached: 0, saved: 0 };
    row.calls += 1;
    ["input", "output", "cached"].forEach((k) => { row[k] += (usage && usage[k]) || 0; });
    row.saved += saved || 0;
    all[agentId] = row;
    writeJson(USAGE, all);
  }

  function option(select, value, label, selected) {
    const el = document.createElement("option");
    el.value = value;
    el.textContent = label;
    el.selected = selected;
    select.appendChild(el);
  }

  function picker(label, choices, current, apply) {
    const select = document.createElement("select");
    select.setAttribute("aria-label", label);
    choices.forEach(([value, text]) => option(select, value, text, value === current));
    select.addEventListener("change", () => apply(select.value));
    return select;
  }

  function renderAgents() {
    const list = $("studio-agents");
    list.innerHTML = "";
    AGENTS.forEach((agent) => {
      const c = config(agent.id);
      const li = document.createElement("li");
      li.className = "studio-row";
      const label = document.createElement("label");
      label.className = "studio-check";
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = c.enabled;
      box.addEventListener("change", () => {
        if (!box.checked && active().length === 1) { box.checked = true; return; }
        setAgent(agent.id, { enabled: box.checked });
      });
      const name = document.createElement("span");
      name.textContent = agent.name;
      label.appendChild(box);
      label.appendChild(name);
      li.appendChild(label);
      const available = models[agent.id] || [];
      li.appendChild(picker(agent.name + " model", [["", "Default model"], ...available.map((m) => [m, m])], c.model, (v) => setAgent(agent.id, { model: v })));
      li.appendChild(picker(agent.name + " role", Engine.ROLES.map((r) => [r, r]), c.role, (v) => setAgent(agent.id, { role: v })));
      list.appendChild(li);
    });
  }

  function renderUsage() {
    const all = readJson(USAGE);
    const lines = AGENTS.filter((a) => all[a.id]).map((a) => {
      const r = all[a.id];
      return `${a.name}: ${r.calls} calls, ${r.input} in (${r.cached} cached), ${r.output} out, ~${r.saved} saved`;
    });
    $("studio-usage").textContent = lines.length ? lines.join("\n") : "No usage recorded on this device yet.";
  }

  async function open() {
    const sheet = $("studio-sheet");
    sheet.hidden = false;
    $("agents-btn").setAttribute("aria-expanded", "true");
    renderAgents();
    renderUsage();
    $("studio-close").focus();
    try {
      const data = await Providers.poolStatus();
      data.providers.forEach((p) => { models[p.id] = p.models || []; });
      renderAgents();
      $("studio-note").textContent = "";
    } catch (err) {
      $("studio-note").textContent = "Model list unavailable: " + err.message;
    }
  }

  function close() {
    $("studio-sheet").hidden = true;
    $("agents-btn").setAttribute("aria-expanded", "false");
  }

  function init(handler) {
    onChange = handler || onChange;
    const s = settings();
    $("agents-btn").addEventListener("click", () => ($("studio-sheet").hidden ? open() : close()));
    $("studio-close").addEventListener("click", close);
    const length = $("studio-length");
    Engine.LENGTHS.forEach((l) => option(length, l, l, l === s.length));
    length.addEventListener("change", () => update((x) => { x.length = length.value; }));
    const judge = $("studio-judge");
    AGENTS.forEach((a) => option(judge, a.id, a.name, a.id === s.judge));
    judge.addEventListener("change", () => update((x) => { x.judge = judge.value; }));
    const memory = $("studio-memory");
    memory.checked = s.memory;
    memory.addEventListener("change", () => update((x) => { x.memory = memory.checked; }));
    const mode = $("mode-select");
    Engine.MODES.forEach((m) => option(mode, m.id, m.label, m.id === s.mode));
    mode.addEventListener("change", () => update((x) => { x.mode = mode.value; }));
    $("studio-usage-reset").addEventListener("click", () => { writeJson(USAGE, {}); renderUsage(); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("studio-sheet").hidden) close(); });

    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      installEvent = e;
      $("studio-install").hidden = false;
    });
    $("studio-install").addEventListener("click", async () => {
      if (!installEvent) return;
      installEvent.prompt();
      await installEvent.userChoice;
      installEvent = null;
      $("studio-install").hidden = true;
    });
    // The Android app already ships these files, so it does not need a service worker.
    if (typeof navigator !== "undefined" && "serviceWorker" in navigator && !window.SigmaAndroid && location.protocol === "https:") {
      navigator.serviceWorker.register("sw.js").catch(() => {});
    }
    onChange();
  }

  return { init, settings, config, active, record, close };
})();
