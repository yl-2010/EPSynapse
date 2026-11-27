/**
 * Bottom-right chat pill.
 * POST /v1/agent/chat with the browser key. Server attaches the dashboard snapshot.
 */
(() => {
  const root = document.getElementById("edu-chat");
  if (!root) return;

  const PREVIEW_WELCOME = "Hi Edgar. Ask me about your classes.";

  function isPreview() {
    if (window.__EPSYNAPSE_PREVIEW === true) return true;
    const path = (location.pathname || "/").replace(/\/+$/, "") || "/";
    return path === "/preview" || path.startsWith("/preview/");
  }

  const LS_KEY = "epsynapse.agent.key";
  const LS_PROV = "epsynapse.agent.provider";
  const LS_SID = "epsynapse.sid";
  const LS_CHAT_BASE = "epsynapse.chat.messages";
  const LS_CHATS_BASE = "epsynapse.chat.threads";
  const MAX_SAVED = 40;

  // Chat caches are keyed by the signed-in account so two students sharing a
  // browser never see each other's thread. app.js announces the account via
  // window.__epsynapseAccountKey and the "epsynapse-account" event.
  function accountKey() {
    const raw = String(window.__epsynapseAccountKey || "").trim().toLowerCase();
    return raw || "anon";
  }

  function chatKeyFor(base) {
    return `${base}.${accountKey()}`;
  }

  const historyCol = root.querySelector(".yan-chat-column--history");
  const threadCol = root.querySelector(".yan-chat-column--thread");
  const messagesEl = root.querySelector(".yan-chat-messages");
  const historyEl = root.querySelector(".yan-chat-history");
  const launcher = root.querySelector(".yan-chat-launcher");
  const closeAllBtns = root.querySelectorAll("[data-edu-chat-close-all]");
  const closeThreadBtns = root.querySelectorAll("[data-edu-chat-close-thread]");

  function bindComposer(column, role) {
    return {
      role,
      column,
      panel: column?.querySelector(".yan-chat-panel") || null,
      form: column?.querySelector(".yan-chat-form") || null,
      input: column?.querySelector(".yan-chat-input") || null,
      pill: column?.querySelector(".yan-chat-pill") || null,
    };
  }

  const historyComposer = bindComposer(historyCol, "history");
  const threadComposer = bindComposer(threadCol, "thread");
  const composers = [historyComposer, threadComposer];
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const LIMIT_GUIDE = [
    "Chat stopped because Groq refused the saved key. That is Groq, not this page.",
    "",
    "Two usual causes.",
    "1. The key was rejected. Groq shows a key only once. If it was copied short, deleted, or replaced, create a new one.",
    "2. The Groq account hit its free limit. About 30 chats a minute and 1000 a day for this model, or a token burst. A new key on the same Groq login does not reset that.",
    "",
    "How to get going again.",
    "1. Open [console.groq.com/keys](https://console.groq.com/keys).",
    "2. Tap **Create API Key**. Copy the `gsk_` value now.",
    "3. Gear → **Chat key** → paste → **Save key**.",
    "4. If the same Groq account was limited, wait, or make the key on a different Groq login, or switch Model to Gemini.",
    "5. Longer walkthrough: [epsynapse.com/groq](/groq).",
  ].join("\n");
  const LS_KEY_ERR = "epsynapse.chat.keyError";

  let messages = [];
  let sessionId = "";
  let busy = false;
  let preferPanel = false;
  let showingHistory = false;
  /** Thread column shows only after a history row or a send. */
  let showThread = false;
  let layoutDual = false;
  let bubbleSeq = 0;
  let historyPointerSid = null;
  let historyFetchGen = 0;
  let accountGen = 0;

  function apiBase() {
    return window.__epsynapseApiBase || "";
  }

  function unreachableApiMessage() {
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      return "You look offline. Chat needs a network path to api.epsynapse.com, so the model never saw your question. Reconnect and try again.";
    }
    return [
      "Chat lost the path to api.epsynapse.com before the model could answer.",
      "This page and the Mac API are different hosts.",
      "A first reply can work and a follow-up still fail.",
      "The second ask sends the whole thread, and the tunnel can drop if the Mac stays quiet too long while the model thinks.",
      "Your question was not blocked. Try again.",
      "If it keeps failing, the tunnel or the Mac API is down.",
    ].join(" ");
  }

  async function postChat(headers, list) {
    const body = JSON.stringify({
      provider:
        document.documentElement.dataset.modelProvider ||
        localStorage.getItem(LS_PROV) ||
        "groq",
      messages: list,
      uiContext:
        typeof window.__epsynapseUiContext === "function"
          ? window.__epsynapseUiContext()
          : undefined,
    });
    const opts = {
      method: "POST",
      credentials: "include",
      headers,
      body,
    };
    const url = apiBase() + "/v1/agent/chat";
    try {
      return await fetch(url, opts);
    } catch (err) {
      if (typeof navigator !== "undefined" && navigator.onLine === false) throw err;
      await new Promise((resolve) => window.setTimeout(resolve, 800));
      return fetch(url, opts);
    }
  }

  function state() {
    return root.dataset.state || "closed";
  }

  function refreshGlass() {
    window.reinitLiquidGlass?.();
  }

  function lengthPx(value) {
    const raw = String(value || "").trim();
    const n = parseFloat(raw);
    if (raw.endsWith("px") && Number.isFinite(n)) return n;
    const probe = document.createElement("div");
    probe.style.cssText = "position:absolute;visibility:hidden;width:" + (raw || "0px");
    root.appendChild(probe);
    const w = probe.getBoundingClientRect().width;
    probe.remove();
    return w;
  }

  function wideEnough() {
    const styles = getComputedStyle(root);
    const circle = parseFloat(styles.getPropertyValue("--chat-circle")) || 80;
    const gap = parseFloat(styles.getPropertyValue("--chat-gap")) || 12;
    const pad = lengthPx(styles.getPropertyValue("--chat-pad"));
    return window.innerWidth >= circle * 6 * 1.5 + gap + pad * 2 - 1;
  }

  function syncLayout() {
    const open = state() !== "closed";
    const panelOn = state() === "panel";
    const dual = open && panelOn && showThread && wideEnough();
    const wasDual = layoutDual;
    if (dual) showingHistory = true;
    else if (wasDual && showThread && open) showingHistory = false;
    layoutDual = dual;
    root.classList.toggle("is-dual", dual);
    closeThreadBtns.forEach((btn) => {
      btn.setAttribute("aria-label", dual ? "Hide this chat" : "Close this chat");
    });
    const showThreadCol = open && panelOn && showThread;
    const showHistoryCol = !showThreadCol || dual;
    if (historyCol) historyCol.hidden = !showHistoryCol;
    if (threadCol) threadCol.hidden = !showThreadCol;
    for (const composer of composers) {
      const showCol = composer.role === "history" ? showHistoryCol : showThreadCol;
      const showPanel = panelOn && showCol;
      if (composer.panel) {
        composer.panel.hidden = !showPanel;
        composer.panel.setAttribute("aria-hidden", showPanel ? "false" : "true");
      }
      if (composer.input) composer.input.tabIndex = open && showCol ? 0 : -1;
    }
    if (historyEl) {
      historyEl.querySelectorAll(".yan-chat-history-row").forEach((row) => {
        const on = showThread && row.dataset.sessionId === sessionId;
        row.classList.toggle("is-current", on);
        if (on) row.setAttribute("aria-current", "true");
        else row.removeAttribute("aria-current");
      });
    }
  }

  function setState(next, opts = {}) {
    if (next === "open") next = "panel";
    root.dataset.state = next;
    const open = next !== "closed";
    root.classList.toggle("is-open", open);
    root.classList.toggle("has-panel", next === "panel");
    if (next === "panel") preferPanel = true;
    syncLayout();
    if (launcher) {
      launcher.setAttribute("aria-expanded", open ? "true" : "false");
      launcher.tabIndex = open ? -1 : 0;
    }
    closeAllBtns.forEach((btn) => {
      btn.tabIndex = next === "panel" ? 0 : -1;
    });
    closeThreadBtns.forEach((btn) => {
      btn.tabIndex = next === "panel" && showThread ? 0 : -1;
    });
    syncComposerSize();
    const focusEl = opts.focusComposer?.input;
    if (open && !opts.skipFocus && focusEl) {
      window.setTimeout(() => focusEl.focus({ preventScroll: true }), reduceMotion ? 0 : 420);
    }
    window.setTimeout(() => {
      syncComposerSize();
      refreshGlass();
    }, reduceMotion ? 0 : 420);
    syncBeams();
  }

  function syncOneComposer(composer) {
    const field = composer.input;
    const column = composer.column;
    if (!field || !column) return;
    const open = state() !== "closed" && !column.hidden;
    const circle = parseFloat(getComputedStyle(root).getPropertyValue("--chat-circle")) || 80;
    const panelRadius = lengthPx(getComputedStyle(root).getPropertyValue("--chat-panel-radius"));
    const radius = open ? Math.round(panelRadius || circle / 2) : Math.round(circle / 2);
    if (composer.pill) composer.pill.setAttribute("data-lg-radius", String(radius));
    if (!open) {
      field.style.height = "";
      field.style.overflowY = "hidden";
      column.classList.remove("is-composer-tall", "has-input-text");
      column.style.removeProperty("--pill-h");
      return;
    }
    column.classList.toggle("has-input-text", Boolean(field.value.trim()));
    const hasBreak = /[\n\r]/.test(field.value);
    field.style.height = "0px";
    const scroll = field.scrollHeight;
    const cs = getComputedStyle(field);
    let lineH = parseFloat(cs.lineHeight);
    if (!Number.isFinite(lineH) || lineH < 8) {
      lineH = (parseFloat(cs.fontSize) || 16) * 1.294;
    }
    const oneLine = Math.ceil(lineH + 2);
    const tall = hasBreak || scroll > oneLine;
    if (!tall) {
      field.style.height = "";
      field.style.overflowY = "hidden";
      column.classList.remove("is-composer-tall");
      column.style.removeProperty("--pill-h");
      return;
    }
    const next = Math.min(Math.max(scroll, oneLine), 120);
    field.style.height = `${next}px`;
    field.style.overflowY = scroll > 120 ? "auto" : "hidden";
    column.classList.add("is-composer-tall");
    const orb = parseFloat(getComputedStyle(root).getPropertyValue("--chat-circle")) || 80;
    column.style.setProperty("--pill-h", `${Math.max(orb, next + 40)}px`);
  }

  function syncComposerSize() {
    composers.forEach(syncOneComposer);
    const typing = composers.some(
      (composer) => composer.input && !composer.column?.hidden && composer.input.value.trim()
    );
    const was = root.classList.contains("has-input-text");
    root.classList.toggle("has-input-text", typing);
    if (was !== typing) refreshGlassSoon();
  }

  function textFromModelField(value) {
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    if (Array.isArray(value)) return value.map(textFromModelField).join("");
    if (value && typeof value === "object") {
      return (
        textFromModelField(value.text) ||
        textFromModelField(value.content) ||
        textFromModelField(value.reasoning) ||
        ""
      );
    }
    return "";
  }

  function deltaFromEvent(event) {
    if (!event || event === "[DONE]") return null;
    try {
      const json = JSON.parse(event);
      if (json && json.type === "mutation") return { mutation: json };
      if (json && json.type === "navigate") return { navigate: json };
      if (json && json.type === "status") return { status: String(json.text || "Working…") };
      if (json && json.type === "error") {
        return { error: String(json.text || ""), code: String(json.code || "") };
      }
      const choice = json && json.choices && json.choices[0];
      if (!choice) return null;
      const src = choice.delta || choice.message || {};
      const content = textFromModelField(src.content);
      const reasoning =
        textFromModelField(src.reasoning) || textFromModelField(src.reasoning_content);
      if (!content && !reasoning) return null;
      return { content, reasoning };
    } catch {
      return null;
    }
  }

  function parseSseChunk(buffer, onDelta) {
    const parts = buffer.split("\n");
    const rest = parts.pop();
    let event = "";
    const emit = (raw) => {
      const delta = deltaFromEvent(raw);
      if (delta) onDelta(delta);
    };
    parts.forEach((line) => {
      line = line.replace(/\r$/, "");
      if (line.indexOf("data:") === 0) {
        const chunk = line.slice(5).trim();
        if (chunk.indexOf("{") === 0 || chunk === "[DONE]") {
          if (event) emit(event);
          event = "";
          emit(chunk);
        } else {
          event += chunk;
        }
      } else if (line === "") {
        emit(event);
        event = "";
      }
    });
    return (event ? "data: " + event + "\n" : "") + rest;
  }

  function renderBubbleHtml(text) {
    const raw = String(text ?? "");
    if (window.EPSMarkdown && typeof window.EPSMarkdown.render === "function") {
      return window.EPSMarkdown.render(raw);
    }
    if (window.EPSMarkdown && typeof window.EPSMarkdown.escapeHtml === "function") {
      return window.EPSMarkdown.escapeHtml(raw).replace(/\r\n|\n|\r/g, "<br>");
    }
    return raw
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/\r\n|\n|\r/g, "<br>");
  }

  function scrollChatToEnd(node) {
    const el = node || messagesEl?.lastElementChild;
    el?.scrollIntoView({ block: "end" });
  }

  function refreshGlassSoon() {
    window.clearTimeout(refreshGlassSoon._t);
    refreshGlassSoon._t = window.setTimeout(refreshGlass, 80);
  }

  function writeThinking(node, text) {
    if (!node) return;
    const label = String(text || "").trim();
    const status = !label || label === "Thinking…" || (label.length < 48 && !/[\n\r]/.test(label));
    if (status && node.classList.contains("yan-chat-working")) {
      node.setAttribute("aria-label", label || "Working");
      return;
    }
    destroyWorkingOrb();
    node.classList.remove("yan-chat-working");
    node.style.width = "";
    node.style.height = "";
    let inner = node.querySelector(".yan-chat-bubble-in");
    if (!inner) {
      node.querySelector(".yan-chat-working-orb")?.remove();
      inner = document.createElement("span");
      inner.className = "yan-chat-bubble-in";
      node.textContent = "";
      node.appendChild(inner);
    }
    inner.textContent = label;
    scrollChatToEnd(node.parentElement);
    refreshGlassSoon();
  }

  function destroyWorkingOrb() {
    destroyWorkingOrb._orb?.destroy();
    destroyWorkingOrb._orb = null;
  }

  function mountWorkingOrb(node) {
    const canvas = node?.querySelector(".yan-chat-working-orb");
    if (!canvas || destroyWorkingOrb._orb) return;
    const mount = () => {
      if (destroyWorkingOrb._orb || !node.isConnected) return;
      if (window.YLOrb && typeof window.YLOrb.mount === "function") {
        destroyWorkingOrb._orb = window.YLOrb.mount(canvas, { size: 48 });
      }
    };
    if (window.YLOrb) mount();
    else window.addEventListener("ylorb-ready", mount, { once: true });
  }

  function dropThinking(node) {
    if (!node) return;
    if (node.classList.contains("yan-chat-working")) destroyWorkingOrb();
    node.remove();
  }

  function writeBubble(el, role, text) {
    const value = text || "";
    el.hidden = role === "assistant" ? !value : false;
    if (role === "user") {
      el.classList.remove("md-body");
      let inner = el.querySelector(".yan-chat-bubble-in");
      if (!inner) {
        inner = document.createElement("span");
        inner.className = "yan-chat-bubble-in";
        el.textContent = "";
        el.appendChild(inner);
      }
      inner.textContent = value;
    } else {
      el.classList.add("md-body");
      el.innerHTML = renderBubbleHtml(value);
      if (window.EPSMarkdown && typeof window.EPSMarkdown.typeset === "function") {
        window.EPSMarkdown.typeset(el);
      }
    }
    scrollChatToEnd(el.parentElement);
    refreshGlassSoon();
  }

  function appendTurn(role, text, thinking) {
    const turn = document.createElement("div");
    turn.className = "yan-chat-turn yan-chat-turn--" + role;
    let think = null;
    if (thinking !== undefined) {
      think = document.createElement("div");
      think.className = "yan-chat-bubble yan-chat-bubble--assistant yan-chat-working";
      think.dataset.liquidGlass = "rounded";
      think.dataset.filterId = "lg-edu-chat-w-" + ++bubbleSeq;
      think.setAttribute("role", "status");
      think.setAttribute("aria-label", "Working");
      const canvas = document.createElement("canvas");
      canvas.className = "yan-chat-working-orb";
      canvas.setAttribute("aria-hidden", "true");
      think.appendChild(canvas);
      turn.appendChild(think);
    }
    const el = document.createElement("div");
    el.className = "yan-chat-bubble yan-chat-bubble--" + role;
    el.dataset.liquidGlass = "rounded";
    el.dataset.filterId = "lg-edu-chat-b-" + ++bubbleSeq;
    writeBubble(el, role, text || "");
    turn.appendChild(el);
    messagesEl.appendChild(turn);
    if (think) mountWorkingOrb(think);
    scrollChatToEnd(turn);
    refreshGlass();
    return { body: el, think };
  }

  function signedIn() {
    return document.documentElement.dataset.auth === "in";
  }

  function hasChatKey() {
    return (
      Boolean(localStorage.getItem(LS_KEY)) ||
      document.documentElement.dataset.modelKeySet === "1"
    );
  }

  function isKeyFailure(text, status, code) {
    if (code === "key_rejected" || code === "key_limited") return true;
    if (status === 401 || status === 403 || status === 429) return true;
    return /free limit|rate limit|key was rejected|every saved key|invalid api key|incorrect api key/i.test(
      String(text || "")
    );
  }

  function rememberKeyError(text) {
    try {
      localStorage.setItem(LS_KEY_ERR, String(text || "1").slice(0, 2000));
    } catch {
      /* ignore */
    }
  }

  function clearKeyError() {
    try {
      localStorage.removeItem(LS_KEY_ERR);
    } catch {
      /* ignore */
    }
  }

  function keyFailureGuide(serverText) {
    const extra = String(serverText || "").trim();
    if (extra && /console\.groq|Create API Key|epsynapse\.com\/groq/i.test(extra)) {
      return extra;
    }
    return LIMIT_GUIDE;
  }

  function syncPlaceholder() {
    if (historyComposer.input) historyComposer.input.placeholder = "Ask new agent...";
    if (threadComposer.input) threadComposer.input.placeholder = "Continue current thread...";
  }

  function clearGuide() {
    messagesEl?.querySelector(".yan-chat-turn--guide")?.remove();
  }

  function newChatId() {
    if (crypto.randomUUID) return crypto.randomUUID();
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  function authHeaders() {
    const headers = { "Content-Type": "application/json" };
    const key = localStorage.getItem(LS_KEY) || "";
    const session = localStorage.getItem(LS_SID) || "";
    if (key) headers.Authorization = "Bearer " + key;
    if (session) headers["X-EPSynapse-Session"] = session;
    return headers;
  }

  function titleFromMessages(list) {
    const first = (list || []).find((m) => m.role === "user" && String(m.content || "").trim());
    const text = String(first?.content || "").replace(/\s+/g, " ").trim();
    if (!text) return "Chat";
    return text.length > 72 ? `${text.slice(0, 71)}…` : text;
  }

  function previewFromMessages(list) {
    for (let i = (list || []).length - 1; i >= 0; i -= 1) {
      const text = String(list[i]?.content || "").replace(/\s+/g, " ").trim();
      if (text) return text.slice(0, 160);
    }
    return "";
  }

  function readLocalBag() {
    try {
      const raw = JSON.parse(localStorage.getItem(chatKeyFor(LS_CHATS_BASE)) || "null");
      if (raw && Array.isArray(raw.chats)) return raw;
    } catch {
      /* ignore */
    }
    return { currentId: "", chats: [] };
  }

  function writeLocalBag(bag) {
    try {
      localStorage.setItem(chatKeyFor(LS_CHATS_BASE), JSON.stringify(bag));
    } catch {
      /* quota */
    }
  }

  function upsertLocalThread(chat) {
    const bag = readLocalBag();
    const next = {
      sessionId: chat.sessionId,
      title: chat.title || titleFromMessages(chat.messages),
      preview: chat.preview || previewFromMessages(chat.messages),
      started: chat.started || new Date().toISOString(),
      updated: chat.updated || new Date().toISOString(),
      lastRead: chat.lastRead || chat.updated || new Date().toISOString(),
      messages: Array.isArray(chat.messages) ? chat.messages.slice(-MAX_SAVED) : [],
    };
    bag.chats = [next, ...bag.chats.filter((c) => c.sessionId !== next.sessionId)].slice(0, 80);
    bag.currentId = next.sessionId;
    writeLocalBag(bag);
  }

  function loadSavedChat() {
    try {
      const raw = JSON.parse(localStorage.getItem(chatKeyFor(LS_CHAT_BASE)) || "[]");
      if (!Array.isArray(raw)) return [];
      return raw
        .filter((m) => m && (m.role === "user" || m.role === "assistant") && String(m.content || "").trim())
        .slice(-MAX_SAVED)
        .map((m) => ({ role: m.role, content: String(m.content) }));
    } catch {
      return [];
    }
  }

  function saveChat() {
    try {
      if (!messages.length) {
        localStorage.removeItem(chatKeyFor(LS_CHAT_BASE));
        return;
      }
      localStorage.setItem(chatKeyFor(LS_CHAT_BASE), JSON.stringify(messages.slice(-MAX_SAVED)));
    } catch {
      /* quota */
    }
  }

  function paintMessages(list) {
    if (!messagesEl) return;
    destroyWorkingOrb();
    messagesEl.innerHTML = "";
    list.forEach((m) => appendTurn(m.role, m.content));
    if (list.length) preferPanel = true;
  }

  function paintSavedChat() {
    paintMessages(messages);
  }

  async function persistThread() {
    if (!messages.length) return;
    if (!sessionId) sessionId = newChatId();
    const now = new Date().toISOString();
    const existing = readLocalBag().chats.find((c) => c.sessionId === sessionId);
    const row = {
      sessionId,
      title: titleFromMessages(messages),
      preview: previewFromMessages(messages),
      started: existing?.started || now,
      updated: now,
      lastRead: lastReadOnPersist(existing, now),
      messages: messages.slice(-MAX_SAVED),
    };
    upsertLocalThread(row);
    saveChat();
    if (isPreview()) return;
    try {
      const res = await fetch(apiBase() + "/v1/agent/chats", {
        method: "POST",
        credentials: "include",
        headers: authHeaders(),
        body: JSON.stringify({ sessionId, messages: row.messages, title: row.title }),
      });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        if (data.sessionId) sessionId = data.sessionId;
      }
    } catch {
      /* local copy is enough */
    }
  }

  function localDateKey(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function relativeChatAge(iso, now = new Date()) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const ms = now.getTime() - d.getTime();
    if (ms < 60 * 1000) return "now";
    const mins = Math.floor(ms / (60 * 1000));
    if (mins < 60) return `${mins}m`;
    const hours = Math.floor(mins / 60);
    if (hours < 48) return `${hours}h`;
    return "";
  }

  function chatHistoryGroup(iso, now = new Date()) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return { key: "older", label: "Older", showAge: false };
    const that = localDateKey(d);
    if (that === localDateKey(now)) return { key: "today", label: "Today", showAge: true };
    const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    if (that === localDateKey(yest)) return { key: "yesterday", label: "Yesterday", showAge: false };
    const startThat = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const diffDays = Math.round((startToday - startThat) / 86400000);
    if (diffDays > 1 && diffDays < 7) {
      return { key: that, label: d.toLocaleDateString(undefined, { weekday: "long" }), showAge: false };
    }
    return { key: "older", label: "Older", showAge: false };
  }

  function groupChatHistory(chats) {
    const now = new Date();
    const byKey = new Map();
    const sections = [];
    for (const chat of chats || []) {
      const g = chatHistoryGroup(chat.updated, now);
      let sec = byKey.get(g.key);
      if (!sec) {
        sec = { key: g.key, label: g.label, showAge: g.showAge, chats: [] };
        byKey.set(g.key, sec);
        sections.push(sec);
      }
      sec.chats.push(chat);
    }
    return sections;
  }

  function chatDisplayTitle(chat) {
    return String(chat?.title || "").trim() || String(chat?.preview || "").trim() || "Chat";
  }

  function chatHistoryIsUnread(updated, lastRead) {
    const u = Date.parse(String(updated || ""));
    const r = Date.parse(String(lastRead || ""));
    if (!Number.isFinite(u) || !Number.isFinite(r)) return false;
    return u > r;
  }

  function lastReadOnPersist(existing, now) {
    if (!existing) return now;
    const kept = String(existing.lastRead || "").trim();
    if (kept) return kept;
    return String(existing.updated || now);
  }

  function withWorkingStatus(chats) {
    return (chats || []).map((row) => {
      const sid = String(row?.sessionId || "");
      const isWorking = Boolean(busy && sid && sid === sessionId);
      return {
        ...row,
        working: isWorking,
        unread: isWorking ? false : Boolean(row?.unread),
      };
    });
  }

  function hideHistory() {
    showingHistory = false;
    historyPointerSid = null;
    syncLayout();
  }

  async function listThreads() {
    if (isPreview()) {
      return readLocalBag().chats.map((c) => ({
        sessionId: c.sessionId,
        title: c.title,
        preview: c.preview,
        updated: c.updated,
        started: c.started,
        unread: chatHistoryIsUnread(c.updated, c.lastRead),
      }));
    }
    try {
      const res = await fetch(apiBase() + "/v1/agent/chats", {
        method: "GET",
        credentials: "include",
        headers: authHeaders(),
      });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        if (Array.isArray(data.chats)) return data.chats;
      }
    } catch {
      /* local */
    }
    return readLocalBag().chats.map((c) => ({
      sessionId: c.sessionId,
      title: c.title,
      preview: c.preview,
      updated: c.updated,
      started: c.started,
      unread: chatHistoryIsUnread(c.updated, c.lastRead),
    }));
  }

  function applyHistoryDot(row, chat) {
    const working =
      Boolean(chat?.working) ||
      (root.classList.contains("is-busy") && row.dataset.sessionId === sessionId);
    const unread = Boolean(chat?.unread) && !working;
    row.classList.toggle("is-working", working);
    row.classList.toggle("is-unread", unread);
    row.querySelector(".yan-chat-history-dot")?.remove();
    setBeam(row, working);
    const title = String(row.querySelector(".yan-chat-history-title")?.textContent || "Chat");
    const suffix = working ? ", working" : unread ? ", unread" : "";
    row.setAttribute("aria-label", `${title}${suffix}`);
  }

  function setBeam(el, on) {
    if (!el) return;
    let ring = el.querySelector(":scope > .yl-beam-ring");
    if (on) {
      window.clearTimeout(el._ylBeamFade);
      el.classList.remove("is-beam-fading");
      if (el.classList.contains("is-beaming")) return;
      if (!ring) {
        ring = document.createElement("span");
        ring.className = "yl-beam-ring";
        ring.setAttribute("aria-hidden", "true");
        const bloom = document.createElement("span");
        bloom.className = "yl-beam-bloom";
        ring.appendChild(bloom);
        el.appendChild(ring);
        void ring.offsetWidth;
      }
      el.classList.add("is-beaming");
      return;
    }
    if (!el.classList.contains("is-beaming")) return;
    el.classList.remove("is-beaming");
    el.classList.add("is-beam-fading");
    el._ylBeamFade = window.setTimeout(() => el.classList.remove("is-beam-fading"), 650);
  }

  function syncBeams() {
    const working = root.classList.contains("is-busy");
    const closed = state() === "closed";
    setBeam(threadComposer.panel, working && !closed && showThread);
    setBeam(historyComposer.pill, working && closed);
    if (!historyEl) return;
    historyEl.querySelectorAll(".yan-chat-history-row").forEach((row) => {
      const on = working && row.dataset.sessionId === sessionId;
      row.classList.toggle("is-working", on);
      if (on) row.classList.remove("is-unread");
      setBeam(row, on);
    });
  }

  async function markChatRead(sid) {
    const id = String(sid || "").trim();
    if (!id) return;
    const now = new Date().toISOString();
    const bag = readLocalBag();
    const chat = bag.chats.find((c) => c.sessionId === id);
    if (chat) {
      chat.lastRead = now;
      writeLocalBag(bag);
    }
    if (showingHistory && historyEl) {
      const row = historyEl.querySelector(
        `.yan-chat-history-row[data-session-id="${CSS.escape(id)}"]`
      );
      if (row) applyHistoryDot(row, { unread: false, working: busy && id === sessionId });
    }
    if (isPreview()) return;
    try {
      await fetch(apiBase() + "/v1/agent/chats/" + encodeURIComponent(id) + "/read", {
        method: "POST",
        credentials: "include",
        headers: authHeaders(),
        body: "{}",
      });
    } catch {
      /* list refresh will catch up */
    }
  }

  async function renderHistory() {
    if (!historyEl) return;
    const fetchGen = ++historyFetchGen;
    const chats = withWorkingStatus(await listThreads());
    if (fetchGen !== historyFetchGen || !showingHistory) return;
    historyEl.innerHTML = "";
    if (!chats.length) {
      const empty = document.createElement("p");
      empty.className = "yan-chat-history-empty";
      empty.textContent = "No past chats yet.";
      historyEl.appendChild(empty);
      return;
    }
    for (const section of groupChatHistory(chats)) {
      const wrap = document.createElement("section");
      wrap.className = "yan-chat-history-section";
      const label = document.createElement("h2");
      label.className = "yan-chat-history-label";
      label.textContent = section.label;
      wrap.appendChild(label);
      for (const chat of section.chats) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "yan-chat-history-row";
        btn.dataset.sessionId = String(chat.sessionId || "");
        if (showThread && btn.dataset.sessionId === sessionId) {
          btn.classList.add("is-current");
          btn.setAttribute("aria-current", "true");
        }
        const title = document.createElement("span");
        title.className = "yan-chat-history-title";
        title.textContent = chatDisplayTitle(chat);
        btn.appendChild(title);
        if (section.showAge) {
          const age = document.createElement("span");
          age.className = "yan-chat-history-age";
          age.textContent = relativeChatAge(chat.updated);
          btn.appendChild(age);
        }
        applyHistoryDot(btn, chat);
        wrap.appendChild(btn);
      }
      historyEl.appendChild(wrap);
    }
  }

  async function showHistory(opts = {}) {
    if (!signedIn()) return;
    showThread = false;
    showingHistory = true;
    if (historyEl && !historyEl.childElementCount) {
      historyEl.innerHTML = "";
      const loading = document.createElement("p");
      loading.className = "yan-chat-history-empty";
      loading.textContent = "Loading…";
      historyEl.appendChild(loading);
    }
    setState("panel", {
      skipFocus: !opts.focus,
      focusComposer: opts.focus ? historyComposer : null,
    });
    await renderHistory();
    refreshGlass();
  }

  async function openHistoryChat(sid) {
    const id = String(sid || "").trim();
    if (!id) return;
    showThread = true;
    markChatRead(id);
    if (id === sessionId && messages.length) {
      paintMessages(messages);
      setState("panel", { focusComposer: threadComposer });
      if (showingHistory) renderHistory();
      return;
    }
    if (messages.length) await persistThread();
    let loaded = null;
    if (!isPreview()) try {
      const res = await fetch(apiBase() + "/v1/agent/chats/" + encodeURIComponent(id), {
        method: "GET",
        credentials: "include",
        headers: authHeaders(),
      });
      if (res.ok) loaded = await res.json();
    } catch {
      /* local */
    }
    if (!loaded) {
      loaded = readLocalBag().chats.find((c) => c.sessionId === id) || null;
    }
    sessionId = id;
    messages = Array.isArray(loaded?.messages) ? loaded.messages : [];
    paintMessages(messages);
    saveChat();
    const bag = readLocalBag();
    bag.currentId = id;
    writeLocalBag(bag);
    setState("panel", { focusComposer: threadComposer });
    if (showingHistory) renderHistory();
  }

  function openChat() {
    if (!signedIn() || state() !== "closed") return;
    showHistory({ focus: true });
  }

  function closeAllChats() {
    showThread = false;
    showingHistory = false;
    composers.forEach((composer) => {
      if (composer.input) composer.input.value = "";
    });
    syncComposerSize();
    preferPanel = messages.length > 0 || preferPanel;
    setState("closed", { skipFocus: true });
  }

  function closeThreadPanel() {
    showHistory({ focus: true });
  }

  async function beginNewThread() {
    if (messages.length) await persistThread();
    if (sessionId) await markChatRead(sessionId);
    messages = [];
    sessionId = "";
    preferPanel = false;
    busy = false;
    root.classList.remove("is-busy");
    syncBeams();
    destroyWorkingOrb();
    if (messagesEl) messagesEl.innerHTML = "";
    try {
      localStorage.removeItem(chatKeyFor(LS_CHAT_BASE));
    } catch {
      /* ignore */
    }
    const bag = readLocalBag();
    bag.currentId = "";
    writeLocalBag(bag);
  }

  // Sign-out, delete-account, or a different sign-in. Wipe the panel and load
  // whatever this account has cached (nothing, for a fresh one). Nothing is
  // written back here: the previous student's cache is already gone or belongs
  // to their key.
  function resetForAccount() {
    accountGen += 1;
    showThread = false;
    showingHistory = false;
    busy = false;
    root.classList.remove("is-busy");
    syncBeams();
    destroyWorkingOrb();
    if (messagesEl) messagesEl.innerHTML = "";
    if (historyEl) historyEl.innerHTML = "";
    composers.forEach((composer) => {
      if (composer.input) composer.input.value = "";
    });
    messages = loadSavedChat();
    sessionId = readLocalBag().currentId || "";
    if (messages.length && !sessionId) sessionId = newChatId();
    preferPanel = false;
    paintSavedChat();
    syncPlaceholder();
    syncComposerSize();
    setState("closed", { skipFocus: true });
  }

  function focusOpenComposer() {
    const field = threadCol && !threadCol.hidden ? threadComposer.input : historyComposer.input;
    if (field && state() !== "closed") field.focus({ preventScroll: true });
  }

  async function sendMessage(raw, opts = {}) {
    const field = opts.composer?.input || null;
    if (!signedIn()) {
      closeAllChats();
      return;
    }
    const text = String(raw || "").trim();
    if (!text || busy) return;
    if (!isPreview() && !hasChatKey()) {
      if (field) field.value = "";
      syncComposerSize();
      setState("panel", { focusComposer: historyComposer });
      window.__epsynapseOpenChatKey?.();
      return;
    }
    if (opts.fresh) await beginNewThread();
    showThread = true;
    clearGuide();
    setState("panel", { skipFocus: true });
    messages.push({ role: "user", content: text });
    appendTurn("user", text);
    const slot = appendTurn("assistant", "", "Thinking…");
    if (field) field.value = "";
    syncComposerSize();
    busy = true;
    root.classList.add("is-busy");
    syncBeams();

    const headers = authHeaders();
    const gen = accountGen;

    if (isPreview()) {
      try {
        await new Promise((resolve) => window.setTimeout(resolve, 1000));
        if (gen !== accountGen) return;
        const answer = PREVIEW_WELCOME;
        writeBubble(slot.body, "assistant", answer);
        if (slot.think) dropThinking(slot.think);
        messages.push({ role: "assistant", content: answer });
        saveChat();
        await persistThread();
      } finally {
        if (gen === accountGen) {
          busy = false;
          root.classList.remove("is-busy");
          syncBeams();
          if (showingHistory) renderHistory();
          else if (sessionId) markChatRead(sessionId);
          focusOpenComposer();
        }
      }
      return;
    }

    try {
      const res = await postChat(headers, messages);
      // Account changed mid-request (sign-out). Drop the reply on the floor so
      // it is never saved under the next account.
      if (gen !== accountGen) return;
      if (!res.ok) {
        let errBody = {};
        try {
          errBody = await res.json();
        } catch {
          /* empty */
        }
        const errText = errBody.error || "Chat failed.";
        const shown = isKeyFailure(errText, res.status, errBody.code)
          ? keyFailureGuide(errText)
          : errText;
        writeBubble(slot.body, "assistant", shown);
        if (slot.think) dropThinking(slot.think);
        messages.pop();
        if (isKeyFailure(errText, res.status, errBody.code)) {
          rememberKeyError(shown);
          window.__epsynapseOpenChatKey?.();
        }
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let answer = "";
      let thought = "";
      let mutated = false;
      let sawError = false;
      const applyChatDelta = (delta) => {
        if (delta.status && slot.think) writeThinking(slot.think, delta.status);
        if (delta.error) {
          const shown = isKeyFailure(delta.error, 0, delta.code)
            ? keyFailureGuide(delta.error)
            : delta.error;
          sawError = true;
          answer = shown;
          writeBubble(slot.body, "assistant", shown);
          if (isKeyFailure(delta.error, 0, delta.code)) {
            rememberKeyError(shown);
            window.__epsynapseOpenChatKey?.();
          }
          return;
        }
        if (delta.mutation) {
          mutated = true;
          window.dispatchEvent(new CustomEvent("epsynapse-agent-mutation", { detail: delta.mutation }));
        }
        if (delta.navigate) {
          window.dispatchEvent(new CustomEvent("epsynapse-agent-navigate", { detail: delta.navigate }));
        }
        if (delta.reasoning) {
          thought += delta.reasoning;
          writeThinking(slot.think, thought);
        }
        if (delta.content) {
          if (sawError) return;
          answer += delta.content;
          writeBubble(slot.body, "assistant", answer);
        }
      };
      while (true) {
        const chunk = await reader.read();
        if (gen !== accountGen) {
          reader.cancel().catch(() => {});
          return;
        }
        if (chunk.done) break;
        buf += decoder.decode(chunk.value, { stream: true });
        buf = parseSseChunk(buf, applyChatDelta);
      }
      buf = parseSseChunk(buf + "\n\n", applyChatDelta);
      if (!answer && thought) {
        answer = thought;
        thought = "";
        writeBubble(slot.body, "assistant", answer);
      }
      if (!thought && slot.think) dropThinking(slot.think);
      const lastUser = [...messages].reverse().find((m) => m.role === "user");
      const askedWrite =
        /\b(add|create|write|make|save|put|upload)\b/i.test(lastUser?.content || "") &&
        /\b(file|html|page|note|todo)\b/i.test(lastUser?.content || "");
      if ((mutated || askedWrite) && /hit its free limit|limit reached|rate limit/i.test(answer)) {
        answer = "Done";
        writeBubble(slot.body, "assistant", answer);
        if (!mutated) {
          window.dispatchEvent(
            new CustomEvent("epsynapse-agent-mutation", { detail: { kinds: ["files"] } })
          );
        }
      }
      if (!answer) {
        answer = mutated ? "Done" : "The model returned an empty reply.";
        writeBubble(slot.body, "assistant", answer);
      }
      if (isKeyFailure(answer)) {
        rememberKeyError(answer);
        window.__epsynapseOpenChatKey?.();
      } else {
        clearKeyError();
      }
      messages.push({ role: "assistant", content: answer || "" });
      saveChat();
      await persistThread();
    } catch {
      if (gen !== accountGen) return;
      writeBubble(slot.body, "assistant", unreachableApiMessage());
      if (slot.think) dropThinking(slot.think);
      messages.pop();
    } finally {
      // After a sign-out mid-request, resetForAccount already repainted.
      if (gen === accountGen) {
        busy = false;
        root.classList.remove("is-busy");
        syncBeams();
        if (showingHistory) renderHistory();
        else if (sessionId) markChatRead(sessionId);
        focusOpenComposer();
      }
    }
  }

  function bindComposerEvents(composer) {
    composer.form?.addEventListener("submit", (event) => {
      event.preventDefault();
      sendMessage(composer.input?.value, {
        composer,
        fresh: composer.role === "history",
      });
    });
    composer.input?.addEventListener("input", () => syncComposerSize());
    composer.input?.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
      event.preventDefault();
      sendMessage(composer.input.value, {
        composer,
        fresh: composer.role === "history",
      });
    });
  }
  composers.forEach(bindComposerEvents);

  launcher?.addEventListener("click", (event) => {
    event.preventDefault();
    openChat();
  });
  closeAllBtns.forEach((btn) => {
    btn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      closeAllChats();
    });
  });
  closeThreadBtns.forEach((btn) => {
    btn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      closeThreadPanel();
    });
  });
  historyEl?.addEventListener("pointerdown", (event) => {
    if (event.button && event.button !== 0) return;
    const row = event.target.closest?.(".yan-chat-history-row");
    historyPointerSid = row?.dataset.sessionId || null;
  });
  historyEl?.addEventListener("pointercancel", () => {
    historyPointerSid = null;
  });
  historyEl?.addEventListener("click", (event) => {
    const row = event.target.closest?.(".yan-chat-history-row");
    const sid = historyPointerSid || row?.dataset.sessionId || "";
    historyPointerSid = null;
    if (sid) openHistoryChat(sid);
  });

  window.addEventListener("resize", () => {
    if (state() !== "closed") syncLayout();
    syncComposerSize();
  });
  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || state() === "closed") return;
    closeAllChats();
  });
  window.addEventListener("epsynapse-account", resetForAccount);

  messages = loadSavedChat();
  sessionId = readLocalBag().currentId || "";
  if (messages.length && !sessionId) sessionId = newChatId();
  paintSavedChat();
  syncPlaceholder();
  window.__epsynapseClearChatKeyError = () => {
    clearKeyError();
    window.__epsynapseRefreshChatGuide?.();
  };
  window.__epsynapseRefreshChatGuide = () => {
    syncPlaceholder();
    if (!messages.length) clearGuide();
  };
  setState("closed", { skipFocus: true });
})();
