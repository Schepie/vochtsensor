// ============================================================================
// BLE UUID's (moeten exact overeenkomen met firmware/src/main.cpp)
// ============================================================================
const SERVICE_UUID = "4fafc201-1fb5-459e-8fcc-c5c9c331914b";
const DATA_CHAR_UUID = "beb5483e-36e1-4688-b7f5-ea07361b26a8";
const CTRL_CHAR_UUID = "c9a8483e-36e1-4688-b7f5-ea07361b26a9";

const MAX_CHART_POINTS = 90;
const HOTFLASH_WINDOW_MS = 30000;      // Freedman-criterium: stijging binnen 30 s
const HOTFLASH_LOCKOUT_BLE_MS = 180000; // 3 min cooldown bij echte metingen
const HOTFLASH_LOCKOUT_DEMO_MS = 25000; // Kortere cooldown in demo-modus

// ============================================================================
// IndexedDB opslag voor log-sessies op de gsm
// ============================================================================
const DB_NAME = "gsr_logger_db";
const DB_VERSION = 1;
const STORE_NAME = "sessions";

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveSession(session) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(session);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function getAllSessions() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).getAll();
    req.onsuccess = () => {
      const items = req.result || [];
      items.sort((a, b) => b.startedAt - a.startedAt);
      resolve(items);
    };
    req.onerror = () => reject(req.error);
  });
}

async function deleteSession(id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function clearAllSessions() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// ============================================================================
// Applicatie state
// ============================================================================
let bleDevice = null;
let dataChar = null;
let ctrlChar = null;
let demoTimer = null;
let wakeLock = null;

let isRecording = false;
let activeSession = null;
let chartBuffer = [];

// Opvlieger-detectie state
let smoothHistory = []; // { ts, us } voor 30s venster
let lastAutoHotflashTs = 0;
let liveHotflashEvents = []; // { ts, type: 'auto_hotflash'|'manual_hotflash', delta }
let pendingManualMark = false;

// DOM referenties
const statusBadge = document.getElementById("statusBadge");
const bleWarning = document.getElementById("bleWarning");
const btnConnect = document.getElementById("btnConnect");
const btnDisconnect = document.getElementById("btnDisconnect");
const btnDemo = document.getElementById("btnDemo");
const btnRecord = document.getElementById("btnRecord");
const intervalSelect = document.getElementById("intervalSelect");
const sessionNameInput = document.getElementById("sessionNameInput");
const recCounter = document.getElementById("recCounter");

const valUs = document.getElementById("valUs");
const valMv = document.getElementById("valMv");
const valRaw = document.getElementById("valRaw");
const valOhm = document.getElementById("valOhm");

const hotflashBadge = document.getElementById("hotflashBadge");
const thresholdSelect = document.getElementById("thresholdSelect");
const btnManualMark = document.getElementById("btnManualMark");
const delta30sText = document.getElementById("delta30sText");
const lastHotflashText = document.getElementById("lastHotflashText");
const hotflashEventsList = document.getElementById("hotflashEventsList");

const chartMetricSelect = document.getElementById("chartMetricSelect");
const chartCanvas = document.getElementById("liveChart");
const chartMin = document.getElementById("chartMin");
const chartMax = document.getElementById("chartMax");
const lastUpdate = document.getElementById("lastUpdate");

const sessionsList = document.getElementById("sessionsList");
const btnClearAll = document.getElementById("btnClearAll");

// ============================================================================
// UI helpers
// ============================================================================
function setConnectionState(mode) {
  if (mode === "ble") {
    statusBadge.textContent = "Verbonden (BLE)";
    statusBadge.className = "badge badge-online";
    btnConnect.classList.add("hidden");
    btnDisconnect.classList.remove("hidden");
    btnDemo.classList.add("hidden");
    btnRecord.disabled = false;
    btnManualMark.disabled = false;
  } else if (mode === "demo") {
    statusBadge.textContent = "Demo-modus";
    statusBadge.className = "badge badge-demo";
    btnConnect.classList.add("hidden");
    btnDisconnect.classList.remove("hidden");
    btnDemo.classList.add("hidden");
    btnRecord.disabled = false;
    btnManualMark.disabled = false;
  } else {
    statusBadge.textContent = "Niet verbonden";
    statusBadge.className = "badge badge-offline";
    btnConnect.classList.remove("hidden");
    btnDisconnect.classList.add("hidden");
    btnDemo.classList.remove("hidden");
    btnRecord.disabled = true;
    btnManualMark.disabled = true;
  }
}

function resetHotflashDetector() {
  smoothHistory = [];
  lastAutoHotflashTs = 0;
  liveHotflashEvents = [];
  pendingManualMark = false;
  delta30sText.textContent = "Δ 30s: -- µS";
  lastHotflashText.textContent = "Laatste: geen";
  renderHotflashUi();
}

function renderHotflashUi() {
  const count = liveHotflashEvents.length;
  hotflashBadge.textContent = `${count} gedetecteerd`;
  hotflashBadge.className = count > 0 ? "badge badge-hotflash" : "badge badge-offline";

  if (count > 0) {
    const last = liveHotflashEvents[count - 1];
    const timeStr = new Date(last.ts).toLocaleTimeString("nl-NL");
    const label = last.type === "manual_hotflash" ? "handmatig" : `+${last.delta.toFixed(2)} µS`;
    lastHotflashText.textContent = `Laatste: ${timeStr} (${label})`;
  } else {
    lastHotflashText.textContent = "Laatste: geen";
  }

  hotflashEventsList.innerHTML = "";
  const recent = liveHotflashEvents.slice(-6).reverse();
  for (const ev of recent) {
    const chip = document.createElement("span");
    chip.className = ev.type === "manual_hotflash" ? "event-chip manual" : "event-chip";
    const t = new Date(ev.ts).toLocaleTimeString("nl-NL");
    chip.textContent =
      ev.type === "manual_hotflash"
        ? `🟣 ${t} (handmatig)`
        : `🔥 ${t} (+${ev.delta.toFixed(2)} µS)`;
    hotflashEventsList.appendChild(chip);
  }
}

async function requestWakeLock() {
  if (!("wakeLock" in navigator)) return;
  try {
    wakeLock = await navigator.wakeLock.request("screen");
  } catch {
    // Niet kritisch als browser dit weigert
  }
}

async function releaseWakeLock() {
  if (wakeLock) {
    try {
      await wakeLock.release();
    } catch {
      // negeer
    }
    wakeLock = null;
  }
}

// ============================================================================
// BLE Connect / Disconnect
// ============================================================================
async function connectBle() {
  if (!navigator.bluetooth) {
    bleWarning.classList.remove("hidden");
    return;
  }

  try {
    btnConnect.disabled = true;
    btnConnect.textContent = "Zoeken...";

    bleDevice = await navigator.bluetooth.requestDevice({
      filters: [{ services: [SERVICE_UUID] }],
      optionalServices: [SERVICE_UUID],
    });

    bleDevice.addEventListener("gattserverdisconnected", onBleDisconnected);

    const server = await bleDevice.gatt.connect();
    const service = await server.getPrimaryService(SERVICE_UUID);

    dataChar = await service.getCharacteristic(DATA_CHAR_UUID);
    ctrlChar = await service.getCharacteristic(CTRL_CHAR_UUID);

    await dataChar.startNotifications();
    dataChar.addEventListener("characteristicvaluechanged", onBleData);

    // Stuur huidig gekozen interval door
    await sendIntervalToEsp(intervalSelect.value);

    resetHotflashDetector();
    setConnectionState("ble");
  } catch (err) {
    console.warn("BLE verbinding geannuleerd of mislukt:", err);
    if (err.name !== "NotFoundError") {
      alert("Kon niet verbinden via BLE: " + err.message);
    }
  } finally {
    btnConnect.disabled = false;
    btnConnect.textContent = "Verbind via BLE";
  }
}

async function sendIntervalToEsp(msString) {
  if (!ctrlChar) return;
  try {
    const encoder = new TextEncoder();
    await ctrlChar.writeValue(encoder.encode(String(msString)));
  } catch (err) {
    console.warn("Interval aanpassen mislukt:", err);
  }
}

function onBleData(event) {
  const decoder = new TextDecoder("utf-8");
  const text = decoder.decode(event.target.value);
  try {
    const data = JSON.parse(text);
    handleReading(data);
  } catch (err) {
    console.warn("Ongeldige JSON ontvangen:", text, err);
  }
}

async function onBleDisconnected() {
  if (isRecording) {
    await stopRecording();
  }
  dataChar = null;
  ctrlChar = null;
  bleDevice = null;
  setConnectionState("offline");
}

async function disconnect() {
  if (demoTimer) {
    clearInterval(demoTimer);
    demoTimer = null;
    if (isRecording) await stopRecording();
    setConnectionState("offline");
    return;
  }

  if (bleDevice && bleDevice.gatt.connected) {
    bleDevice.gatt.disconnect();
  } else {
    await onBleDisconnected();
  }
}

// ============================================================================
// Demo-modus (simulatie met realistische opvlieger-piek elke ~25s)
// ============================================================================
function startDemo() {
  let step = 0;
  const intervalMs = Number(intervalSelect.value) || 1000;
  resetHotflashDetector();
  chartBuffer = [];
  setConnectionState("demo");

  const emitSample = () => {
    step += 1;
    // Basisgeleidbaarheid rond ~4.5 uS met elke 28 stappen een gesimuleerde opvlieger (+3.2 uS)
    const phase = step % 28;
    let flashBoost = 0;
    if (phase >= 8 && phase <= 16) {
      flashBoost = ((phase - 7) / 9) * 3.4;
    } else if (phase > 16 && phase <= 25) {
      flashBoost = Math.max(0, 3.4 * (1 - (phase - 16) / 9));
    }

    const us = Math.max(0.5, Number((4.4 + flashBoost + (Math.random() - 0.5) * 0.18).toFixed(2)));
    const ohm = Math.round(1000000 / us);
    // Benaderende raw ADC-waarde terugrekenen voor consistente weergave
    const raw = Math.max(200, Math.min(2000, Math.round((2048 * ohm - 40960000) / (ohm + 20000))));
    const mv = Math.round((raw / 4095) * 3300);
    handleReading({ raw, mv, ohm, us, ms: Math.round(performance.now()) });
  };

  emitSample();
  demoTimer = setInterval(emitSample, intervalMs);
}

// ============================================================================
// Opvlieger-detectie (Freedman-criterium: Δ >= drempel binnen 30s)
// ============================================================================
function evaluateHotflash(sample) {
  // 3-punts moving average om enkele ADC-ruispieken uit te filteren
  const recentRaw = chartBuffer.slice(-2).map((s) => s.us);
  recentRaw.push(sample.us);
  const smoothedUs = recentRaw.reduce((a, b) => a + b, 0) / recentRaw.length;

  smoothHistory.push({ ts: sample.ts, us: smoothedUs });
  const cutoff = sample.ts - HOTFLASH_WINDOW_MS;
  while (smoothHistory.length > 0 && smoothHistory[0].ts < cutoff) {
    smoothHistory.shift();
  }

  let minInWindow = smoothedUs;
  for (const pt of smoothHistory) {
    if (pt.us < minInWindow) minInWindow = pt.us;
  }

  const delta30s = Math.max(0, smoothedUs - minInWindow);
  delta30sText.textContent = `Δ 30s: +${delta30s.toFixed(2)} µS`;

  const threshold = Number(thresholdSelect.value) || 2.0;
  const lockoutMs = demoTimer ? HOTFLASH_LOCKOUT_DEMO_MS : HOTFLASH_LOCKOUT_BLE_MS;

  let detectedEvent = "";

  if (pendingManualMark) {
    pendingManualMark = false;
    detectedEvent = "manual_hotflash";
    liveHotflashEvents.push({ ts: sample.ts, type: detectedEvent, delta: delta30s });
    renderHotflashUi();
  } else if (
    smoothHistory.length >= 3 &&
    delta30s >= threshold &&
    sample.ts - lastAutoHotflashTs >= lockoutMs
  ) {
    lastAutoHotflashTs = sample.ts;
    detectedEvent = "auto_hotflash";
    liveHotflashEvents.push({ ts: sample.ts, type: detectedEvent, delta: delta30s });
    renderHotflashUi();
  }

  return {
    delta30s: Number(delta30s.toFixed(2)),
    event: detectedEvent,
  };
}

// ============================================================================
// Meting verwerken, grafiek tekenen & opnemen
// ============================================================================
function handleReading(data) {
  const sample = {
    ts: Date.now(),
    raw: Number(data.raw ?? 0),
    mv: Number(data.mv ?? 0),
    ohm: data.ohm === null || data.ohm === undefined ? null : Number(data.ohm),
    us: Number(data.us ?? 0),
    ms: Number(data.ms ?? 0),
    delta30s: 0,
    event: "",
  };

  const detection = evaluateHotflash(sample);
  sample.delta30s = detection.delta30s;
  sample.event = detection.event;

  // Live kaarten updaten
  valUs.textContent = sample.us.toFixed(2);
  valMv.textContent = String(sample.mv);
  valRaw.textContent = String(sample.raw);
  valOhm.textContent = sample.ohm !== null ? (sample.ohm / 1000).toFixed(1) : "Open";
  lastUpdate.textContent = "Laatste update: " + new Date(sample.ts).toLocaleTimeString("nl-NL");

  // Grafiek buffer
  chartBuffer.push(sample);
  if (chartBuffer.length > MAX_CHART_POINTS) {
    chartBuffer.shift();
  }
  drawChart();

  // Indien opname actief: opslaan in sessie
  if (isRecording && activeSession) {
    activeSession.samples.push(sample);
    activeSession.endedAt = sample.ts;
    recCounter.textContent = `${activeSession.samples.length} metingen`;

    // Elke 5 metingen (of direct bij opvlieger-event) naar IndexedDB schrijven
    if (sample.event || activeSession.samples.length % 5 === 0) {
      saveSession(activeSession).catch(console.error);
    }
  }
}

function drawChart() {
  const ctx = chartCanvas.getContext("2d");
  const dpr = window.devicePixelRatio || 1;
  const width = chartCanvas.clientWidth || 600;
  const height = chartCanvas.clientHeight || 190;

  if (chartCanvas.width !== Math.round(width * dpr) || chartCanvas.height !== Math.round(height * dpr)) {
    chartCanvas.width = Math.round(width * dpr);
    chartCanvas.height = Math.round(height * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  ctx.clearRect(0, 0, width, height);

  if (chartBuffer.length === 0) {
    chartMin.textContent = "Min: --";
    chartMax.textContent = "Max: --";
    return;
  }

  const metric = chartMetricSelect.value;
  const values = chartBuffer.map((s) => s[metric]);
  const minVal = Math.min(...values);
  const maxVal = Math.max(...values);
  const pad = (maxVal - minVal) * 0.12 || 1;
  const yMin = Math.max(0, minVal - pad);
  const yMax = maxVal + pad;

  const unit = metric === "us" ? " µS" : metric === "mv" ? " mV" : "";
  chartMin.textContent = `Min: ${minVal.toFixed(metric === "us" ? 2 : 0)}${unit}`;
  chartMax.textContent = `Max: ${maxVal.toFixed(metric === "us" ? 2 : 0)}${unit}`;

  // Rasterlijnen
  ctx.strokeStyle = "rgba(148, 163, 184, 0.15)";
  ctx.lineWidth = 1;
  for (let i = 1; i <= 3; i++) {
    const y = (height / 4) * i;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();
  }

  // Lijn tekenen
  const padX = 10;
  const padY = 14;
  const plotW = width - padX * 2;
  const plotH = height - padY * 2;

  const coords = values.map((v, idx) => {
    const x = padX + (values.length === 1 ? plotW : (idx / (values.length - 1)) * plotW);
    const norm = (v - yMin) / (yMax - yMin);
    const y = padY + plotH - norm * plotH;
    return { x, y };
  });

  ctx.beginPath();
  coords.forEach((pt, idx) => {
    if (idx === 0) ctx.moveTo(pt.x, pt.y);
    else ctx.lineTo(pt.x, pt.y);
  });

  ctx.strokeStyle = "#38bdf8";
  ctx.lineWidth = 2.2;
  ctx.lineJoin = "round";
  ctx.stroke();

  // Zachte vulling onder de lijn
  ctx.lineTo(padX + plotW, height);
  ctx.lineTo(padX, height);
  ctx.closePath();
  const grad = ctx.createLinearGradient(0, 0, 0, height);
  grad.addColorStop(0, "rgba(56, 189, 248, 0.28)");
  grad.addColorStop(1, "rgba(56, 189, 248, 0.0)");
  ctx.fillStyle = grad;
  ctx.fill();

  // Opvlieger-markeringen (verticale stippellijn + punt)
  chartBuffer.forEach((sample, idx) => {
    if (!sample.event) return;
    const { x, y } = coords[idx];
    const isManual = sample.event === "manual_hotflash";
    const color = isManual ? "#c084fc" : "#f97316";

    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(x, padY);
    ctx.lineTo(x, height - 4);
    ctx.stroke();
    ctx.restore();

    ctx.beginPath();
    ctx.arc(x, y, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = "#0b1220";
    ctx.stroke();
  });
}

// ============================================================================
// Opname starten / stoppen
// ============================================================================
async function startRecording() {
  const now = Date.now();
  const customName = sessionNameInput.value.trim();
  activeSession = {
    id: "sess_" + now,
    name: customName || `Meting ${new Date(now).toLocaleString("nl-NL")}`,
    startedAt: now,
    endedAt: now,
    samples: [],
  };
  isRecording = true;
  btnRecord.classList.add("recording");
  btnRecord.innerHTML = '<span class="rec-dot"></span> Stop opname';
  recCounter.textContent = "0 metingen";
  await saveSession(activeSession);
  await requestWakeLock();
}

async function stopRecording() {
  isRecording = false;
  btnRecord.classList.remove("recording");
  btnRecord.innerHTML = '<span class="rec-dot"></span> Start opname';
  await releaseWakeLock();

  if (activeSession) {
    if (activeSession.samples.length > 0) {
      await saveSession(activeSession);
    } else {
      await deleteSession(activeSession.id);
    }
    activeSession = null;
  }
  await renderSessions();
}

// ============================================================================
// Sessies tonen & exporteren (CSV / JSON)
// ============================================================================
function formatDuration(ms) {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function downloadFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function exportCsv(session) {
  const header =
    "timestamp_iso,adc_raw,voltage_mv,resistance_ohm,conductance_uS,delta_30s_uS,event,esp_uptime_ms";
  const rows = session.samples.map((s) =>
    [
      new Date(s.ts).toISOString(),
      s.raw,
      s.mv,
      s.ohm === null ? "" : s.ohm,
      s.us.toFixed(2),
      Number(s.delta30s ?? 0).toFixed(2),
      s.event || "",
      s.ms,
    ].join(",")
  );
  const safeName = session.name.replace(/[^a-zA-Z0-9_-]+/g, "_");
  downloadFile(`${safeName}.csv`, [header, ...rows].join("\n"), "text/csv;charset=utf-8");
}

function exportJson(session) {
  const safeName = session.name.replace(/[^a-zA-Z0-9_-]+/g, "_");
  downloadFile(`${safeName}.json`, JSON.stringify(session, null, 2), "application/json");
}

async function renderSessions() {
  const sessions = await getAllSessions();
  if (sessions.length === 0) {
    sessionsList.innerHTML =
      '<p class="empty-state">Nog geen opnames opgeslagen op dit toestel.</p>';
    return;
  }

  sessionsList.innerHTML = "";
  for (const session of sessions) {
    const count = session.samples.length;
    const duration = formatDuration((session.endedAt || session.startedAt) - session.startedAt);
    const avgUs =
      count > 0
        ? (session.samples.reduce((acc, s) => acc + s.us, 0) / count).toFixed(2)
        : "0.00";
    const hotflashes = session.samples.filter((s) => s.event).length;
    const flashLabel = hotflashes > 0 ? ` · 🔥 ${hotflashes}` : "";

    const el = document.createElement("div");
    el.className = "session-item";
    el.innerHTML = `
      <div class="session-top">
        <div>
          <div class="session-title"></div>
          <div class="session-stats">${count} metingen · ${duration} · gem. ${avgUs} µS${flashLabel}</div>
        </div>
      </div>
      <div class="session-actions">
        <button class="btn-small primary" data-action="csv">Download CSV</button>
        <button class="btn-small" data-action="json">JSON</button>
        <button class="btn-small danger" data-action="delete">Verwijder</button>
      </div>
    `;
    el.querySelector(".session-title").textContent = session.name;

    el.querySelector('[data-action="csv"]').addEventListener("click", () => exportCsv(session));
    el.querySelector('[data-action="json"]').addEventListener("click", () => exportJson(session));
    el.querySelector('[data-action="delete"]').addEventListener("click", async () => {
      if (confirm(`Sessie "${session.name}" verwijderen?`)) {
        await deleteSession(session.id);
        await renderSessions();
      }
    });

    sessionsList.appendChild(el);
  }
}

// ============================================================================
// Event listeners & Initialisatie
// ============================================================================
btnConnect.addEventListener("click", connectBle);
btnDisconnect.addEventListener("click", disconnect);
btnDemo.addEventListener("click", startDemo);

btnManualMark.addEventListener("click", () => {
  pendingManualMark = true;
});

btnRecord.addEventListener("click", async () => {
  if (isRecording) {
    await stopRecording();
  } else {
    await startRecording();
  }
});

intervalSelect.addEventListener("change", () => {
  if (demoTimer) {
    clearInterval(demoTimer);
    demoTimer = null;
    startDemo();
  } else {
    sendIntervalToEsp(intervalSelect.value);
  }
});

chartMetricSelect.addEventListener("change", drawChart);

btnClearAll.addEventListener("click", async () => {
  if (confirm("Alle opgeslagen log-sessies op dit toestel verwijderen?")) {
    await clearAllSessions();
    await renderSessions();
  }
});

window.addEventListener("resize", drawChart);

// Controleer Web Bluetooth ondersteuning
if (!navigator.bluetooth) {
  bleWarning.classList.remove("hidden");
}

// Registreer Service Worker voor PWA offline ondersteuning
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}

// Laad bestaande sessies bij opstarten
renderSessions().catch(console.error);
