import type {
  Service,
  PlatformAccessory,
  CharacteristicValue,
  Logger,
  PlatformConfig,
  WithUUID,
} from "homebridge";
import { HttpAJAX } from "./cognito";
import { MolekuleHomebridgePlatform, queryResponse } from "./platform";
import { aqiReport } from "./aqiReport";

/**
 * Platform Accessory
 * An instance of this class is created for each accessory the platform registers.
 * Each Molekule device is modelled as an AirPurifier plus, depending on the
 * device's capabilities, linked FilterMaintenance / AirQualitySensor /
 * CarbonDioxideSensor / HumiditySensor / TemperatureSensor services (and an
 * optional Quiet switch).
 */
export class MolekulePlatformAccessory {
  private service: Service;
  private filterService?: Service;
  private aqiService?: Service;
  private co2Service?: Service;
  private humidityService?: Service;
  private temperatureService?: Service;
  /** Reading types this device reports (PM2_5, PM10, TVOC, CO2, RH, ...). */
  private readonly sensors: Set<string>;
  /** API name of the temperature reading, if the device reports one. */
  private readonly temperatureKey?: string;
  private readonly seenModes = new Set<string>(["off", "smart", "manual"]);
  private quietSwitch?: Service;

  private maxSpeed =
    this.accessory.context.device.capabilities?.MaxFanSpeed ?? 6; //defaults to max speed of 6 if device not in JSON
  private state = {
    state: 0, //https://developers.homebridge.io/#/characteristic/CurrentAirPurifierState
    Speed: 0,
    Filter: 100,
    On: 0,
    auto: 0,
    silent: 0,
    airQuality: 0,
  };
  private readonly aqiClass = new aqiReport(this.requester);

  constructor(
    private readonly platform: MolekuleHomebridgePlatform,
    private readonly accessory: PlatformAccessory,
    private readonly config: PlatformConfig,
    private readonly log: Logger,
    private readonly requester: HttpAJAX,
  ) {
    const C = this.platform.Characteristic;
    const S = this.platform.Service;
    const name = accessory.context.device.name;
    const aq = this.accessory.context.device.capabilities?.AirQualityMonitor ?? 0;
    // Which readings the device has: detected from the API for unrecognised
    // models, otherwise taken from the known model's capabilities.
    const detected = accessory.context.device.sensorTypes as string[] | undefined;
    this.sensors = new Set(
      detected ??
        (aq === 1
          ? ["PM2_5", "PM10", "TVOC", "CO2", "RH"]
          : aq === 2
            ? ["PM2_5"]
            : []),
    );
    this.temperatureKey = [...this.sensors].find((t) => /TEMP/i.test(t));
    const hasAirQuality = ["PM2_5", "PM10", "TVOC"].some((t) => this.sensors.has(t));

    // HomeKit's FirmwareRevision only accepts up to three numeric components
    // (major.minor.revision). Molekule reports four (e.g. "9.4.32.3"), which the
    // Home app rejects and renders as "0.0" — trim to the first three.
    const firmware =
      String(accessory.context.device.firmwareVersion ?? "")
        .split(".")
        .slice(0, 3)
        .join(".") || "0.0.0";

    // set accessory information
    this.accessory
      .getService(S.AccessoryInformation)!
      .setCharacteristic(C.Manufacturer, "Molekule")
      // Prefer the marketing product name (e.g. "Molekule Air Pro") over the
      // internal model codename (e.g. "Sequoia Basic") for the HomeKit tile.
      .setCharacteristic(
        C.Model,
        accessory.context.device.subProduct?.name ||
          accessory.context.device.model,
      )
      .setCharacteristic(C.SerialNumber, accessory.context.device.serialNumber)
      .setCharacteristic(C.FirmwareRevision, firmware);

    // Recreate the AirPurifier service fresh each launch so capability changes
    // (and stale characteristics from older plugin versions) are cleared.
    const oldPurifier = this.accessory.getService(S.AirPurifier);
    if (oldPurifier) this.accessory.removeService(oldPurifier);
    this.service = this.accessory.addService(S.AirPurifier);
    this.service.setCharacteristic(C.Name, name);

    this.service
      .getCharacteristic(C.Active)
      .onSet(this.handleActiveSet.bind(this))
      .onGet(this.handleActiveGet.bind(this));
    this.service
      .getCharacteristic(C.CurrentAirPurifierState)
      .onGet(this.getState.bind(this));
    if (this.accessory.context.device.capabilities?.AutoFunctionality ?? false) {
      this.service
        .getCharacteristic(C.TargetAirPurifierState)
        .onSet(this.handleAutoSet.bind(this))
        .onGet(this.handleAutoGet.bind(this));
    }
    // Snap the slider to the device's discrete speeds (e.g. 6 steps on Air Pro)
    // so it lands on real speeds instead of any percent and rounding back.
    this.service
      .getCharacteristic(C.RotationSpeed)
      .setProps({ minStep: 100 / this.maxSpeed })
      .onSet(this.setSpeed.bind(this))
      .onGet(this.getSpeed.bind(this));

    // FilterChangeIndication / FilterLifeLevel belong to FilterMaintenance, not
    // AirPurifier — expose them on a linked FilterMaintenance service.
    if (!(this.config.hideFilterSensor ?? false)) {
      this.filterService = this.linkSensor(
        this.accessory.getService(S.FilterMaintenance) ||
          this.accessory.addService(S.FilterMaintenance),
      );
      this.filterService
        .getCharacteristic(C.FilterChangeIndication)
        .onGet(this.getFilterChange.bind(this));
      this.filterService
        .getCharacteristic(C.FilterLifeLevel)
        .onGet(this.getFilterStatus.bind(this));
    } else {
      this.removeService(S.FilterMaintenance);
    }

    // Air-quality data lives on its own sensor services (never on AirPurifier,
    // where these characteristics are not permitted).
    if (hasAirQuality && !(this.config.hideAirQualitySensor ?? false)) {
      this.aqiService = this.linkSensor(
        this.accessory.getService(S.AirQualitySensor) ||
          this.accessory.addService(S.AirQualitySensor, name + " Air Quality"),
        name + " Air Quality",
      );
      this.aqiService.getCharacteristic(C.AirQuality).onGet(this.getAirQuality.bind(this));
      // Pre-declare the optional characteristics we publish so HomeKit advertises
      // them from the start rather than on first update.
      // HomeKit caps the density characteristics at 1000 by default, but
      // Molekule regularly reports more (e.g. TVOC in the thousands), which
      // HAP-NodeJS would clamp/warn about. Raise the ceilings.
      this.aqiService.getCharacteristic(C.StatusActive);
      this.aqiService.getCharacteristic(C.StatusFault);
      if (this.sensors.has("PM2_5"))
        this.aqiService.getCharacteristic(C.PM2_5Density).setProps({ maxValue: 10000 });
      if (this.sensors.has("PM10"))
        this.aqiService.getCharacteristic(C.PM10Density).setProps({ maxValue: 10000 });
      if (this.sensors.has("TVOC"))
        this.aqiService.getCharacteristic(C.VOCDensity).setProps({ maxValue: 100000 });
    } else {
      this.removeService(S.AirQualitySensor);
    }

    // co2Mode: "alert" (default) | "level" (reading only, never alarms) | "hidden".
    if (this.sensors.has("CO2") && this.co2Mode !== "hidden") {
      this.co2Service = this.linkSensor(
        this.accessory.getService(S.CarbonDioxideSensor) ||
          this.accessory.addService(S.CarbonDioxideSensor, name + " CO2"),
        name + " CO2",
      );
      this.co2Service.getCharacteristic(C.CarbonDioxideLevel);
      this.co2Service.getCharacteristic(C.StatusActive);
      this.co2Service.getCharacteristic(C.StatusFault);
    } else {
      this.removeService(S.CarbonDioxideSensor);
    }
    if (this.sensors.has("RH") && !(this.config.hideHumiditySensor ?? false)) {
      this.humidityService = this.linkSensor(
        this.accessory.getService(S.HumiditySensor) ||
          this.accessory.addService(S.HumiditySensor, name + " Humidity"),
        name + " Humidity",
      );
      this.humidityService.getCharacteristic(C.StatusActive);
      this.humidityService.getCharacteristic(C.StatusFault);
    } else {
      this.removeService(S.HumiditySensor);
    }
    if (this.temperatureKey && !(this.config.hideTemperatureSensor ?? false)) {
      this.temperatureService = this.linkSensor(
        this.accessory.getService(S.TemperatureSensor) ||
          this.accessory.addService(S.TemperatureSensor, name + " Temperature"),
        name + " Temperature",
      );
      this.temperatureService.getCharacteristic(C.StatusActive);
      this.temperatureService.getCharacteristic(C.StatusFault);
    } else {
      this.removeService(S.TemperatureSensor);
    }

    // Optional "Quiet Mode" switch for Air Pro (silent auto). Kept on this
    // accessory (linked to the purifier) so it groups/moves with the device;
    // the user can Ungroup in the Home app for a separate-but-linked tile.
    const hasSilent =
      (this.accessory.context.device.capabilities?.AutoFunctionality ?? 0) === 2;
    if (hasSilent && (this.config.quietMode ?? false)) {
      this.quietSwitch =
        this.accessory.getServiceById(S.Switch, "quiet") ||
        this.accessory.addService(S.Switch, "Quiet Mode", "quiet");
      this.quietSwitch.setCharacteristic(C.Name, "Quiet Mode");
      // Apple Home labels a switch tile with the accessory name (e.g. "Lounge")
      // unless the service carries a ConfiguredName. Seed it once — HomeKit
      // persists any later rename by the user, so we don't overwrite it.
      if (!this.quietSwitch.testCharacteristic(C.ConfiguredName)) {
        this.quietSwitch.addOptionalCharacteristic(C.ConfiguredName);
        this.quietSwitch.setCharacteristic(C.ConfiguredName, "Quiet Mode");
      }
      this.service.addLinkedService(this.quietSwitch);
      this.quietSwitch
        .getCharacteristic(C.On)
        .onGet(() => !!this.state.silent)
        .onSet(this.setQuiet.bind(this));
    } else {
      const existing = this.accessory.getServiceById(S.Switch, "quiet");
      if (existing) this.accessory.removeService(existing);
    }
  }

  /** Name a sensor service and link it to the AirPurifier. */
  private linkSensor(svc: Service, name?: string): Service {
    if (name) svc.setCharacteristic(this.platform.Characteristic.Name, name);
    this.service.addLinkedService(svc);
    return svc;
  }

  private removeService(type: WithUUID<typeof Service>): void {
    const svc = this.accessory.getService(type);
    if (svc) this.accessory.removeService(svc);
  }

  /**
   * HomeKit wants °C. The unit Molekule uses for temperature isn't documented,
   * so treat values above 45 (implausible indoors in °C) as °F.
   */
  private toCelsius(value: number): number {
    const c = value > 45 ? ((value - 32) * 5) / 9 : value;
    return Math.round(Math.min(Math.max(c, -50), 100) * 10) / 10;
  }

  /** How the CO2 sensor is exposed: "alert" (default), "level" or "hidden". */
  private get co2Mode(): "alert" | "level" | "hidden" {
    const mode = this.config.co2Mode;
    return mode === "level" || mode === "hidden" ? mode : "alert";
  }

  /** Map Molekule's coarse aqi label to a HomeKit AirQuality level. */
  private aqiFromLabel(label: string): number {
    const { AirQuality } = this.platform.Characteristic;
    switch (label) {
      case "good":
        return AirQuality.EXCELLENT;
      case "moderate":
        return AirQuality.FAIR;
      case "bad":
        return AirQuality.INFERIOR;
      case "very bad":
        return AirQuality.POOR;
      default:
        return AirQuality.UNKNOWN;
    }
  }

  /** Derive a finer HomeKit AirQuality level from PM2.5 (µg/m³, EPA breakpoints). */
  private aqiFromPm25(pm: number): number {
    const { AirQuality } = this.platform.Characteristic;
    if (pm < 0) return AirQuality.UNKNOWN;
    if (pm <= 12) return AirQuality.EXCELLENT;
    if (pm <= 35.4) return AirQuality.GOOD;
    if (pm <= 55.4) return AirQuality.FAIR;
    if (pm <= 150.4) return AirQuality.INFERIOR;
    return AirQuality.POOR;
  }

  /** Reflect online/offline on the sensor services via StatusActive/StatusFault. */
  private setSensorStatus(online: boolean): void {
    const { StatusActive, StatusFault } = this.platform.Characteristic;
    const fault = online
      ? StatusFault.NO_FAULT
      : StatusFault.GENERAL_FAULT;
    for (const svc of [
      this.aqiService,
      this.co2Service,
      this.humidityService,
      this.temperatureService,
    ]) {
      svc?.updateCharacteristic(StatusActive, online);
      svc?.updateCharacteristic(StatusFault, fault);
    }
  }

  /**
   * Refresh cached state from a shared device-list response and push the new
   * values to HomeKit. Called by the platform's poll loop — HomeKit getters
   * themselves just return the cached state so they stay fast.
   */
  async updateFromQuery(query: queryResponse): Promise<void> {
    const C = this.platform.Characteristic;
    const device = query.content?.find(
      (d) => d.serialNumber === this.accessory.context.device.serialNumber,
    );
    if (!device) {
      this.accessory.context.device.online = "false";
      this.setSensorStatus(false);
      return;
    }

    device.capabilities = this.accessory.context.device.capabilities;
    device.sensorTypes = this.accessory.context.device.sensorTypes;
    this.accessory.context.device = device;
    const online = device.online === "true";

    this.state.Speed = (+device.fanspeed * 100) / this.maxSpeed;
    this.state.Filter = +device.pecoFilter;
    this.state.auto = +(device.mode === "smart");
    // Newer models have extra modes (e.g. Sleep, Deep Clean). They're shown as
    // on/manual; log each unfamiliar one once so it can be supported later.
    if (device.mode && !this.seenModes.has(device.mode)) {
      this.seenModes.add(device.mode);
      this.log.info(
        device.name,
        `reported a mode this plugin doesn't know yet ("${device.mode}"); showing it as on (manual).`,
      );
    }
    this.state.silent = +(device.silent === "1");
    if (device.mode !== "off") {
      this.state.On = C.Active.ACTIVE;
      this.state.state = C.CurrentAirPurifierState.PURIFYING_AIR;
    } else {
      this.state.On = C.Active.INACTIVE;
      this.state.state = C.CurrentAirPurifierState.INACTIVE;
    }
    // Coarse label-based AQI; overridden by PM2.5 in updateAirQuality when a
    // sensor reading is available.
    this.state.airQuality = this.aqiFromLabel(device.aqi);

    if (!online)
      this.log.warn(device.name + " was reported offline by the Molekule API.");

    this.service.updateCharacteristic(C.RotationSpeed, this.state.Speed);
    this.service.updateCharacteristic(C.CurrentAirPurifierState, this.state.state);
    this.service.updateCharacteristic(C.Active, this.state.On);
    if ((device.capabilities?.AutoFunctionality ?? 0) !== 0)
      this.service.updateCharacteristic(C.TargetAirPurifierState, this.state.auto);

    this.filterService?.updateCharacteristic(C.FilterLifeLevel, this.state.Filter);
    this.filterService?.updateCharacteristic(
      C.FilterChangeIndication,
      this.getFilterChange(),
    );
    this.quietSwitch?.updateCharacteristic(C.On, !!this.state.silent);

    this.setSensorStatus(online);

    // Air-quality values come from a separate per-device endpoint.
    if (
      this.aqiService ||
      this.co2Service ||
      this.humidityService ||
      this.temperatureService
    )
      await this.updateAirQuality();

    this.log.debug(device.name, this.state);
  }

  /** Fetch and publish the latest air-quality sensor readings. */
  async updateAirQuality(): Promise<void> {
    const C = this.platform.Characteristic;
    let stats: Record<string, number>;
    try {
      stats = await this.aqiClass.getAqi(this.accessory.context.device.serialNumber);
    } catch (e) {
      this.log.debug(
        this.accessory.context.device.name,
        "AQI fetch failed:",
        e as string,
      );
      return;
    }
    this.log.debug(this.accessory.context.device.name, stats);

    if (this.aqiService) {
      const pm25 = stats["PM2_5"] ?? 0;
      this.aqiService.updateCharacteristic(C.PM2_5Density, pm25);
      // Molekule frequently reports PM2.5 = 0 while VOC/CO2 are elevated, so a
      // PM2.5-only score would read "Excellent" when the device says otherwise.
      // Report the worse of the PM2.5-derived level and Molekule's own aqi label.
      this.state.airQuality = Math.max(
        this.aqiFromPm25(pm25),
        this.aqiFromLabel(this.accessory.context.device.aqi),
      );
      this.aqiService.updateCharacteristic(C.AirQuality, this.state.airQuality);
      if (this.sensors.has("PM10"))
        this.aqiService.updateCharacteristic(C.PM10Density, stats["PM10"] ?? 0);
      if (this.sensors.has("TVOC"))
        this.aqiService.updateCharacteristic(C.VOCDensity, stats["TVOC"] ?? 0);
    }
    if (this.co2Service) {
      const co2 = stats["CO2"] ?? 0;
      this.co2Service.updateCharacteristic(C.CarbonDioxideLevel, co2);
      // In "level" mode the reading is shown but the sensor never alarms.
      const abnormal =
        this.co2Mode === "alert" &&
        co2 > Number(this.config.co2Threshold ?? 1000);
      this.co2Service.updateCharacteristic(
        C.CarbonDioxideDetected,
        abnormal
          ? C.CarbonDioxideDetected.CO2_LEVELS_ABNORMAL
          : C.CarbonDioxideDetected.CO2_LEVELS_NORMAL,
      );
    }
    this.humidityService?.updateCharacteristic(
      C.CurrentRelativeHumidity,
      stats["RH"] ?? 0,
    );
    if (this.temperatureService && this.temperatureKey) {
      const raw = stats[this.temperatureKey];
      if (typeof raw === "number")
        this.temperatureService.updateCharacteristic(
          C.CurrentTemperature,
          this.toCelsius(raw),
        );
    }
  }

  async handleActiveSet(value: CharacteristicValue) {
    const { CurrentAirPurifierState, Active } = this.platform.Characteristic;
    const response = await this.requester.httpCall(
      "POST",
      this.accessory.context.device.serialNumber + "/actions/set-power-status",
      JSON.stringify({ status: value ? "on" : "off" }),
      1,
    );
    if (response.status === 204) {
      this.platform.log.info(
        this.accessory.context.device.name + " power set ->",
        value ? "on" : "off",
      );
      this.service.updateCharacteristic(Active, value);
      if (value) {
        this.service.updateCharacteristic(
          CurrentAirPurifierState,
          CurrentAirPurifierState.PURIFYING_AIR,
        );
        this.state.state = CurrentAirPurifierState.PURIFYING_AIR;
        this.state.On = Active.ACTIVE;
      } else {
        this.service.updateCharacteristic(
          CurrentAirPurifierState,
          CurrentAirPurifierState.INACTIVE,
        );
        this.state.On = Active.INACTIVE;
      }
    }
  }

  /**
   * GET handlers return cached state so they respond instantly; the platform's
   * poll loop keeps that state fresh and pushes updates via updateCharacteristic.
   */
  handleActiveGet(): CharacteristicValue {
    if (this.accessory.context.device.online !== "true") {
      this.log.warn(this.accessory.context.device.name, "is offline");
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }
    return this.state.On;
  }

  getState(): CharacteristicValue {
    return this.state.state;
  }

  async handleAutoSet(value: CharacteristicValue) {
    const { TargetAirPurifierState, RotationSpeed } = this.platform.Characteristic;
    let responseCode;
    const clamp = Math.round(
      Math.min(
        Math.max(this.state.Speed / (100 / this.maxSpeed), 1),
        this.maxSpeed,
      ),
    );
    switch (
      this.accessory.context.device.capabilities?.AutoFunctionality ?? (0 as number)
    ) {
      case 1:
        if (value === TargetAirPurifierState.AUTO)
          responseCode = (
            await this.requester.httpCall(
              "POST",
              this.accessory.context.device.serialNumber +
                "/actions/enable-smart-mode",
              "",
              1,
            )
          ).status;
        else {
          responseCode = (
            await this.requester.httpCall(
              "POST",
              this.accessory.context.device.serialNumber +
                "/actions/set-fan-speed",
              JSON.stringify({ fanSpeed: clamp }),
              1,
            )
          ).status;
          this.service.updateCharacteristic(RotationSpeed, this.state.Speed);
        }
        break;
      case 2:
        if (value === TargetAirPurifierState.AUTO)
          responseCode = (
            await this.requester.httpCall(
              "POST",
              this.accessory.context.device.serialNumber +
                "/actions/enable-smart-mode",
              JSON.stringify({ silent: String(Number(this.config.silentAuto ?? false)) }),
              1,
            )
          ).status;
        else {
          responseCode = (
            await this.requester.httpCall(
              "POST",
              this.accessory.context.device.serialNumber +
                "/actions/set-fan-speed",
              JSON.stringify({ fanSpeed: clamp }),
              1,
            )
          ).status;
          this.service.updateCharacteristic(RotationSpeed, this.state.Speed);
        }
        break;
      default:
        this.log.error(
          "Homekit attempted to set auto/manual (" +
            value +
            ") state but your device doesn't support it ☹",
        );
        this.service.updateCharacteristic(
          TargetAirPurifierState,
          TargetAirPurifierState.MANUAL,
        );
        break;
    }
    if (responseCode === 204 || responseCode === 200) {
      this.state.auto = value as number;
      this.service.updateCharacteristic(TargetAirPurifierState, this.state.auto);
      this.platform.log.info(
        this.accessory.context.device.name,
        "set",
        value ? "auto" : "manual",
        "state.",
      );
    } else {
      this.log.error(
        this.accessory.context.device.name,
        "failed to set auto/manual state",
      );
      this.service.updateCharacteristic(TargetAirPurifierState, this.state.auto);
    }
  }

  handleAutoGet(): CharacteristicValue {
    return this.state.auto;
  }

  /** Toggle Air Pro "silent" auto. Enabling silent forces the device into Auto. */
  async setQuiet(value: CharacteristicValue) {
    const { TargetAirPurifierState, On } = this.platform.Characteristic;
    const response = await this.requester.httpCall(
      "POST",
      this.accessory.context.device.serialNumber + "/actions/enable-smart-mode",
      JSON.stringify({ silent: value ? "1" : "0" }),
      1,
    );
    if (response.status === 204 || response.status === 200) {
      this.state.silent = value ? 1 : 0;
      this.state.auto = TargetAirPurifierState.AUTO;
      this.service.updateCharacteristic(
        TargetAirPurifierState,
        TargetAirPurifierState.AUTO,
      );
      this.platform.log.info(
        this.accessory.context.device.name,
        "quiet",
        value ? "on" : "off",
        "(auto enabled)",
      );
    } else {
      this.log.error(this.accessory.context.device.name, "failed to set quiet mode");
      this.quietSwitch?.updateCharacteristic(On, !!this.state.silent);
    }
  }

  async setSpeed(value: CharacteristicValue) {
    const clamp = Math.round(
      Math.min(
        Math.max((value as number) / (100 / this.maxSpeed), 1),
        this.maxSpeed,
      ),
    );
    if (
      (
        await this.requester.httpCall(
          "POST",
          this.accessory.context.device.serialNumber + "/actions/set-fan-speed",
          JSON.stringify({ fanSpeed: clamp }),
          1,
        )
      ).status === 204
    )
      this.state.Speed = (clamp * 100) / this.maxSpeed;
    this.platform.log.info(
      this.accessory.context.device.name + " set speed -> ",
      JSON.stringify({ fanSpeed: clamp }),
    );
    this.service.updateCharacteristic(
      this.platform.Characteristic.RotationSpeed,
      this.state.Speed,
    );
  }

  getSpeed(): CharacteristicValue {
    return this.state.Speed;
  }

  getFilterChange(): CharacteristicValue {
    const { FilterChangeIndication } = this.platform.Characteristic;
    if (this.state.Filter > (this.config.threshold ?? 10))
      return FilterChangeIndication.FILTER_OK;
    else return FilterChangeIndication.CHANGE_FILTER;
  }

  getFilterStatus(): CharacteristicValue {
    this.platform.log.debug(
      this.accessory.context.device.name,
      "Filter State:",
      this.state.Filter,
    );
    return this.state.Filter;
  }

  getAirQuality(): CharacteristicValue {
    return this.state.airQuality;
  }
}
