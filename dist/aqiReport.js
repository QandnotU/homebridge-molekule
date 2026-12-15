"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.aqiReport = void 0;
class aqiReport {
    constructor(requester) {
        this.requester = requester;
    }
    async fetchSensorData(serialNumber) {
        const extra = "/sensordata?aggregation=false&fromDate=" +
            (Date.now() - 1000 * 60 * 60) +
            "&resolution=5&toDate=" +
            Date.now();
        return (await (await this.requester.httpCall("GET", serialNumber + extra, "", 1)).json());
    }
    /**
     * List the reading types a device actually reports (e.g. PM2_5, CO2, RH),
     * ignoring aggregate (AGG_*) series and series with no valid value. Used to
     * work out which sensors an unrecognised model has. Throws if the device has
     * no sensor data at all.
     */
    async getSensorTypes(serialNumber) {
        const response = await this.fetchSensorData(serialNumber);
        if (!response?.sensorData)
            throw new Error("No sensor data");
        return response.sensorData
            .filter((p) => !p.type.startsWith("AGG_") &&
            Object.values(p.sensorDataValue ?? {}).some((d) => d && d.v !== -1))
            .map((p) => p.type);
    }
    async getAqi(serialNumber) {
        const response = await this.fetchSensorData(serialNumber);
        const data = {
            PM2_5: 0,
            PM10: 0,
            RH: 0,
            TVOC: 0,
            CO2: 0,
        };
        if (!response || response.message === "Sensor data not found" || !response.sensorData)
            throw new Error("Failed to get AQI data");
        else {
            response.sensorData.forEach((pollutant) => {
                for (let i = Object.keys(pollutant.sensorDataValue).length - 1; i >= 0; i--) {
                    if (pollutant.sensorDataValue[i].v !== -1) {
                        data[pollutant.type] = pollutant.sensorDataValue[i].v;
                        i = 0;
                    }
                }
            });
            return data;
        }
    }
}
exports.aqiReport = aqiReport;
//# sourceMappingURL=aqiReport.js.map