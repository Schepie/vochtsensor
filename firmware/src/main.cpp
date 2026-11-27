#include <Arduino.h>
#include <NimBLEDevice.h>

// ============================================================================
// Hardware configuratie — ESP32-S3 + Grove GSR Sensor v1.2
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
// BLE configuratie
// ============================================================================
static constexpr const char* DEVICE_NAME = "ESP32-GSR-Sensor";
static constexpr const char* SERVICE_UUID = "4fafc201-1fb5-459e-8fcc-c5c9c331914b";
static constexpr const char* DATA_CHAR_UUID = "beb5483e-36e1-4688-b7f5-ea07361b26a8";
static constexpr const char* CTRL_CHAR_UUID = "c9a8483e-36e1-4688-b7f5-ea07361b26a9";

static NimBLEServer* pServer = nullptr;
static NimBLECharacteristic* pDataChar = nullptr;
static NimBLECharacteristic* pCtrlChar = nullptr;

static volatile bool deviceConnected = false;
static volatile uint32_t measureIntervalMs = DEFAULT_INTERVAL_MS;
static uint32_t lastMeasureMs = 0;

// ============================================================================
// BLE Callbacks
// ============================================================================
class ServerCallbacks : public NimBLEServerCallbacks {
    void onConnect(NimBLEServer* server, ble_gap_conn_desc* desc) override {
        deviceConnected = true;
        // Langere BLE connection interval (50-100 ms) spaart batterij bij 1 Hz streaming
        server->updateConnParams(desc->conn_handle, 40, 80, 0, 400);
        Serial.println("[BLE] Client verbonden");
    }

    void onDisconnect(NimBLEServer* server) override {
        deviceConnected = false;
        Serial.println("[BLE] Client verbroken — advertising opnieuw gestart");
        NimBLEDevice::startAdvertising();
    }
};

class ControlCallbacks : public NimBLECharacteristicCallbacks {
    void onWrite(NimBLECharacteristic* characteristic) override {
        std::string value = characteristic->getValue();
        if (value.empty()) {
            return;
        }

        // Verwacht een geheel getal in milliseconden, bijv. "1000"
        long requestedMs = strtol(value.c_str(), nullptr, 10);
        if (requestedMs >= static_cast<long>(MIN_INTERVAL_MS) &&
            requestedMs <= static_cast<long>(MAX_INTERVAL_MS)) {
            measureIntervalMs = static_cast<uint32_t>(requestedMs);
            Serial.printf("[BLE] Meetinterval aangepast naar %lu ms\n",
                          static_cast<unsigned long>(measureIntervalMs));
        } else {
            Serial.printf("[BLE] Ongeldig interval ontvangen: %s\n", value.c_str());
        }
    }
};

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
    Serial.println("\n=== ESP32-S3 GSR v1.2 BLE Logger (80 MHz Low-Power) ===");

    // ADC instellen (12-bit, volledige 0..3.3V range)
    analogReadResolution(12);
    analogSetPinAttenuation(GSR_PIN, ADC_11db);
    pinMode(GSR_PIN, INPUT);

    // BLE initialiseren met NimBLE (+3 dBm is ruim voldoende op korte afstand en spaart LiPo)
    NimBLEDevice::init(DEVICE_NAME);
    NimBLEDevice::setPower(ESP_PWR_LVL_P3);
    NimBLEDevice::setMTU(128);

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

    pService->start();

    NimBLEAdvertising* pAdvertising = NimBLEDevice::getAdvertising();
    pAdvertising->addServiceUUID(SERVICE_UUID);
    pAdvertising->setScanResponse(true);
    // Rustiger advertising interval (100-200 ms in eenheden van 0.625 ms) spaart batterij
    pAdvertising->setMinInterval(160);
    pAdvertising->setMaxInterval(320);
    pAdvertising->start();

    Serial.printf("[BLE] Adverteert als '%s'\n", DEVICE_NAME);
    Serial.printf("[ADC] GSR sensor op GPIO%u, interval %lu ms\n",
                  GSR_PIN, static_cast<unsigned long>(measureIntervalMs));
}

void loop() {
    // Als niemand via BLE verbonden is én er geen USB-serial monitor open staat,
    // bespaar batterij door de ADC niet onnodig uit te lezen.
    if (!deviceConnected && !Serial) {
        delay(250);
        return;
    }

    uint32_t now = millis();
    uint32_t elapsed = now - lastMeasureMs;
    if (elapsed < measureIntervalMs) {
        uint32_t remaining = measureIntervalMs - elapsed;
        delay(remaining > 50 ? 50 : remaining);
        return;
    }
    lastMeasureMs = now;

    GsrReading r = readGsrSensor();

    // Compacte JSON-payload (< 90 bytes)
    char payload[128];
    if (r.ohm >= 0) {
        snprintf(payload, sizeof(payload),
                 "{\"raw\":%u,\"mv\":%u,\"ohm\":%ld,\"us\":%.2f,\"ms\":%lu}",
                 r.raw, r.mv, static_cast<long>(r.ohm), r.microSiemens,
                 static_cast<unsigned long>(now));
    } else {
        snprintf(payload, sizeof(payload),
                 "{\"raw\":%u,\"mv\":%u,\"ohm\":null,\"us\":0.00,\"ms\":%lu}",
                 r.raw, r.mv, static_cast<unsigned long>(now));
    }

    if (Serial) {
        Serial.println(payload);
    }

    pDataChar->setValue(reinterpret_cast<const uint8_t*>(payload), strlen(payload));
    if (deviceConnected) {
        pDataChar->notify();
    }
}
