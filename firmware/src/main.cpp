#include <Arduino.h>
#include <LittleFS.h>
#include <NimBLEDevice.h>
#include <Update.h>

static constexpr const char* FW_VERSION = "1.2.1";

// ============================================================================
// Hardware configuratie — ESP32-S3-Zero + Grove GSR Sensor v1.2
// ============================================================================
// Gebruik een ADC1-pin (GPIO1 t/m GPIO10 op ESP32-S3).
// Gebruik GEEN ADC2-pin omdat die conflicteert met BLE/Wi-Fi.
static constexpr uint8_t GSR_PIN = 4;            // GPIO4 (ADC1_CH3)
static constexpr uint8_t SAMPLE_COUNT = 16;      // Aantal samples voor middeling
static constexpr uint16_t SAMPLE_DELAY_MS = 2;   // Vertraging tussen samples

// Standaard meetinterval (1 Hz = 1000 ms), aanpasbaar via BLE Control characteristic
static constexpr uint32_t DEFAULT_INTERVAL_MS = 1000;
static constexpr uint32_t MIN_INTERVAL_MS = 100;
static constexpr uint32_t MAX_INTERVAL_MS = 60000;

// ============================================================================
// Lokale opslag configuratie (LittleFS in 4 MB Flash — 2-bestands ringbuffer)
// ============================================================================
static constexpr const char* LOG_OLD_PATH = "/gsr_log_old.bin";
static constexpr const char* LOG_CUR_PATH = "/gsr_log.bin";
static constexpr size_t MAX_LOG_FILE_BYTES = 640 * 1024;   // ~22.7 uur per bestand (22.7-45.5 uur totaal)
static constexpr size_t RAM_BUFFER_CAPACITY = 60;          // 60 samples (~1 min bij 1 Hz)
static constexpr size_t FLASH_RESERVE_BYTES = 32 * 1024;   // 32 KB veiligheidsmarge

struct __attribute__((packed)) LogRecord {
    uint32_t tsSec;  // Unix epoch seconden (als tijd gesynchroniseerd is) of uptime seconden
    uint16_t raw;    // Gemiddelde 12-bit ADC waarde (0..4095)
    uint16_t mv;     // Gemiddelde gekalibreerde spanning in mV
};
static_assert(sizeof(LogRecord) == 8, "LogRecord must be 8 bytes");

static bool fsReady = false;
static LogRecord ramBuffer[RAM_BUFFER_CAPACITY];
static size_t ramBufferCount = 0;
static uint32_t flashRecordCount = 0;

// Tijdssynchronisatie vanaf gsm (epochOffsetSec = unixSec - uptimeSec)
static bool timeSynced = false;
static int64_t epochOffsetSec = 0;

// ============================================================================
// BLE configuratie
// ============================================================================
static constexpr const char* DEVICE_NAME = "ESP32-GSR-Sensor";
static constexpr const char* SERVICE_UUID = "4fafc201-1fb5-459e-8fcc-c5c9c331914b";
static constexpr const char* DATA_CHAR_UUID = "beb5483e-36e1-4688-b7f5-ea07361b26a8";
static constexpr const char* CTRL_CHAR_UUID = "c9a8483e-36e1-4688-b7f5-ea07361b26a9";
static constexpr const char* SYNC_CHAR_UUID = "d4b9483e-36e1-4688-b7f5-ea07361b26aa";
static constexpr const char* OTA_CHAR_UUID  = "e5c0483e-36e1-4688-b7f5-ea07361b26ab";

static NimBLEServer* pServer = nullptr;
static NimBLECharacteristic* pDataChar = nullptr;
static NimBLECharacteristic* pCtrlChar = nullptr;
static NimBLECharacteristic* pSyncChar = nullptr;
static NimBLECharacteristic* pOtaChar  = nullptr;

static volatile bool deviceConnected = false;
static volatile uint16_t activeConnHandle = 0;
static volatile uint32_t measureIntervalMs = DEFAULT_INTERVAL_MS;
static uint32_t lastMeasureMs = 0;

// Sync state machine (non-blocking in loop)
static volatile bool syncRequested = false;
static volatile bool clearRequested = false;
static volatile bool abortRequested = false;
static bool syncInProgress = false;
static uint8_t syncPhase = 0; // 0 = old file, 1 = current file
static File syncFile;
static uint32_t syncTotalRecords = 0;
static uint32_t syncSentRecords = 0;

// BLE OTA state
static volatile bool otaBeginRequested = false;
static volatile bool otaEndRequested = false;
static volatile bool otaAbortRequested = false;
static volatile size_t otaRequestedSize = 0;
static volatile bool otaInProgress = false;
static volatile bool otaRebootPending = false;
static uint32_t otaRebootAtMs = 0;
static size_t otaExpectedSize = 0;
static size_t otaReceivedSize = 0;

// ============================================================================
// LittleFS helpers
// ============================================================================
static uint32_t getCurrentTimestampSec() {
    uint32_t uptimeSec = millis() / 1000;
    if (timeSynced) {
        int64_t ts = static_cast<int64_t>(uptimeSec) + epochOffsetSec;
        return ts > 0 ? static_cast<uint32_t>(ts) : uptimeSec;
    }
    return uptimeSec;
}

static uint32_t totalStoredRecords() {
    return flashRecordCount + static_cast<uint32_t>(ramBufferCount);
}

static uint32_t fileRecordCount(const char* path) {
    if (!fsReady || !LittleFS.exists(path)) {
        return 0;
    }
    File f = LittleFS.open(path, "r");
    if (!f) return 0;
    uint32_t count = static_cast<uint32_t>(f.size() / sizeof(LogRecord));
    f.close();
    return count;
}

static size_t fileByteSize(const char* path) {
    if (!fsReady || !LittleFS.exists(path)) {
        return 0;
    }
    File f = LittleFS.open(path, "r");
    if (!f) return 0;
    size_t sz = f.size();
    f.close();
    return sz;
}

static void refreshFlashRecordCount() {
    flashRecordCount = fileRecordCount(LOG_OLD_PATH) + fileRecordCount(LOG_CUR_PATH);
}

static void rotateLogFiles() {
    if (!fsReady) return;
    if (LittleFS.exists(LOG_OLD_PATH)) {
        LittleFS.remove(LOG_OLD_PATH);
    }
    if (LittleFS.exists(LOG_CUR_PATH)) {
        LittleFS.rename(LOG_CUR_PATH, LOG_OLD_PATH);
    }
    refreshFlashRecordCount();
    if (Serial) {
        Serial.printf("[FS] Logbestanden geroteerd (%lu oudste records behouden)\n",
                      static_cast<unsigned long>(flashRecordCount));
    }
}

static bool flushRamBufferToFlash() {
    if (!fsReady || ramBufferCount == 0) {
        return true;
    }

    size_t bytesToWrite = ramBufferCount * sizeof(LogRecord);
    size_t curBytes = fileByteSize(LOG_CUR_PATH);
    size_t totalBytes = LittleFS.totalBytes();
    size_t usedBytes = LittleFS.usedBytes();

    // Roteer zodra het huidige bestand vol is (~22.7 uur) of Flash bijna vol raakt
    if (curBytes + bytesToWrite > MAX_LOG_FILE_BYTES ||
        usedBytes + bytesToWrite + FLASH_RESERVE_BYTES > totalBytes) {
        rotateLogFiles();
    }

    File f = LittleFS.open(LOG_CUR_PATH, "a");
    if (!f) {
        if (Serial) {
            Serial.println("[FS] Fout bij openen logbestand");
        }
        return false;
    }

    size_t written = f.write(reinterpret_cast<const uint8_t*>(ramBuffer), bytesToWrite);
    f.close();

    if (written == bytesToWrite) {
        flashRecordCount += static_cast<uint32_t>(ramBufferCount);
        ramBufferCount = 0;
        return true;
    }
    return false;
}

static void clearStoredLogs() {
    if (syncInProgress) {
        if (syncFile) syncFile.close();
        syncInProgress = false;
    }
    ramBufferCount = 0;
    if (fsReady) {
        if (LittleFS.exists(LOG_OLD_PATH)) LittleFS.remove(LOG_OLD_PATH);
        if (LittleFS.exists(LOG_CUR_PATH)) LittleFS.remove(LOG_CUR_PATH);
    }
    flashRecordCount = 0;
    if (Serial) {
        Serial.println("[FS] Opgeslagen logs gewist");
    }
}

static void recordSampleToBuffer(uint16_t raw, uint16_t mv) {
    if (!fsReady) return;

    ramBuffer[ramBufferCount].tsSec = getCurrentTimestampSec();
    ramBuffer[ramBufferCount].raw = raw;
    ramBuffer[ramBufferCount].mv = mv;
    ramBufferCount++;

    if (ramBufferCount >= RAM_BUFFER_CAPACITY) {
        flushRamBufferToFlash();
    }
}

static void notifyOtaStatus(const char* msg) {
    if (!pOtaChar || !deviceConnected) return;
    pOtaChar->setValue(reinterpret_cast<const uint8_t*>(msg), strlen(msg));
    pOtaChar->notify();
}

// ============================================================================
// BLE Callbacks
// ============================================================================
class ServerCallbacks : public NimBLEServerCallbacks {
    void onConnect(NimBLEServer* server, ble_gap_conn_desc* desc) override {
        deviceConnected = true;
        activeConnHandle = desc->conn_handle;
        // Langere BLE connection interval (50-100 ms) spaart batterij bij normaal gebruik
        server->updateConnParams(desc->conn_handle, 40, 80, 0, 400);
        if (Serial) Serial.println("[BLE] Client verbonden");
    }

    void onDisconnect(NimBLEServer* server) override {
        deviceConnected = false;
        abortRequested = true;
        if (otaInProgress) {
            Update.abort();
            otaInProgress = false;
            if (Serial) Serial.println("[OTA] Afgebroken door BLE disconnect");
        }
        if (Serial) Serial.println("[BLE] Client verbroken — lokaal loggen loopt door");
        NimBLEDevice::startAdvertising();
    }
};

class OtaCallbacks : public NimBLECharacteristicCallbacks {
    void onWrite(NimBLECharacteristic* characteristic) override {
        if (!otaInProgress) return;
        std::string chunk = characteristic->getValue();
        if (chunk.empty()) return;

        size_t written = Update.write(
            reinterpret_cast<uint8_t*>(const_cast<char*>(chunk.data())),
            chunk.size()
        );
        if (written != chunk.size()) {
            Update.abort();
            otaInProgress = false;
            notifyOtaStatus("ERR:write");
            if (Serial) Serial.printf("[OTA] Write fout: %s\n", Update.errorString());
            return;
        }
        otaReceivedSize += written;
    }
};

class ControlCallbacks : public NimBLECharacteristicCallbacks {
    void onWrite(NimBLECharacteristic* characteristic) override {
        std::string value = characteristic->getValue();
        if (value.empty()) {
            return;
        }

        if (value.rfind("OTA_BEGIN:", 0) == 0) {
            size_t totalSize = static_cast<size_t>(strtoul(value.c_str() + 10, nullptr, 10));
            if (totalSize == 0) {
                notifyOtaStatus("ERR:size");
                return;
            }
            otaRequestedSize = totalSize;
            otaBeginRequested = true;
            return;
        }

        if (value == "OTA_END") {
            otaEndRequested = true;
            return;
        }

        if (value == "OTA_ABORT") {
            otaAbortRequested = true;
            return;
        }

        if (value == "SYNC") {
            syncRequested = true;
            if (Serial) Serial.println("[BLE] SYNC aangevraagd");
            return;
        }

        if (value == "CLEAR") {
            clearRequested = true;
            if (Serial) Serial.println("[BLE] CLEAR aangevraagd");
            return;
        }

        if (value == "ABORT") {
            abortRequested = true;
            if (Serial) Serial.println("[BLE] ABORT aangevraagd");
            return;
        }

        if (value.rfind("TIME:", 0) == 0) {
            int64_t unixSec = strtoll(value.c_str() + 5, nullptr, 10);
            if (unixSec >= 1700000000LL) {
                epochOffsetSec = unixSec - static_cast<int64_t>(millis() / 1000);
                timeSynced = true;
                if (Serial) {
                    Serial.printf("[BLE] Tijd gesynchroniseerd: %lld\n",
                                  static_cast<long long>(unixSec));
                }
            }
            return;
        }

        // Backward compatible: geheel getal in ms voor meetinterval
        long requestedMs = strtol(value.c_str(), nullptr, 10);
        if (requestedMs >= static_cast<long>(MIN_INTERVAL_MS) &&
            requestedMs <= static_cast<long>(MAX_INTERVAL_MS)) {
            measureIntervalMs = static_cast<uint32_t>(requestedMs);
            if (Serial) {
                Serial.printf("[BLE] Meetinterval aangepast naar %lu ms\n",
                              static_cast<unsigned long>(measureIntervalMs));
            }
        }
    }
};

// ============================================================================
// BLE Sync (streamt eerst /gsr_log_old.bin, daarna /gsr_log.bin over SYNC_CHAR_UUID)
// ============================================================================
static bool openNextSyncFile() {
    if (syncFile) syncFile.close();
    while (syncPhase <= 1) {
        const char* path = (syncPhase == 0) ? LOG_OLD_PATH : LOG_CUR_PATH;
        syncPhase++;
        if (LittleFS.exists(path)) {
            syncFile = LittleFS.open(path, "r");
            if (syncFile && syncFile.size() >= sizeof(LogRecord)) {
                return true;
            }
            if (syncFile) syncFile.close();
        }
    }
    return false;
}

static void startBleSync() {
    if (!deviceConnected) return;

    flushRamBufferToFlash();
    refreshFlashRecordCount();

    // Sneller connection interval (15-30 ms) voor vlotte download
    pServer->updateConnParams(activeConnHandle, 12, 24, 0, 400);
    delay(50);

    // Header packet (12 bytes): "GSR1" + uint32 totalRecords + uint32 uptimeSec
    uint8_t header[12];
    header[0] = 'G';
    header[1] = 'S';
    header[2] = 'R';
    header[3] = '1';
    uint32_t totalRecs = flashRecordCount;
    uint32_t uptimeSec = millis() / 1000;
    memcpy(header + 4, &totalRecs, 4);
    memcpy(header + 8, &uptimeSec, 4);

    pSyncChar->setValue(header, sizeof(header));
    pSyncChar->notify();
    delay(20);

    syncPhase = 0;
    if (totalRecs == 0 || !openNextSyncFile()) {
        const uint8_t endMarker[4] = {'E', 'N', 'D', '!'};
        pSyncChar->setValue(endMarker, sizeof(endMarker));
        pSyncChar->notify();
        pServer->updateConnParams(activeConnHandle, 40, 80, 0, 400);
        return;
    }

    syncTotalRecords = totalRecs;
    syncSentRecords = 0;
    syncInProgress = true;
}

static void stepBleSync() {
    if (!syncInProgress) return;

    if (!deviceConnected || abortRequested) {
        abortRequested = false;
        if (syncFile) syncFile.close();
        syncInProgress = false;
        return;
    }

    // Bepaal veilige payload-grootte op basis van negotiated MTU (veelvoud van 8 bytes)
    uint16_t mtu = pServer->getPeerMTU(activeConnHandle);
    uint16_t maxPayload = (mtu > 23) ? (mtu - 3) : 20;
    if (maxPayload > 240) maxPayload = 240;
    uint16_t chunkBytes = (maxPayload / sizeof(LogRecord)) * sizeof(LogRecord);
    if (chunkBytes < sizeof(LogRecord)) chunkBytes = sizeof(LogRecord);

    uint8_t buf[240];
    // Stuur max 4 pakketten per loop-iteratie zodat metingen niet achterlopen
    for (int i = 0; i < 4 && syncInProgress; ++i) {
        size_t bytesRead = syncFile.read(buf, chunkBytes);
        if (bytesRead >= sizeof(LogRecord)) {
            size_t validBytes = (bytesRead / sizeof(LogRecord)) * sizeof(LogRecord);
            pSyncChar->setValue(buf, validBytes);
            pSyncChar->notify();
            syncSentRecords += static_cast<uint32_t>(validBytes / sizeof(LogRecord));
            delay(15);
        } else if (!openNextSyncFile()) {
            syncInProgress = false;
            delay(20);
            const uint8_t endMarker[4] = {'E', 'N', 'D', '!'};
            pSyncChar->setValue(endMarker, sizeof(endMarker));
            pSyncChar->notify();
            // Terug naar energiezuinig connection interval
            pServer->updateConnParams(activeConnHandle, 40, 80, 0, 400);
            if (Serial) {
                Serial.printf("[BLE] SYNC voltooid: %lu metingen verstuurd\n",
                              static_cast<unsigned long>(syncSentRecords));
            }
        }
    }
}

// ============================================================================
// Sensor uitlezen (Grove GSR v1.2 op 3.3V)
// ============================================================================
struct GsrReading {
    uint16_t raw;         // Gemiddelde 12-bit ADC waarde (0..4095)
    uint16_t mv;          // Gemiddelde gekalibreerde spanning in mV
    int32_t ohm;          // Geschatte weerstand in Ohm (-1 bij open circuit)
    float microSiemens;   // Geschatte geleidbaarheid in uS (0.0 bij open circuit)
};

static GsrReading readGsrSensor() {
    uint32_t rawSum = 0;
    uint32_t mvSum = 0;

    for (uint8_t i = 0; i < SAMPLE_COUNT; ++i) {
        rawSum += analogRead(GSR_PIN);
        mvSum += analogReadMilliVolts(GSR_PIN);
        delay(SAMPLE_DELAY_MS);
    }

    GsrReading reading{};
    reading.raw = static_cast<uint16_t>(rawSum / SAMPLE_COUNT);
    reading.mv = static_cast<uint16_t>(mvSum / SAMPLE_COUNT);

    // Seeed Grove GSR v1.2 formule geschaald van 10-bit (512/1024) naar 12-bit (2048/4096).
    // Kalibreer de potentiometer op de GSR-module met open elektrodes rond raw ~2048 (~1650 mV).
    if (reading.raw < 2040) {
        float denom = 2048.0f - static_cast<float>(reading.raw);
        float resistance = ((4096.0f + 2.0f * static_cast<float>(reading.raw)) * 10000.0f) / denom;
        reading.ohm = static_cast<int32_t>(resistance);
        reading.microSiemens = (resistance > 0.0f) ? (1000000.0f / resistance) : 0.0f;
    } else {
        reading.ohm = -1;
        reading.microSiemens = 0.0f;
    }

    return reading;
}

// ============================================================================
// Setup & Loop
// ============================================================================
void setup() {
    // Verlaag CPU naar 80 MHz (minimum voor BLE op ESP32-S3) voor langere batterijduur
    setCpuFrequencyMhz(80);

    Serial.begin(115200);
    delay(500);
    Serial.println("\n=== ESP32-S3-Zero GSR v1.2 BLE + Offline Flash Logger ===");

    // LittleFS mounten (formatteert automatisch de eerste keer)
    if (LittleFS.begin(true)) {
        fsReady = true;
        refreshFlashRecordCount();
        Serial.printf("[FS] LittleFS klaar (%lu/%lu KB gebruikt, %lu opgeslagen metingen)\n",
                      static_cast<unsigned long>(LittleFS.usedBytes() / 1024),
                      static_cast<unsigned long>(LittleFS.totalBytes() / 1024),
                      static_cast<unsigned long>(flashRecordCount));
    } else {
        Serial.println("[FS] LittleFS mount mislukt — alleen live BLE actief");
    }

    // ADC instellen (12-bit, volledige 0..3.3V range)
    analogReadResolution(12);
    analogSetPinAttenuation(GSR_PIN, ADC_11db);
    pinMode(GSR_PIN, INPUT);

    // BLE initialiseren met NimBLE (+3 dBm voor lagere piekstroom op 350 mAh LiPo)
    NimBLEDevice::init(DEVICE_NAME);
    NimBLEDevice::setPower(ESP_PWR_LVL_P3);
    NimBLEDevice::setMTU(247);

    pServer = NimBLEDevice::createServer();
    pServer->setCallbacks(new ServerCallbacks());
    pServer->advertiseOnDisconnect(true);

    NimBLEService* pService = pServer->createService(SERVICE_UUID);

    pDataChar = pService->createCharacteristic(
        DATA_CHAR_UUID,
        NIMBLE_PROPERTY::READ | NIMBLE_PROPERTY::NOTIFY
    );

    pCtrlChar = pService->createCharacteristic(
        CTRL_CHAR_UUID,
        NIMBLE_PROPERTY::READ | NIMBLE_PROPERTY::WRITE
    );
    pCtrlChar->setCallbacks(new ControlCallbacks());
    pCtrlChar->setValue(String(measureIntervalMs).c_str());

    pSyncChar = pService->createCharacteristic(
        SYNC_CHAR_UUID,
        NIMBLE_PROPERTY::NOTIFY
    );

    pOtaChar = pService->createCharacteristic(
        OTA_CHAR_UUID,
        NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_NR | NIMBLE_PROPERTY::NOTIFY
    );
    pOtaChar->setCallbacks(new OtaCallbacks());

    pService->start();

    NimBLEAdvertising* pAdvertising = NimBLEDevice::getAdvertising();
    pAdvertising->addServiceUUID(SERVICE_UUID);
    pAdvertising->setScanResponse(true);
    // Rustiger advertising interval (100-200 ms) spaart batterij
    pAdvertising->setMinInterval(160);
    pAdvertising->setMaxInterval(320);
    pAdvertising->start();

    Serial.printf("[BLE] Adverteert als '%s'\n", DEVICE_NAME);
    Serial.printf("[ADC] GSR sensor op GPIO%u, interval %lu ms\n",
                  GSR_PIN, static_cast<unsigned long>(measureIntervalMs));
}

void loop() {
    // Herstart na succesvolle BLE OTA
    if (otaRebootPending && millis() >= otaRebootAtMs) {
        ESP.restart();
    }

    // Verwerk BLE OTA-commando's veilig in de hoofdloop (voorkomt BLE timeout bij flash erase)
    if (otaAbortRequested) {
        otaAbortRequested = false;
        if (otaInProgress) {
            Update.abort();
            otaInProgress = false;
        }
        notifyOtaStatus("ABORTED");
        if (deviceConnected) {
            pServer->updateConnParams(activeConnHandle, 40, 80, 0, 400);
        }
        if (Serial) Serial.println("[OTA] Geannuleerd");
    }

    if (otaBeginRequested) {
        otaBeginRequested = false;
        size_t totalSize = otaRequestedSize;
        flushRamBufferToFlash();
        if (syncInProgress) {
            if (syncFile) syncFile.close();
            syncInProgress = false;
        }
        if (otaInProgress) {
            Update.abort();
            otaInProgress = false;
        }
        if (!Update.begin(totalSize, U_FLASH)) {
            notifyOtaStatus("ERR:begin");
            if (Serial) Serial.printf("[OTA] Begin mislukt: %s\n", Update.errorString());
        } else {
            otaExpectedSize = totalSize;
            otaReceivedSize = 0;
            otaInProgress = true;
            if (deviceConnected) {
                pServer->updateConnParams(activeConnHandle, 12, 24, 0, 400);
            }
            notifyOtaStatus("OK");
            if (Serial) {
                Serial.printf("[OTA] Gestart (%lu bytes)\n",
                              static_cast<unsigned long>(totalSize));
            }
        }
    }

    if (otaEndRequested) {
        otaEndRequested = false;
        if (!otaInProgress) {
            notifyOtaStatus("ERR:state");
        } else {
            otaInProgress = false;
            if (Update.end(true)) {
                notifyOtaStatus("DONE");
                otaRebootPending = true;
                otaRebootAtMs = millis() + 600;
                if (Serial) {
                    Serial.printf("[OTA] Voltooid (%lu bytes) — herstarten...\n",
                                  static_cast<unsigned long>(otaReceivedSize));
                }
            } else {
                notifyOtaStatus("ERR:end");
                if (Serial) Serial.printf("[OTA] End mislukt: %s\n", Update.errorString());
                if (deviceConnected) {
                    pServer->updateConnParams(activeConnHandle, 40, 80, 0, 400);
                }
            }
        }
    }

    // Tijdens BLE OTA pauzeren we metingen/LittleFS zodat Flash vrij is
    if (otaInProgress) {
        delay(20);
        return;
    }

    // Verwerk BLE-commando's veilig in de hoofdloop
    if (clearRequested) {
        clearRequested = false;
        clearStoredLogs();
    }

    if (abortRequested && !syncInProgress) {
        abortRequested = false;
    }

    if (syncRequested) {
        syncRequested = false;
        if (!syncInProgress) {
            startBleSync();
        }
    }

    if (syncInProgress) {
        stepBleSync();
    }

    uint32_t now = millis();
    uint32_t elapsed = now - lastMeasureMs;
    if (elapsed < measureIntervalMs) {
        if (!syncInProgress) {
            uint32_t remaining = measureIntervalMs - elapsed;
            delay(remaining > 50 ? 50 : remaining);
        }
        return;
    }
    lastMeasureMs = now;

    GsrReading r = readGsrSensor();

    // Sla altijd lokaal op in RAM-buffer -> elke 60 samples naar LittleFS Flash
    recordSampleToBuffer(r.raw, r.mv);

    // Compacte JSON-payload voor live BLE weergave
    char payload[180];
    uint32_t stored = totalStoredRecords();
    if (r.ohm >= 0) {
        snprintf(payload, sizeof(payload),
                 "{\"raw\":%u,\"mv\":%u,\"ohm\":%ld,\"us\":%.2f,\"ms\":%lu,\"stored\":%lu,\"tsOk\":%u,\"fw\":\"%s\"}",
                 r.raw, r.mv, static_cast<long>(r.ohm), r.microSiemens,
                 static_cast<unsigned long>(now),
                 static_cast<unsigned long>(stored),
                 timeSynced ? 1U : 0U,
                 FW_VERSION);
    } else {
        snprintf(payload, sizeof(payload),
                 "{\"raw\":%u,\"mv\":%u,\"ohm\":null,\"us\":0.00,\"ms\":%lu,\"stored\":%lu,\"tsOk\":%u,\"fw\":\"%s\"}",
                 r.raw, r.mv, static_cast<unsigned long>(now),
                 static_cast<unsigned long>(stored),
                 timeSynced ? 1U : 0U,
                 FW_VERSION);
    }

    if (Serial) {
        Serial.println(payload);
    }

    pDataChar->setValue(reinterpret_cast<const uint8_t*>(payload), strlen(payload));
    if (deviceConnected && !syncInProgress) {
        pDataChar->notify();
    }
}
