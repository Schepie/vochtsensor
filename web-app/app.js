// ============================================================================
// BLE UUID's (moeten exact overeenkomen met firmware/src/main.cpp)
// ============================================================================
const SERVICE_UUID = "4fafc201-1fb5-459e-8fcc-c5c9c331914b";
const DATA_CHAR_UUID = "beb5483e-36e1-4688-b7f5-ea07361b26a8";
const CTRL_CHAR_UUID = "c9a8483e-36e1-4688-b7f5-ea07361b26a9";
const SYNC_CHAR_UUID = "d4b9483e-36e1-4688-b7f5-ea07361b26aa";
const OTA_CHAR_UUID  = "e5c0483e-36e1-4688-b7f5-ea07361b26ab";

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
let syncChar = null;
let otaChar = null;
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

// ESP32 Offline Sync state
let isSyncing = false;
let syncExpectedCount = 0;
let syncEspUptimeSec = 0;
let syncReceiveStartMs = 0;
let syncRawRecords = [];

// BLE OTA state
let isOtaRunning = false;
let otaAbortFlag = false;
let otaStatusResolver = null;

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

const espStoredBadge = document.getElementById("espStoredBadge");
const espStoredDuration = document.getElementById("espStoredDuration");
const espTimeStatus = document.getElementById("espTimeStatus");
const syncProgressWrap = document.getElementById("syncProgressWrap");
const syncProgressBar = document.getElementById("syncProgressBar");
const syncStatusText = document.getElementById("syncStatusText");
const btnSyncEsp = document.getElementById("btnSyncEsp");
const btnClearEsp = document.getElementById("btnClearEsp");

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

const sessionViewerCard = document.getElementById("sessionViewerCard");
const viewerTitle = document.getElementById("viewerTitle");
const viewerSummary = document.getElementById("viewerSummary");
const viewerMetricSelect = document.getElementById("viewerMetricSelect");
const viewerChart = document.getElementById("viewerChart");
const viewerTimeStart = document.getElementById("viewerTimeStart");
const viewerTimeMid = document.getElementById("viewerTimeMid");
const viewerTimeEnd = document.getElementById("viewerTimeEnd");
const viewerEventsList = document.getElementById("viewerEventsList");
const btnCloseViewer = document.getElementById("btnCloseViewer");

let viewedSession = null;

const fwVersionBadge = document.getElementById("fwVersionBadge");
const otaFileInput = document.getElementById("otaFileInput");
const otaProgressWrap = document.getElementById("otaProgressWrap");
const otaProgressBar = document.getElementById("otaProgressBar");
const otaStatusText = document.getElementById("otaStatusText");
const btnStartOta = document.getElementById("btnStartOta");
const btnAbortOta = document.getElementById("btnAbortOta");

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
    btnSyncEsp.disabled = !syncChar;
    btnClearEsp.disabled = !ctrlChar;
    updateOtaButtonState();
  } else if (mode === "demo") {
    statusBadge.textContent = "Demo-modus";
    statusBadge.className = "badge badge-demo";
    btnConnect.classList.add("hidden");
    btnDisconnect.classList.remove("hidden");
    btnDemo.classList.add("hidden");
    btnRecord.disabled = false;
    btnManualMark.disabled = false;
    btnSyncEsp.disabled = true;
    btnClearEsp.disabled = true;
    btnStartOta.disabled = true;
  } else {
    statusBadge.textContent = "Niet verbonden";
    statusBadge.className = "badge badge-offline";
    btnConnect.classList.remove("hidden");
    btnDisconnect.classList.add("hidden");
    btnDemo.classList.remove("hidden");
    btnRecord.disabled = true;
    btnManualMark.disabled = true;
    btnSyncEsp.disabled = true;
    btnClearEsp.disabled = true;
    btnStartOta.disabled = true;
    espStoredBadge.textContent = "-- metingen";
    espStoredBadge.className = "badge badge-offline";
    espStoredDuration.textContent = "Verbind via BLE om opgeslagen nacht-logs op te halen";
    espTimeStatus.textContent = "";
    fwVersionBadge.textContent = "v--";
    fwVersionBadge.className = "badge badge-offline";
  }
}

function updateOtaButtonState() {
  const hasFile = otaFileInput.files && otaFileInput.files.length > 0;
  btnStartOta.disabled = !otaChar || !hasFile || isOtaRunning || isSyncing;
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
// BLE Connect / Disconnect & Commands
// ============================================================================
async function sendCtrlCommand(cmd) {
  if (!ctrlChar) return;
  const encoder = new TextEncoder();
  await ctrlChar.writeValue(encoder.encode(String(cmd)));
}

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
    try {
      syncChar = await service.getCharacteristic(SYNC_CHAR_UUID);
      await syncChar.startNotifications();
      syncChar.addEventListener("characteristicvaluechanged", onBleSyncData);
    } catch {
      syncChar = null;
    }

    try {
      otaChar = await service.getCharacteristic(OTA_CHAR_UUID);
      await otaChar.startNotifications();
      otaChar.addEventListener("characteristicvaluechanged", onBleOtaStatus);
    } catch {
      otaChar = null;
    }

    await dataChar.startNotifications();
    dataChar.addEventListener("characteristicvaluechanged", onBleData);

    // Synchroniseer actuele tijd naar de ESP32 voor nauwkeurige nacht-timestamps
    const unixSec = Math.floor(Date.now() / 1000);
    await sendCtrlCommand(`TIME:${unixSec}`).catch(console.warn);

    // Stuur huidig gekozen interval door
    await sendCtrlCommand(intervalSelect.value).catch(console.warn);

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
  if (isSyncing) {
    isSyncing = false;
    syncStatusText.textContent = "BLE verbinding verbroken tijdens download.";
    await releaseWakeLock();
  }
  if (isOtaRunning) {
    otaAbortFlag = true;
    isOtaRunning = false;
    btnAbortOta.classList.add("hidden");
    if (otaStatusResolver) {
      otaStatusResolver("DISCONNECTED");
      otaStatusResolver = null;
    }
    await releaseWakeLock();
  }
  dataChar = null;
  ctrlChar = null;
  syncChar = null;
  otaChar = null;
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
// ESP32 Offline Flash Sync (binary download over SYNC_CHAR_UUID)
// ============================================================================
function computeGsrFromRaw(raw) {
  if (raw < 2040) {
    const resistance = ((4096 + 2 * raw) * 10000) / (2048 - raw);
    return {
      ohm: Math.round(resistance),
      us: resistance > 0 ? Number((1000000 / resistance).toFixed(2)) : 0,
    };
  }
  return { ohm: null, us: 0 };
}

function analyzeBatchHotflashes(samples, threshold) {
  const windowHistory = [];
  let lastAutoTs = 0;

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    // 3-punts moving average
    const startIdx = Math.max(0, i - 2);
    let sum = 0;
    for (let j = startIdx; j <= i; j++) sum += samples[j].us;
    const smoothedUs = sum / (i - startIdx + 1);

    windowHistory.push({ ts: s.ts, us: smoothedUs });
    const cutoff = s.ts - HOTFLASH_WINDOW_MS;
    while (windowHistory.length > 0 && windowHistory[0].ts < cutoff) {
      windowHistory.shift();
    }

    let minVal = smoothedUs;
    for (const pt of windowHistory) {
      if (pt.us < minVal) minVal = pt.us;
    }

    const delta30s = Math.max(0, smoothedUs - minVal);
    s.delta30s = Number(delta30s.toFixed(2));
    s.event = "";

    if (
      windowHistory.length >= 3 &&
      delta30s >= threshold &&
      s.ts - lastAutoTs >= HOTFLASH_LOCKOUT_BLE_MS
    ) {
      lastAutoTs = s.ts;
      s.event = "auto_hotflash";
    }
  }
}

async function startEspSync() {
  if (!ctrlChar || !syncChar || isSyncing) return;

  isSyncing = true;
  syncExpectedCount = 0;
  syncEspUptimeSec = 0;
  syncReceiveStartMs = Date.now();
  syncRawRecords = [];

  btnSyncEsp.disabled = true;
  btnClearEsp.disabled = true;
  syncProgressWrap.classList.remove("hidden");
  syncProgressBar.style.width = "0%";
  syncStatusText.classList.remove("hidden");
  syncStatusText.textContent = "Sync starten op ESP32...";

  await requestWakeLock();
  try {
    await sendCtrlCommand("SYNC");
  } catch (err) {
    isSyncing = false;
    btnSyncEsp.disabled = false;
    btnClearEsp.disabled = false;
    syncStatusText.textContent = "Sync starten mislukt: " + err.message;
    await releaseWakeLock();
  }
}

async function finalizeEspSync() {
  isSyncing = false;
  await releaseWakeLock();
  btnSyncEsp.disabled = !syncChar;
  btnClearEsp.disabled = !ctrlChar;

  if (syncRawRecords.length === 0) {
    syncProgressBar.style.width = "100%";
    syncStatusText.textContent = "Geen opgeslagen metingen op de ESP32.";
    return;
  }

  const nowMs = Date.now();
  const samples = syncRawRecords.map((rec) => {
    // Als tsSec >= 1.7e9 is het een echte Unix epoch; anders herleiden we t.o.v. ESP uptime
    const tsMs =
      rec.tsSec >= 1700000000
        ? rec.tsSec * 1000
        : nowMs - Math.max(0, syncEspUptimeSec - rec.tsSec) * 1000;
    const { ohm, us } = computeGsrFromRaw(rec.raw);
    return {
      ts: tsMs,
      raw: rec.raw,
      mv: rec.mv,
      ohm,
      us,
      ms: rec.tsSec * 1000,
      delta30s: 0,
      event: "",
    };
  });

  // Draai opvlieger-detectie over de hele gedownloade nacht-sessie
  const threshold = Number(thresholdSelect.value) || 2.0;
  analyzeBatchHotflashes(samples, threshold);

  const startedAt = samples[0].ts;
  const endedAt = samples[samples.length - 1].ts;
  const customName = sessionNameInput.value.trim();
  const session = {
    id: "sync_" + Date.now(),
    name: customName || `ESP32 Sync ${new Date(startedAt).toLocaleString("nl-NL")}`,
    startedAt,
    endedAt,
    samples,
  };

  await saveSession(session);
  await renderSessions();
  openSessionViewer(session);

  const flashes = samples.filter((s) => s.event).length;
  const elapsedSec = Math.max(1, Math.round((Date.now() - syncReceiveStartMs) / 1000));
  syncProgressBar.style.width = "100%";
  syncStatusText.textContent = `Klaar! ${samples.length} metingen opgeslagen (${flashes} opvliegers) in ${elapsedSec}s.`;
}

function onBleSyncData(event) {
  const view = event.target.value;
  if (!view || view.byteLength < 4) return;

  // Check magic "GSR1" header (12 bytes)
  if (
    view.byteLength === 12 &&
    view.getUint8(0) === 0x47 &&
    view.getUint8(1) === 0x53 &&
    view.getUint8(2) === 0x52 &&
    view.getUint8(3) === 0x31
  ) {
    syncExpectedCount = view.getUint32(4, true);
    syncEspUptimeSec = view.getUint32(8, true);
    syncRawRecords = [];
    syncStatusText.textContent = `Downloaden: 0 / ${syncExpectedCount} metingen...`;
    return;
  }

  // Check magic "END!" footer (4 bytes)
  if (
    view.byteLength === 4 &&
    view.getUint8(0) === 0x45 &&
    view.getUint8(1) === 0x4e &&
    view.getUint8(2) === 0x44 &&
    view.getUint8(3) === 0x21
  ) {
    finalizeEspSync().catch(console.error);
    return;
  }

  // Data pakket: reeks van 8-byte LogRecords (tsSec, raw, mv)
  const recordCount = Math.floor(view.byteLength / 8);
  for (let i = 0; i < recordCount; i++) {
    const offset = i * 8;
    syncRawRecords.push({
      tsSec: view.getUint32(offset, true),
      raw: view.getUint16(offset + 4, true),
      mv: view.getUint16(offset + 6, true),
    });
  }

  if (syncExpectedCount > 0) {
    const pct = Math.min(100, Math.round((syncRawRecords.length / syncExpectedCount) * 100));
    syncProgressBar.style.width = `${pct}%`;
    syncStatusText.textContent = `Downloaden: ${syncRawRecords.length} / ${syncExpectedCount} metingen (${pct}%)`;
  }
}

async function clearEspMemory() {
  if (!ctrlChar || isSyncing) return;
  if (!confirm("Alle opgeslagen metingen op de ESP32-S3 wissen? Zorg dat je ze eerst gedownload hebt.")) {
    return;
  }
  try {
    await sendCtrlCommand("CLEAR");
    espStoredBadge.textContent = "0 metingen";
    syncStatusText.classList.remove("hidden");
    syncStatusText.textContent = "ESP32 Flash-geheugen gewist.";
    syncProgressWrap.classList.add("hidden");
  } catch (err) {
    alert("Wissen mislukt: " + err.message);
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
    const phase = step % 28;
    let flashBoost = 0;
    if (phase >= 8 && phase <= 16) {
      flashBoost = ((phase - 7) / 9) * 3.4;
    } else if (phase > 16 && phase <= 25) {
      flashBoost = Math.max(0, 3.4 * (1 - (phase - 16) / 9));
    }

    const us = Math.max(0.5, Number((4.4 + flashBoost + (Math.random() - 0.5) * 0.18).toFixed(2)));
    const ohm = Math.round(1000000 / us);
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

  // Update ESP32 Flash geheugen status indien meegestuurd
  if (typeof data.stored === "number") {
    const stored = data.stored;
    espStoredBadge.textContent = `${stored.toLocaleString("nl-NL")} metingen`;
    espStoredBadge.className = stored > 0 ? "badge badge-online" : "badge badge-offline";
    const intervalSec = (Number(intervalSelect.value) || 1000) / 1000;
    espStoredDuration.textContent = `Geschatte duur: ${formatDuration(stored * intervalSec * 1000)}`;
    espTimeStatus.textContent = data.tsOk ? "Tijd gesynchroniseerd" : "Uptime-tijd";
  }

  if (typeof data.fw === "string" && data.fw) {
    fwVersionBadge.textContent = `v${data.fw}`;
    fwVersionBadge.className = "badge badge-online";
  }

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
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}u ${m}m`;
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
        <button class="btn-small primary" data-action="view">Bekijk</button>
        <button class="btn-small" data-action="csv">Download CSV</button>
        <button class="btn-small" data-action="json">JSON</button>
        <button class="btn-small danger" data-action="delete">Verwijder</button>
      </div>
    `;
    el.querySelector(".session-title").textContent = session.name;

    el.querySelector('[data-action="view"]').addEventListener("click", () => openSessionViewer(session));
    el.querySelector('[data-action="csv"]').addEventListener("click", () => exportCsv(session));
    el.querySelector('[data-action="json"]').addEventListener("click", () => exportJson(session));
    el.querySelector('[data-action="delete"]').addEventListener("click", async () => {
      if (confirm(`Sessie "${session.name}" verwijderen?`)) {
        if (viewedSession && viewedSession.id === session.id) {
          closeSessionViewer();
        }
        await deleteSession(session.id);
        await renderSessions();
      }
    });

    sessionsList.appendChild(el);
  }
}

// ============================================================================
// Sessie-viewer (bekijk opgeslagen sessie + grafiek + opvliegers in de app)
// ============================================================================
function openSessionViewer(session) {
  viewedSession = session;
  sessionViewerCard.classList.remove("hidden");
  viewerTitle.textContent = session.name;

  const samples = session.samples || [];
  const count = samples.length;
  const duration = formatDuration((session.endedAt || session.startedAt) - session.startedAt);
  const usValues = samples.map((s) => s.us);
  const minUs = count > 0 ? Math.min(...usValues).toFixed(2) : "0.00";
  const maxUs = count > 0 ? Math.max(...usValues).toFixed(2) : "0.00";
  const avgUs = count > 0 ? (usValues.reduce((a, b) => a + b, 0) / count).toFixed(2) : "0.00";
  const events = samples.filter((s) => s.event);

  viewerSummary.innerHTML =
    `<span>${count.toLocaleString("nl-NL")} metingen · ${duration}</span>` +
    `<span>Min ${minUs} · Gem ${avgUs} · Max ${maxUs} µS · 🔥 ${events.length}</span>`;

  if (count > 0) {
    const startTs = samples[0].ts;
    const endTs = samples[count - 1].ts;
    const midTs = Math.round((startTs + endTs) / 2);
    viewerTimeStart.textContent = new Date(startTs).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" });
    viewerTimeMid.textContent = new Date(midTs).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" });
    viewerTimeEnd.textContent = new Date(endTs).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" });
  } else {
    viewerTimeStart.textContent = "--";
    viewerTimeMid.textContent = "--";
    viewerTimeEnd.textContent = "--";
  }

  viewerEventsList.innerHTML = "";
  if (events.length === 0) {
    viewerEventsList.innerHTML = '<span class="metric-label">Geen opvliegers gedetecteerd in deze sessie.</span>';
  } else {
    for (const ev of events) {
      const chip = document.createElement("span");
      chip.className = ev.event === "manual_hotflash" ? "event-chip manual" : "event-chip";
      const t = new Date(ev.ts).toLocaleTimeString("nl-NL");
      chip.textContent =
        ev.event === "manual_hotflash"
          ? `🟣 ${t} (handmatig)`
          : `🔥 ${t} (+${Number(ev.delta30s ?? 0).toFixed(2)} µS)`;
      viewerEventsList.appendChild(chip);
    }
  }

  drawViewerChart();
  sessionViewerCard.scrollIntoView({ behavior: "smooth", block: "start" });
}

function closeSessionViewer() {
  viewedSession = null;
  sessionViewerCard.classList.add("hidden");
}

function drawViewerChart() {
  if (!viewedSession) return;
  const samples = viewedSession.samples || [];
  const ctx = viewerChart.getContext("2d");
  const dpr = window.devicePixelRatio || 1;
  const width = viewerChart.clientWidth || 600;
  const height = viewerChart.clientHeight || 190;

  if (viewerChart.width !== Math.round(width * dpr) || viewerChart.height !== Math.round(height * dpr)) {
    viewerChart.width = Math.round(width * dpr);
    viewerChart.height = Math.round(height * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  if (samples.length === 0) return;

  const metric = viewerMetricSelect.value;
  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i][metric];
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
  }
  const pad = (maxVal - minVal) * 0.12 || 1;
  const yMin = Math.max(0, minVal - pad);
  const yMax = maxVal + pad;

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

  const padX = 10;
  const padY = 14;
  const plotW = width - padX * 2;
  const plotH = height - padY * 2;

  // Downsample voor vlotte weergave bij lange sessies (bv. 28.800 punten over 8 uur)
  const maxPoints = Math.max(200, Math.round(plotW));
  const step = Math.max(1, Math.floor(samples.length / maxPoints));

  const getX = (idx) =>
    padX + (samples.length === 1 ? plotW : (idx / (samples.length - 1)) * plotW);
  const getY = (val) => padY + plotH - ((val - yMin) / (yMax - yMin)) * plotH;

  ctx.beginPath();
  let first = true;
  for (let i = 0; i < samples.length; i += step) {
    const x = getX(i);
    const y = getY(samples[i][metric]);
    if (first) {
      ctx.moveTo(x, y);
      first = false;
    } else {
      ctx.lineTo(x, y);
    }
  }
  if ((samples.length - 1) % step !== 0) {
    const lastIdx = samples.length - 1;
    ctx.lineTo(getX(lastIdx), getY(samples[lastIdx][metric]));
  }

  ctx.strokeStyle = "#38bdf8";
  ctx.lineWidth = 1.8;
  ctx.lineJoin = "round";
  ctx.stroke();

  ctx.lineTo(padX + plotW, height);
  ctx.lineTo(padX, height);
  ctx.closePath();
  const grad = ctx.createLinearGradient(0, 0, 0, height);
  grad.addColorStop(0, "rgba(56, 189, 248, 0.25)");
  grad.addColorStop(1, "rgba(56, 189, 248, 0.0)");
  ctx.fillStyle = grad;
  ctx.fill();

  // Teken alle opvlieger-markeringen op hun exacte positie
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    if (!s.event) continue;
    const x = getX(i);
    const y = getY(s[metric]);
    const color = s.event === "manual_hotflash" ? "#c084fc" : "#f97316";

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
    ctx.arc(x, y, 4, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
  }
}

// ============================================================================
// BLE OTA Firmware Update
// ============================================================================
function onBleOtaStatus(event) {
  const msg = new TextDecoder("utf-8").decode(event.target.value).trim();
  if (otaStatusResolver) {
    const resolve = otaStatusResolver;
    otaStatusResolver = null;
    resolve(msg);
  }
}

function waitForOtaStatus(timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      otaStatusResolver = null;
      reject(new Error("Time-out bij wachten op ESP32 OTA-bevestiging"));
    }, timeoutMs);
    otaStatusResolver = (msg) => {
      clearTimeout(timer);
      resolve(msg);
    };
  });
}

async function startBleOta() {
  if (!ctrlChar || !otaChar || isOtaRunning || isSyncing) return;
  const file = otaFileInput.files && otaFileInput.files[0];
  if (!file) return;

  if (!confirm(`Firmware "${file.name}" (${Math.round(file.size / 1024)} KB) via BLE op de ESP32 flashen?`)) {
    return;
  }

  isOtaRunning = true;
  otaAbortFlag = false;
  updateOtaButtonState();
  btnSyncEsp.disabled = true;
  btnClearEsp.disabled = true;
  btnAbortOta.classList.remove("hidden");
  otaProgressWrap.classList.remove("hidden");
  otaProgressBar.style.width = "0%";
  otaStatusText.classList.remove("hidden");
  otaStatusText.textContent = "ESP32 OTA-partitie voorbereiden...";

  await requestWakeLock();
  const startTime = Date.now();

  try {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);

    // 1. Start OTA op ESP32 en wacht op "OK"
    const beginPromise = waitForOtaStatus(20000);
    await sendCtrlCommand(`OTA_BEGIN:${bytes.length}`);
    const beginResp = await beginPromise;
    if (beginResp !== "OK") {
      throw new Error(`ESP32 weigerde OTA (${beginResp})`);
    }

    // 2. Verstuur firmware in chunks (probeer 200 bytes; val terug op 20 bytes bij korte MTU)
    let chunkSize = 200;
    let offset = 0;
    const totalKb = Math.round(bytes.length / 1024);

    while (offset < bytes.length) {
      if (otaAbortFlag) {
        await sendCtrlCommand("OTA_ABORT").catch(() => {});
        throw new Error("Geannuleerd door gebruiker");
      }

      const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
      try {
        await otaChar.writeValueWithResponse(slice);
      } catch (err) {
        if (offset === 0 && chunkSize > 20) {
          chunkSize = 20;
          continue;
        }
        throw err;
      }

      offset += slice.length;
      const pct = Math.min(100, Math.round((offset / bytes.length) * 100));
      otaProgressBar.style.width = `${pct}%`;
      otaStatusText.textContent = `Uploaden: ${Math.round(offset / 1024)} / ${totalKb} KB (${pct}%)`;
    }

    // 3. Afronden en herstarten
    otaStatusText.textContent = "Firmware verifiëren op ESP32...";
    const endPromise = waitForOtaStatus(15000);
    await sendCtrlCommand("OTA_END");
    const endResp = await endPromise;
    if (endResp !== "DONE") {
      throw new Error(`Verificatie mislukt (${endResp})`);
    }

    const sec = Math.max(1, Math.round((Date.now() - startTime) / 1000));
    otaProgressBar.style.width = "100%";
    otaStatusText.textContent = `Update geslaagd in ${sec}s! De ESP32 herstart nu — verbind over enkele seconden opnieuw.`;
  } catch (err) {
    otaStatusText.textContent = `OTA mislukt: ${err.message}`;
  } finally {
    isOtaRunning = false;
    btnAbortOta.classList.add("hidden");
    await releaseWakeLock();
    if (bleDevice && bleDevice.gatt.connected) {
      btnSyncEsp.disabled = !syncChar;
      btnClearEsp.disabled = !ctrlChar;
      updateOtaButtonState();
    }
  }
}

// ============================================================================
// Event listeners & Initialisatie
// ============================================================================
btnConnect.addEventListener("click", connectBle);
btnDisconnect.addEventListener("click", disconnect);
btnDemo.addEventListener("click", startDemo);
btnSyncEsp.addEventListener("click", startEspSync);
btnClearEsp.addEventListener("click", clearEspMemory);
otaFileInput.addEventListener("change", updateOtaButtonState);
btnStartOta.addEventListener("click", startBleOta);
btnAbortOta.addEventListener("click", () => {
  otaAbortFlag = true;
});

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
    sendCtrlCommand(intervalSelect.value).catch(console.warn);
  }
});

chartMetricSelect.addEventListener("change", drawChart);
viewerMetricSelect.addEventListener("change", drawViewerChart);
btnCloseViewer.addEventListener("click", closeSessionViewer);

btnClearAll.addEventListener("click", async () => {
  if (confirm("Alle opgeslagen log-sessies op dit toestel verwijderen?")) {
    closeSessionViewer();
    await clearAllSessions();
    await renderSessions();
  }
});

window.addEventListener("resize", () => {
  drawChart();
  drawViewerChart();
});

// Controleer Web Bluetooth ondersteuning
if (!navigator.bluetooth) {
  bleWarning.classList.remove("hidden");
}

// Registreer Service Worker voor PWA offline ondersteuning + automatische updates
if ("serviceWorker" in navigator) {
  let refreshing = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (refreshing || isRecording || isSyncing || isOtaRunning) return;
    refreshing = true;
    window.location.reload();
  });
  navigator.serviceWorker.register("sw.js").catch(() => {});
}

// Laad bestaande sessies bij opstarten
renderSessions().catch(console.error);
