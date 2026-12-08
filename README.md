# ESP32-S3 + Grove GSR v1.2 BLE Logger

Meet vocht/huidgeleiding met een **Grove GSR Sensor v1.2** op een **ESP32-S3**, stream live via **Bluetooth Low Energy (BLE)** en bewaar de logging direct op je gsm in een **Web Bluetooth PWA** met CSV/JSON-export.

## Projectstructuur

```text
vochtsensor/
├── firmware/           # PlatformIO project voor ESP32-S3 (Arduino + NimBLE)
│   ├── platformio.ini
│   └── src/main.cpp
└── web-app/            # Mobiele PWA met Web Bluetooth & IndexedDB opslag
    ├── index.html
    ├── styles.css
    ├── app.js
    ├── manifest.json
    ├── sw.js
    └── icon.svg
```

## 1. Aansluitschema (ESP32-S3-Zero + Grove GSR v1.2)

| Grove GSR v1.2 | ESP32-S3-Zero | Opmerking |
| :--- | :--- | :--- |
| **VCC** (rood) | **3V3** | **Gebruik 3V3**, géén 5V! De ADC van de ESP32-S3 mag max. 3.3V hebben. |
| **GND** (zwart) | **GND** | Massa |
| **SIG** (geel) | **GPIO4** | `ADC1_CH3` (pin `4` op de header; gebruik altijd ADC1, geen ADC2) |
| **NC** (wit) | *niet aansluiten* | Niet gebruikt |

### Batterijvoeding (350 mAh 3.7V LiPo BYT502030 op ESP32-S3-Zero)
De **ESP32-S3-Zero** heeft **geen ingebouwde LiPo-lader** (alleen `5V`, `GND` en `3V3` pinnen en een on-board `ME6217C33` 3.3V LDO).

- **Veilige aansluiting met aan/uit-schakelaar:** Gebruik een extern **TP4056-laadmodule met batterijbeveiliging (DW01A)** voor de 350 mAh LiPo, met een kleine schuifschakelaar in de rode `+`-draad naar de `5V`-pin (zodat verbruik = 0 mA wanneer uit, en je veilig via USB-C kunt flashen of via TP4056 kunt laden):
  ```text
  3.7V LiPo (BYT502030) ──► TP4056 (B+ / B-)
  TP4056 OUT+ ──► [Schakelaar AAN/UIT] ──► ESP32-S3-Zero 5V
  TP4056 OUT- ───────────────────────────► ESP32-S3-Zero GND
  ```
- **Nooit rechtstreeks op `3V3`:** Een volle 3.7V LiPo is **4.2V** en beschadigt de ESP32-S3 direct als je hem op `3V3` zet.
- **Actieve energiebesparing in de firmware:**
  - **CPU op 80 MHz** (i.p.v. 240 MHz — minimum voor BLE op ESP32-S3).
  - **BLE zendvermogen op +3 dBm** (lagere piekstroom op de 350 mAh LiPo).
  - **Trager advertising- (100–200 ms) en connection-interval (50–100 ms)**.
  - **Idle ADC**: wanneer er geen gsm via BLE verbonden is (en geen USB-serial open staat), wordt de ADC niet onnodig uitgelezen.
  - De on-board WS2812 RGB-LED (`GPIO21`) blijft uit om stroom te besparen.
- **Verwachte batterijduur:** De Grove GSR v1.2 trekt ~1–2 mA; bij continu 1 Hz BLE-streamen haal je met een 350 mAh LiPo ruwweg **8–12 uur**.

### Kalibratie van de GSR v1.2 module
1. Sluit de elektrodes nog niet aan (open circuit / droog).
2. Open de seriële monitor (`pio device monitor` in `firmware/`).
3. Draai voorzichtig aan de kleine kruiskop-potentiometer op de GSR v1.2 printplaat tot `raw` rond **2048** (~1650 mV) uitkomt.
4. Zodra je de elektrodes aanraakt of op een vochtig oppervlak plaatst, zakt `raw` en berekent de ESP32 automatisch de weerstand (`ohm`) en geleidbaarheid (`us`, in µS).

## 2. ESP32-S3 Firmware flashen (PlatformIO)

```bash
cd firmware
pio run -t upload
pio device monitor
```

> De configuratie in `firmware/platformio.ini` staat al ingesteld op de **ESP32-S3-Zero** (4 MB Flash, native USB-C). Gaat uploaden de eerste keer niet automatisch? Houd dan de **BOOT**-knop ingedrukt, druk kort op **RESET**, en laat **BOOT** los voordat je `pio run -t upload` start.

### BLE-protocol
- **Apparaatnaam:** `ESP32-GSR-Sensor`
- **Service UUID:** `4fafc201-1fb5-459e-8fcc-c5c9c331914b`
- **Data Characteristic (Read / Notify):** `beb5483e-36e1-4688-b7f5-ea07361b26a8`
  - Payload (JSON): `{"raw":1620,"mv":1305,"ohm":171401,"us":5.83,"ms":12045,"stored":3600,"tsOk":1}`
- **Control Characteristic (Read / Write):** `c9a8483e-36e1-4688-b7f5-ea07361b26a9`
  - Getal in ms (`100`–`60000`, standaard `1000`): meetinterval aanpassen
  - `TIME:<unix_sec>`: tijd synchroniseren vanaf gsm
  - `SYNC`: start binaire download van `/gsr_log.bin`
  - `CLEAR`: wis lokaal Flash-geheugen op de ESP32
- **Sync Characteristic (Notify):** `d4b9483e-36e1-4688-b7f5-ea07361b26aa`
  - Streamt opgeslagen 8-byte records (`tsSec`, `raw`, `mv`) met `"GSR1"` header en `"END!"` footer. Gebruikt automatische 2-bestands rotatie (~640 KB per bestand) zodat altijd de meest recente **22,7 tot 45,5 uur** bewaard blijven zonder dat het geheugen vastloopt.
- **OTA Characteristic (Write / Notify):** `e5c0483e-36e1-4688-b7f5-ea07361b26ab`
  - Draadloze firmware-update via BLE (`OTA_BEGIN:<size>`, binaire chunks, `OTA_END`, `OTA_ABORT`).

### Draadloos updaten via BLE (OTA)
Nadat je **één keer** via USB-C firmware `v1.2.0` (of nieuwer) op de ESP32-S3-Zero hebt geflasht, kun je toekomstige updates draadloos uitvoeren:
1. Compileer de nieuwe firmware met `pio run -d firmware` — het bestand staat in `firmware/.pio/build/esp32-s3-zero/firmware.bin`.
2. Verbind met de ESP32 in de web-app, kies `firmware.bin` onder **Firmware Update (BLE OTA)** en tik op **Update firmware via BLE**.
3. Eventuele niet-weggeschreven RAM-metingen worden automatisch eerst in Flash bewaard; na verificatie herstart de ESP32 in de nieuwe firmware (~45–75 seconden).

### Offline nacht-logging op de ESP32-S3-Zero
1. **Voor het slapengaan:** Zet de ESP32 aan, verbind kort via BLE (de app stuurt automatisch de huidige tijd door) en tik eventueel op **Wis ESP32** voor een schone start. Daarna mag je je gsm gewoon uitzetten of wegleggen — de ESP32 logt continu **1× per seconde** in RAM en schrijft elke minuut naar Flash (`LittleFS`).
2. **In de ochtend:** Open de web-app, klik op **Verbind via BLE** en tik onder **ESP32 Offline Geheugen** op **Download van ESP32**. Een hele nacht van 8 uur (~230 KB) is binnen ~15–25 seconden overgezet, wordt automatisch geanalyseerd op opvliegers en opgeslagen onder **Opgeslagen logs** (met CSV/JSON-export).

## 3. Web-app / PWA gebruiken op je gsm

Web Bluetooth werkt in **Chrome op Android** (en Chrome/Edge op desktop) en vereist **HTTPS** of `localhost`.

### Optie A — Via GitHub Pages (aanbevolen voor gsm)
De app wordt automatisch gepubliceerd via GitHub Actions (`.github/workflows/deploy-pages.yml`) op:
**https://schepie.github.io/vochtsensor/**

Open die link in **Chrome op je Android-gsm**:
1. Tik op **Verbind via BLE** en kies `ESP32-GSR-Sensor`.
2. Tik op **Start opname** om de metingen lokaal op je gsm (in IndexedDB) op te slaan.
3. Tik op **Stop opname** en gebruik **Download CSV** of **JSON** om je log te exporteren.
4. Optioneel: tik in Chrome op het menu (`⋮`) → **Toevoegen aan startscherm** om de app als PWA te installeren.

### Optie B — Lokaal testen op je pc
```bash
cd web-app
python -m http.server 8080
```
Open daarna `http://localhost:8080` in Chrome of Edge. Zonder ESP32 kun je ook op **Demo** klikken om de grafiek, opvlieger-detectie en CSV-export direct uit te proberen.

## 4. Hoe werkt de opvlieger-detectie?

De automatische detectie in de web-app is gebaseerd op het veelgebruikte **Freedman-criterium** uit medisch onderzoek naar opvliegers via huidgeleiding (EDA/GSR):

1. **Meting op de ESP32-S3-Zero (1 Hz):** Elke seconde neemt de ESP32 16 ADC-samples op `GPIO4`, middelt die tegen ruis, en rekent de spanning om naar huidweerstand (`ohm`) en huidgeleiding (`us`, in **µS** / microSiemens). Wanneer je begint te zweten bij een opvlieger, daalt de huidweerstand en stijgt de waarde in **µS**.
2. **Ruisfilter in de app (3-punts gemiddelde):** De app middelt de laatste 3 metingen (~3 seconden bij 1 Hz) zodat een korte bewegings- of contactpiek geen valse melding geeft.
3. **Rollend 30-seconden-venster (`Δ 30s`):** De app zoekt continu het minimum binnen de afgelopen **30 seconden** en berekent de stijging ten opzichte van de huidige gefilterde waarde:
   `Δ 30s = huidige µS − minimum van de afgelopen 30 seconden`
4. **Trigger-voorwaarden:** Een opvlieger wordt automatisch gemarkeerd (`auto_hotflash`) zodra:
   - er minstens **3 metingen** beschikbaar zijn,
   - `Δ 30s` **groter of gelijk is aan de gekozen drempel** (standaard **≥ 2,0 µS**, instelbaar in de app op `1,0`, `1,5`, `2,0` of `3,0 µS`), én
   - de **cooldown van 3 minuten** (180 s) sinds de vorige automatische detectie verstreken is, zodat één opvlieger niet meerdere keren achter elkaar wordt geteld *(in Demo-modus is de cooldown 25 s)*.

### Weergave & Handmatige markering
- **Oranje markering** op de grafiek (`🔥` / `auto_hotflash` in CSV): automatisch gedetecteerde opvlieger.
- **Paarse markering** op de grafiek (`🟣` / `manual_hotflash` in CSV): handmatig gemarkeerd via de knop **🔥 Markeer handmatig** wanneer je zelf een opvlieger voelt.
- **CSV-kolommen:** `timestamp_iso, adc_raw, voltage_mv, resistance_ohm, conductance_uS, delta_30s_uS, event, esp_uptime_ms`.

> **Tip voor betrouwbare metingen:** Voor langdurige opvliegerdetectie (zeker 's nachts) werken zelfklevende **Ag/AgCl ECG-elektrodes** op het **borstbeen (sternum)** of de **binnenkant van de pols/onderarm** stabieler dan vingerbandjes, omdat vingers sterker reageren op stress en beweging.
