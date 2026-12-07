/* Pure orchestration helpers: collaboration modes, context compaction, token estimates, export.
   No DOM and no network, so scripts/test-worker.mjs can test it directly. */
const Engine = (() => {
  const MAX_MESSAGE = 11900;      // the Worker rejects anything over 12000
  const HISTORY_BUDGET = 40000;   // characters of history sent with a follow-up

  const MODES = [
    { id: "parallel", label: "Parallel: everyone answers" },
    { id: "synthesis", label: "Synthesis: answer, then merge" },
    { id: "debate", label: "Debate: answer, critique, merge" },
    { id: "relay", label: "Relay: each improves the last" }
  ];
  const ROLES = ["general", "researcher", "analyst", "coder", "critic", "strategist", "writer"];
  const LENGTHS = ["brief", "standard", "detailed"];

  /* A rough guide (about four characters per token). Actual counts come from the providers. */
  const estimateTokens = (text) => Math.ceil(String(text || "").length / 4);

  /* Lossless for meaning: trims trailing spaces and runs of blank lines, never inside code fences. */
  function compressText(text) {
    return String(text || "")
      .split(/(```[\s\S]*?(?:```|$))/)
      .map((part, i) => (i % 2 ? part : part.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n")))
      .join("")
      .trim();
  }

  function compressMessages(messages) {
    let saved = 0;
    const out = messages.map((m) => {
      const content = compressText(m.content);
      saved += estimateTokens(m.content) - estimateTokens(content);
      return { role: m.role, content };
    });
    return { messages: out, saved };
  }

  /* Splits history that is over budget into the part to summarise and the part to keep verbatim. */
  function splitHistory(history, budget = HISTORY_BUDGET) {
    let size = 0;
    let cut = history.length;
    while (cut > 0 && size + history[cut - 1].content.length <= budget * 0.6) {
      cut -= 1;
      size += history[cut].content.length;
    }
    const total = history.reduce((n, m) => n + m.content.length, 0);
    if (total <= budget) return { older: [], recent: history };
    while (cut < history.length && history[cut].role !== "user") cut += 1;
    return { older: history.slice(0, cut), recent: history.slice(cut) };
  }

  const clip = (text, max) => {
    const value = String(text || "");
    return value.length <= max ? value : value.slice(0, Math.max(0, max - 14)) + "\n[truncated]";
  };

  const quoteAll = (answers, room) =>
    answers.map((a) => `<answer agent="${a.name}">\n${clip(a.text, Math.floor(room / answers.length) - 80)}\n</answer>`).join("\n");

  function summaryPrompt(older) {
    const room = MAX_MESSAGE - 400;
    const body = older.map((m) => `${m.role}: ${clip(m.content, Math.floor(room / older.length) - 12)}`).join("\n");
    return clip("Summarise this earlier conversation for your own later reference. Keep every decision, " +
      "constraint, name, number and open question.\n\n" + body, MAX_MESSAGE);
  }

  function synthesisPrompt(question, answers) {
    const head = `Question:\n${clip(question, 4000)}\n\nAnswers from several agents follow. Write the single best answer: ` +
      "keep what is correct, resolve disagreements and say which side you took, drop unsupported claims.\n\n";
    return clip(head + quoteAll(answers, MAX_MESSAGE - head.length), MAX_MESSAGE);
  }

  function debatePrompt(question, own, others) {
    const head = `Question:\n${clip(question, 3000)}\n\nYour first answer:\n${clip(own, 2500)}\n\n` +
      "Other agents answered below. Point out their mistakes and yours, then give your revised answer.\n\n";
    return clip(head + quoteAll(others, MAX_MESSAGE - head.length), MAX_MESSAGE);
  }

  function relayPrompt(question, previousName, previousText) {
    return clip(`Question:\n${clip(question, 4000)}\n\n${previousName} drafted the answer below. Correct and improve it, ` +
      `and return the full improved answer.\n\n<draft>\n${clip(previousText, 7000)}\n</draft>`, MAX_MESSAGE);
  }

  function toMarkdown(title, turns, nameOf) {
    const out = [`# ${title || "Thread"}`];
    turns.forEach((turn) => {
      out.push(`\n## Prompt\n\n${turn.prompt}`);
      (turn.targets || []).forEach((id) => {
        const r = (turn.replies || {})[id] || {};
        out.push(`\n### ${nameOf(id)}${r.model ? " (" + r.model + ")" : ""}\n\n${r.text || r.error || "No reply."}`);
        (r.sources || []).forEach((s) => out.push(`- ${s.title}: ${s.url}`));
      });
    });
    return out.join("\n") + "\n";
  }

  return {
    MAX_MESSAGE, HISTORY_BUDGET, MODES, ROLES, LENGTHS, estimateTokens, compressText, compressMessages,
    splitHistory, summaryPrompt, synthesisPrompt, debatePrompt, relayPrompt, toMarkdown
  };
})();
