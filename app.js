/**
 * IELTS Speaking mock examiner - application workflow.
 * Handles the exam flow, timers, live transcript, feedback and Markdown export.
 */

const MODEL = "gemini-3.8-live";

const TIMING = {
  part1WrapUpSec: 270, // ask the examiner to move on after ~4.5 minutes
  part3WrapUpSec: 270,
  prepSec: 60,
  speakMinSec: 60,
  speakMaxSec: 120,
  examinerReplyTimeoutSec: 15, // unmute the mic even if the examiner never finishes a turn
  examinerNudgeSec: 7, // remind the examiner to go on if it stays silent after an answer
  feedbackTimeoutSec: 150,
  maxReconnects: 3,
};

// Keep the mic silenced this long after examiner audio ends (speaker echo / output latency)
const ECHO_TAIL_MS = 700;

const PHASE = {
  IDLE: "idle",
  CONNECTING: "connecting",
  EXAM: "exam",
  FEEDBACK: "feedback",
  DONE: "done",
};

const state = {
  phase: PHASE.IDLE,
  client: null,
  streamer: null,
  player: null,
  systemInstruction: "",
  examTopics: null,
  mode: "full", // key of PRACTICE_MODES
  plan: [1, 2, 3], // the parts this session covers, in order
  resumeHandle: null,
  reconnects: 0,
  isReconnecting: false,
  startedAt: null,
  endedAt: null,
  part: 0,
  partStartedAt: null,
  wrapUpSent: { 1: false, 3: false },
  part2: { stage: "none", card: null, endsAt: 0 }, // none | prep | waiting | speaking | done
  afterTurn: [], // callbacks run on the next examiner turnComplete
  feedbackRequestedAt: null,
  feedback: null,
  transcript: [], // { role: "examiner" | "candidate" | "system", text, part, open, el }
  hintLog: [], // { part, label, data } for the Markdown export
  tickTimer: null,
};

const $ = (id) => document.getElementById(id);

// ─── Small helpers ────────────────────────────────────────────────────────────

function formatClock(totalSeconds) {
  const s = Math.max(0, Math.round(totalSeconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function secondsSince(timestamp) {
  return timestamp ? (Date.now() - timestamp) / 1000 : 0;
}

function showNotice(text, kind = "info") {
  const el = $("notice");
  el.textContent = text;
  el.dataset.kind = kind;
  el.hidden = !text;
}

function setStatus(text, kind) {
  const el = $("status");
  el.textContent = text;
  el.dataset.kind = kind;
}

function setMicMuted(muted) {
  if (state.streamer) state.streamer.setMuted(muted);
  renderMic();
}

// Run a callback after the examiner's next turn, with a timeout fallback
function afterExaminerTurn(callback) {
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    callback();
  };
  state.afterTurn.push(run);
  setTimeout(run, TIMING.examinerReplyTimeoutSec * 1000);
}

// Send a control message that the examiner should respond to
function sendControl(text) {
  if (state.client) state.client.sendTextMessage(`[SYSTEM] ${text}`);
}

// Add a control note to the context without triggering a response
function sendSilentNote(text) {
  if (state.client) state.client.sendClientContentMessage(`[SYSTEM] ${text}`, false);
}

// ─── Transcript ───────────────────────────────────────────────────────────────

const ROLE_LABEL = { examiner: "Examiner", candidate: "我", system: "系統" };

function closeOpenEntries() {
  state.transcript.forEach((entry) => (entry.open = false));
}

function addTranscript(role, text) {
  if (!text) return;
  const last = state.transcript[state.transcript.length - 1];

  if (role !== "system" && last && last.role === role && last.open) {
    last.text += text;
    last.el.querySelector(".text").textContent = last.text;
  } else {
    closeOpenEntries();
    const entry = { role, text, part: state.part, open: role !== "system", el: null };
    entry.el = document.createElement("div");
    entry.el.className = `line ${role}`;
    const who = document.createElement("span");
    who.className = "who";
    who.textContent = ROLE_LABEL[role];
    const body = document.createElement("span");
    body.className = "text";
    body.textContent = text;
    entry.el.append(who, body);
    $("transcriptEmpty").hidden = true;
    $("transcript").appendChild(entry.el);
    state.transcript.push(entry);
  }

  const box = $("transcriptScroll");
  if (box.scrollHeight - box.scrollTop - box.clientHeight < 160) {
    box.scrollTop = box.scrollHeight;
  }
  renderButtons();
}

function transcriptAsText() {
  let currentPart = -1;
  const lines = [];
  for (const entry of state.transcript) {
    if (entry.role === "system") continue;
    if (entry.part !== currentPart) {
      currentPart = entry.part;
      lines.push(`\n--- Part ${currentPart || state.plan[0]} ---`);
    }
    lines.push(`${entry.role === "examiner" ? "Examiner" : "Candidate"}: ${entry.text.trim()}`);
  }
  return lines.join("\n").trim();
}

// ─── Exam flow ────────────────────────────────────────────────────────────────

// The examiner has started: this session's topics now count as used. Called on
// the first audio, transcription or part change, whichever arrives first.
function markTopicsUsed() {
  if (state.topicsRecorded || state.phase !== PHASE.EXAM || !state.examTopics) return;
  state.topicsRecorded = true;
  rememberTopics(state.examTopics, state.plan);
  clearPicks(); // Picks are for one session; choose again for the next
}

function setPart(part) {
  markTopicsUsed();
  if (!state.plan.includes(part) || part === state.part) return;
  state.part = part;
  state.partStartedAt = Date.now();
  if (part === 3 && state.part2.stage !== "none") stopPart2Timer();
  addTranscript("system", `進入 Part ${part}`);
  renderParts();
  renderButtons();
}

function startPart2Preparation(card) {
  if (state.phase !== PHASE.EXAM || !state.plan.includes(2)) return;
  if (["prep", "waiting", "speaking"].includes(state.part2.stage)) return;
  setPart(2);
  state.part2 = { stage: "prep", card, endsAt: Date.now() + TIMING.prepSec * 1000 };
  setMicMuted(true);
  renderButtons();

  if (card && card.topic) {
    const bullets = (card.bullet_points || []).map((b) => `• ${b}`).join("\n");
    addTranscript("system", `題卡：${card.topic}\nYou should say:\n${bullets}\n${card.final_point || ""}`.trim());
  }
  addTranscript("system", "開始 1 分鐘準備（麥克風暫停收音）");
  renderCueCard();
  updateHints();
}

function finishPreparation() {
  state.part2.stage = "waiting";
  addTranscript("system", "準備時間結束");
  sendControl("The one-minute preparation time is over. Ask the candidate to start speaking now.");
  afterExaminerTurn(() => {
    if (state.part2.stage !== "waiting") return;
    state.part2.stage = "speaking";
    state.part2.endsAt = Date.now() + TIMING.speakMaxSec * 1000;
    setMicMuted(false);
  });
}

function finishLongTurn() {
  state.part2.stage = "done";
  // If the examiner is already talking, the long turn has ended by itself
  if (state.player && state.player.isPlaying()) return;

  addTranscript("system", "作答時間 2 分鐘到");
  setMicMuted(true);
  sendControl("The candidate's two minutes are up. Interrupt them politely right now and continue as instructed.");
  afterExaminerTurn(() => {
    if (state.phase === PHASE.EXAM) setMicMuted(false);
  });
}

function stopPart2Timer() {
  if (state.part2.stage === "prep" || state.part2.stage === "waiting") setMicMuted(false);
  state.part2.stage = "done";
}

function requestFeedback(endedByUser) {
  if (state.phase !== PHASE.EXAM) return;
  state.phase = PHASE.FEEDBACK;
  state.endedAt = Date.now();
  state.feedbackRequestedAt = Date.now();
  stopPart2Timer();
  setMicMuted(true);
  closeOpenEntries();

  if (endedByUser && state.player) state.player.interrupt();
  addTranscript("system", endedByUser ? "考生按下結束，考試結束，產生回饋中…" : "考試結束，產生回饋中…");
  startStudy();
  recordChanged();

  const send = (opening) =>
    sendControl(
      `${opening} Here is the automatic speech-recognition transcript of the test (it may contain recognition errors):\n\n` +
        `${transcriptAsText()}\n\nNow call submit_feedback as instructed. Do not read it aloud.`
    );
  if (endedByUser) {
    send("The candidate pressed the End button, so the test is over now. Do not ask any more questions.");
  } else {
    // Let the examiner finish its closing line first
    afterExaminerTurn(() => {
      if (state.phase === PHASE.FEEDBACK) send("The test is over.");
    });
  }
  render();
}

// Tolerate slightly malformed tool arguments (strings instead of arrays/objects)
function normalizeFeedback(raw) {
  const toList = (v) => (Array.isArray(v) ? v : v ? [v] : []);
  const feedback = { summary: String(raw.summary || "") };
  for (const { key } of CRITERIA) {
    const c = raw[key] || {};
    feedback[key] = {
      band: c.band,
      comment: String(c.comment || ""),
      examples: toList(c.examples).map((ex) =>
        typeof ex === "string" ? { quote: ex, note: "" } : { quote: String(ex.quote || ""), note: String(ex.note || "") }
      ),
      improvements: toList(c.improvements).map(String),
    };
  }
  return feedback;
}

function receiveFeedback(feedback) {
  if (state.feedback) return;
  state.feedback = normalizeFeedback(feedback || {});
  state.phase = PHASE.DONE;
  if (!state.endedAt) state.endedAt = Date.now();
  addTranscript("system", "回饋已產生");
  renderFeedback();
  render();
  recordChanged();
  // Let the examiner finish its closing sentence, then hang up
  afterExaminerTurn(() => stopSession());
}

// ─── API key (stored only in this browser) ────────────────────────────────────

const API_KEY_STORAGE = "ielts-examiner.gemini-api-key";

function loadApiKey() {
  try {
    return localStorage.getItem(API_KEY_STORAGE) || "";
  } catch {
    return "";
  }
}

function saveApiKey(key) {
  try {
    if (key) localStorage.setItem(API_KEY_STORAGE, key);
    else localStorage.removeItem(API_KEY_STORAGE);
    return true;
  } catch {
    return false;
  }
}

function renderApiKey() {
  const hasKey = Boolean(loadApiKey());
  $("apiKeyState").textContent = hasKey ? "已儲存在這台裝置" : "尚未設定";
  $("apiKeyState").dataset.kind = hasKey ? "on" : "off";
  $("clearKeyBtn").hidden = !hasKey;
}

function openSettings() {
  $("settings").open = true;
  $("apiKeyInput").focus();
}

// ─── Practice mode (remembered in this browser) ───────────────────────────────

const MODE_STORAGE = "ielts-examiner.practice-mode";

function loadMode() {
  try {
    const mode = localStorage.getItem(MODE_STORAGE);
    return PRACTICE_MODES[mode] ? mode : "full";
  } catch {
    return "full";
  }
}

function saveMode(mode) {
  try {
    localStorage.setItem(MODE_STORAGE, mode);
  } catch {
    // Private mode: the choice just won't be remembered
  }
}

// The finished session keeps its own mode until the next one starts (for the export)
function applyMode(mode) {
  state.mode = PRACTICE_MODES[mode] ? mode : "full";
  state.plan = PRACTICE_MODES[state.mode].parts;
}

function populateModes() {
  const select = $("modeSelect");
  for (const [value, { label }] of Object.entries(PRACTICE_MODES)) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    select.appendChild(option);
  }
  select.value = state.mode;
}

// ─── Topic picker ─────────────────────────────────────────────────────────────

const picker = {
  tab: null, // part1 | part2; null follows the practice mode
  picked: { opener: null, part1: [], part2: null }, // topic / card names
  built: false,
  shownPhase: null,
};

// The mode the next session will use (state.mode keeps the finished session's)
function nextModeParts() {
  return PRACTICE_MODES[$("modeSelect").value]?.parts || [1, 2, 3];
}

function groupByCategory(list) {
  const groups = new Map();
  for (const item of list) {
    if (!groups.has(item.category)) groups.set(item.category, []);
    groups.get(item.category).push(item);
  }
  return groups;
}

function pickerChip(kind, name, label, isNew) {
  const chip = document.createElement("button");
  chip.type = "button";
  chip.className = kind === "part2" ? "chip card" : "chip";
  Object.assign(chip.dataset, { kind, name, search: label.toLowerCase() });
  chip.setAttribute("aria-pressed", "false");
  const text = document.createElement("span");
  text.className = "chip-text";
  text.textContent = label;
  chip.append(text);
  if (isNew) {
    const badge = document.createElement("span");
    badge.className = "chip-new";
    badge.textContent = "新題";
    chip.append(badge);
  }
  const count = document.createElement("span");
  count.className = "chip-count";
  chip.append(count);
  return chip;
}

function pickerGroup(title, hint, chips) {
  const group = document.createElement("section");
  group.className = "picker-group";
  const heading = document.createElement("h3");
  heading.textContent = title;
  if (hint) {
    const small = document.createElement("small");
    small.textContent = hint;
    heading.append(small);
  }
  const grid = document.createElement("div");
  grid.className = "chip-grid";
  grid.append(...chips);
  group.append(heading, grid);
  return group;
}

function buildPicker() {
  const part1 = $("pickerPart1");
  part1.append(pickerGroup("開場題", "選 1 個，考官會先問這題", PART1_OPENERS.map((t) => pickerChip("opener", t.topic, t.topic, false))));
  for (const [category, items] of groupByCategory(PART1_TOPICS)) {
    part1.append(pickerGroup(category, "", items.map((t) => pickerChip("part1", t.topic, t.topic, t.isNew))));
  }
  const part2 = $("pickerPart2");
  for (const [category, items] of groupByCategory(PART2_CARDS)) {
    part2.append(pickerGroup(category, "", items.map((c) => pickerChip("part2", c.card, `Describe ${c.card}`, c.isNew))));
  }
  picker.built = true;
}

function togglePick(kind, name) {
  const p = picker.picked;
  if (kind === "opener") p.opener = p.opener === name ? null : name;
  else if (kind === "part2") p.part2 = p.part2 === name ? null : name;
  else if (p.part1.includes(name)) p.part1 = p.part1.filter((n) => n !== name);
  else p.part1 = [...p.part1, name].slice(-2); // Part 1 has two topics: keep the latest two
  renderPicker();
}

function clearPicks() {
  picker.picked = { opener: null, part1: [], part2: null };
}

function pickerSummary(parts) {
  const p = picker.picked;
  const bits = [];
  if (parts.includes(1)) {
    if (p.opener) bits.push(`開場 ${p.opener}`);
    if (p.part1.length) bits.push(`Part 1 ${p.part1.join("、")}${p.part1.length < 2 ? "＋1 個自動抽" : ""}`);
  }
  if ((parts.includes(2) || parts.includes(3)) && p.part2) bits.push(`題卡 Describe ${p.part2}`);
  return bits.length ? `這次練：${bits.join(" · ")}` : "還沒選，會全部自動抽題";
}

function renderPicker() {
  const el = $("picker");
  const visible = state.phase === PHASE.IDLE || state.phase === PHASE.DONE;
  el.hidden = !visible;
  // Fold away after a session so the transcript and feedback come first
  if (state.phase !== picker.shownPhase) {
    if (state.phase === PHASE.DONE) el.open = false;
    if (state.phase === PHASE.IDLE) el.open = true;
    picker.shownPhase = state.phase;
  }
  if (!visible) return;
  if (!picker.built) buildPicker();

  const parts = nextModeParts();
  const usesPart1 = parts.includes(1);
  const usesCard = parts.includes(2) || parts.includes(3);
  const tab = picker.tab || (usesPart1 ? "part1" : "part2");

  $("pickerSummary").textContent = pickerSummary(parts);
  for (const [id, key, used] of [["pickerTab1", "part1", usesPart1], ["pickerTab2", "part2", usesCard]]) {
    $(id).setAttribute("aria-selected", String(tab === key));
    $(id).classList.toggle("unused", !used);
  }
  $("pickerPart1").hidden = tab !== "part1";
  $("pickerPart2").hidden = tab !== "part2";
  $("pickerNote").textContent =
    tab === "part1"
      ? usesPart1
        ? "選 1 個開場題，再選最多 2 個話題。"
        : "這次的練習範圍沒有 Part 1，這裡選的話題用不到。"
      : usesCard
        ? "選 1 張題卡，Part 3 會延伸討論同一個主題。"
        : "這次的練習範圍沒有 Part 2／3，這裡選的題卡用不到。";

  const times = { opener: timesPractised("opener"), part1: timesPractised("part1"), part2: timesPractised("part2") };
  const query = $("pickerSearch").value.trim().toLowerCase();
  const p = picker.picked;
  for (const chip of el.querySelectorAll(".chip")) {
    const { kind, name } = chip.dataset;
    const selected = kind === "part1" ? p.part1.includes(name) : p[kind] === name;
    chip.classList.toggle("selected", selected);
    chip.setAttribute("aria-pressed", String(selected));
    const n = times[kind][name] || 0;
    chip.querySelector(".chip-count").textContent = n ? `練過 ${n} 次` : "";
    chip.hidden = Boolean(query) && !chip.dataset.search.includes(query);
  }
  for (const group of el.querySelectorAll(".picker-group")) {
    group.hidden = !group.querySelector(".chip:not([hidden])");
  }
  const panel = tab === "part1" ? $("pickerPart1") : $("pickerPart2");
  $("pickerEmpty").hidden = Boolean(panel.querySelector(".picker-group:not([hidden])"));
}

// ─── Connection ───────────────────────────────────────────────────────────────

// With a saved API key the browser connects directly (static hosting).
// Otherwise ask the local server (server.py) for an ephemeral token.
async function getCredentials() {
  const apiKey = loadApiKey();
  if (apiKey) return { token: null, apiKey };

  let response;
  try {
    response = await fetch("api/token", { method: "POST" });
  } catch {
    response = null;
  }
  const body = response ? await response.json().catch(() => null) : null;
  if (!response || !body) {
    openSettings();
    throw new Error("請先在「設定」輸入 Gemini API key");
  }
  if (!response.ok) throw new Error(body.error || response.statusText);
  return { token: body.token, apiKey: null };
}

async function createClient(resumeHandle) {
  const { token, apiKey } = await getCredentials();
  const client = new GeminiLiveAPI(token, MODEL, apiKey);

  client.systemInstructions = state.systemInstruction;
  client.voiceName = $("voiceSelect").value;
  client.temperature = 0.8;
  client.inputAudioTranscription = true;
  client.outputAudioTranscription = true;
  client.automaticActivityDetection.silence_duration_ms = 1500; // give candidates time to think mid-answer
  client.sessionResumptionHandle = resumeHandle || "";
  client.contextWindowCompression = { slidingWindow: {} };

  client.addFunction(new SetExamPartTool(setPart));
  client.addFunction(new StartPart2PreparationTool(startPart2Preparation));
  client.addFunction(new EndExamTool(() => requestFeedback(false)));
  client.addFunction(new SubmitFeedbackTool(receiveFeedback));

  client.onReceiveResponse = (message) => handleMessage(client, message, Boolean(resumeHandle));
  client.onError = () => {};
  client.onOpen = () => {};
  client.onClose = () => handleClose(client);

  client.connect();
  return client;
}

async function startExam() {
  if (state.phase !== PHASE.IDLE && state.phase !== PHASE.DONE) return;
  resetExam();
  applyMode($("modeSelect").value);
  state.phase = PHASE.CONNECTING;
  render();
  showNotice("");

  try {
    // Audio contexts must be created synchronously in the click handler (iOS)
    state.player = new AudioPlayer();
    const playerReady = state.player.init();
    state.streamer = new AudioStreamer(null);
    state.streamer.setMuted(true);
    // Don't let the examiner's voice from a phone speaker reach the mic
    state.streamer.isOutputPlaying = () => Boolean(state.player && state.player.isPlaying(ECHO_TAIL_MS));
    state.streamer.prepare();

    await playerReady;
    state.player.setVolume($("volume").value / 100);
    await state.streamer.start($("micSelect").value || null);
    populateMics();

    state.examTopics = pickExamTopics(picker.picked);
    state.systemInstruction = buildSystemInstruction(state.examTopics, state.plan);
    state.client = await createClient(null);
    state.streamer.client = state.client;
  } catch (error) {
    console.error("Failed to start:", error);
    showNotice(`無法開始：${error.message}`, "error");
    stopSession();
  }
}

function handleMessage(client, message, isResumed) {
  if (client !== state.client) return;

  switch (message.type) {
    case MultimodalLiveResponseType.SETUP_COMPLETE:
      if (isResumed) {
        state.isReconnecting = false;
        state.streamer.client = client;
        addTranscript("system", "（連線已自動續接）");
        if (state.phase === PHASE.EXAM && state.part2.stage !== "prep") setMicMuted(false);
      } else {
        state.phase = PHASE.EXAM;
        state.startedAt = Date.now();
        setMicMuted(false);
        kickOff(client, 1);
      }
      render();
      break;

    case MultimodalLiveResponseType.AUDIO:
      state.lastExaminerAt = Date.now();
      state.examinerAudioReceived = true;
      markTopicsUsed();
      if (state.player) state.player.play(message.data);
      break;

    case MultimodalLiveResponseType.INPUT_TRANSCRIPTION:
      if (!message.data.finished) {
        state.lastCandidateAt = Date.now();
        addTranscript("candidate", message.data.text);
      }
      break;

    case MultimodalLiveResponseType.OUTPUT_TRANSCRIPTION:
      if (!message.data.finished) {
        markTopicsUsed();
        if (state.part === 0 && state.phase === PHASE.EXAM) setPart(state.plan[0]);
        state.lastExaminerAt = Date.now();
        addTranscript("examiner", message.data.text);
      }
      break;

    case MultimodalLiveResponseType.TURN_COMPLETE: {
      const last = state.transcript[state.transcript.length - 1];
      if (last && last.role === "examiner") last.open = false;
      const callbacks = state.afterTurn;
      state.afterTurn = [];
      callbacks.forEach((cb) => cb());
      // Let the last bit of output transcription arrive before reading the question
      if (hints.on) setTimeout(() => updateHints(), 300);
      break;
    }

    case MultimodalLiveResponseType.INTERRUPTED:
      if (state.player) state.player.interrupt();
      break;

    case MultimodalLiveResponseType.TOOL_CALL:
      handleToolCall(client, message.data.functionCalls || []);
      break;

    case MultimodalLiveResponseType.SESSION_RESUMPTION_UPDATE:
      if (message.data.resumable && message.data.newHandle) {
        state.resumeHandle = message.data.newHandle;
      }
      break;

    case MultimodalLiveResponseType.GO_AWAY:
      reconnect();
      break;
  }
}

// Ask the examiner to start; retry once if it stays silent
function kickOff(client, attempt) {
  sendControl("The candidate is ready and can hear you. Start the test now.");
  setTimeout(() => {
    const examinerSpoke = state.examinerAudioReceived || state.transcript.some((e) => e.role === "examiner");
    if (client !== state.client || state.phase !== PHASE.EXAM || examinerSpoke) return;
    if (attempt < 2) {
      kickOff(client, attempt + 1);
    } else {
      showNotice("考官沒有回應，請按「結束考試」後再按「開始考試」重試。", "error");
    }
  }, 8000);
}

async function handleToolCall(client, functionCalls) {
  const functionResponses = await Promise.all(
    functionCalls.map(async ({ name, id, args }) => {
      const toolDef = client.functionsMap[name];
      let response;
      try {
        if (!toolDef) throw new Error(`Unknown tool ${name}`);
        const result = await client.callFunction(name, args || {});
        response = { result: result ?? "ok" };
      } catch (err) {
        console.error(`Tool ${name} failed:`, err);
        response = { error: err.message };
      }
      if (toolDef && toolDef.behavior === "NON_BLOCKING") {
        response.scheduling = toolDef.scheduling || "SILENT";
      }
      return { id, name, response };
    })
  );
  if (client === state.client) client.sendToolResponse(functionResponses);
}

function handleClose(client) {
  if (client !== state.client) return;
  if (state.phase === PHASE.EXAM || state.phase === PHASE.FEEDBACK) {
    reconnect();
  } else if (state.phase === PHASE.CONNECTING) {
    showNotice("無法連線到 Gemini Live API，請確認 API key 與網路。", "error");
    stopSession();
  }
}

async function reconnect() {
  if (state.isReconnecting) return;
  if (!state.resumeHandle || state.reconnects >= TIMING.maxReconnects) {
    showNotice("連線中斷，無法續接。逐字稿仍可下載。", "error");
    stopSession();
    return;
  }

  state.isReconnecting = true;
  state.reconnects += 1;
  renderStatus();
  const oldClient = state.client;
  state.client = null;
  if (oldClient) oldClient.disconnect();

  try {
    state.client = await createClient(state.resumeHandle);
  } catch (error) {
    console.error("Reconnect failed:", error);
    state.isReconnecting = false;
    showNotice(`重新連線失敗：${error.message}。逐字稿仍可下載。`, "error");
    stopSession();
  }
}

function stopSession() {
  const client = state.client;
  state.client = null;
  if (client) client.disconnect();

  if (state.streamer) {
    state.streamer.destroy();
    state.streamer = null;
  }
  if (state.player) {
    state.player.destroy();
    state.player = null;
  }

  state.afterTurn = [];
  state.isReconnecting = false;
  if (state.startedAt && !state.endedAt) state.endedAt = Date.now();
  if (state.phase !== PHASE.IDLE) state.phase = state.startedAt ? PHASE.DONE : PHASE.IDLE;
  render();
  recordChanged();
}

function resetExam() {
  Object.assign(state, {
    resumeHandle: null,
    reconnects: 0,
    isReconnecting: false,
    startedAt: null,
    endedAt: null,
    part: 0,
    partStartedAt: null,
    wrapUpSent: { 1: false, 3: false },
    part2: { stage: "none", card: null, endsAt: 0 },
    afterTurn: [],
    feedbackRequestedAt: null,
    feedback: null,
    transcript: [],
    hintLog: [],
    examinerAudioReceived: false,
    topicsRecorded: false,
    lastCandidateAt: 0,
    lastExaminerAt: 0,
    nudgedFor: 0, // lastCandidateAt of the answer we already nudged after
  });
  resetDriveSave();
  resetHints();
  resetStudy();
  resetTutor();
  $("transcript").innerHTML = "";
  $("transcriptEmpty").hidden = false;
  $("feedback").hidden = true;
  $("feedbackBody").innerHTML = "";
  renderCueCard();
}

function onEndClick() {
  if (state.phase === PHASE.EXAM) {
    if (state.part === 0 && state.transcript.length === 0) {
      stopSession();
    } else {
      requestFeedback(true);
    }
  } else if (state.phase === PHASE.FEEDBACK || state.phase === PHASE.CONNECTING) {
    stopSession();
    showNotice("已中止，未取得回饋。逐字稿仍可下載。", "info");
  }
}

// ─── Periodic checks (timers) ─────────────────────────────────────────────────

function examinerSpeaking() {
  return Boolean(state.player && state.player.isPlaying(ECHO_TAIL_MS));
}

function tick() {
  if (state.phase === PHASE.EXAM && !state.isReconnecting) {
    const partElapsed = secondsSince(state.partStartedAt);

    if (state.part === 1 && !state.wrapUpSent[1] && partElapsed >= TIMING.part1WrapUpSec) {
      state.wrapUpSent[1] = true;
      const next = state.plan.includes(2) ? "move on to Part 2" : "end the test as instructed";
      sendSilentNote(`Part 1 has lasted about 4.5 minutes. After the candidate's current answer, ${next}.`);
    }
    if (state.part === 3 && !state.wrapUpSent[3] && partElapsed >= TIMING.part3WrapUpSec) {
      state.wrapUpSent[3] = true;
      sendSilentNote("Part 3 has lasted about 4.5 minutes. After the candidate's current answer, end the test as instructed.");
    }

    const now = Date.now();
    // The tool call arrives before the examiner's audio finishes playing (the
    // model generates faster than real time), so hold the full minute until the
    // examiner has stopped reading the cue card aloud.
    if (state.part2.stage === "prep" && examinerSpeaking()) state.part2.endsAt = now + TIMING.prepSec * 1000;
    if (state.part2.stage === "prep" && now >= state.part2.endsAt) finishPreparation();
    if (state.part2.stage === "speaking" && now >= state.part2.endsAt) finishLongTurn();
    checkExaminerSilence(now);
  }

  if (
    state.phase === PHASE.FEEDBACK &&
    secondsSince(state.feedbackRequestedAt) > TIMING.feedbackTimeoutSec
  ) {
    stopSession();
    showNotice("等待回饋逾時，已結束連線。逐字稿仍可下載。", "error");
  }

  renderTimer();
  renderMic();
}

// The Live model sometimes misses the end of an answer and never replies.
// If the candidate has stopped talking and the examiner stays silent, nudge it once.
function checkExaminerSilence(now) {
  const answer = state.lastCandidateAt;
  if (!answer || answer <= state.lastExaminerAt || state.nudgedFor === answer) return;
  if (["prep", "waiting", "speaking"].includes(state.part2.stage)) return; // Part 2 handles its own turns
  if (state.player && state.player.isPlaying()) return;
  if (now - answer < TIMING.examinerNudgeSec * 1000) return;

  state.nudgedFor = answer;
  addTranscript("system", "（考官沒有回應，已提醒考官繼續）");
  sendControl("The candidate has finished answering. Continue the test now with your next question.");
}

// ─── Rendering ────────────────────────────────────────────────────────────────

function render() {
  renderStatus();
  renderPicker();
  renderButtons();
  renderParts();
  renderMic();
  renderTimer();
  renderCueCard();
  renderHints();
  renderStudy();
  renderTutor();
}

function renderStatus() {
  const map = {
    [PHASE.IDLE]: ["尚未開始", "idle"],
    [PHASE.CONNECTING]: ["連線中…", "busy"],
    [PHASE.EXAM]: [state.isReconnecting ? "重新連線中…" : "考試進行中", "live"],
    [PHASE.FEEDBACK]: ["產生回饋中…", "busy"],
    [PHASE.DONE]: ["已結束", "idle"],
  };
  const [text, kind] = map[state.phase];
  setStatus(text, kind);
}

function renderButtons() {
  const running = [PHASE.CONNECTING, PHASE.EXAM, PHASE.FEEDBACK].includes(state.phase);
  $("startBtn").disabled = running;
  $("startBtn").textContent = state.phase === PHASE.DONE ? "重新開始" : "開始考試";
  $("endBtn").disabled = !running;
  $("endBtn").textContent = state.phase === PHASE.FEEDBACK ? "停止等待回饋" : "結束考試";
  $("downloadBtn").disabled = running || state.transcript.length === 0;
  $("copyBtn").disabled = running || !state.transcript.some((e) => e.role !== "system");
  $("manualPrepBtn").hidden = !(state.phase === PHASE.EXAM && state.part === 2 && state.part2.stage === "none");
  $("voiceSelect").disabled = running;
  $("micSelect").disabled = running;
  $("modeSelect").disabled = running;
}

function renderParts() {
  document.querySelectorAll("#parts li").forEach((li) => {
    const step = li.dataset.step;
    let status = "todo";
    if (step === "feedback") {
      if (state.feedback) status = "done";
      else if (state.phase === PHASE.FEEDBACK) status = "current";
    } else {
      const n = Number(step);
      if (!state.plan.includes(n)) status = "skip";
      else if (state.phase === PHASE.FEEDBACK || state.feedback || n < state.part) status = "done";
      else if (n === state.part && state.phase === PHASE.EXAM) status = "current";
    }
    li.dataset.status = status;
  });
}

function renderMic() {
  const el = $("micState");
  if (!state.streamer || ![PHASE.EXAM, PHASE.FEEDBACK].includes(state.phase)) {
    el.textContent = "麥克風關閉";
    el.dataset.kind = "off";
  } else if (!state.streamer.muted && state.player && state.player.isPlaying(ECHO_TAIL_MS)) {
    el.textContent = "考官說話中";
    el.dataset.kind = "paused";
  } else if (state.streamer.muted) {
    el.textContent = state.part2.stage === "prep" ? "麥克風暫停（準備中）" : "麥克風暫停";
    el.dataset.kind = "paused";
  } else {
    el.textContent = "麥克風收音中";
    el.dataset.kind = "on";
  }
}

function renderTimer() {
  const total = state.startedAt ? (state.endedAt || Date.now()) - state.startedAt : 0;
  $("elapsed").textContent = formatClock(total / 1000);

  const label = $("timerLabel");
  const clock = $("timerClock");
  const hint = $("timerHint");
  const bar = $("timerBar");
  const card = $("timerCard");
  const now = Date.now();
  let progress = 0;

  card.dataset.mode = "idle";
  if (state.phase === PHASE.EXAM && state.part2.stage === "prep") {
    const left = (state.part2.endsAt - now) / 1000;
    label.textContent = "Part 2 準備時間";
    clock.textContent = formatClock(left);
    hint.textContent = examinerSpeaking()
      ? "考官唸完題卡後開始計時，麥克風暫停收音"
      : "可以在紙上做筆記，麥克風暫停收音";
    progress = 1 - left / TIMING.prepSec;
    card.dataset.mode = "prep";
  } else if (state.phase === PHASE.EXAM && state.part2.stage === "waiting") {
    label.textContent = "Part 2 作答時間";
    clock.textContent = formatClock(TIMING.speakMaxSec);
    hint.textContent = "等考官請你開始…";
    card.dataset.mode = "prep";
  } else if (state.phase === PHASE.EXAM && state.part2.stage === "speaking") {
    const left = (state.part2.endsAt - now) / 1000;
    const spoken = TIMING.speakMaxSec - left;
    label.textContent = "Part 2 作答時間（剩餘）";
    clock.textContent = formatClock(left);
    hint.textContent =
      spoken < TIMING.speakMinSec
        ? `至少再說 ${formatClock(TIMING.speakMinSec - spoken)}，時間到考官會打斷`
        : "已超過 1 分鐘，可以收尾；時間到考官會打斷";
    progress = spoken / TIMING.speakMaxSec;
    card.dataset.mode = left <= 15 ? "warn" : "speak";
  } else if (state.phase === PHASE.EXAM && state.part) {
    label.textContent = `Part ${state.part} 已進行`;
    clock.textContent = formatClock(secondsSince(state.partStartedAt));
    hint.textContent = state.part === 2 ? "考官說明題目中" : "約 4–5 分鐘";
  } else if (state.phase === PHASE.FEEDBACK) {
    label.textContent = "產生回饋中";
    clock.textContent = formatClock(secondsSince(state.feedbackRequestedAt));
    hint.textContent = "通常需要 10–60 秒";
  } else {
    label.textContent = "計時";
    clock.textContent = "0:00";
    hint.textContent = "Part 2 會在這裡顯示準備與作答倒數";
  }
  bar.style.width = `${Math.min(100, Math.max(0, progress * 100))}%`;
}

function renderCueCard() {
  const card = state.part2.card;
  const el = $("cueCard");
  if (!card || !card.topic) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  $("cueTopic").textContent = card.topic;
  const list = $("cueBullets");
  list.innerHTML = "";
  (card.bullet_points || []).forEach((b) => {
    const li = document.createElement("li");
    li.textContent = b;
    list.appendChild(li);
  });
  $("cueFinal").textContent = card.final_point || "";
}

// ─── Vocabulary hints (hints.js) ──────────────────────────────────────────────

const HINTS_STORAGE = "ielts-examiner.hints-on";
const HINT_TRIGGER = /\?|\b(tell me|describe|talk about|explain)\b/i;

const hints = {
  on: false,
  key: null, // what the current hints are for, to avoid asking twice
  label: "",
  status: "idle", // idle | loading | ready | error | nokey
  data: null,
  error: "",
  controller: null,
};

function loadHintsPref() {
  try {
    return localStorage.getItem(HINTS_STORAGE) === "1";
  } catch {
    return false;
  }
}

function saveHintsPref(on) {
  try {
    localStorage.setItem(HINTS_STORAGE, on ? "1" : "0");
  } catch {
    // Private mode: the toggle just won't be remembered
  }
}

function setHintsOn(on) {
  hints.on = on;
  saveHintsPref(on);
  if (!on && hints.controller) {
    // Drop a request in flight so turning it back on asks again
    hints.controller.abort();
    hints.controller = null;
    hints.key = null;
    hints.status = "idle";
  }
  if (on) updateHints();
  renderHints();
}

function resetHints() {
  if (hints.controller) hints.controller.abort();
  Object.assign(hints, { key: null, label: "", status: "idle", data: null, error: "", controller: null });
  renderHints();
}

function part2InProgress() {
  return ["prep", "waiting", "speaking"].includes(state.part2.stage);
}

// The sentence to show above the hints, e.g. the question itself
function questionLabel(text) {
  const sentences = text.split(/(?<=[.?!])\s+/).map((s) => s.trim()).filter(Boolean);
  return [...sentences].reverse().find((s) => s.includes("?")) || sentences[sentences.length - 1] || text;
}

// What the hints should be about right now, or null if there is nothing yet
function currentHintRequest() {
  if (state.phase !== PHASE.EXAM) return null;

  // During Part 2 the hints stay on the cue card until the long turn is over
  if (part2InProgress()) {
    const card = state.part2.card;
    return card && card.topic ? { part: 2, card, label: card.topic, key: `card:${card.topic}` } : null;
  }

  const entry = [...state.transcript].reverse().find((e) => e.role === "examiner");
  if (!entry || entry.open || !HINT_TRIGGER.test(entry.text)) return null;
  const question = entry.text.trim().slice(-500);
  const card = state.part2.card?.topic || (state.examTopics ? `Describe ${state.examTopics.part2.card}` : "");
  return {
    part: state.part || 1,
    question,
    followsCard: state.part === 3 ? card : "",
    label: questionLabel(question),
    key: `q:${question}`,
  };
}

function updateHints({ force = false } = {}) {
  if (!hints.on) return;
  const request = currentHintRequest();
  if (!request) {
    // Part 2 started without a cue card (manual button): old Part 1 hints don't fit
    if (part2InProgress() && hints.key && !hints.key.startsWith("card:")) resetHints();
    return;
  }
  if (!force && request.key === hints.key) return;

  if (hints.controller) hints.controller.abort();
  Object.assign(hints, { key: request.key, label: request.label, data: null, error: "", controller: null });

  const apiKey = loadApiKey();
  if (!apiKey) {
    hints.status = "nokey";
    renderHints();
    return;
  }

  const controller = new AbortController();
  hints.controller = controller;
  hints.status = "loading";
  renderHints();

  fetchHints(request, apiKey, controller.signal)
    .then((data) => {
      if (hints.controller !== controller) return;
      hints.status = "ready";
      hints.data = data;
      if (data.phrases.length || data.words.length) {
        state.hintLog.push({ part: request.part, label: request.label, data });
      }
    })
    .catch((error) => {
      if (hints.controller !== controller) return;
      console.error("Hints failed:", error);
      hints.status = "error";
      hints.error = error.message;
    })
    .finally(() => {
      if (hints.controller !== controller) return;
      hints.controller = null;
      renderHints();
    });
}

function makeEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderHints() {
  const card = $("hintsCard");
  $("hintsToggle").checked = hints.on;
  const visible = hints.on && [PHASE.IDLE, PHASE.CONNECTING, PHASE.EXAM].includes(state.phase);
  card.hidden = !visible;
  if (!visible) return;

  const body = $("hintsBody");
  body.innerHTML = "";
  const inExam = state.phase === PHASE.EXAM;
  $("hintsFor").textContent = inExam ? hints.label : "";
  card.dataset.status = inExam ? hints.status : "idle";

  const note = (text, kind) => {
    const p = makeEl("p", "hints-note", text);
    if (kind) p.dataset.kind = kind;
    body.appendChild(p);
    return p;
  };
  const action = (text, onClick) => {
    const btn = makeEl("button", "link hints-action", text);
    btn.type = "button";
    btn.addEventListener("click", onClick);
    body.appendChild(btn);
  };

  if (!inExam) {
    note("考試開始後，考官每問一題，這裡就會出現和題目相關的片語與單字。Part 2 準備時間會針對題卡給提示。");
    return;
  }

  switch (hints.status) {
    case "loading":
      note("產生提示中…");
      break;
    case "nokey":
      note("提示詞彙需要在「設定」填入 Gemini API key（用 server.py 啟動時的臨時憑證只能連考官的 Live API）。", "error");
      action("打開設定", openSettings);
      break;
    case "error":
      note(`提示產生失敗：${hints.error}`, "error");
      action("重試", () => updateHints({ force: true }));
      break;
    case "ready":
      renderHintData(body, hints.data, note);
      break;
    default:
      note("等考官問下一題…");
  }
}

function renderHintData(body, data, note) {
  if (!data.starter && !data.phrases.length && !data.words.length) {
    note("這題不需要提示");
    return;
  }

  if (data.starter) {
    const p = makeEl("p", "hint-starter");
    p.append(makeEl("span", "hint-tag", "開頭"), makeEl("span", "", data.starter));
    p.lastChild.lang = "en";
    body.appendChild(p);
  }

  if (data.phrases.length) {
    const ul = makeEl("ul", "hint-phrases");
    for (const phrase of data.phrases) {
      const li = makeEl("li");
      const line = makeEl("div", "hint-line");
      const en = makeEl("b", "", phrase.en);
      en.lang = "en";
      line.append(en, makeEl("span", "zh", phrase.zh));
      li.appendChild(line);
      if (phrase.example) {
        const ex = makeEl("p", "hint-ex", phrase.example);
        ex.lang = "en";
        li.appendChild(ex);
      }
      ul.appendChild(li);
    }
    body.appendChild(ul);
  }

  if (data.words.length) {
    const ul = makeEl("ul", "hint-words");
    for (const word of data.words) {
      const li = makeEl("li");
      const en = makeEl("b", "", word.en);
      en.lang = "en";
      li.append(en, makeEl("span", "zh", word.zh));
      ul.appendChild(li);
    }
    body.appendChild(ul);
  }
}

// ─── Tutor review (tutor.js) ──────────────────────────────────────────────────

// A tutor conversation shown in one set of elements: the current session's
// (in the main panel) or a past one opened from the history (in a dialog).
function newChat(ids, render) {
  return {
    id: null, // history record id, set when the review starts
    createdAt: 0,
    title: "",
    subtitle: "",
    transcript: "",
    turns: [], // { role: "user" | "model", text }; the first user turn is the prompt + transcript
    status: "idle", // idle | streaming | ready | error | nokey
    error: "",
    controller: null,
    frame: 0, // pending render while streaming
    ids, // element ids: log, status, form, send
    render,
  };
}

const tutor = newChat({ log: "tutorLog", status: "tutorStatus", form: "tutorForm", send: "tutorSend" }, () => renderTutor());
const viewer = newChat({ log: "historyLog", status: "historyStatus", form: "historyForm", send: "historySend" }, () => renderViewer());

function resetTutor() {
  if (tutor.controller) tutor.controller.abort();
  Object.assign(tutor, { id: null, createdAt: 0, title: "", subtitle: "", transcript: "", turns: [], status: "idle", error: "", controller: null });
  renderTutor();
}

// What the session practised, for the history list
function sessionSummary() {
  const topics = state.examTopics;
  const names = [];
  if (topics && state.plan.includes(1)) names.push(topics.opener.topic, ...topics.part1.map((t) => t.topic));
  if (topics && (state.plan.includes(2) || state.plan.includes(3))) names.push(`Describe ${topics.part2.card}`);
  return { title: PRACTICE_MODES[state.mode].label, subtitle: names.join("、") };
}

function startTutor() {
  const apiKey = loadApiKey();
  if (!apiKey) {
    tutor.status = "nokey";
    renderTutor();
    return;
  }
  const transcript = transcriptAsText();
  Object.assign(tutor, {
    id: sessionRecordId(),
    createdAt: state.startedAt || Date.now(),
    ...sessionSummary(),
    transcript,
    turns: [{ role: "user", text: buildTutorOpening(transcript, state.part2.card) }],
  });
  askTutor(tutor);
}

// A past session from the history that had no tutor review yet
function startViewerTutor() {
  if (!viewer.transcript || viewer.turns.length) return;
  viewer.turns = [{ role: "user", text: buildTutorOpening(viewer.transcript, viewer.card || null) }];
  askTutor(viewer);
}

function replyTutor(chat, text) {
  if (!text.trim() || chat.status !== "ready") return;
  chat.turns.push({ role: "user", text: text.trim() });
  askTutor(chat);
}

// Stream the tutor's answer to the last user turn, then save the conversation
function askTutor(chat) {
  const apiKey = loadApiKey();
  if (!apiKey) {
    chat.status = "nokey";
    chat.render();
    return;
  }
  if (chat.controller) chat.controller.abort();
  const controller = new AbortController();
  const reply = { role: "model", text: "" };
  const history = [...chat.turns];
  chat.turns.push(reply);
  Object.assign(chat, { status: "streaming", error: "", controller });
  chat.render();

  streamTutor(history, apiKey, {
    signal: controller.signal,
    onText: (text) => {
      if (chat.controller !== controller) return;
      reply.text = text;
      // Re-render at most once per frame while text streams in
      if (!chat.frame) chat.frame = requestAnimationFrame(() => ((chat.frame = 0), chat.render()));
    },
  })
    .then((text) => {
      if (chat.controller !== controller) return;
      reply.text = text;
      chat.status = "ready";
      saveChat(chat);
      if (chat === tutor) scheduleDriveSave();
    })
    .catch((error) => {
      if (chat.controller !== controller) return;
      console.error("Tutor failed:", error);
      chat.turns.splice(chat.turns.indexOf(reply), 1); // a cut-off answer can't be continued
      if (chat === viewer && chat.turns.length === 1) chat.turns = []; // the first review failed: offer it again
      Object.assign(chat, { status: "error", error: error.message });
    })
    .finally(() => {
      if (chat.controller !== controller) return;
      chat.controller = null;
      chat.render();
    });
}

// Markdown → safe HTML; plain text if the libraries didn't load
function renderMarkdown(el, text) {
  if (window.marked && window.DOMPurify) {
    el.innerHTML = DOMPurify.sanitize(marked.parse(text));
    el.classList.remove("plain");
  } else {
    el.textContent = text;
    el.classList.add("plain");
  }
}

function renderTutor() {
  const section = $("tutor");
  const ended = [PHASE.FEEDBACK, PHASE.DONE].includes(state.phase);
  section.hidden = !ended || !(tutor.turns.length || candidateSpoke());
  if (section.hidden) return;

  $("tutorStartBtn").hidden = tutor.turns.length > 0 || tutor.status === "streaming";
  renderChat(tutor);
}

// The conversation, status line and reply box of one chat
function renderChat(chat) {
  $(chat.ids.form).hidden = chat.status !== "ready";
  $(chat.ids.send).disabled = chat.status !== "ready";

  const log = $(chat.ids.log);
  log.innerHTML = "";
  chat.turns.forEach((turn, i) => {
    if (i === 0) return; // the prompt and transcript
    const msg = makeEl("div", `tutor-msg ${turn.role}`);
    if (turn.role === "model") {
      const body = makeEl("div", "tutor-md");
      renderMarkdown(body, turn.text || "…");
      msg.appendChild(body);
    } else {
      msg.append(makeEl("span", "who", "我"), makeEl("p", "", turn.text));
    }
    log.appendChild(msg);
  });

  const status = $(chat.ids.status);
  status.innerHTML = "";
  status.hidden = !["streaming", "error", "nokey"].includes(chat.status);
  status.dataset.kind = chat.status === "streaming" ? "" : "error";
  if (chat.status === "streaming") {
    status.textContent = chat.turns.length > 2 ? "家教回覆中…" : "家教批改中…（完整批改約需 30–90 秒）";
  } else if (chat.status === "nokey") {
    status.append("家教複習需要在「設定」填入 Gemini API key。 ");
    const btn = makeEl("button", "link hints-action", "打開設定");
    btn.type = "button";
    btn.addEventListener("click", () => {
      if (chat === viewer) $("historyDialog").close();
      openSettings();
    });
    status.appendChild(btn);
  } else if (chat.status === "error") {
    status.append(`批改失敗：${chat.error} `);
    const btn = makeEl("button", "link hints-action", "重試");
    btn.type = "button";
    btn.addEventListener("click", () => (chat.turns.length ? askTutor(chat) : chat === viewer ? startViewerTutor() : startTutor()));
    status.appendChild(btn);
  }
}

// ─── Tutor history (stored only in this browser) ──────────────────────────────

const TUTOR_HISTORY_STORAGE = "ielts-examiner.tutor-history";
const TUTOR_HISTORY_LIMIT = 30;

function loadHistory() {
  try {
    const list = JSON.parse(localStorage.getItem(TUTOR_HISTORY_STORAGE));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

// Newest first; drops the oldest records if the browser runs out of space
function storeHistory(list) {
  list.sort((a, b) => b.createdAt - a.createdAt);
  list = list.slice(0, TUTOR_HISTORY_LIMIT);
  while (list.length) {
    try {
      localStorage.setItem(TUTOR_HISTORY_STORAGE, JSON.stringify(list));
      return true;
    } catch {
      if (list.length === 1) break;
      list = list.slice(0, -1);
    }
  }
  return false;
}

function putRecord(record) {
  const list = loadHistory().filter((r) => r.id !== record.id);
  if (!storeHistory([record, ...list])) showNotice("練習紀錄無法儲存（瀏覽器空間不足或是無痕模式）。", "error");
  renderHistory();
}

function sessionRecordId() {
  return `session-${state.startedAt}`;
}

// The whole page of the exam on screen: feedback, study lists, hints, tutor, transcript
function saveSessionRecord() {
  if (!hasRecordToSave() || ![PHASE.FEEDBACK, PHASE.DONE].includes(state.phase)) return;
  const id = sessionRecordId();
  const old = loadHistory().find((r) => r.id === id);
  putRecord({
    id,
    createdAt: state.startedAt,
    updatedAt: Date.now(),
    ...sessionSummary(),
    transcript: transcriptAsText(),
    card: state.part2.card,
    snapshot: sessionSnapshot(),
    turns: tutor.id === id ? tutor.turns.map(({ role, text }) => ({ role, text })) : old?.turns || [],
  });
}

// The record grew after the exam: keep it in the history and on Drive
function recordChanged() {
  saveSessionRecord();
  scheduleDriveSave();
}

function saveChat(chat) {
  if (!chat.id) return;
  if (chat === tutor) {
    saveSessionRecord();
    return;
  }
  const old = loadHistory().find((r) => r.id === chat.id) || {};
  putRecord({
    ...old,
    id: chat.id,
    createdAt: chat.createdAt,
    updatedAt: Date.now(),
    title: chat.title,
    subtitle: chat.subtitle,
    transcript: chat.transcript,
    turns: chat.turns.map(({ role, text }) => ({ role, text })),
  });
}

function deleteRecord(id) {
  if (!confirm("刪除這筆練習紀錄？")) return;
  storeHistory(loadHistory().filter((r) => r.id !== id));
  if (viewer.id === id && $("historyDialog").open) $("historyDialog").close();
  renderHistory();
}

function formatWhen(timestamp) {
  return new Date(timestamp).toLocaleString("zh-TW", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
}

function renderHistory() {
  const list = loadHistory();
  $("historyCount").textContent = list.length ? `（${list.length}）` : "";
  $("historyEmpty").hidden = list.length > 0;
  const ul = $("historyList");
  ul.innerHTML = "";
  for (const record of list) {
    const li = makeEl("li", "history-item");
    if (viewer.id === record.id && $("historyDialog").open) li.dataset.active = "true";
    const open = makeEl("button", "history-open");
    open.type = "button";
    open.append(makeEl("b", "", `${formatWhen(record.createdAt)} · ${record.title}`), makeEl("small", "", record.subtitle || ""));
    open.addEventListener("click", () => openRecord(record.id));
    const del = makeEl("button", "history-delete", "✕");
    del.type = "button";
    del.title = "刪除";
    del.setAttribute("aria-label", "刪除這筆紀錄");
    del.addEventListener("click", () => deleteRecord(record.id));
    li.append(open, del);
    ul.appendChild(li);
  }
}

function openRecord(id) {
  // The session on screen: just go there
  if (state.startedAt && id === sessionRecordId() && state.phase === PHASE.DONE) {
    const target = !$("feedback").hidden ? $("feedback") : !$("tutor").hidden ? $("tutor") : $("transcript");
    target.scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }
  const record = loadHistory().find((r) => r.id === id);
  if (!record) return;
  if (viewer.controller) viewer.controller.abort();
  const last = record.turns?.[record.turns.length - 1];
  Object.assign(viewer, {
    id: record.id,
    createdAt: record.createdAt,
    title: record.title,
    subtitle: record.subtitle,
    transcript: record.transcript || "",
    card: record.card || null,
    snapshot: record.snapshot || null,
    turns: (record.turns || []).map((t) => ({ ...t })),
    status: !last ? "idle" : last.role === "model" ? "ready" : "error",
    error: !last || last.role === "model" ? "" : "上次的回覆沒有完成",
    controller: null,
  });
  const dialog = $("historyDialog");
  if (!dialog.open) dialog.showModal();
  renderViewer();
  renderHistory();
  $("historyLog").scrollTop = 0;
  dialog.scrollTop = 0;
}

function renderViewer() {
  $("historyTitle").textContent = viewer.title || "練習紀錄";
  const full = $("historyRecord");
  full.hidden = !viewer.snapshot;
  // Built once per record, not on every streamed tutor chunk
  if (viewer.snapshot && full.dataset.id !== viewer.id) {
    renderMarkdown(full, buildMarkdown(viewer.snapshot, [], { transcript: false }).replace(/^# .*\n+(- .*\n)*/, ""));
    full.dataset.id = viewer.id;
  }
  if (!viewer.snapshot) full.dataset.id = "";
  $("historyTutorHead").hidden = !viewer.snapshot;
  $("historyTutorBtn").hidden = !(viewer.snapshot && viewer.transcript && !viewer.turns.length && viewer.status !== "streaming");
  $("historyMeta").textContent = [formatWhen(viewer.createdAt), viewer.subtitle].filter(Boolean).join(" · ");
  $("historyTranscript").textContent = viewer.transcript;
  $("historyTranscriptBox").hidden = !viewer.transcript;
  renderChat(viewer);
}

function downloadRecord() {
  if (viewer.snapshot) {
    const blob = new Blob([buildMarkdown(viewer.snapshot, viewer.turns)], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = recordFileName(viewer.createdAt);
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return;
  }
  const md = [`# 家教複習：${viewer.title}`, "", `- 日期：${new Date(viewer.createdAt).toLocaleString("zh-TW", { hour12: false })}`];
  if (viewer.subtitle) md.push(`- 話題：${viewer.subtitle}`);
  for (const turn of viewer.turns.slice(1).filter((t) => t.text)) {
    md.push("", turn.role === "model" ? turn.text.trim() : `**我的回覆：**\n\n${quoteMd(turn.text)}`);
  }
  if (viewer.transcript) md.push("", "## 逐字稿", "", "```", viewer.transcript, "```");
  const d = new Date(viewer.createdAt);
  const pad = (n) => String(n).padStart(2, "0");
  const blob = new Blob([md.join("\n") + "\n"], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `ielts-tutor-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.md`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Reply box: send button and ⌘/Ctrl + Enter
function bindChatForm(chat, inputId) {
  const form = $(chat.ids.form);
  const input = $(inputId);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (chat.status !== "ready" || !input.value.trim()) return;
    replyTutor(chat, input.value);
    input.value = "";
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) form.requestSubmit();
  });
}

// ─── Study list after the test (study.js) ─────────────────────────────────────

const study = {
  vocab: { status: "idle", data: null, error: "" }, // idle | loading | ready | error | nokey
  fixes: { status: "idle", data: null, error: "" },
  controller: null,
};

function resetStudy() {
  if (study.controller) study.controller.abort();
  study.controller = null;
  for (const area of ["vocab", "fixes"]) Object.assign(study[area], { status: "idle", data: null, error: "" });
  renderStudy();
}

function candidateSpoke() {
  return state.transcript.some((e) => e.role === "candidate" && e.text.trim());
}

// Examiner questions per part, as heard in the transcript
function askedQuestions() {
  const asked = {};
  for (const entry of state.transcript) {
    if (entry.role !== "examiner") continue;
    const part = entry.part || state.plan[0];
    const questions = entry.text.split(/(?<=[.?!])\s+/).map((q) => q.trim()).filter((q) => q.endsWith("?"));
    asked[part] = [...(asked[part] || []), ...questions];
  }
  for (const part of Object.keys(asked)) asked[part] = [...new Set(asked[part])].slice(0, 20);
  return asked;
}

// The topics of the parts that were actually reached
function studyTopics() {
  const topics = state.examTopics;
  if (!topics) return [];
  const reached = state.plan.filter((p) => p <= Math.max(state.part, state.plan[0]));
  const list = [];
  if (reached.includes(1)) {
    for (const t of [topics.opener, ...topics.part1]) list.push({ part: 1, name: t.topic, samples: t.samples });
  }
  const card = state.part2.card;
  const cardName = card?.topic || `Describe ${topics.part2.card}`;
  if (reached.includes(2)) {
    list.push({ part: 2, name: cardName, samples: card ? [...(card.bullet_points || []), card.final_point].filter(Boolean) : [] });
  }
  if (reached.includes(3)) {
    const directions = PART3_DIRECTIONS[topics.part2.part3];
    list.push({ part: 3, name: `Discussion following "${cardName}"`, samples: directions ? [directions] : [] });
  }
  return list;
}

function startStudy(only) {
  const areas = only ? [only] : ["vocab", "fixes"];
  if (!only && study.controller) study.controller.abort();
  const controller = only && study.controller ? study.controller : new AbortController();
  study.controller = controller;

  const apiKey = loadApiKey();
  const spoke = candidateSpoke();
  for (const area of areas) {
    const slot = study[area];
    Object.assign(slot, { data: null, error: "" });
    if (!apiKey) {
      slot.status = "nokey";
      continue;
    }
    if (area === "fixes" && !spoke) {
      Object.assign(slot, { status: "ready", data: [] });
      continue;
    }
    const request =
      area === "vocab"
        ? fetchStudyVocab({ topics: studyTopics(), asked: askedQuestions() }, apiKey, controller.signal)
        : fetchStudyFixes(transcriptAsText(), apiKey, controller.signal);
    slot.status = "loading";
    request
      .then((data) => {
        if (study.controller !== controller) return;
        Object.assign(slot, { status: "ready", data });
      })
      .catch((error) => {
        if (study.controller !== controller) return;
        console.error(`Study ${area} failed:`, error);
        Object.assign(slot, { status: "error", error: error.message });
      })
      .finally(() => {
        if (study.controller !== controller) return;
        renderStudy();
        recordChanged();
      });
  }
  renderStudy();
}

function renderStudy() {
  const section = $("study");
  const started = study.vocab.status !== "idle" || study.fixes.status !== "idle";
  const ended = [PHASE.FEEDBACK, PHASE.DONE].includes(state.phase);
  section.hidden = !ended || !(started || candidateSpoke());
  if (section.hidden) return;

  // The session ended without the normal ending (e.g. connection lost): offer to generate
  $("studyStartBtn").hidden = started;
  $("studyBody").hidden = !started;
  if (!started) return;

  renderStudyArea($("studyVocab"), "vocab", renderVocab);
  renderStudyArea($("studyFixes"), "fixes", renderFixes);
}

function renderStudyArea(box, area, renderData) {
  const slot = study[area];
  box.innerHTML = "";
  box.dataset.status = slot.status;
  const note = (text, kind) => {
    const p = makeEl("p", "hints-note", text);
    if (kind) p.dataset.kind = kind;
    box.appendChild(p);
  };
  const action = (text, onClick) => {
    const btn = makeEl("button", "link hints-action", text);
    btn.type = "button";
    btn.addEventListener("click", onClick);
    box.appendChild(btn);
  };

  switch (slot.status) {
    case "loading":
      note(area === "vocab" ? "正在搜尋過去考題與詞彙庫…（約 20–60 秒）" : "檢查你說錯的詞…");
      break;
    case "nokey":
      note("背誦清單需要在「設定」填入 Gemini API key。", "error");
      action("打開設定", openSettings);
      break;
    case "error":
      note(`產生失敗：${slot.error}`, "error");
      action("重試", () => startStudy(area));
      break;
    case "ready":
      renderData(box, slot.data, note);
      break;
  }
}

function renderVocab(box, data, note) {
  if (!data.topics.length) {
    note("沒有產生單字。");
    return;
  }
  if (!data.searched) {
    note(
      data.searchQuota
        ? "Google 搜尋的額度用完了，以下單字改由模型依自身知識整理（沒有查過去考題與網路詞彙庫）。"
        : "這次無法使用 Google 搜尋，以下單字由模型依自身知識整理。"
    );
  }

  for (const topic of data.topics) {
    const group = makeEl("div", "study-topic");
    const title = makeEl("h4", "", topic.part ? `Part ${topic.part} · ${topic.topic}` : topic.topic);
    title.lang = "en";
    group.appendChild(title);

    if (topic.pastQuestions.length) {
      const past = makeEl("details", "study-past");
      past.appendChild(makeEl("summary", "", `過去考過的題目（${topic.pastQuestions.length}）`));
      const ul = makeEl("ul");
      for (const q of topic.pastQuestions) {
        const li = makeEl("li", "", q);
        li.lang = "en";
        ul.appendChild(li);
      }
      past.appendChild(ul);
      group.appendChild(past);
    }

    const ul = makeEl("ul", "hint-phrases");
    for (const item of topic.items) {
      const li = makeEl("li");
      const line = makeEl("div", "hint-line");
      const en = makeEl("b", "", item.en);
      en.lang = "en";
      line.append(en, makeEl("span", "zh", item.zh));
      li.appendChild(line);
      if (item.example) {
        const ex = makeEl("p", "hint-ex", item.example);
        ex.lang = "en";
        li.appendChild(ex);
      }
      ul.appendChild(li);
    }
    group.appendChild(ul);
    box.appendChild(group);
  }

  if (data.sources.length) {
    const sources = makeEl("details", "study-sources");
    sources.appendChild(makeEl("summary", "", `資料來源（${data.sources.length}）`));
    const ul = makeEl("ul");
    for (const { uri, title } of data.sources) {
      const li = makeEl("li");
      const a = makeEl("a", "", title);
      a.href = uri;
      a.target = "_blank";
      a.rel = "noopener";
      li.appendChild(a);
      ul.appendChild(li);
    }
    sources.appendChild(ul);
    box.appendChild(sources);
  }

  // Google requires showing its search suggestions with grounded answers
  if (data.searchHtml) {
    const frame = makeEl("iframe", "study-search");
    frame.title = "Google 搜尋建議";
    frame.setAttribute("sandbox", "allow-popups allow-popups-to-escape-sandbox");
    frame.srcdoc = `<base target="_blank">${data.searchHtml}`;
    box.appendChild(frame);
  }
}

function renderFixes(box, data, note) {
  if (!data.length) {
    note(candidateSpoke() ? "沒有找到明顯的用字錯誤。" : "這次沒有收到你的回答。");
    return;
  }
  const ol = makeEl("ol", "study-fixes");
  for (const fix of data) {
    const li = makeEl("li");
    const pair = makeEl("div", "fix-pair");
    const wrong = makeEl("s", "fix-wrong", fix.wrong);
    const right = makeEl("b", "fix-right", fix.right);
    wrong.lang = right.lang = "en";
    pair.append(wrong, makeEl("span", "fix-arrow", "→"), right, makeEl("span", "hint-tag", FIX_KINDS[fix.kind]));
    li.appendChild(pair);
    if (fix.original) {
      const ctx = makeEl("p", "fix-context");
      const said = makeEl("span", "", `“${fix.original}”`);
      const better = makeEl("span", "", `“${fix.corrected}”`);
      said.lang = better.lang = "en";
      ctx.append(makeEl("span", "fix-label", "你說"), said, makeEl("span", "fix-label", "改成"), better);
      li.appendChild(ctx);
    }
    if (fix.explanation) li.appendChild(makeEl("p", "fix-why", fix.explanation));
    ol.appendChild(li);
  }
  box.appendChild(ol);
}

// ─── Feedback ─────────────────────────────────────────────────────────────────

function bandOf(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// IELTS overall band: mean of the four criteria rounded to the nearest half band
function overallBand(feedback) {
  const bands = CRITERIA.map(({ key }) => bandOf(feedback[key]?.band)).filter((b) => b !== null);
  if (bands.length === 0) return null;
  const mean = bands.reduce((a, b) => a + b, 0) / bands.length;
  return Math.round(mean * 2) / 2;
}

function renderFeedback() {
  const fb = state.feedback;
  const body = $("feedbackBody");
  body.innerHTML = "";
  if (!fb) {
    $("feedback").hidden = true;
    return;
  }
  $("feedback").hidden = false;

  const overall = overallBand(fb);
  $("overallBand").textContent = overall === null ? "–" : overall.toFixed(1);
  $("feedbackSummary").textContent = fb.summary || "";

  for (const { key, label } of CRITERIA) {
    const c = fb[key] || {};
    const section = document.createElement("section");
    section.className = "criterion";

    const head = document.createElement("header");
    const title = document.createElement("h3");
    title.textContent = label;
    const band = document.createElement("span");
    band.className = "band";
    band.textContent = bandOf(c.band) === null ? "–" : `Band ${bandOf(c.band).toFixed(1)}`;
    head.append(title, band);
    section.appendChild(head);

    if (c.comment) {
      const p = document.createElement("p");
      p.textContent = c.comment;
      section.appendChild(p);
    }

    if (c.examples?.length) {
      const h = document.createElement("h4");
      h.textContent = "你說過的句子";
      section.appendChild(h);
      for (const ex of c.examples) {
        const q = document.createElement("blockquote");
        q.textContent = `“${ex.quote}”`;
        const note = document.createElement("p");
        note.className = "note";
        note.textContent = ex.note || "";
        section.append(q, note);
      }
    }

    if (c.improvements?.length) {
      const h = document.createElement("h4");
      h.textContent = "具體改法";
      const ol = document.createElement("ol");
      c.improvements.forEach((tip) => {
        const li = document.createElement("li");
        li.textContent = tip;
        ol.appendChild(li);
      });
      section.append(h, ol);
    }

    body.appendChild(section);
  }
  $("feedback").scrollIntoView({ behavior: "smooth", block: "start" });
}

// ─── Markdown export ──────────────────────────────────────────────────────────

function quoteMd(text) {
  return String(text).trim().split("\n").map((l) => `> ${l}`).join("\n");
}

// Everything on the page after an exam, as plain data (kept in the history)
function sessionSnapshot() {
  return {
    startedAt: state.startedAt,
    endedAt: state.endedAt,
    model: MODEL,
    mode: state.mode,
    plan: [...state.plan],
    examTopics: state.examTopics,
    feedback: state.feedback,
    vocab: study.vocab.status === "ready" ? study.vocab.data : null,
    fixes: study.fixes.status === "ready" ? study.fixes.data : null,
    hintLog: state.hintLog.map(({ part, label, data }) => ({ part, label, data })),
    transcript: state.transcript.map(({ role, text, part }) => ({ role, text, part })),
  };
}

function buildMarkdown(snap = sessionSnapshot(), tutorTurns = tutor.turns, { transcript = true } = {}) {
  const started = snap.startedAt ? new Date(snap.startedAt) : new Date();
  const duration = snap.startedAt ? ((snap.endedAt || Date.now()) - snap.startedAt) / 1000 : 0;
  const md = [];

  md.push("# IELTS Speaking 模擬考紀錄", "");
  md.push(`- 日期：${started.toLocaleString("zh-TW", { hour12: false })}`);
  md.push(`- 模型：${snap.model || MODEL}`);
  md.push(`- 總時長：${formatClock(duration)}`);
  md.push(`- 練習範圍：${PRACTICE_MODES[snap.mode]?.label || snap.mode}`);
  const topics = snap.examTopics;
  if (topics) {
    const mark = (t) => (t.isNew ? "（本期新題）" : "");
    md.push(`- 題庫：${QUESTION_BANK_LABEL}`);
    if (snap.plan.includes(1)) {
      md.push(`- Part 1 話題：${topics.opener.topic}、${topics.part1.map((t) => t.topic + mark(t)).join("、")}`);
    }
    if (snap.plan.includes(2) || snap.plan.includes(3)) {
      md.push(`- ${snap.plan.includes(2) ? "Part 2 題卡" : "Part 3 討論主題"}：Describe ${topics.part2.card}${mark(topics.part2)}`);
    }
  }

  const fb = snap.feedback;
  if (fb) {
    const overall = overallBand(fb);
    md.push(`- 總分估計：${overall === null ? "–" : overall.toFixed(1)}（四項平均，取最接近的 0.5）`, "");
    md.push("## 回饋", "");
    if (fb.summary) md.push(fb.summary.trim(), "");
    md.push("| 評分項目 | Band |", "| --- | --- |");
    for (const { key, label } of CRITERIA) {
      const band = bandOf(fb[key]?.band);
      md.push(`| ${label} | ${band === null ? "–" : band.toFixed(1)} |`);
    }
    md.push("");
    for (const { key, label } of CRITERIA) {
      const c = fb[key] || {};
      const band = bandOf(c.band);
      md.push(`### ${label} — Band ${band === null ? "–" : band.toFixed(1)}`, "");
      if (c.comment) md.push(c.comment.trim(), "");
      if (c.examples?.length) {
        md.push("**你說過的句子**", "");
        for (const ex of c.examples) {
          md.push(quoteMd(`"${ex.quote}"`), "");
          if (ex.note) md.push(ex.note.trim(), "");
        }
      }
      if (c.improvements?.length) {
        md.push("**具體改法**", "");
        c.improvements.forEach((tip, i) => md.push(`${i + 1}. ${tip.trim()}`));
        md.push("");
      }
    }
  } else {
    md.push("", "_本次沒有產生回饋。_");
  }


  const tutorReplies = tutorTurns.slice(1).filter((t) => t.text);
  if (tutorReplies.length) {
    md.push("", "## 家教複習", "");
    for (const turn of tutorReplies) {
      // Push the tutor's own headings below "## 家教複習"
      const reply = turn.text.trim().replace(/^(#{1,4}) /gm, "##$1 ");
      md.push(turn.role === "model" ? reply : `**我的回覆：**\n\n${quoteMd(turn.text)}`, "");
    }
  }

  const { vocab, fixes } = snap;
  if (vocab?.topics.length || fixes?.length) {
    md.push("", "## 背誦清單", "");
    if (vocab?.topics.length) {
      md.push("### 主題單字", "");
      for (const topic of vocab.topics) {
        md.push(`#### ${topic.part ? `Part ${topic.part} · ` : ""}${topic.topic}`, "");
        if (topic.pastQuestions.length) {
          md.push("過去考過的題目：", "", ...topic.pastQuestions.map((q) => `- ${q}`), "");
        }
        md.push("| 單字／片語 | 中文 | 例句 |", "| --- | --- | --- |");
        const cell = (t) => t.replace(/\|/g, "\\|");
        topic.items.forEach((i) => md.push(`| **${cell(i.en)}** | ${cell(i.zh)} | ${cell(i.example)} |`));
        md.push("");
      }
      if (vocab.sources.length) {
        md.push("資料來源：", "", ...vocab.sources.map((s) => `- [${s.title}](${s.uri})`), "");
      }
    }
    if (fixes?.length) {
      md.push("### 我說錯的詞", "");
      fixes.forEach((f, i) => {
        md.push(`${i + 1}. ~~${f.wrong}~~ → **${f.right}**（${FIX_KINDS[f.kind]}）`);
        if (f.original) md.push(`   - 你說：_${f.original}_`, `   - 改成：_${f.corrected}_`);
        if (f.explanation) md.push(`   - ${f.explanation}`);
      });
      md.push("");
    }
  }

  if (snap.hintLog?.length) {
    md.push("", "## 提示詞彙", "");
    for (const { part, label, data } of snap.hintLog) {
      md.push(`### Part ${part}：${label}`, "");
      if (data.starter) md.push(`開頭：${data.starter}`, "");
      data.phrases.forEach((p) => md.push(`- **${p.en}** ${p.zh}${p.example ? ` — _${p.example}_` : ""}`));
      if (data.words.length) md.push("", `單字：${data.words.map((w) => `**${w.en}** ${w.zh}`).join("、")}`);
      md.push("");
    }
  }

  if (!transcript) return md.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
  md.push("", "## 逐字稿", "", "_逐字稿由語音辨識自動產生，可能有辨識錯誤。_");
  let currentPart = -1;
  for (const entry of snap.transcript) {
    if (entry.part !== currentPart) {
      currentPart = entry.part;
      md.push("", `### ${currentPart ? `Part ${currentPart}` : "開場"}`, "");
    }
    const text = entry.text.trim();
    if (entry.role === "system") {
      md.push(`_（${text.replace(/\n/g, " / ")}）_`, "");
    } else {
      md.push(`**${entry.role === "examiner" ? "Examiner" : "我"}：** ${text}`, "");
    }
  }

  return md.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

function recordFileName(startedAt = state.startedAt) {
  const d = startedAt ? new Date(startedAt) : new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `ielts-speaking-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.md`;
}

function downloadMarkdown() {
  const name = recordFileName();
  const blob = new Blob([buildMarkdown()], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ─── Google Drive (each exam's record goes to a fixed folder) ────────────────

const DRIVE_SAVE_DELAY_MS = 2000;
let driveSave = newDriveSave();

function newDriveSave() {
  return { fileId: null, status: "idle", error: "", savedAt: 0, timer: 0, running: false, dirty: false };
}

function resetDriveSave() {
  clearTimeout(driveSave.timer);
  driveSave = newDriveSave();
  renderDrive();
}

function hasRecordToSave() {
  return Boolean(state.startedAt) && state.transcript.some((e) => e.role !== "system");
}

// Called whenever the record grows after the exam (feedback, study lists, tutor)
function scheduleDriveSave() {
  if (!driveLinked() || !hasRecordToSave()) return;
  if (![PHASE.FEEDBACK, PHASE.DONE].includes(state.phase)) return;
  clearTimeout(driveSave.timer);
  driveSave.timer = setTimeout(() => saveToDrive(), DRIVE_SAVE_DELAY_MS);
}

async function saveToDrive({ interactive = false } = {}) {
  const job = driveSave;
  clearTimeout(job.timer);
  if (!driveLinked() || !hasRecordToSave()) return;
  // Ask for the token first: the sign-in popup must open inside the click
  const tokenRequest = interactive ? requestDriveToken() : null;
  if (job.running) {
    job.dirty = true;
    return;
  }
  job.running = true;
  Object.assign(job, { status: "saving", error: "" });
  renderDrive();
  try {
    if (tokenRequest) await tokenRequest;
    do {
      job.dirty = false;
      job.fileId = await uploadDriveMarkdown(recordFileName(), buildMarkdown(), job.fileId);
    } while (job.dirty && job === driveSave);
    Object.assign(job, { status: "saved", savedAt: Date.now() });
  } catch (error) {
    console.error("Drive upload failed:", error);
    Object.assign(job, { status: error.needsAuth ? "needauth" : "error", error: error.message });
  } finally {
    job.running = false;
    if (job === driveSave) renderDrive();
  }
}

function renderDrive() {
  const linked = driveLinked();
  $("driveState").textContent = linked ? "已連結" : "未連結";
  $("driveState").dataset.kind = linked ? "on" : "off";
  $("driveLinkForm").hidden = linked;
  $("driveUnlinkBtn").hidden = !linked;
  $("driveImport").hidden = !linked;
  $("driveFolderName").textContent = DRIVE_FOLDER_NAME;

  const box = $("driveStatus");
  const show = linked && driveSave.status !== "idle";
  box.hidden = !show;
  if (!show) {
    $("driveBar").hidden = true;
    return;
  }
  box.dataset.kind = driveSave.status;
  const time = driveSave.savedAt
    ? new Date(driveSave.savedAt).toLocaleTimeString("zh-TW", { hour: "2-digit", minute: "2-digit", hour12: false })
    : "";
  const text = {
    saving: "正在存到 Google 雲端硬碟…",
    saved: `已存到 Google 雲端硬碟「${DRIVE_FOLDER_NAME}」（${time}）`,
    needauth: "需要重新登入 Google 才能存到雲端硬碟。",
    error: `存到雲端硬碟失敗：${driveSave.error}`,
  }[driveSave.status];
  $("driveStatusText").textContent = text;
  $("driveRetryBtn").hidden = !["needauth", "error"].includes(driveSave.status);
  $("driveRetryBtn").textContent = driveSave.status === "needauth" ? "登入並儲存" : "重試";
  // Never sign in during the exam (the popup stalls audio on phones): offer it after
  const bar = $("driveBar");
  bar.hidden = !["needauth", "error"].includes(driveSave.status);
  bar.dataset.kind = driveSave.status;
  $("driveBarText").textContent =
    driveSave.status === "needauth" ? "這次的紀錄還沒存到 Google 雲端硬碟。" : `存到 Google 雲端硬碟失敗：${driveSave.error}`;
  $("driveBarBtn").textContent = driveSave.status === "needauth" ? "存到 Google 雲端硬碟" : "重試";
}

// Old records downloaded before Drive was linked: the learner picks them, we upload them
const driveImport = { files: [], status: "idle", text: "" };

function renderDriveImport() {
  const box = $("driveImportStatus");
  box.hidden = driveImport.status === "idle";
  box.dataset.kind = driveImport.status;
  $("driveImportText").textContent = driveImport.text;
  $("driveImportRetry").hidden = driveImport.status !== "needauth";
  $("driveImportBtn").disabled = driveImport.status === "saving";
}

async function importToDrive({ interactive = false } = {}) {
  const tokenRequest = interactive ? requestDriveToken() : null;
  const files = driveImport.files;
  if (!files.length || driveImport.status === "saving") return;
  Object.assign(driveImport, { status: "saving", text: `匯入中…（0／${files.length}）` });
  renderDriveImport();
  let added = 0;
  let skipped = 0;
  try {
    if (tokenRequest) await tokenRequest;
    else if (!driveHasToken()) {
      const error = new Error("需要登入 Google");
      error.needsAuth = true;
      throw error;
    }
    for (const file of files) {
      if (await importDriveMarkdown(file.name, await file.text())) added++;
      else skipped++;
      driveImport.text = `匯入中…（${added + skipped}／${files.length}）`;
      renderDriveImport();
    }
    driveImport.files = [];
    Object.assign(driveImport, {
      status: "saved",
      text: `已匯入 ${added} 個檔案到「${DRIVE_FOLDER_NAME}」${skipped ? `，${skipped} 個已經在資料夾裡，略過` : ""}。`,
    });
  } catch (error) {
    console.error("Drive import failed:", error);
    driveImport.files = files.slice(added + skipped);
    Object.assign(driveImport, {
      status: error.needsAuth ? "needauth" : "error",
      text: error.needsAuth
        ? `還有 ${driveImport.files.length} 個檔案要匯入，需要先登入 Google。`
        : `匯入失敗：${error.message}（已匯入 ${added} 個）`,
    });
  }
  renderDriveImport();
}

async function linkDrive() {
  const input = $("driveClientId");
  const clientId = input.value.trim() || loadDriveSettings().clientId || "";
  if (!/\.apps\.googleusercontent\.com$/.test(clientId)) {
    showNotice("用戶端 ID 應該以 .apps.googleusercontent.com 結尾。", "error");
    return;
  }
  const previous = loadDriveSettings();
  try {
    if (previous.clientId !== clientId) drive.tokenClient = null;
    if (!drive.tokenClient) {
      await loadGis();
      initTokenClient(clientId);
    }
    await requestDriveToken({ consent: true });
  } catch (error) {
    showNotice(`無法連結 Google 雲端硬碟：${error.message}`, "error");
    return;
  }
  if (!saveDriveSettings({ ...(previous.clientId === clientId ? previous : {}), clientId })) {
    showNotice("無法儲存設定（瀏覽器可能是無痕模式）。", "error");
    return;
  }
  input.value = "";
  showNotice(`已連結 Google 雲端硬碟。之後每次考完，紀錄會自動存到「${DRIVE_FOLDER_NAME}」資料夾。`, "info");
  renderDrive();
  // A finished exam on screen gets saved right away
  if (hasRecordToSave() && [PHASE.FEEDBACK, PHASE.DONE].includes(state.phase)) saveToDrive();
}

async function copyConversation() {
  const btn = $("copyBtn");
  const text = transcriptAsText();
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Older browsers or no clipboard permission
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    document.execCommand("copy");
    area.remove();
  }
  btn.textContent = "已複製";
  clearTimeout(copyConversation.timer);
  copyConversation.timer = setTimeout(() => (btn.textContent = "Copy 我所有的對話"), 1500);
}

// ─── Setup ────────────────────────────────────────────────────────────────────

async function populateMics() {
  try {
    const select = $("micSelect");
    const current = select.value;
    const devices = await navigator.mediaDevices.enumerateDevices();
    select.innerHTML = '<option value="">預設麥克風</option>';
    devices
      .filter((d) => d.kind === "audioinput" && d.deviceId && d.deviceId !== "default")
      .forEach((d) => {
        const option = document.createElement("option");
        option.value = d.deviceId;
        option.textContent = d.label || `麥克風 ${d.deviceId.slice(0, 6)}`;
        select.appendChild(option);
      });
    select.value = current;
  } catch (error) {
    console.error("Error enumerating devices:", error);
  }
}

window.addEventListener("DOMContentLoaded", () => {
  $("startBtn").addEventListener("click", startExam);
  $("endBtn").addEventListener("click", onEndClick);
  $("downloadBtn").addEventListener("click", downloadMarkdown);
  $("copyBtn").addEventListener("click", copyConversation);
  $("manualPrepBtn").addEventListener("click", () => startPart2Preparation(null));
  $("saveKeyBtn").addEventListener("click", () => {
    const key = $("apiKeyInput").value.trim();
    if (!key) return;
    if (!saveApiKey(key)) {
      showNotice("無法儲存 API key（瀏覽器可能是無痕模式）。", "error");
      return;
    }
    $("apiKeyInput").value = "";
    showNotice("");
    renderApiKey();
    if (hints.status === "nokey") updateHints({ force: true });
    for (const area of ["vocab", "fixes"]) {
      if (study[area].status === "nokey") startStudy(area);
    }
    if (tutor.status === "nokey") tutor.turns.length ? askTutor(tutor) : startTutor();
  });
  $("driveLinkBtn").addEventListener("click", linkDrive);
  $("driveUnlinkBtn").addEventListener("click", () => {
    unlinkDrive();
    resetDriveSave();
    renderDrive();
  });
  $("driveRetryBtn").addEventListener("click", () => saveToDrive({ interactive: true }));
  $("driveBarBtn").addEventListener("click", () => saveToDrive({ interactive: true }));
  $("driveImportBtn").addEventListener("click", () => {
    $("driveImportInput").value = "";
    $("driveImportInput").click();
  });
  $("driveImportInput").addEventListener("change", (e) => {
    driveImport.files = [...e.target.files];
    importToDrive();
  });
  $("driveImportRetry").addEventListener("click", () => importToDrive({ interactive: true }));
  $("settings").addEventListener("toggle", () => {
    if ($("settings").open) loadGis().catch(() => {});
  });
  $("clearKeyBtn").addEventListener("click", () => {
    saveApiKey("");
    renderApiKey();
  });
  $("volume").addEventListener("input", () => {
    if (state.player) state.player.setVolume($("volume").value / 100);
  });
  window.addEventListener("beforeunload", (e) => {
    if ([PHASE.EXAM, PHASE.FEEDBACK].includes(state.phase)) e.preventDefault();
  });

  applyMode(loadMode());
  populateModes();
  $("modeSelect").addEventListener("change", (e) => {
    saveMode(e.target.value);
    if (state.phase === PHASE.IDLE) {
      applyMode(e.target.value);
      renderParts();
    }
    picker.tab = null; // Show the tab the new mode needs
    renderPicker();
  });

  $("picker").addEventListener("click", (e) => {
    const chip = e.target.closest(".chip");
    if (chip) togglePick(chip.dataset.kind, chip.dataset.name);
    const tab = e.target.closest(".picker-tab");
    if (tab) {
      picker.tab = tab.dataset.tab;
      renderPicker();
    }
  });
  $("pickerSearch").addEventListener("input", renderPicker);
  $("pickerClear").addEventListener("click", () => {
    clearPicks();
    $("pickerSearch").value = "";
    renderPicker();
  });

  hints.on = loadHintsPref();
  $("hintsToggle").addEventListener("change", (e) => setHintsOn(e.target.checked));
  $("studyStartBtn").addEventListener("click", () => startStudy());
  $("tutorStartBtn").addEventListener("click", startTutor);
  bindChatForm(tutor, "tutorInput");
  bindChatForm(viewer, "historyInput");
  $("historyClose").addEventListener("click", () => $("historyDialog").close());
  $("historyDownload").addEventListener("click", downloadRecord);
  $("historyTutorBtn").addEventListener("click", startViewerTutor);
  $("historyDialog").addEventListener("close", renderHistory);
  // Click on the backdrop closes the dialog
  $("historyDialog").addEventListener("click", (e) => {
    if (e.target === e.currentTarget) e.currentTarget.close();
  });
  renderHistory();

  populateMics();
  renderApiKey();
  renderDrive();
  prepareDrive().catch((error) => console.error("Google sign-in script:", error));
  render();
  state.tickTimer = setInterval(tick, 250);
});
