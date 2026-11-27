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

- **Veilige aansluiting:** Gebruik een klein extern **TP4056-laadmodule met batterijbeveiliging (DW01A)** voor de 350 mAh LiPo, en sluit de uitgang (`OUT+` / `OUT-`) aan op de **`5V`**- en **`GND`**-pin van de ESP32-S3-Zero (via een schakelaartje of loskoppelen bij USB-C programmeren).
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
  - Payload (JSON): `{"raw":1620,"mv":1305,"ohm":171401,"us":5.83,"ms":12045}`
- **Control Characteristic (Read / Write):** `c9a8483e-36e1-4688-b7f5-ea07361b26a9`
  - Schrijf een getal in ms (`100`–`60000`, standaard `1000`) om de meetfrequentie aan te passen.

## 3. Web-app / PWA gebruiken op je gsm

Web Bluetooth werkt in **Chrome op Android** (en Chrome/Edge op desktop) en vereist **HTTPS** of `localhost`.

### Optie A — Online hosten via HTTPS (aanbevolen voor gsm)
Host de map `web-app/` gratis via **Netlify Drop**, **GitHub Pages**, of **Cloudflare Pages**.
Open daarna de HTTPS-link in **Chrome op je Android-gsm**:
1. Tik op **Verbind via BLE** en kies `ESP32-GSR-Sensor`.
2. Tik op **Start opname** om de metingen lokaal op je gsm (in IndexedDB) op te slaan.
3. Tik op **Stop opname** en gebruik **Download CSV** of **JSON** om je log te exporteren.
4. Optioneel: tik in Chrome op het menu (`⋮`) → **Toevoegen aan startscherm** om de app als PWA te installeren.

### Optie B — Lokaal testen op je pc
```bash
cd web-app
python -m http.server 8080
```
Open daarna `http://localhost:8080` in Chrome of Edge. Zonder ESP32 kun je ook op **Demo** klikken om de grafiek en CSV-export direct uit te proberen.
