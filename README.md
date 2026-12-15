<img src="branding/molekule-icon.png" alt="Molekule Logo" width="125" />

<a href="https://github.com/homebridge/homebridge/wiki/Verified-Plugins"><img title="verified-by-homebridge" src="https://img.shields.io/badge/homebridge-verified-blueviolet?color=%23491F59&style=flat"></a>

**A Homebridge plugin for Molekule air purifiers.**

Exposes your Molekule devices to Apple HomeKit — power, fan speed, Auto (smart) mode, filter life, and air-quality readings — so you can control and automate them from the Home app and Siri:

## Supported Devices

<img src="branding/molekule-hero.png" alt="Molekule Logo" width="300" />

| Device | Fan speeds | Auto / Smart | Air-quality sensors |
| --- | --- | --- | --- |
| Molekule Air | 3 | — | — |
| Air Mini / Air Mini Basic | 5 | — | — |
| Air Mini Pro (Air Mini+) | 5 | ✅ | PM2.5 |
| Air Pro (Sequoia) | 6 | ✅ (+ Quiet) | PM2.5, PM10, VOC, CO₂, Humidity |
| PECOAir (new) | ? | ? | Detected automatically — see [below](#new-models-pecoair-and-pecoair) |
| PECOAir+ (new) | ? | ? | Detected automatically — see [below](#new-models-pecoair-and-pecoair) |

Names are pulled from the Molekule app. Models the plugin doesn't recognise yet get basic controls (power, a 6-step fan speed, filter life), and their sensors are detected automatically from what the Molekule API reports.

### New models: PECOAir and PECOAir+

Molekule's new purifiers have sensors earlier models don't, and new modes (Auto Protect, Sleep, Deep Clean):

- **PECOAir** — PM, VOC, humidity and temperature sensors.
- **PECOAir+** — the same, plus a second VOC sensor and a "true" CO₂ sensor. Only the PECOAir+ gets the Molekule app's *Environmental Intelligence* (how favourable the room is for mold and viruses); if the API exposes those scores, they could become HomeKit sensors later.

Both cover rooms up to 875 sq ft and share the same filters and modes.

They aren't fully supported yet because no one has shared their details, and Molekule's API doesn't reveal anything about a model until it's on someone's account.

What should already work: power, fan speed, filter life, and whichever sensors the API reports for the device (air quality, humidity, temperature, and CO₂ on the PECOAir+). Auto mode and the new modes aren't wired up yet — Sleep or Deep Clean show in HomeKit as the purifier being on.

**Have a PECOAir, PECOAir+ (or another model that isn't recognised) and want it supported?** You can help in a couple of minutes:

1. Install the latest version of the plugin and restart Homebridge.
2. In the Homebridge log, find the warning that starts with *"… is a model this plugin doesn't recognise yet"*. It lists the device's model name and the readings it reports, with the serial number and other identifiers removed.
3. If you can, also switch the purifier through its modes in the Molekule app (Auto Protect, Sleep, Deep Clean) and note any *"reported a mode this plugin doesn't know yet"* lines.
4. Open an issue on [GitHub Issues](https://github.com/QandnotU/homebridge-molekule/issues) titled "Support for &lt;model&gt;" and paste those lines, plus how many fan speeds the Molekule app shows.

That's everything needed to add the model properly.

## Installation

Search for **Molekule** under Plugins in the Homebridge UI, or install from a terminal:

```bash
npm install -g @qandnotu/homebridge-molekule
```

## Requirements

- **Node.js** 22 or 24
- **Homebridge** v1.8.0+ or v2
- A **Molekule account** (the email/password you use in the Molekule app)

## Configuration

Configure via the Homebridge UI (recommended), or add a platform block to `config.json`:

```json
{
  "platform": "Molekule",
  "name": "homebridge-molekule",
  "email": "YOUR EMAIL HERE",
  "password": "YOUR PASSWORD HERE",
  "threshold": 10,
  "excludeAirMiniPlus": false,
  "silentAuto": false,
  "quietMode": false,
  "co2Mode": "alert",
  "co2Threshold": 1000,
  "hideAirQualitySensor": false,
  "hideHumiditySensor": false,
  "hideFilterSensor": false,
  "hideTemperatureSensor": false,
  "pollInterval": 30
}
```

### Configuration Options

| Option | Default | Description |
| --- | --- | --- |
| `email` / `password` | — | Your Molekule account credentials (required). |
| `threshold` | `10` | Filter-life % at or below which HomeKit shows a **Change Filter** warning. |
| `excludeAirMiniPlus` | `false` | Skip Air Mini+ devices so you can use their built-in HomeKit support instead. |
| `silentAuto` | `false` | Default only: when a device is switched to Auto **from its purifier tile**, start in Quiet vs Standard (Air Pro). |
| `quietMode` | `false` | Add a **Quiet Mode** switch (Air Pro) — a live toggle for Quiet (silent) auto. |
| `co2Mode` | `"alert"` | How the CO₂ sensor appears (Air Pro): `"alert"` shows the level and alarms above `co2Threshold`; `"level"` shows the level but never alarms; `"hidden"` removes the sensor. |
| `co2Threshold` | `1000` | CO₂ level (ppm) above which the CO₂ sensor reports a detected/abnormal state (only in `"alert"` mode). |
| `hideAirQualitySensor` | `false` | Don't expose the Air Quality sensor (rating, PM2.5, PM10, VOC). |
| `hideHumiditySensor` | `false` | Don't expose the Humidity sensor (Air Pro). |
| `hideFilterSensor` | `false` | Don't expose filter life or the **Change Filter** warning. |
| `hideTemperatureSensor` | `false` | Don't expose the Temperature sensor (only on models that report temperature, e.g. PECOAir / PECOAir+). |
| `pollInterval` | `30` | How often (seconds) device state is refreshed from the Molekule API. HomeKit changes apply instantly; this governs how fast changes made elsewhere show up. |

> ⚠️ Use the correct password — repeated failed logins can require a full Molekule password reset.

## Usage & Controls

Each device appears as an **Air Purifier** accessory with, depending on the model:

- **On/Off**, and **Auto ↔ Manual** (Auto uses the device's smart mode)
- **Fan speed** — the slider snaps to the device's real speeds
- **Filter life** and a **Change Filter** indicator (linked FilterMaintenance service)
- **Air quality** — Air Quality, PM2.5/PM10/VOC on an Air Quality sensor
- **CO₂** — a dedicated CO₂ sensor with a detected/normal alarm, or level-only (Air Pro)
- **Humidity** — a Humidity sensor (Air Pro)
- **Temperature** — a Temperature sensor (models that report it, e.g. PECOAir / PECOAir+)
- **Quiet Mode** — optional switch (Air Pro, when `quietMode` is enabled)

Each sensor can be hidden in the plugin settings; hidden sensors are removed from HomeKit on the next Homebridge restart.

The air-quality, CO₂, humidity, and Quiet services live on the purifier accessory so they move with it. In the Home app you can **Ungroup** the accessory to show each as its own tile while keeping them linked.

## Device Management

Devices are discovered automatically from your Molekule account — no manual pairing. Adding or removing a device in the Molekule app is reflected on the next restart. Set `excludeAirMiniPlus` to omit HomeKit-capable Air Mini+ units.

## Recommended Usage

- Run the plugin in a **child bridge** (Homebridge UI → plugin → Bridge Settings) to isolate it from your main bridge.
- Leave `pollInterval` at 30s unless you need faster reflection of changes made outside HomeKit.
- **Ungroup** the accessory in the Home app if you prefer separate tiles for the sensors and Quiet switch.

## Troubleshooting

**Authentication issues** — Double-check the email/password used by the Molekule app. Repeated failures can lock the account until you reset the password. The plugin won't start until credentials are configured.

**Device not appearing** — Confirm the device shows in the Molekule app and is online, then restart Homebridge. Check that `excludeAirMiniPlus` isn't hiding it.

**Firmware or model shows an old value** — HomeKit caches Accessory Information; restart your Home hub (Apple TV/HomePod), or remove and re-add the accessory to refresh it.

**Connectivity issues** — If a device reports offline, its sensors show a fault status in HomeKit until it reconnects.

## Support

Please open an issue on [GitHub Issues](https://github.com/QandnotU/homebridge-molekule/issues).

## Credits

A fork of [csirikak/homebridge-molekule](https://github.com/csirikak/homebridge-molekule), updated for Homebridge 2.0 with additional features and fixes. Not affiliated with or endorsed by Molekule.

## License

Released into the public domain under the [Unlicense](LICENSE).
