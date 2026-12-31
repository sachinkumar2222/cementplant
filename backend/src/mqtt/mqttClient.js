// MQTT client for the local Mosquitto broker (Architecture v4/v5).
// -----------------------------------------------------------------------------
// Common-topic architecture: identity lives in the JSON payload, not the topic.
//   ESP1: command / values / status / actuator/command / actuator/state
//   ESP2: values / status / actuator/command / actuator/state / override/*
// OTA, reboot, and ThingsBoard topics stay device-level (unchanged).

const mqtt = require("mqtt");
const env = require("../config/env");
const { ITEM_REGISTRY, findItem, dispensableItems } = require("../config/itemRegistry");
const store = require("../state/store");

let client = null;
let onUpdateCallback = null;

const ACTUATOR_LOGIC_INVERTED = false;
const PREFIX = "plant/cement-dubai";

function invertOnOff(v) {
  if (v === "on") return "off";
  if (v === "off") return "on";
  return v;
}

function topicCommand(source) { return `${PREFIX}/${source}/command`; }
function topicValues(source) { return `${PREFIX}/${source}/values`; }
function topicStatus(source) { return `${PREFIX}/${source}/status`; }
function topicActuatorCommand(source) { return `${PREFIX}/${source}/actuator/command`; }
function topicActuatorState(source) { return `${PREFIX}/${source}/actuator/state`; }
function topicOverrideCommand() { return `${PREFIX}/esp2/override/command`; }
function topicOverrideStatus() { return `${PREFIX}/esp2/override/status`; }

function itemIdFromPayload(payload) {
  return payload.material || payload.sensor || payload.actuator || payload.item_id || null;
}

function payloadValue(payload) {
  if (payload.value !== undefined) return payload.value;
  if (payload.state !== undefined) return payload.state;
  return undefined;
}

function connect(onUpdate) {
  onUpdateCallback = onUpdate;

  const url = `mqtt://${env.MQTT_HOST}:${env.MQTT_PORT}`;
  const options = {};
  if (env.MQTT_USER) {
    options.username = env.MQTT_USER;
    options.password = env.MQTT_PASSWORD;
  }

  console.log(`[MQTT] Connecting to Mosquitto at ${url} ...`);
  client = mqtt.connect(url, options);

  client.on("connect", () => {
    console.log("[MQTT] Connected to Mosquitto.");
    client.subscribe(topicValues("esp1"));
    client.subscribe(topicStatus("esp1"));
    client.subscribe(topicActuatorState("esp1"));
    client.subscribe(`${PREFIX}/esp1/control_weights`);
    client.subscribe(`${PREFIX}/esp1/diag`);

    client.subscribe(topicValues("esp2"));
    client.subscribe(topicStatus("esp2"));
    client.subscribe(topicActuatorState("esp2"));
    client.subscribe(topicOverrideStatus());

    client.subscribe(topicValues("esp3"));
    client.subscribe(topicStatus("esp3"));
    client.subscribe(topicActuatorState("esp3"));
    client.subscribe(`${PREFIX}/esp3/demo/weights`);
    client.subscribe(`${PREFIX}/esp3/diag`);

    client.subscribe(`${PREFIX}/esp1/version`);
    client.subscribe(`${PREFIX}/esp2/version`);
    client.subscribe(`${PREFIX}/esp3/version`);
    client.subscribe(`${PREFIX}/esp1/ota/status`);
    client.subscribe(`${PREFIX}/esp2/ota/status`);
    client.subscribe(`${PREFIX}/esp3/ota/status`);
    client.subscribe("v1/devices/me/telemetry");
  });

  client.on("reconnect", () => console.log("[MQTT] Reconnecting..."));
  client.on("error", (err) => console.error("[MQTT] Error:", err.message));

  client.on("message", (topic, payloadBuf) => {
    let payload;
    try {
      payload = JSON.parse(payloadBuf.toString());
    } catch (e) {
      console.warn(`[MQTT] Non-JSON payload on ${topic}, ignoring`);
      return;
    }
    handleIncoming(topic, payload);
  });
}

function handleIncoming(topic, payload) {
  if (topic === topicStatus("esp1") || topic === topicStatus("esp3")) {
    const dev = topic.includes("esp1") ? "esp1" : "esp3";
    handleDeviceStatus(dev, payload);
    return;
  }

  if (topic === topicStatus("esp2")) {
    const devStatus = store.setDeviceStatus("esp2", payload.value);
    const updated = store.setValue("esp2_status", payload.value, "");
    if (onUpdateCallback) onUpdateCallback("esp2_status", { ...updated, deviceStatus: devStatus });
    return;
  }

  if (topic === `${PREFIX}/esp3/demo/weights`) {
    const devStatus = store.setDeviceStatus("esp3", "online");
    if (payload.values) {
      for (const [matId, val] of Object.entries(payload.values)) {
        if (val === null || val === undefined) continue;
        const item = findItem(matId);
        if (!item) continue;
        const updated = store.setValue(item.id, val, "g");
        if (!updated) continue;
        if (onUpdateCallback) onUpdateCallback(item.id, { ...updated, deviceSource: item.source, deviceStatus: devStatus });
      }
    }
    return;
  }

  if (topic === `${PREFIX}/esp1/control_weights`) {
    store.setDeviceStatus("esp1", "online");
    if (payload.w) {
      store.setLoadCellActuals(payload.w);
      if (onUpdateCallback) onUpdateCallback("control_weights", { t: payload.t, weights: payload.w, ts: Date.now() });
    }
    return;
  }

  if (topic === `${PREFIX}/esp1/diag` || topic === `${PREFIX}/esp3/diag`) {
    const dev = topic.includes("esp1") ? "esp1" : "esp3";
    store.setDeviceStatus(dev, "online");
    if (onUpdateCallback) onUpdateCallback(`${dev}_diag`, { device: dev, diag: payload, ts: Date.now() });
    return;
  }

  if (topic === topicOverrideStatus()) {
    if (payload.type === "overrides" && payload.values) {
      for (const [actuatorId, flag] of Object.entries(payload.values)) {
        const updated = store.setValue(`${actuatorId}_manual_override`, flag, "");
        if (onUpdateCallback) onUpdateCallback(`${actuatorId}_manual_override`, updated);
      }
    } else {
      // Backwards compatibility for single overrides
      const actuatorId = payload.actuator;
      if (actuatorId) {
        const flag = payload.manual_override === true || payload.value === true;
        const updated = store.setValue(`${actuatorId}_manual_override`, flag, "");
        if (onUpdateCallback) onUpdateCallback(`${actuatorId}_manual_override`, updated);
      }
    }
    return;
  }

  if (topic === `${PREFIX}/esp1/version` || topic === `${PREFIX}/esp2/version` || topic === `${PREFIX}/esp3/version`) {
    const dev = topic.includes("esp1") ? "esp1" : (topic.includes("esp2") ? "esp2" : "esp3");
    const otaData = store.setOtaStatus(dev, { version: payload.version, title: payload.title });
    if (onUpdateCallback) onUpdateCallback("ota_status", { device: dev, ...otaData });
    return;
  }

  if (topic === `${PREFIX}/esp1/ota/status` || topic === `${PREFIX}/esp2/ota/status` || topic === `${PREFIX}/esp3/ota/status`) {
    const dev = topic.includes("esp1") ? "esp1" : (topic.includes("esp2") ? "esp2" : "esp3");
    const otaData = store.setOtaStatus(dev, payload);
    if (onUpdateCallback) onUpdateCallback("ota_status", { device: dev, ...otaData });
    return;
  }

  if (topic === "v1/devices/me/telemetry") {
    if (payload.current_fw_title && payload.current_fw_version) {
      const dev = payload.current_fw_title.includes("esp1") ? "esp1" : (payload.current_fw_title.includes("esp2") ? "esp2" : "esp3");
      const thingsboardService = require("../services/thingsboardService");
      thingsboardService.sendTelemetry(dev, payload);
      const otaData = store.setOtaStatus(dev, {
        version: payload.current_fw_version,
        status: payload.fw_state ? payload.fw_state.toLowerCase() : "idle",
      });
      if (onUpdateCallback) onUpdateCallback("ota_status", { device: dev, ...otaData });
    }
    return;
  }

  if (
    topic === topicValues("esp1") ||
    topic === topicValues("esp2") ||
    topic === topicValues("esp3") ||
    topic === topicActuatorState("esp1") ||
    topic === topicActuatorState("esp2") ||
    topic === topicActuatorState("esp3")
  ) {
    applyLivePayload(payload);
  }
}

function handleDeviceStatus(source, payload) {
  if (payload.type === "material" || payload.material) {
    const ids = payload.material === "all"
      ? dispensableItems().filter((item) => item.source === source).map((item) => item.id)
      : [payload.material];
    ids.forEach((id) => {
      const item = findItem(id);
      if (!item) return;
      const updated = store.setDispenseStatus(item.id, payload.status || payload.state);
      const devStatus = store.setDeviceStatus(source, "online");
      if (onUpdateCallback) {
        onUpdateCallback(item.id, { ...updated, deviceSource: source, deviceStatus: devStatus });
      }
    });
    return;
  }

  if (payload.status && typeof payload.status === "object") {
    for (const [matId, st] of Object.entries(payload.status)) {
      const item = findItem(matId);
      if (!item) continue;
      const updated = store.setDispenseStatus(item.id, st);
      const devStatus = store.setDeviceStatus(source, "online");
      if (onUpdateCallback) {
        onUpdateCallback(item.id, { ...updated, deviceSource: source, deviceStatus: devStatus });
      }
    }
    return;
  }

  const val = payload.value !== undefined ? payload.value : (typeof payload.status === "string" ? payload.status : "online");
  const devStatus = store.setDeviceStatus(source, val);
  const updated = store.setValue(`${source}_status`, val, "");
  if (onUpdateCallback) onUpdateCallback(`${source}_status`, { ...updated, deviceStatus: devStatus });
}

function applyLivePayload(payload) {
  // --- Handlers for unified payloads ---
  if (payload.type === "actuators" && payload.values) {
    const devSource = payload.values.lime_stone !== undefined ? "esp1" : "esp2";
    const devStatus = store.setDeviceStatus(devSource, "online");
    for (const [actuatorId, val] of Object.entries(payload.values)) {
      const item = findItem(actuatorId);
      if (!item) continue;

      let finalVal = val;
      if (ACTUATOR_LOGIC_INVERTED && item.type === "actuator") {
        finalVal = invertOnOff(finalVal);
      }
      const updated = store.setValue(item.id, finalVal, payload.unit || item.unit);
      if (onUpdateCallback) onUpdateCallback(item.id, { ...updated, deviceSource: item.source, deviceStatus: devStatus });
    }
    return;
  }

  if (payload.type === "materials" && payload.values) {
    const devStatus = store.setDeviceStatus("esp1", "online");
    for (const [matId, val] of Object.entries(payload.values)) {
      if (val === null || val === undefined) continue;
      const item = findItem(matId);
      if (!item) continue;
      const updated = store.setValue(item.id, val, payload.unit || item.unit);
      if (!updated) continue;
      if (onUpdateCallback) onUpdateCallback(item.id, { ...updated, deviceSource: item.source, deviceStatus: devStatus });
    }
    if (payload.actual) {
      store.setLoadCellActuals(payload.actual);
      if (onUpdateCallback) onUpdateCallback("load_cell_actuals", { actual: payload.actual, ts: Date.now() });
    }
    return;
  }

  if (payload.type === "sensors" && payload.values) {
    const devStatus = store.setDeviceStatus("esp2", "online");
    for (const [sensorId, val] of Object.entries(payload.values)) {
      const item = findItem(sensorId);
      if (!item) continue;
      const updated = store.setValue(item.id, val, payload.unit || item.unit);
      if (onUpdateCallback) onUpdateCallback(item.id, { ...updated, deviceSource: item.source, deviceStatus: devStatus });

      // Keep existing special logic for kiln temperature threshold evaluation
      if (item.id === "klin_dht_temp") {
        evaluateKilnTempThreshold();
      }
      if (item.id === "klin_dht_temp" || item.id === "klin_heater") {
        const currentTemp = store.get("klin_dht_temp")?.value ?? null;
        const heaterState = store.get("klin_heater")?.value ?? "off";
        const kilnTempData = store.updateKilnTemperature({ currentTemp, heaterState });
        if (onUpdateCallback) {
          onUpdateCallback("klin_temp_monitor", {
            item_id: "klin_temp_monitor",
            value: kilnTempData,
            unit: "C",
            ts: Date.now(),
          });
        }
      }
    }
    return;
  }

  // --- Fallback for old single payloads (backwards compatible) ---
  const itemId = itemIdFromPayload(payload);
  const item = findItem(itemId);
  if (!item) return;

  const devStatus = store.setDeviceStatus(item.source, "online");
  let value = payloadValue(payload);
  if (ACTUATOR_LOGIC_INVERTED && item.type === "actuator") {
    value = invertOnOff(value);
  }
  const updated = store.setValue(item.id, value, payload.unit || item.unit);
  if (onUpdateCallback) onUpdateCallback(item.id, { ...updated, deviceSource: item.source, deviceStatus: devStatus });

  if (item.id === "klin_dht_temp") {
    evaluateKilnTempThreshold();
  }
  if (item.id === "klin_dht_temp" || item.id === "klin_heater") {
    const currentTemp = store.get("klin_dht_temp")?.value ?? null;
    const heaterState = store.get("klin_heater")?.value ?? "off";
    const kilnTempData = store.updateKilnTemperature({ currentTemp, heaterState });
    if (onUpdateCallback) {
      onUpdateCallback("klin_temp_monitor", {
        item_id: "klin_temp_monitor",
        value: kilnTempData,
        unit: "C",
        ts: Date.now(),
      });
    }
  }
}

function evaluateKilnTempThreshold() {
  const rawTemp = store.get("klin_dht_temp")?.value;
  if (rawTemp === null || rawTemp === undefined || isNaN(rawTemp)) return;

  const tempNum = Number(rawTemp);
  const isBelowSetpoint = tempNum < 35;
  const isAtOrAbove35 = tempNum >= 35;
  const isAtOrAbove33 = tempNum >= 33;

  // Kiln Heater & Heat Blower (paused when Master Switch override is active)
  if (!store.isMasterOverrideActive()) {
    const heaterOverride = store.get("klin_heater_manual_override")?.value === true;
    if (!heaterOverride) {
      setAutomaticState("klin_heater", isBelowSetpoint ? "on" : "off");
      setAutomaticState("heat_blower", isAtOrAbove33 ? "off" : "on");
    }
  }

  // Cooler (heat_blower) auto-off when temperature reaches >= 33°C (like heater at >= 35°C)
  if (isAtOrAbove33 && store.get("heat_blower")?.value !== "off") {
    console.log(`[KILN AUTO-CONTROL] Kiln temp ${tempNum}°C reached/exceeded 33°C -> Turning Cooler (heat_blower) OFF!`);
    setAutomaticState("heat_blower", "off");
  }

  // Kiln Motor Auto-Start & Auto-Stop Control (Dedicated switch in dashboard)
  // Runs whenever enabled by the operator, never blocked by Master Switch!
  if (store.isKilnAutoTempStartEnabled()) {
    if (isAtOrAbove35) {
      if (store.get("klin")?.value !== "on") {
        console.log(`[KILN AUTO-CONTROL] Kiln temp ${tempNum}°C reached/exceeded 35°C -> Starting kiln motor (klin ON)!`);
        setAutomaticState("klin", "on");
      }
      if (store.get("klin_heater")?.value !== "off") {
        console.log(`[KILN AUTO-CONTROL] Kiln temp ${tempNum}°C reached/exceeded 35°C -> Turning kiln heater OFF!`);
        setAutomaticState("klin_heater", "off");
      }
    } else {
      if (store.get("klin")?.value !== "off") {
        console.log(`[KILN AUTO-CONTROL] Kiln temp ${tempNum}°C < 35°C -> Stopping kiln motor rotation (klin OFF)!`);
        setAutomaticState("klin", "off");
      }
    }
  } else if (!store.isMasterOverrideActive()) {
    const klinOverride = store.get("klin_manual_override")?.value === true;
    if (!klinOverride) {
      setAutomaticState("klin", isBelowSetpoint ? "off" : "on");
    }
  }
}

function setAutomaticState(item_id, command) {
  if (store.get(item_id)?.value === command) return;
  if (!sendDirectCommand(item_id, command)) return;

  const updated = store.setValue(item_id, command, "on/off");
  if (onUpdateCallback) onUpdateCallback(item_id, updated);
}

function sendDirectCommand(item_id, command) {
  const item = findItem(item_id);
  if (!item || !client || !client.connected) return false;
  const wireCommand = ACTUATOR_LOGIC_INVERTED ? invertOnOff(command) : command;
  try {
    client.publish(topicActuatorCommand(item.source), JSON.stringify({
      type: "actuator",
      actuator: item.id,
      command: wireCommand,
    }));
    return true;
  } catch (e) {
    console.error(`[MQTT] sendDirectCommand: failed for ${item_id}:`, e.message || e);
    return false;
  }
}

function isConnected() {
  return !!client && client.connected;
}

function publishCommand(item_id, command) {
  const item = findItem(item_id);
  if (!item) return false;

  if (item_id === "klin" || item_id === "klin_heater") {
    const upOverride = store.setValue(`${item_id}_manual_override`, true, "");
    if (onUpdateCallback) onUpdateCallback(`${item_id}_manual_override`, upOverride);
  }

  if (!client || !client.connected) {
    console.warn(`[MQTT] publishCommand: MQTT client not connected, cannot send command for ${item_id}`);
    return false;
  }
  const wireCommand = ACTUATOR_LOGIC_INVERTED ? invertOnOff(command) : command;
  try {
    const topic = topicActuatorCommand(item.source);
    client.publish(topic, JSON.stringify({
      type: "actuator",
      actuator: item.id,
      command: wireCommand,
    }));
    console.log(`[MQTT] Published command for ${item.id} (${wireCommand}) to ${topic}`);
    const updated = store.setValue(item.id, command, item.gate ? "open/close" : "on/off");
    if (onUpdateCallback) {
      onUpdateCallback(item.id, { ...updated, deviceSource: item.source });
    }
    return true;
  } catch (e) {
    console.error(`[MQTT] publishCommand: failed to publish for ${item_id}:`, e.message || e);
    return false;
  }
}

function publishResumeAuto(item_id) {
  if (item_id !== "klin" && item_id !== "klin_heater") return false;

  store.setMasterOverrideActive(false);
  const upKlin = store.setValue("klin_manual_override", false, "");
  const upHeater = store.setValue("klin_heater_manual_override", false, "");
  if (onUpdateCallback) {
    onUpdateCallback("klin_manual_override", upKlin);
    onUpdateCallback("klin_heater_manual_override", upHeater);
  }

  if (client && client.connected) {
    try {
      client.publish(topicOverrideCommand(), JSON.stringify({
        type: "override",
        actuator: item_id,
        command: "auto",
      }));
      console.log(`[MQTT] Published resume auto for ${item_id}`);
    } catch (e) {
      console.error(`[MQTT] publishResumeAuto: failed to publish for ${item_id}:`, e.message || e);
    }
  }

  evaluateKilnTempThreshold();
  return true;
}

function publishTarget(item_id, target) {
  const item = findItem(item_id);
  if (!item || !item.dispensable || typeof target !== "number" || !Number.isFinite(target) || target < 0) {
    return false;
  }
  if (!client || !client.connected) {
    console.warn(`[MQTT] publishTarget: MQTT client not connected, cannot publish target for ${item_id}`);
    return false;
  }
  try {
    const topic = topicCommand(item.source);
    client.publish(topic, JSON.stringify({
      material: item.id,
      action: "target",
      target,
    }));
    console.log(`[MQTT] Published target for ${item.id} (${target}g) to ${topic}`);
    return true;
  } catch (e) {
    console.error(`[MQTT] publishTarget: failed to publish for ${item_id}:`, e.message || e);
    return false;
  }
}

function publishDemoReset(material_id) {
  if (!client || !client.connected) return false;
  try {
    if (!material_id || material_id === "all") {
      client.publish(topicCommand("esp1"), JSON.stringify({ action: "demo_reset", material: "sand", empty_confirmed: true }));
      client.publish(topicCommand("esp3"), JSON.stringify({ action: "demo_reset", material: "gypsum", empty_confirmed: true }));
      client.publish(topicCommand("esp3"), JSON.stringify({ action: "demo_reset", material: "clay", empty_confirmed: true }));
      client.publish(topicCommand("esp3"), JSON.stringify({ action: "demo_reset", material: "iron_ore", empty_confirmed: true }));
      console.log("[MQTT] Published demo_reset for all materials to ESP1 and ESP3");
      return true;
    }
    const item = findItem(material_id);
    if (!item) return false;
    const topic = topicCommand(item.source);
    client.publish(topic, JSON.stringify({
      action: "demo_reset",
      material: item.id,
      empty_confirmed: true,
    }));
    console.log(`[MQTT] Published demo_reset for ${item.id} to ${topic}`);
    return true;
  } catch (e) {
    console.error("[MQTT] publishDemoReset failed:", e.message || e);
    return false;
  }
}

function publishStop(material_id) {
  if (!client || !client.connected) return false;
  try {
    if (!material_id || material_id === "all") {
      client.publish(topicCommand("esp1"), JSON.stringify({ action: "stop" }));
      client.publish(topicCommand("esp3"), JSON.stringify({ action: "stop" }));
      console.log("[MQTT] Published stop command to ESP1 and ESP3");
      return true;
    }
    const item = findItem(material_id);
    if (!item) return false;
    const topic = topicCommand(item.source);
    client.publish(topic, JSON.stringify({
      action: "stop",
      material: item.id,
    }));
    console.log(`[MQTT] Published stop for ${item.id} to ${topic}`);
    return true;
  } catch (e) {
    console.error("[MQTT] publishStop failed:", e.message || e);
    return false;
  }
}

function publishDemoRate(material_id, ms_per_g) {
  if (!client || !client.connected) return false;
  const item = findItem(material_id);
  if (!item) return false;
  try {
    const topic = topicCommand(item.source);
    client.publish(topic, JSON.stringify({
      action: "demo_rate",
      material: item.id,
      ms_per_g: Number(ms_per_g),
    }));
    console.log(`[MQTT] Published demo_rate for ${item.id} (${ms_per_g} ms/g) to ${topic}`);
    return true;
  } catch (e) {
    console.error("[MQTT] publishDemoRate failed:", e.message || e);
    return false;
  }
}

function publishMasterCommand(command) {
  if (command !== "on" && command !== "off") return { count: 0, success: false };

  store.setMasterOverrideActive(true);
  const upKlin = store.setValue("klin_manual_override", true, "");
  const upHeater = store.setValue("klin_heater_manual_override", true, "");
  if (onUpdateCallback) {
    onUpdateCallback("klin_manual_override", upKlin);
    onUpdateCallback("klin_heater_manual_override", upHeater);
  }

  const actuators = ITEM_REGISTRY.filter((item) => item.type === "actuator" && !item.gate);
  let publishedCount = 0;

  actuators.forEach((item) => {
    const wireCommand = ACTUATOR_LOGIC_INVERTED ? invertOnOff(command) : command;
    if (client && client.connected) {
      try {
        client.publish(topicActuatorCommand(item.source), JSON.stringify({
          type: "actuator",
          actuator: item.id,
          command: wireCommand,
        }));
        publishedCount++;
      } catch (e) {
        console.error(`[MQTT] publishMasterCommand failed for ${item.id}:`, e.message || e);
      }
    }
    const updated = store.setValue(item.id, command, "on/off");
    if (onUpdateCallback) {
      onUpdateCallback(item.id, { ...updated, deviceSource: item.source });
    }
  });

  console.log(`[MQTT] Master Switch executed: ${command.toUpperCase()} on ${publishedCount}/${actuators.length} actuators`);
  return { count: publishedCount, total: actuators.length, success: publishedCount > 0 };
}

function publishOtaCommand(target, firmwareTitle, firmwareVersion, extra = {}) {
  if (!client || !client.connected) {
    console.warn("[MQTT] publishOtaCommand: MQTT client not connected!");
    return false;
  }
  const host = env.THINGSBOARD_URL ? env.THINGSBOARD_URL.replace(/\/$/, "") : `http://${env.MQTT_HOST || "localhost"}:8080`;
  try {
    const publishDeviceOta = (device, title, ver, token) => {
      const fwUrl = extra.url || `${host}/api/v1/${token}/firmware?title=${encodeURIComponent(title)}&version=${encodeURIComponent(ver)}`;
      const checksum = extra.checksum || "";
      const cmdPayload = JSON.stringify({ url: fwUrl, checksum, version: ver });
      client.publish(`${PREFIX}/${device}/ota/cmd`, cmdPayload);
      client.publish("v1/devices/me/attributes", JSON.stringify({
        fw_title: title,
        fw_version: ver,
        fw_url: fwUrl,
        fw_checksum: checksum,
        target_fw_title: title,
        target_fw_version: ver,
      }));
      store.setOtaStatus(device, { status: "INITIATED", progress: 0, message: "OTA command published to device", title, targetVersion: ver });
    };
    if (target === "esp1" || target === "all") {
      publishDeviceOta("esp1", firmwareTitle || "esp1_materials", firmwareVersion || "1.0.1", env.ESP1_ACCESS_TOKEN || "esp1");
    }
    if (target === "esp2" || target === "all") {
      publishDeviceOta("esp2", firmwareTitle || "esp2_relay", firmwareVersion || "1.0.1", env.ESP2_ACCESS_TOKEN || "esp2");
    }
    if (onUpdateCallback) {
      onUpdateCallback("ota_status", { device: target, all: store.allOtaStatus() });
    }
    return true;
  } catch (e) {
    console.error("[MQTT] publishOtaCommand error:", e.message || e);
    return false;
  }
}

function publishRebootCommand(target) {
  if (!client || !client.connected) {
    console.warn("[MQTT] publishRebootCommand: Client not connected!");
    return false;
  }
  const payload = JSON.stringify({ command: "reboot" });
  try {
    if (target === "esp1" || target === "all") {
      client.publish(`${PREFIX}/esp1/cmd/reboot`, payload);
      client.publish("v1/devices/me/rpc/request/1", JSON.stringify({ method: "reboot", params: {} }));
      store.setDeviceStatus("esp1", "rebooting");
      store.setOtaStatus("esp1", { status: "rebooting", message: "Reboot triggered" });
    }
    if (target === "esp2" || target === "all") {
      client.publish(`${PREFIX}/esp2/cmd/reboot`, payload);
      client.publish("v1/devices/me/rpc/request/2", JSON.stringify({ method: "reboot", params: {} }));
      store.setDeviceStatus("esp2", "rebooting");
      store.setOtaStatus("esp2", { status: "rebooting", message: "Reboot triggered" });
    }
    if (onUpdateCallback) {
      onUpdateCallback("reboot_status", { target, status: "rebooting" });
    }
    return true;
  } catch (e) {
    console.error("[MQTT] publishRebootCommand error:", e.message || e);
    return false;
  }
}

module.exports = {
  connect, isConnected, publishCommand, publishMasterCommand,
  publishResumeAuto, publishTarget, publishDemoReset, publishStop, publishDemoRate,
  publishOtaCommand, publishRebootCommand, evaluateKilnTempThreshold,
};
