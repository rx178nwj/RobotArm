// 制御アプリ IPC 0.3（CAN 構成）の模擬サーバ。実機・制御アプリなしで robot_arm_monitor を動かすための開発用。
//   npm run mock            … ノード 0〜5 を模擬（パイプ \\.\pipe\robotarm-control-app）
//   node test/mock-control-app-server.js 0 1 3   … 指定ノードだけ
// 仕様: design/CONTROL_APP_REQUIREMENTS.md 0.4 §3.2・§4・§5・§6
const net = require("node:net");

const DEFAULT_PIPE = "\\\\.\\pipe\\robotarm-control-app";
const SETTING_RANGES = {
  RUN_CURRENT: [250, 3000], HOLD_CURRENT: [250, 3000], MICROSTEP: [1, 32], FLAGS: [0, 0x1f], COMM_TIMEOUT: [0, 65535],
  MAX_SPEED: [1, 100000], ACCEL: [1, 10000000], DECEL: [1, 10000000], START_SPEED: [1, 100000], JOG_SPEED: [1, 100000],
  HOLD_DELAY: [0, 65535], STEPS_PER_REV: [1, 65535], GEAR_RATIO: [1, 1000], SENSOR_OFFSET: [0, 4095],
  PA7_MODE: [0, 2], J10_MODE: [0, 2], HOME_SPEED: [1, 65535],
  VM_UV_FAST_MV: [1000, 27000], VM_UV_SLOW_MV: [1000, 27000], VM_UV_SLOW_MS: [10, 60000], VM_UV_FAST_MS: [10, 60000]
};

function createNode(nodeId) {
  const settings = {
    RUN_CURRENT: 1000, HOLD_CURRENT: 500, MICROSTEP: 16, FLAGS: 0x02, COMM_TIMEOUT: nodeId === 2 ? 0 : 500,
    MAX_SPEED: 3200, ACCEL: 16000, DECEL: 16000, START_SPEED: 200, JOG_SPEED: 1600, HOLD_DELAY: 500,
    STEPS_PER_REV: 200, GEAR_RATIO: 20 + nodeId * 5, SENSOR_OFFSET: 0, PA7_MODE: 1, J10_MODE: nodeId === 1 ? 2 : nodeId === 3 ? 1 : 0,
    HOME_SPEED: 800,
    VM_UV_FAST_MV: 6000, VM_UV_SLOW_MV: 8500, VM_UV_SLOW_MS: 1000, VM_UV_FAST_MS: 100
  };
  // 出力軸角度は原点からの符号付き −180〜+180°（ノード FW requirements 0.15）
  const shaft = 30 - nodeId * 15;
  const node = {
    nodeId, settings, state: 1, fault: 0, position: 0, speed: 0, mode: "idle", target: 0, runSpeed: 0,
    holdTicks: 0, reached: false, configStatus: 0x01, inputStatus: 0, sensorDrift: nodeId === 4 ? 0.004 : 0,
    sensorError: 0, positionConfirmed: true, homingTicks: 0, moveRequested: false, enc: 0,
    joint: {
      zeroDeg: nodeId === 5 ? null : shaft,
      limitMinDeg: nodeId === 5 ? null : -90, limitMaxDeg: nodeId === 5 ? null : 90,
      limitsEnabled: nodeId !== 5 && nodeId !== 2, marginDeg: 1.0, sensorToleranceDeg: 2.0, currentLimitMa: null
    }
  };
  node.position = Math.round(shaft * stepsPerRev(node) / 360);
  return node;
}

function stepsPerRev(node) {
  return node.settings.GEAR_RATIO * node.settings.STEPS_PER_REV * node.settings.MICROSTEP;
}

function posDeg(node) { return node.position * 360 / stepsPerRev(node); }

function shaftDeg(node) {
  return (((posDeg(node) + node.sensorError + (Math.random() - 0.5) * 0.04 + 180) % 360 + 360) % 360) - 180;
}

function tick(node, dt) {
  if (node.state !== 2) { node.speed = 0; node.mode = "idle"; return; }
  const max = node.settings.MAX_SPEED;
  if (node.mode === "vel") {
    node.speed = node.runSpeed;
  } else if (node.mode === "move") {
    const remaining = node.target - node.position;
    const step = Math.sign(remaining) * Math.min(Math.abs(remaining), max * dt);
    node.speed = Math.round(step / dt);
    if (Math.abs(remaining) <= max * dt) { node.position = node.target; node.speed = 0; node.mode = "idle"; node.reached = true; node.holdTicks = 0; return; }
  } else if (node.mode === "home") {
    node.speed = -node.settings.HOME_SPEED;
    if (++node.homingTicks > 20) {
      node.position = 0; node.speed = 0; node.mode = "idle"; node.inputStatus = (node.inputStatus & ~0x04) | 0x08; node.positionConfirmed = false;
      return;
    }
  } else {
    node.speed = 0;
    node.holdTicks++;
  }
  node.position += Math.round(node.speed * dt);
  if (node.speed !== 0) node.sensorError += node.sensorDrift * Math.sign(node.speed);
  if (node.settings.J10_MODE === 1) node.enc += Math.round(node.speed * dt / 4);
}

function telemetryFrame(node) {
  const moving = node.mode !== "idle" && node.state === 2;
  let status = 0x04;
  if (moving) status |= 0x01;
  if (node.state === 2 && !moving && node.holdTicks > 5) status |= 0x40;
  if (node.reached && !moving) status |= 0x80;
  const sensorValid = node.nodeId !== 6;
  const shaft = sensorValid ? shaftDeg(node) : null;
  const p = posDeg(node);
  const deviation = shaft === null ? null : ((p - shaft + 540) % 360) - 180;
  const j = node.joint;
  const zeroSet = j.zeroDeg !== null;
  return {
    type: "telemetry", nodeId: node.nodeId, state: node.state, fault: node.fault, status, cmdResult: 0,
    position: node.position, speed: node.speed, vmMv: node.state === 0 ? 3200 : 24000 + Math.round(Math.random() * 40),
    boardTempC: Math.round((33 + node.nodeId + Math.random()) * 10) / 10, mcuTempC: Math.round((37 + Math.random()) * 10) / 10,
    configStatus: node.configStatus,
    sensor: { status: sensorValid ? 0x11 : 0x08, raw: shaft === null ? null : ((Math.round(shaft * 4096 / 360) % 4096) + 4096) % 4096, shaftDeg: shaft === null ? null : Math.round(shaft * 100) / 100 },
    inputStatus: node.inputStatus, encCount: node.settings.J10_MODE === 1 ? node.enc : null,
    posDeg: Math.round(p * 1000) / 1000, deviationDeg: deviation === null ? null : Math.round(deviation * 1000) / 1000,
    joint: {
      zeroSet, zeroDeg: j.zeroDeg, positionConfirmed: node.positionConfirmed, limitsEnabled: j.limitsEnabled,
      limitMinDeg: j.limitMinDeg, limitMaxDeg: j.limitMaxDeg,
      jointDeg: zeroSet && node.positionConfirmed ? Math.round((p - j.zeroDeg) * 1000) / 1000 : null,
      sensorJointDeg: zeroSet && shaft !== null ? Math.round((shaft - j.zeroDeg) * 1000) / 1000 : null
    }
  };
}

function startMock({ pipePath = DEFAULT_PIPE, nodeIds = [0, 1, 2, 3, 4, 5], periodMs = 100, log = false } = {}) {
  const nodes = new Map(nodeIds.map(id => [id, createNode(id)]));
  const clients = new Set();
  const received = [];
  const write = (socket, frame) => { if (!socket.destroyed) socket.write(`${JSON.stringify(frame)}\n`); };
  const broadcast = frame => clients.forEach(socket => write(socket, frame));
  const connectionFrame = () => ({
    type: "connection_changed", adapter: "connected",
    nodes: [...nodes.keys()].map(nodeId => ({ nodeId, fwVersion: "0.4" }))
  });
  const emitEvent = (nodeId, event, extra = {}) => broadcast({ type: "event", nodeId, event, ...extra });

  function command(node, name, args) {
    const ok = { ok: true };
    const err = error => ({ ok: false, error });
    const stopped = node.mode === "idle";
    const N = stepsPerRev(node);
    const j = node.joint;
    const checkLimit = targetJointDeg => {
      if (!j.limitsEnabled) return undefined;
      if (!node.positionConfirmed) return err("POSITION_UNCONFIRMED");
      if (targetJointDeg < j.limitMinDeg || targetJointDeg > j.limitMaxDeg) {
        return { ok: false, error: "SOFT_LIMIT", limitMinDeg: j.limitMinDeg, limitMaxDeg: j.limitMaxDeg, targetDeg: Math.round(targetJointDeg * 100) / 100 };
      }
      return undefined;
    };
    const move = target => {
      if (node.state !== 2) return err("REJECTED");
      node.mode = "move"; node.target = target; node.reached = false; node.moveRequested = true;
      return ok;
    };
    switch (name) {
      case "ENABLE": if (node.state !== 1) return err("REJECTED"); node.state = 2; node.holdTicks = 0; return ok;
      case "DISABLE": if (node.state !== 2) return err("REJECTED"); node.state = 1; node.mode = "idle"; return ok;
      case "STOP": node.mode = "idle"; return ok;
      case "CLEAR_FAULT": if (node.state !== 3) return err("REJECTED"); node.state = 1; node.fault = 0; return ok;
      case "HOME":
        if (node.settings.J10_MODE !== 2 || node.state !== 2 || !stopped) return err("REJECTED");
        node.mode = "home"; node.homingTicks = 0; node.inputStatus = (node.inputStatus & ~0x18) | 0x04; return ok;
      case "MOVE": return checkLimit((node.position + args[0]) * 360 / N - (j.zeroDeg ?? 0)) ?? move(node.position + args[0]);
      case "MOVETO": return checkLimit(args[0] * 360 / N - (j.zeroDeg ?? 0)) ?? move(args[0]);
      case "MOVE_DEG": {
        if (j.limitsEnabled && j.zeroDeg === null) return err("JOINT_NOT_CONFIGURED");
        return checkLimit(posDeg(node) + args[0] - (j.zeroDeg ?? 0)) ?? move(node.position + Math.round(args[0] * N / 360));
      }
      case "MOVETO_DEG":
        if (j.zeroDeg === null) return err("JOINT_NOT_CONFIGURED");
        return checkLimit(args[0]) ?? move(Math.round((j.zeroDeg + args[0]) * N / 360));
      case "VEL":
        if (node.state !== 2) return err("REJECTED");
        if (args[0] === 0) { node.mode = "idle"; return ok; }
        if (j.limitsEnabled && node.positionConfirmed && j.zeroDeg !== null) {
          const joint = posDeg(node) - j.zeroDeg;
          if ((args[0] > 0 && joint >= j.limitMaxDeg - j.marginDeg) || (args[0] < 0 && joint <= j.limitMinDeg + j.marginDeg)) {
            return { ok: false, error: "SOFT_LIMIT", limitMinDeg: j.limitMinDeg, limitMaxDeg: j.limitMaxDeg, targetDeg: Math.round(joint * 100) / 100 };
          }
        }
        node.mode = "vel"; node.runSpeed = args[0]; node.reached = false; return ok;
      case "SET_POSITION": if (!stopped) return err("REJECTED"); node.position = args[0]; node.positionConfirmed = false; return ok;
      case "SYNC_POSITION":
        if (!stopped) return err("REJECTED");
        if (node.nodeId === 6) return err("FAILED");
        node.position = Math.round(shaftDeg(node) * N / 360); node.sensorError = 0; node.positionConfirmed = true; return ok;
      case "JOINT_ZERO_SET":
        if (!stopped || node.nodeId === 6) return err("REJECTED");
        j.zeroDeg = Math.round(shaftDeg(node) * 100) / 100; return ok;
      case "JOINT_CONFIG_GET": return { ok: true, joint: { ...j } };
      case "JOINT_CONFIG_SET": {
        const c = { ...j, ...args[0] };
        if (c.zeroDeg !== null && (c.zeroDeg < -180 || c.zeroDeg >= 180)) return { ok: false, error: "INVALID_JOINT_CONFIG", message: "zeroDeg は −180 以上 180 未満です" };
        if (c.limitMinDeg !== null && c.limitMaxDeg !== null && c.limitMinDeg >= c.limitMaxDeg) return { ok: false, error: "INVALID_JOINT_CONFIG", message: "limitMinDeg < limitMaxDeg にしてください" };
        if (c.zeroDeg !== null && c.limitMinDeg !== null && (c.zeroDeg + c.limitMinDeg <= -180 || c.zeroDeg + c.limitMaxDeg >= 180)) {
          return { ok: false, error: "INVALID_JOINT_CONFIG", message: "可動範囲が出力軸センサの ±180°（原点の反対側）をまたぎます" };
        }
        if (c.currentLimitMa !== null && !(Number.isInteger(c.currentLimitMa) && c.currentLimitMa >= 250 && c.currentLimitMa <= 3000)) {
          return { ok: false, error: "INVALID_JOINT_CONFIG", message: "電流上限は 250〜3000 mA の整数です（空欄は上限なし）" };
        }
        if (c.limitsEnabled && (c.zeroDeg === null || c.limitMinDeg === null || c.limitMaxDeg === null)) {
          return { ok: false, error: "INVALID_JOINT_CONFIG", message: "ソフトリミットを有効にするには 0° と可動範囲の設定が必要です" };
        }
        node.joint = c; return ok;
      }
      case "READ_SETTINGS": return { ok: true, settings: { ...node.settings } };
      case "WRITE_SETTING": {
        const [key, value] = args;
        const range = SETTING_RANGES[key];
        if (!range || value < range[0] || value > range[1]) return err("INVALID");
        if ((key === "RUN_CURRENT" || key === "HOLD_CURRENT") && j.currentLimitMa !== null && value > j.currentLimitMa) {
          return { ok: false, error: "CURRENT_LIMIT", message: `${key}=${value} mA は電流上限 ${j.currentLimitMa} mA を超えています`, currentLimitMa: j.currentLimitMa };
        }
        if (key === "VM_UV_FAST_MV" && value >= node.settings.VM_UV_SLOW_MV) return err("INVALID");
        if (key === "VM_UV_SLOW_MV" && value <= node.settings.VM_UV_FAST_MV) return err("INVALID");
        if (key === "MICROSTEP" && ![1, 2, 4, 8, 16, 32].includes(value)) return err("INVALID");
        if ((key === "MICROSTEP" || key === "J10_MODE") && !stopped) return err("REJECTED");
        const before = node.settings[key];
        node.settings[key] = value;
        node.configStatus |= 0x02;
        if (["MICROSTEP", "STEPS_PER_REV", "GEAR_RATIO"].includes(key)) node.positionConfirmed = false;
        if ((key === "SENSOR_OFFSET" && before !== value) || (key === "FLAGS" && ((before ^ value) & 0x04))) {
          node.joint.zeroDeg = null; node.joint.limitsEnabled = false;
          setTimeout(() => emitEvent(node.nodeId, "JOINT_ZERO_INVALIDATED"), 10);
        }
        return ok;
      }
      case "SAVE_SETTINGS": if (!stopped) return err("REJECTED"); node.configStatus &= ~0x02; return ok;
      case "LOAD_SETTINGS": if (!stopped) return err("REJECTED"); node.configStatus &= ~0x02; return ok;
      case "FACTORY_SETTINGS": if (!stopped) return err("REJECTED"); node.configStatus |= 0x02; return ok;
      case "RESET_ELEC_ANGLE": return ok;
      default: return err("BAD_ARGS");
    }
  }

  const server = net.createServer(socket => {
    if (clients.size >= 1) { socket.destroy(); return; } // 同時接続は1（§3.1）
    clients.add(socket);
    socket.setEncoding("utf8");
    write(socket, connectionFrame());
    let buffer = "";
    socket.on("data", chunk => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) handle(socket, line);
        newline = buffer.indexOf("\n");
      }
    });
    socket.on("close", () => clients.delete(socket));
    socket.on("error", () => clients.delete(socket));
  });

  function handle(socket, line) {
    let request;
    try { request = JSON.parse(line); } catch { return; }
    received.push(request);
    if (log) console.log("←", line);
    if (!Number.isSafeInteger(request.id)) return;
    if (request.type === "estop") {
      for (const node of nodes.values()) { node.mode = "idle"; node.speed = 0; }
      write(socket, { id: request.id, type: "estop_result", results: [...nodes.keys()].map(nodeId => ({ nodeId, ok: true })) });
      return;
    }
    if (request.type !== "command") return;
    const node = nodes.get(request.nodeId);
    const result = node ? command(node, request.command, request.args ?? []) : { ok: false, error: "NOT_CONNECTED" };
    write(socket, { id: request.id, type: "result", ...result });
  }

  const previous = new Map();
  const timer = setInterval(() => {
    for (const node of nodes.values()) {
      const wasMoving = node.mode !== "idle";
      const wasHoming = node.mode === "home";
      tick(node, periodMs / 1000);
      const frame = telemetryFrame(node);
      broadcast(frame);
      if (wasMoving && node.mode === "idle" && node.moveRequested) { node.moveRequested = false; emitEvent(node.nodeId, "MOVE_DONE"); }
      if (wasHoming && node.mode === "idle") emitEvent(node.nodeId, "HOME_DONE");
      const prevState = previous.get(node.nodeId);
      if (prevState !== undefined && prevState !== 3 && node.state === 3) emitEvent(node.nodeId, "FAULT", { state: 3, fault: node.fault });
      previous.set(node.nodeId, node.state);
    }
  }, periodMs);

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(pipePath, () => resolve({
      nodes,
      received,
      /** テスト用：ノードを FAULT にする */
      fault(nodeId, bits) { const node = nodes.get(nodeId); node.state = 3; node.fault = bits; node.mode = "idle"; previous.set(nodeId, 3); emitEvent(nodeId, "FAULT", { state: 3, fault: bits }); },
      setNodes(ids) {
        for (const id of [...nodes.keys()]) if (!ids.includes(id)) nodes.delete(id);
        for (const id of ids) if (!nodes.has(id)) nodes.set(id, createNode(id));
        broadcast(connectionFrame());
      },
      close() { clearInterval(timer); clients.forEach(s => s.destroy()); return new Promise(r => server.close(() => r())); }
    }));
  });
}

module.exports = { startMock, DEFAULT_PIPE };

if (require.main === module) {
  const ids = process.argv.slice(2).map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 7);
  startMock({ nodeIds: ids.length ? ids : undefined, log: process.env.MOCK_LOG === "1", pipePath: process.env.ROBOTARM_PIPE || DEFAULT_PIPE })
    .then(mock => {
      console.log(`模擬制御アプリ起動: ノード ${[...mock.nodes.keys()].join(", ")}（Ctrl+C で終了）`);
      // デモ用：ノード 4 のセンサは移動するたびに少しずれる（角度差の警告表示の確認用）
    })
    .catch(error => { console.error(`起動できません: ${error.message}（本物の制御アプリが起動していませんか？）`); process.exit(1); });
}
