"use strict";

/* =====================================================================
   SquadStudy frontend
   ===================================================================== */
const SESSION_KEY = "squadstudy.session";
const RING_CIRCUMFERENCE = 2 * Math.PI * 90;

const state = {
  user: null,
  passcode: null,
  activeTab: "materials",
  materials: [],
  targets: [],
  quiz: { materialId: null, questions: [], answers: {}, results: null },
  timer: { targetId: null, title: "", totalSec: 0, remaining: 0, endAt: 0, intervalId: null },
};

/* ---------- Utilities ---------- */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ESC[c]);
const pad = (n) => String(n).padStart(2, "0");
const fmtClock = (sec) => `${pad(Math.floor(sec / 60))}:${pad(sec % 60)}`;

function fmtDate(sqlUtc) {
  const d = new Date(sqlUtc.replace(" ", "T") + "Z");
  return isNaN(d) ? sqlUtc : d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

function toast(message, kind = "info") {
  const el = $("#toast");
  el.textContent = message;
  el.className = `toast show ${kind}`;
  clearTimeout(toast.timeout);
  toast.timeout = setTimeout(() => (el.className = "toast"), 3500);
}

function setBusy(btn, busy, label) {
  if (!btn) return;
  if (busy) {
    btn.dataset.label = btn.textContent;
    btn.textContent = label;
    btn.disabled = true;
  } else {
    btn.textContent = btn.dataset.label || btn.textContent;
    btn.disabled = false;
  }
}

/* ---------- API ---------- */
function errorMessage(data, status) {
  const detail = data?.detail;
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) return detail.map((e) => e.msg.replace(/^Value error, /, "")).join("; ");
  return `Request failed (${status})`;
}

async function api(path, { method = "GET", body, form } = {}) {
  const headers = {};
  if (state.user) {
    headers["X-Username"] = state.user.username;
    headers["X-Room-Passcode"] = state.passcode;
  }
  let payload;
  if (form) {
    payload = form;
  } else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(`/api${path}`, { method, headers, body: payload });
  } catch {
    throw new Error("Can't reach the server. Check your connection.");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401 && state.user && path !== "/login") logout("Your session expired. Log in again.");
    throw new Error(errorMessage(data, res.status));
  }
  return data;
}

/* ---------- Auth ---------- */
async function login(username, passcode) {
  // Set passcode before the call is irrelevant for /login, but keep state consistent after.
  const user = await api("/login", { method: "POST", body: { username, room_passcode: passcode } });
  state.user = user;
  state.passcode = passcode;
  localStorage.setItem(SESSION_KEY, JSON.stringify({ username: user.username, passcode }));
  $("#login-screen").classList.add("hidden");
  $("#app").classList.remove("hidden");
  renderUser();
  switchTab(state.activeTab);
}

function logout(message) {
  stopTimerInterval();
  localStorage.removeItem(SESSION_KEY);
  state.user = null;
  state.passcode = null;
  $("#app").classList.add("hidden");
  $("#login-screen").classList.remove("hidden");
  if (message) toast(message, "error");
}

function renderUser() {
  if (!state.user) return;
  $("#hdr-user").textContent = state.user.username;
  $("#hdr-xp").textContent = `${state.user.xp} XP`;
  $("#hdr-streak").textContent = `🔥 ${state.user.streak}`;
}

function setXp(xp) {
  state.user.xp = xp;
  renderUser();
}

/* ---------- Tabs ---------- */
const TAB_LOADERS = {
  materials: () => loadMaterials(),
  quizzes: () => loadQuizTab(),
  targets: () => loadTargets(),
  leaderboard: () => loadLeaderboard(),
};

function switchTab(name) {
  state.activeTab = name;
  $$(".tab-btn").forEach((b) => {
    const on = b.dataset.tab === name;
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", on);
  });
  $$(".tab-panel").forEach((p) => p.classList.toggle("hidden", p.id !== `tab-${name}`));
  TAB_LOADERS[name]().catch((err) => toast(err.message, "error"));
}

/* =====================================================================
   Study materials
   ===================================================================== */
async function loadMaterials() {
  state.materials = await api("/materials");
  renderMaterials();
}

function renderMaterials() {
  const q = $("#material-filter").value.trim().toLowerCase();
  const items = state.materials.filter(
    (m) => !q || `${m.title} ${m.subject} ${m.uploaded_by}`.toLowerCase().includes(q)
  );

  if (!items.length) {
    $("#materials-list").innerHTML = `<p class="empty">${
      q ? "Nothing matches that filter." : "The library is empty. Share the first set of notes."
    }</p>`;
    return;
  }

  $("#materials-list").innerHTML = items
    .map(
      (m) => `
    <article class="card material-card" data-has-quiz="${m.quiz_count > 0}">
      <div class="flex flex-wrap items-start justify-between gap-3">
        <div class="min-w-0">
          <h3 class="font-display text-lg font-bold">${esc(m.title)}</h3>
          <p class="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted">
            <span class="chip">${esc(m.subject)}</span>
            <span>Shared by ${esc(m.uploaded_by)} on ${esc(fmtDate(m.created_at))}</span>
          </p>
        </div>
        <div class="flex flex-wrap gap-2">
          ${m.file_url ? `<a href="${esc(m.file_url)}" target="_blank" rel="noopener" class="btn-ghost">Open file</a>` : ""}
          ${m.has_text ? `<button class="btn-ghost" data-action="generate" data-id="${m.id}">Generate quiz</button>` : ""}
          ${m.quiz_count ? `<button class="btn-primary" data-action="practice" data-id="${m.id}">Practice (${m.quiz_count})</button>` : ""}
        </div>
      </div>
      ${m.content_preview ? `<p class="mt-3 line-clamp-3 whitespace-pre-line text-sm text-muted">${esc(m.content_preview)}</p>` : ""}
    </article>`
    )
    .join("");
}

async function onMaterialSubmit(e) {
  e.preventDefault();
  const form = e.currentTarget;
  const fd = new FormData(form);
  const file = fd.get("file");
  if (!file || !file.size) fd.delete("file");
  if (!String(fd.get("content_text") || "").trim() && !fd.has("file")) {
    toast("Add some notes or attach a file.", "error");
    return;
  }
  const btn = form.querySelector("button[type=submit]");
  setBusy(btn, true, "Sharing…");
  try {
    await api("/materials", { method: "POST", form: fd });
    form.reset();
    toast("Notes shared with the squad.", "success");
    await loadMaterials();
  } catch (err) {
    toast(err.message, "error");
  } finally {
    setBusy(btn, false);
  }
}

async function onMaterialsClick(e) {
  const btn = e.target.closest("button[data-action]");
  if (!btn) return;
  const id = Number(btn.dataset.id);

  if (btn.dataset.action === "practice") {
    openQuiz(id);
    return;
  }
  setBusy(btn, true, "Generating…");
  try {
    const r = await api(`/materials/${id}/generate-quiz`, { method: "POST" });
    toast(`${r.created} new questions ready.`, "success");
    openQuiz(id);
  } catch (err) {
    toast(err.message, "error");
    setBusy(btn, false);
  }
}

/* =====================================================================
   Practice quizzes
   ===================================================================== */
function openQuiz(materialId) {
  state.quiz.materialId = materialId;
  switchTab("quizzes");
}

async function loadQuizTab() {
  state.materials = await api("/materials");
  const withQuiz = state.materials.filter((m) => m.quiz_count > 0);
  const sel = $("#quiz-material");
  sel.innerHTML =
    `<option value="">${withQuiz.length ? "Choose a material" : "No quizzes yet"}</option>` +
    withQuiz.map((m) => `<option value="${m.id}">${esc(m.title)} (${m.quiz_count} questions)</option>`).join("");

  const id = state.quiz.materialId;
  if (id && withQuiz.some((m) => m.id === id)) {
    sel.value = String(id);
    await loadQuiz(id);
  } else {
    state.quiz = { materialId: null, questions: [], answers: {}, results: null };
    renderQuiz();
  }
}

async function loadQuiz(materialId) {
  const questions = materialId ? await api(`/quizzes/${materialId}`) : [];
  state.quiz = { materialId, questions, answers: {}, results: null };
  $("#quiz-result").textContent = "";
  renderQuiz();
}

function renderQuiz() {
  const { questions, answers, results, materialId } = state.quiz;
  const byId = results ? Object.fromEntries(results.map((r) => [r.quiz_id, r])) : {};

  $("#quiz-container").innerHTML = questions.length
    ? questions
        .map(
          (q, i) => `
      <fieldset data-qid="${q.id}">
        <legend class="font-bold">${i + 1}. ${esc(q.question)}</legend>
        <div class="mt-3 grid gap-2 sm:grid-cols-2">
          ${q.options
            .map((opt, oi) => {
              let cls = "option";
              const r = byId[q.id];
              if (r) {
                if (oi === r.correct_index) cls += " correct";
                else if (oi === r.selected_index) cls += " wrong";
              } else if (answers[q.id] === oi) {
                cls += " selected";
              }
              return `<button type="button" class="${cls}" data-opt="${oi}" ${results ? "disabled" : ""}
                        aria-pressed="${answers[q.id] === oi}"><span class="letter">${"ABCD"[oi]}</span>${esc(opt)}</button>`;
            })
            .join("")}
        </div>
      </fieldset>`
        )
        .join("")
    : `<p class="empty">${
        materialId
          ? "This material has no questions yet."
          : "Pick a material above, or generate a quiz from the Study materials tab."
      }</p>`;

  $("#quiz-actions").classList.toggle("hidden", !questions.length);
  $("#quiz-submit").textContent = results ? "Try again" : "Submit answers";
}

function onQuizClick(e) {
  const btn = e.target.closest("button[data-opt]");
  if (!btn || state.quiz.results) return;
  const qid = Number(btn.closest("fieldset").dataset.qid);
  state.quiz.answers[qid] = Number(btn.dataset.opt);
  renderQuiz();
}

async function onQuizSubmit() {
  const quiz = state.quiz;
  if (quiz.results) {
    quiz.answers = {};
    quiz.results = null;
    $("#quiz-result").textContent = "";
    renderQuiz();
    return;
  }
  const unanswered = quiz.questions.filter((q) => quiz.answers[q.id] === undefined).length;
  if (unanswered) {
    toast(`Answer all questions first (${unanswered} left).`, "error");
    return;
  }
  const btn = $("#quiz-submit");
  setBusy(btn, true, "Checking…");
  try {
    const r = await api("/quizzes/submit", {
      method: "POST",
      body: {
        material_id: quiz.materialId,
        answers: quiz.questions.map((q) => ({ quiz_id: q.id, selected_index: quiz.answers[q.id] })),
      },
    });
    quiz.results = r.results;
    setXp(r.new_xp);
    $("#quiz-result").innerHTML = `You scored <strong>${r.score}/${r.total}</strong> and earned <strong class="text-lamp">+${r.xp_awarded} XP</strong>.`;
    setBusy(btn, false);
    renderQuiz();
  } catch (err) {
    toast(err.message, "error");
    setBusy(btn, false);
  }
}

/* =====================================================================
   Squad targets
   ===================================================================== */
async function loadTargets() {
  state.targets = await api("/targets");
  renderTargets();
}

function renderTargets() {
  if (!state.targets.length) {
    $("#targets-list").innerHTML = `<p class="empty">No targets yet. Set one for the squad.</p>`;
    return;
  }
  $("#targets-list").innerHTML = state.targets
    .map((t) => {
      const isTimer = t.target_type === "timer";
      const loaded = state.timer.targetId === t.id;
      let action;
      if (t.completed_by_me) action = `<span class="chip chip-done">✓ Done</span>`;
      else if (isTimer)
        action = `<button class="${loaded ? "btn-ghost" : "btn-primary"}" data-action="timer" data-id="${t.id}" ${loaded ? "disabled" : ""}>${loaded ? "Loaded" : "Load timer"}</button>`;
      else action = `<button class="btn-primary" data-action="complete" data-id="${t.id}">Mark done</button>`;

      const who = t.completed_by.length
        ? `Finished by ${esc(t.completed_by.join(", "))}`
        : "Nobody has finished this yet";
      return `
      <article class="card flex flex-wrap items-center justify-between gap-3 ${loaded ? "ring-2 ring-lamp" : ""}">
        <div class="min-w-0">
          <h3 class="font-bold">${esc(t.title)}</h3>
          <p class="mt-1 text-xs text-muted">
            ${isTimer ? `${t.duration_minutes}-minute focus session, set` : "Set"} by ${esc(t.assigned_by)}. ${who}.
          </p>
        </div>
        ${action}
      </article>`;
    })
    .join("");
}

async function onTargetSubmit(e) {
  e.preventDefault();
  const form = e.currentTarget;
  const fd = new FormData(form);
  const type = fd.get("target_type");
  const body = {
    title: String(fd.get("title")).trim(),
    target_type: type,
    duration_minutes: type === "timer" ? Number(fd.get("duration_minutes")) : null,
  };
  const btn = form.querySelector("button[type=submit]");
  setBusy(btn, true, "Adding…");
  try {
    await api("/targets", { method: "POST", body });
    form.reset();
    syncDurationField();
    toast("Target added for the squad.", "success");
    await loadTargets();
  } catch (err) {
    toast(err.message, "error");
  } finally {
    setBusy(btn, false);
  }
}

function syncDurationField() {
  const isTimer = $("#target-type").value === "timer";
  $("#duration-wrap").classList.toggle("hidden", !isTimer);
  $("#target-duration").required = isTimer;
}

async function completeTarget(id) {
  const r = await api(`/targets/${id}/complete`, { method: "POST" });
  setXp(r.new_xp);
  return r;
}

async function onTargetsClick(e) {
  const btn = e.target.closest("button[data-action]");
  if (!btn) return;
  const id = Number(btn.dataset.id);
  const target = state.targets.find((t) => t.id === id);
  if (!target) return;

  if (btn.dataset.action === "timer") {
    loadTimer(target);
    return;
  }
  setBusy(btn, true, "Saving…");
  try {
    const r = await completeTarget(id);
    toast(r.xp_awarded ? `Target complete. +${r.xp_awarded} XP` : "You already completed this one.", "success");
    await loadTargets();
  } catch (err) {
    toast(err.message, "error");
    setBusy(btn, false);
  }
}

/* =====================================================================
   Focus timer (drift-free: counts against an absolute end time)
   ===================================================================== */
let audioCtx = null;

function unlockAudio() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    audioCtx.resume();
  } catch { /* audio is optional */ }
}

function chime() {
  if (!audioCtx) return;
  const now = audioCtx.currentTime;
  [523.25, 659.25, 783.99].forEach((freq, i) => {
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    const t = now + i * 0.22;
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.6);
    osc.connect(gain).connect(audioCtx.destination);
    osc.start(t);
    osc.stop(t + 0.65);
  });
}

const isTimerRunning = () => state.timer.intervalId !== null;

function loadTimer(target) {
  if (isTimerRunning() && !confirm("A focus session is running. Switch and lose its progress?")) return;
  stopTimerInterval();
  const total = target.duration_minutes * 60;
  state.timer = { targetId: target.id, title: target.title, totalSec: total, remaining: total, endAt: 0, intervalId: null };
  $("#timer-wrap").classList.remove("finished");
  renderTimer();
  renderTargets();
  if (window.matchMedia("(max-width: 1023px)").matches) $("#timer-wrap").scrollIntoView({ behavior: "smooth", block: "center" });
}

function renderTimer() {
  const { targetId, title, totalSec, remaining } = state.timer;
  const running = isTimerRunning();
  $("#timer-display").textContent = fmtClock(remaining);
  $("#timer-label").textContent = targetId ? title : "Load a focus session to begin.";
  const fraction = totalSec ? remaining / totalSec : 1;
  $("#timer-ring").style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - fraction));
  $("#timer-start").disabled = !targetId || running || remaining <= 0;
  $("#timer-start").textContent = remaining < totalSec && remaining > 0 ? "Resume" : "Start";
  $("#timer-pause").disabled = !running;
  $("#timer-reset").disabled = !targetId || (!running && remaining === totalSec);
  $("#timer-wrap").classList.toggle("running", running);
  document.title = running ? `${fmtClock(remaining)} · SquadStudy` : "SquadStudy";
}

function startTimer() {
  const t = state.timer;
  if (!t.targetId || isTimerRunning() || t.remaining <= 0) return;
  unlockAudio(); // must happen inside a user gesture
  t.endAt = Date.now() + t.remaining * 1000;
  t.intervalId = setInterval(tick, 250);
  renderTimer();
}

function tick() {
  const t = state.timer;
  t.remaining = Math.max(0, Math.ceil((t.endAt - Date.now()) / 1000));
  if (t.remaining <= 0) {
    stopTimerInterval();
    renderTimer();
    onTimerFinished();
  } else {
    renderTimer();
  }
}

function pauseTimer() {
  if (!isTimerRunning()) return;
  state.timer.remaining = Math.max(0, Math.ceil((state.timer.endAt - Date.now()) / 1000));
  stopTimerInterval();
  renderTimer();
}

function resetTimer() {
  stopTimerInterval();
  state.timer.remaining = state.timer.totalSec;
  $("#timer-wrap").classList.remove("finished");
  renderTimer();
}

function stopTimerInterval() {
  clearInterval(state.timer.intervalId);
  state.timer.intervalId = null;
}

async function onTimerFinished() {
  const { targetId, title } = state.timer;
  $("#timer-wrap").classList.add("finished");
  chime();
  try {
    const r = await completeTarget(targetId);
    toast(r.xp_awarded ? `Focus session done: ${title}. +${r.xp_awarded} XP` : `${title} was already completed.`, "success");
  } catch (err) {
    toast(`Timer finished, but saving failed: ${err.message}`, "error");
    return; // keep the target loaded so the user can retry by marking it from the list
  }
  state.timer.targetId = null;
  state.timer.title = "";
  renderTimer();
  if (state.activeTab === "targets") loadTargets().catch(() => {});
}

/* =====================================================================
   Leaderboard
   ===================================================================== */
async function loadLeaderboard() {
  const rows = await api("/leaderboard");
  const me = rows.find((r) => r.username === state.user.username);
  if (me) {
    state.user.xp = me.xp;
    state.user.streak = me.streak;
    renderUser();
  }
  $("#leaderboard-body").innerHTML = rows.length
    ? rows
        .map(
          (r) => `
      <tr class="border-t border-line ${r.username === state.user.username ? "bg-lamp/10" : ""}">
        <td class="py-3 pr-4 font-display text-lg font-bold">${["🥇", "🥈", "🥉"][r.rank - 1] ?? r.rank}</td>
        <td class="font-bold">${esc(r.username)}</td>
        <td class="text-right text-muted">🔥 ${r.streak}</td>
        <td class="pl-4 text-right font-display text-lg font-bold text-lamp">${r.xp}</td>
      </tr>`
        )
        .join("")
    : `<tr><td colspan="4" class="empty">No members yet.</td></tr>`;
}

/* =====================================================================
   Wiring
   ===================================================================== */
function init() {
  $("#timer-ring").style.strokeDasharray = String(RING_CIRCUMFERENCE);

  $("#login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = $("#login-error");
    errEl.classList.add("hidden");
    const btn = e.currentTarget.querySelector("button[type=submit]");
    setBusy(btn, true, "Joining…");
    try {
      await login($("#login-username").value.trim(), $("#login-passcode").value);
      $("#login-passcode").value = "";
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove("hidden");
    } finally {
      setBusy(btn, false);
    }
  });

  $("#logout-btn").addEventListener("click", () => {
    if (isTimerRunning() && !confirm("Logging out stops your focus session. Continue?")) return;
    logout();
  });

  $$(".tab-btn").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));

  $("#material-form").addEventListener("submit", onMaterialSubmit);
  $("#material-filter").addEventListener("input", renderMaterials);
  $("#materials-list").addEventListener("click", onMaterialsClick);

  $("#quiz-material").addEventListener("change", (e) =>
    loadQuiz(Number(e.target.value) || null).catch((err) => toast(err.message, "error"))
  );
  $("#quiz-container").addEventListener("click", onQuizClick);
  $("#quiz-submit").addEventListener("click", onQuizSubmit);

  $("#target-form").addEventListener("submit", onTargetSubmit);
  $("#target-type").addEventListener("change", syncDurationField);
  $("#targets-list").addEventListener("click", onTargetsClick);

  $("#timer-start").addEventListener("click", startTimer);
  $("#timer-pause").addEventListener("click", pauseTimer);
  $("#timer-reset").addEventListener("click", resetTimer);

  window.addEventListener("beforeunload", (e) => {
    if (isTimerRunning()) {
      e.preventDefault();
      e.returnValue = "";
    }
  });

  syncDurationField();
  renderTimer();

  // Restore saved session
  try {
    const saved = JSON.parse(localStorage.getItem(SESSION_KEY) || "null");
    if (saved?.username && saved?.passcode) {
      $("#login-username").value = saved.username;
      login(saved.username, saved.passcode).catch(() => localStorage.removeItem(SESSION_KEY));
    }
  } catch {
    localStorage.removeItem(SESSION_KEY);
  }
}

init();
