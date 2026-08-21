const state = { jobs: [], mode: "http", config: null, reconnectTimer: null };
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

function escapeHtml(value = "") {
  return String(value).replace(/[&<>'"]/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;",
  })[character]);
}

function formatBytes(bytes = 0) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** index;
  return `${value >= 10 || index === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}`;
}

function relativeTime(date) {
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(date).getTime()) / 1000));
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function playable(file) {
  return file.mediaType.startsWith("video/") || file.mediaType.startsWith("audio/");
}

function toast(message, type = "") {
  const element = $("#toast");
  element.textContent = message;
  element.className = `toast visible ${type}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { element.className = "toast"; }, 3500);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...options,
    headers: options.body instanceof FormData
      ? { ...(options.headers || {}) }
      : { "Content-Type": "application/json", ...(options.headers || {}) },
  });
  if (response.status === 401) {
    if (path === "/api/auth/session") {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error || "The API token is not valid");
    }
    if (!$("#auth-dialog").open) $("#auth-dialog").showModal();
    throw new Error("Authentication required");
  }
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || `Request failed (${response.status})`);
  }
  return response.status === 204 ? null : response.json();
}

function setConnection(status) {
  const element = $(".connection");
  element.className = `connection ${status}`;
  $("#connection-label").textContent = status === "online" ? "Local server online" : status === "offline" ? "Server unavailable" : "Connecting";
}

function render() {
  const activeStatuses = new Set(["queued", "resolving", "downloading"]);
  const queue = state.jobs.filter((job) => job.status !== "completed");
  const library = state.jobs.filter((job) => job.status === "completed");
  $("#stat-active").textContent = String(state.jobs.filter((job) => activeStatuses.has(job.status)).length);
  $("#stat-library").textContent = String(library.reduce((sum, job) => sum + job.files.length, 0));
  $("#stat-stored").textContent = formatBytes(library.reduce((sum, job) => sum + job.totalBytes, 0));
  $("#queue-count").textContent = String(queue.length);
  $("#library-count").textContent = String(library.length);
  $("#queue-empty").classList.toggle("hidden", queue.length > 0);
  $("#library-empty").classList.toggle("hidden", library.length > 0);
  $("#queue-list").innerHTML = queue.map(jobTemplate).join("");
  $("#library-grid").innerHTML = library.map(libraryTemplate).join("");
}

function jobTemplate(job) {
  const percent = Math.max(0, Math.min(100, (job.progress || 0) * 100));
  const actions = [];
  if (["queued", "resolving", "downloading"].includes(job.status)) {
    actions.push(`<button class="icon-button" data-action="pause" data-id="${job.id}" title="Pause" aria-label="Pause ${escapeHtml(job.name)}">Ⅱ</button>`);
  }
  if (["paused", "failed", "cancelled"].includes(job.status)) {
    actions.push(`<button class="icon-button" data-action="resume" data-id="${job.id}" title="Resume" aria-label="Resume ${escapeHtml(job.name)}">↻</button>`);
  }
  actions.push(`<button class="icon-button danger" data-action="delete" data-id="${job.id}" title="Remove and delete files" aria-label="Delete ${escapeHtml(job.name)}">×</button>`);
  const statusText = job.status === "resolving" ? "resolving" : job.status;
  return `<article class="job-card">
    <div class="job-main">
      <div class="job-top"><span class="kind-badge">${job.kind === "http" ? "URL" : "P2P"}</span><span class="status-badge ${job.status}">${statusText}</span><span class="job-title">${escapeHtml(job.name)}</span></div>
      <div class="job-source">${escapeHtml(job.sourceDisplay)}</div>
      <div class="progress-track"><span style="width:${percent.toFixed(1)}%"></span></div>
      <div class="job-stats"><span><strong>${percent.toFixed(percent < 10 ? 1 : 0)}%</strong></span><span>${formatBytes(job.downloadedBytes)} / ${job.totalBytes ? formatBytes(job.totalBytes) : "unknown"}</span><span>${job.downloadSpeed ? `${formatBytes(job.downloadSpeed)}/s` : "waiting"}</span></div>
      ${job.error ? `<p class="job-error">${escapeHtml(job.error)}</p>` : ""}
    </div>
    <div class="job-actions">${actions.join("")}</div>
  </article>`;
}

function libraryTemplate(job) {
  const visibleFiles = job.files.slice(0, 5);
  const files = visibleFiles.map((file) => `<div class="file-row">
    <span title="${escapeHtml(file.relativePath)}">${escapeHtml(file.name)}</span><small>${formatBytes(file.size)}</small>
    ${playable(file) ? `<button class="play-button" data-action="play" data-id="${job.id}" data-index="${file.index}">PLAY</button>` : `<a class="play-button" href="/stream/${job.id}/${file.index}" target="_blank">OPEN</a>`}
  </div>`).join("");
  return `<article class="library-card">
    <div class="library-meta"><span class="library-kind">${job.kind === "http" ? "↓" : "↯"}</span><button class="icon-button danger" data-action="delete" data-id="${job.id}" title="Remove and delete files">×</button></div>
    <h3 title="${escapeHtml(job.name)}">${escapeHtml(job.name)}</h3>
    <p>${formatBytes(job.totalBytes)} · completed ${relativeTime(job.completedAt || job.updatedAt)}</p>
    <div class="file-list">${files}${job.files.length > 5 ? `<div class="file-row"><span>+ ${job.files.length - 5} more files</span></div>` : ""}</div>
  </article>`;
}

async function refresh() {
  try {
    const result = await api("/api/jobs");
    state.jobs = result.jobs;
    render();
    setConnection("online");
  } catch (error) {
    if (error.message !== "Authentication required") setConnection("offline");
  }
}

async function connectEvents() {
  clearTimeout(state.reconnectTimer);
  try {
    const response = await fetch("/api/events", { credentials: "same-origin" });
    if (response.status === 401) {
      if (!$("#auth-dialog").open) $("#auth-dialog").showModal();
      return;
    }
    if (!response.ok || !response.body) throw new Error("Event stream unavailable");
    setConnection("online");
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let boundary;
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        const message = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const dataLine = message.split("\n").find((line) => line.startsWith("data: "));
        if (!dataLine) continue;
        const payload = JSON.parse(dataLine.slice(6));
        if (payload.jobs) state.jobs = payload.jobs;
        if (payload.type === "job") {
          const index = state.jobs.findIndex((job) => job.id === payload.job.id);
          if (index >= 0) state.jobs[index] = payload.job; else state.jobs.unshift(payload.job);
        }
        if (payload.type === "removed") state.jobs = state.jobs.filter((job) => job.id !== payload.id);
        render();
      }
    }
    throw new Error("Event stream ended");
  } catch {
    setConnection("offline");
    state.reconnectTimer = setTimeout(connectEvents, 3000);
  }
}

async function submitSource(event) {
  event.preventDefault();
  const buttons = $$("#source-form .primary-button");
  buttons.forEach((button) => { button.disabled = true; });
  try {
    let result;
    if (state.mode === "torrent") {
      const file = $("#torrent-input").files[0];
      if (!file) throw new Error("Choose a .torrent file first");
      const form = new FormData();
      form.append("file", file);
      result = await api("/api/jobs/torrent", { method: "POST", body: form });
      $("#torrent-input").value = "";
    } else {
      const source = $("#source-input").value.trim();
      if (!source) throw new Error(`Enter a ${state.mode === "http" ? "direct URL" : "magnet link"}`);
      result = await api(state.mode === "http" ? "/api/jobs/http" : "/api/jobs/magnet", {
        method: "POST",
        body: JSON.stringify(state.mode === "http" ? { url: source } : { magnet: source }),
      });
      $("#source-input").value = "";
    }
    toast(result.cached ? "Already in your local cache" : "Added to the queue");
    await refresh();
  } catch (error) {
    toast(error.message, "error");
  } finally {
    buttons.forEach((button) => { button.disabled = false; });
  }
}

async function handleAction(button) {
  const { action, id, index } = button.dataset;
  if (action === "play") {
    const job = state.jobs.find((candidate) => candidate.id === id);
    const file = job?.files.find((candidate) => candidate.index === Number(index));
    if (!file) return;
    const isAudio = file.mediaType.startsWith("audio/");
    const player = isAudio ? $("#audio-player") : $("#video-player");
    const other = isAudio ? $("#video-player") : $("#audio-player");
    other.pause(); other.removeAttribute("src"); other.classList.add("hidden");
    player.classList.remove("hidden"); player.src = `/stream/${id}/${index}`;
    $("#player-title").textContent = file.name;
    $("#player-dialog").showModal();
    await player.play().catch(() => undefined);
    return;
  }
  if (action === "delete" && !confirm("Remove this job and delete its downloaded files from this machine?")) return;
  try {
    if (action === "delete") await api(`/api/jobs/${id}`, { method: "DELETE" });
    else await api(`/api/jobs/${id}/${action}`, { method: "POST", body: "{}" });
    await refresh();
  } catch (error) {
    toast(error.message, "error");
  }
}

function setMode(mode) {
  state.mode = mode;
  $$(".source-tab").forEach((tab) => {
    const active = tab.dataset.mode === mode;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", String(active));
  });
  $("#text-source").classList.toggle("hidden", mode === "torrent");
  $("#torrent-source").classList.toggle("hidden", mode !== "torrent");
  $("#torrent-submit").classList.toggle("hidden", mode !== "torrent");
  $("#source-input").disabled = mode === "torrent";
  if (mode !== "torrent") {
    const input = $("#source-input");
    input.type = mode === "http" ? "url" : "text";
    input.placeholder = mode === "http" ? "https://example.org/media.mp4" : "magnet:?xt=urn:btih:…";
    input.focus();
  }
}

async function authenticate(event) {
  event.preventDefault();
  $("#auth-error").textContent = "";
  try {
    await api("/api/auth/session", { method: "POST", body: JSON.stringify({ token: $("#token-input").value }) });
    $("#token-input").value = "";
    $("#auth-dialog").close();
    await refresh();
    void connectEvents();
  } catch (error) {
    $("#auth-error").textContent = error.message;
  }
}

async function init() {
  state.config = await fetch("/api/config").then((response) => response.json()).catch(() => null);
  $$(".source-tab").forEach((tab) => tab.addEventListener("click", () => setMode(tab.dataset.mode)));
  $("#source-form").addEventListener("submit", submitSource);
  $("#auth-form").addEventListener("submit", authenticate);
  $("#refresh-button").addEventListener("click", refresh);
  document.addEventListener("click", (event) => {
    const action = event.target.closest("[data-action]");
    if (action) void handleAction(action);
    if (event.target.closest("[data-close-player]")) $("#player-dialog").close();
  });
  $("#player-dialog").addEventListener("close", () => {
    [$("#video-player"), $("#audio-player")].forEach((player) => { player.pause(); player.removeAttribute("src"); });
  });
  const dropZone = $("#torrent-source");
  for (const name of ["dragenter", "dragover"]) dropZone.addEventListener(name, (event) => { event.preventDefault(); dropZone.classList.add("dragging"); });
  for (const name of ["dragleave", "drop"]) dropZone.addEventListener(name, (event) => { event.preventDefault(); dropZone.classList.remove("dragging"); });
  dropZone.addEventListener("drop", (event) => {
    if (event.dataTransfer.files.length) $("#torrent-input").files = event.dataTransfer.files;
  });
  $("#torrent-input").addEventListener("change", () => {
    const file = $("#torrent-input").files[0];
    if (file) dropZone.querySelector("strong").textContent = file.name;
  });
  await refresh();
  if (state.config?.authenticationEnabled && $("#auth-dialog").open) return;
  void connectEvents();
}

void init();
