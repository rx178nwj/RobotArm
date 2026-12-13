// NodeBus（CAN マスタ）と IPC サーバの試験。擬似 CAN トランスポート（ノードのレジスタ模擬）を使う。
const test = require("node:test");
const assert = require("node:assert/strict");
const { NodeBus } = require("../dist/main/node-bus.js");
const { SimCanTransport } = require("../dist/main/can/sim-transport.js");
const { JointStore, validateJoint } = require("../dist/main/joint-store.js");
const { ControlIpcServer } = require("../dist/main/ipc-server.js");

const pause = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(check, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return; await pause(20); }
  throw new Error("timed out");
}

function setup(nodeIds = [0, 3]) {
  const sim = new SimCanTransport(nodeIds, 10);
  const bus = new NodeBus({ transportFactory: () => sim, joints: new JointStore(), simulated: true, settings: { telemetryPeriodMs: 50, discoveryPeriodS: 1 } });
  const events = [];
  const telemetry = new Map();
  bus.on("event", e => events.push(e));
  bus.on("telemetry", t => telemetry.set(t.nodeId, t));
  bus.start();
  return { sim, bus, events, telemetry };
}

test("関節設定の検証（§4.7.2）", () => {
  const base = { zeroDeg: 0, limitMinDeg: -90, limitMaxDeg: 90, limitsEnabled: true, marginDeg: 1, sensorToleranceDeg: 2, currentLimitMa: null };
  assert.equal(validateJoint(base), undefined);
  assert.equal(validateJoint({ ...base, currentLimitMa: 1500 }), undefined);
  assert.match(validateJoint({ ...base, currentLimitMa: 200 }), /電流上限/);
  assert.match(validateJoint({ ...base, currentLimitMa: 1500.5 }), /電流上限/);
  assert.match(validateJoint({ ...base, zeroDeg: 180 }), /−180 以上 180 未満/);
  assert.match(validateJoint({ ...base, zeroDeg: 610.1, limitsEnabled: false }), /−180 以上 180 未満/);
  assert.equal(validateJoint({ ...base, zeroDeg: -45.26, limitMinDeg: -120, limitMaxDeg: 120 }), undefined);
  assert.match(validateJoint({ ...base, limitMaxDeg: -90 }), /最小 < 最大/);
  assert.match(validateJoint({ ...base, zeroDeg: 120 }), /±180°.*をまたぎ/);
  assert.match(validateJoint({ ...base, zeroDeg: null }), /有効にするには/);
});

test("探索・テレメトリ・角度換算・コマンド・イベント", async t => {
  const { sim, bus, events, telemetry } = setup();
  t.after(() => bus.stop());
  await waitFor(() => telemetry.has(0) && telemetry.has(3));
  assert.deepEqual(bus.connectedNodes().map(n => n.nodeId), [0, 3]);
  assert.equal(bus.connectedNodes()[0].fwVersion, "0.4");
  const t0 = telemetry.get(0);
  assert.equal(t0.state, 1);
  assert.equal(t0.sensor.status & 0x11, 0x11);
  assert.ok(Math.abs(t0.posDeg - 150) < 0.01, `posDeg=${t0.posDeg}`);
  assert.ok(Math.abs(t0.deviationDeg) < 0.02);
  assert.equal(t0.joint.zeroSet, false);
  assert.equal(t0.joint.jointDeg, null);
  assert.equal(t0.joint.positionConfirmed, true);
  assert.equal(bus.getNodeViews()[0].settings.GEAR_RATIO, 20);
  assert.equal(bus.getNodeViews()[1].link, "disconnected");

  // 脱力中の移動は REJECTED（ノードの結果をそのまま返す）
  assert.deepEqual(await bus.execute(0, "MOVE", [100], "ui"), { ok: false, error: "REJECTED" });
  assert.equal((await bus.execute(0, "ENABLE", [], "ui")).ok, true);
  assert.equal((await bus.execute(0, "MOVE_DEG", [2], "ui")).ok, true);
  await waitFor(() => events.some(e => e.nodeId === 0 && e.event === "MOVE_DONE"));
  await waitFor(() => Math.abs(telemetry.get(0).posDeg - 152) < 0.01);
  assert.equal((await bus.execute(0, "MOVETO_DEG", [10], "ui")).error, "JOINT_NOT_CONFIGURED");
  assert.equal((await bus.execute(0, "WRITE_SETTING", ["RUN_CURRENT", 100], "ui")).error, "INVALID");
  assert.equal((await bus.execute(0, "WRITE_SETTING", ["NOPE", 1], "ui")).error, "BAD_ARGS");
  assert.equal((await bus.execute(0, "MOVE", [1.5], "ui")).error, "BAD_ARGS");
  assert.equal((await bus.execute(5, "ENABLE", [], "ui")).error, "NOT_CONNECTED");
  assert.equal(bus.getNodeViews()[0].lastOp.source, "ui");

  // FAULT 通知
  sim.fault(3, 0x08);
  await waitFor(() => events.some(e => e.nodeId === 3 && e.event === "FAULT" && e.fault === 0x08));
  assert.equal(events.filter(e => e.nodeId === 3 && e.event === "FAULT").length, 1, "通知とテレメトリで二重に出さない");
  assert.equal((await bus.execute(3, "CLEAR_FAULT", [], "ui")).ok, true);

  // 設定変更で位置が未確定 → SYNC で確定
  assert.equal((await bus.execute(0, "DISABLE", [], "ui")).ok, true);
  assert.equal((await bus.execute(0, "WRITE_SETTING", ["GEAR_RATIO", 25], "ui")).ok, true);
  assert.equal(bus.getNodeViews()[0].settings.GEAR_RATIO, 25);
  assert.equal(bus.getNodeViews()[0].positionConfirmed, false);
  assert.equal((await bus.execute(0, "SYNC_POSITION", [], "ui")).ok, true);
  assert.equal(bus.getNodeViews()[0].positionConfirmed, true);
  await waitFor(() => Math.abs(telemetry.get(0).deviationDeg) < 0.02);
});

test("関節0°・ソフトリミット・ジョグ停止・センサ監視（§4.7）", async t => {
  const { sim, bus, events, telemetry } = setup([0]);
  t.after(() => bus.stop());
  await waitFor(() => telemetry.has(0));
  assert.equal((await bus.execute(0, "JOINT_ZERO_SET", [], "ui")).ok, true);
  const z = bus.getNodeViews()[0].joint.zeroDeg;
  assert.ok(Math.abs(z - 150) < 0.02);
  const bad = await bus.execute(0, "JOINT_CONFIG_SET", [{ limitMinDeg: -20, limitMaxDeg: 40, limitsEnabled: true }], "ui");
  assert.equal(bad.error, "INVALID_JOINT_CONFIG");
  assert.match(bad.message, /±180°.*をまたぎ/);
  assert.equal((await bus.execute(0, "JOINT_CONFIG_SET", [{ limitMinDeg: -20, limitMaxDeg: 20, limitsEnabled: true, marginDeg: 2 }], "ui")).ok, true);
  await waitFor(() => telemetry.get(0).joint.limitsEnabled && telemetry.get(0).joint.jointDeg !== null);
  assert.ok(Math.abs(telemetry.get(0).joint.jointDeg) < 0.05);

  await bus.execute(0, "ENABLE", [], "ui");
  const soft = await bus.execute(0, "MOVETO_DEG", [30], "ui");
  assert.deepEqual([soft.error, soft.limitMaxDeg], ["SOFT_LIMIT", 20]);
  // 判定値はセンサ基準（センサ分解能 0.01° 程度のずれを含む）
  assert.ok(Math.abs(soft.targetDeg - 30) < 0.05, `targetDeg=${soft.targetDeg}`);
  const softRel = await bus.execute(0, "MOVE_DEG", [-25], "ui");
  assert.equal(softRel.error, "SOFT_LIMIT");
  assert.equal((await bus.execute(0, "MOVETO_DEG", [5], "ui")).ok, true);
  await waitFor(() => events.some(e => e.event === "MOVE_DONE"));

  // ジョグ：限界手前で STOP し SOFT_LIMIT_STOP
  assert.equal((await bus.execute(0, "VEL", [3200], "ipc")).ok, true);
  await waitFor(() => events.some(e => e.event === "SOFT_LIMIT_STOP"), 5000);
  await waitFor(() => telemetry.get(0).speed === 0);
  const j = telemetry.get(0).joint.jointDeg;
  assert.ok(j <= 20 && j > 10, `jointDeg=${j}`);
  // 再度外向きにジョグしても、受理されれば監視で止まり、拒否されれば動かない。どちらでも限界を越えない
  const before = events.filter(e => e.event === "SOFT_LIMIT_STOP").length;
  const again = await bus.execute(0, "VEL", [800], "ui");
  if (again.ok) await waitFor(() => events.filter(e => e.event === "SOFT_LIMIT_STOP").length > before, 3000);
  else assert.equal(again.error, "SOFT_LIMIT");
  await waitFor(() => telemetry.get(0).speed === 0);
  assert.ok(telemetry.get(0).joint.jointDeg <= 20);
  // 限界ちょうどに置いた場合は外向きのジョグを拒否
  await bus.execute(0, "MOVETO_DEG", [19.5], "ui");
  await waitFor(() => Math.abs(telemetry.get(0).joint.jointDeg - 19.5) < 0.05);
  assert.equal((await bus.execute(0, "VEL", [800], "ui")).error, "SOFT_LIMIT");
  assert.equal((await bus.execute(0, "VEL", [-800], "ui")).ok, true, "範囲内へ戻る向きは受け付ける");
  await bus.execute(0, "STOP", [], "ui");
  await waitFor(() => telemetry.get(0).speed === 0);

  // ソフトリミットはセンサ基準：センサがステップ位置より 4° 小さい（バックラッシュ）とき、
  // MOVETO_DEG 22（ステップ基準）はセンサ 18° 相当で受理、25 はセンサ 21° 相当で拒否
  sim.nodes.get(0).sensorErrorDeg = -4;
  await waitFor(() => Math.abs(telemetry.get(0).joint.jointDeg - telemetry.get(0).joint.sensorJointDeg - 4) < 0.05);
  const softSensor = await bus.execute(0, "MOVETO_DEG", [25], "ui");
  assert.equal(softSensor.error, "SOFT_LIMIT");
  assert.ok(Math.abs(softSensor.targetDeg - 21) < 0.1, `targetDeg=${softSensor.targetDeg}`);
  assert.equal((await bus.execute(0, "MOVETO_DEG", [22], "ui")).ok, true, "センサ基準で範囲内なら受理");
  await waitFor(() => Math.abs(telemetry.get(0).joint.jointDeg - 22) < 0.05);
  assert.equal((await bus.execute(0, "MOVETO_DEG", [10], "ui")).ok, true);
  await waitFor(() => Math.abs(telemetry.get(0).joint.jointDeg - 10) < 0.05);
  sim.nodes.get(0).sensorErrorDeg = 0;
  await waitFor(() => Math.abs(telemetry.get(0).joint.jointDeg - telemetry.get(0).joint.sensorJointDeg) < 0.05);

  // 位置未確定なら移動を拒否
  assert.equal((await bus.execute(0, "SET_POSITION", [0], "ui")).ok, true);
  assert.equal((await bus.execute(0, "MOVE_DEG", [1], "ui")).error, "POSITION_UNCONFIRMED");
  assert.equal((await bus.execute(0, "SYNC_POSITION", [], "ui")).ok, true);

  // 脱調の模擬：センサの関節角が範囲外 → ESTOP と SOFT_LIMIT_EXCEEDED
  sim.nodes.get(0).sensorErrorDeg = 40;
  await waitFor(() => events.some(e => e.event === "SOFT_LIMIT_EXCEEDED"));
  assert.equal(bus.getNodeViews()[0].exceeded, true);
  assert.ok(sim.sent.some(f => f.id === 0x100 && f.data[0] === 1 && f.data[1] === 0x50 && f.data[2] === 4), "ノードへ ESTOP");

  // SENSOR_OFFSET の変更で関節0°が無効
  sim.nodes.get(0).sensorErrorDeg = 0;
  assert.equal((await bus.execute(0, "DISABLE", [], "ui")).ok, true);
  assert.equal((await bus.execute(0, "WRITE_SETTING", ["SENSOR_OFFSET", 100], "ui")).ok, true);
  await waitFor(() => events.some(e => e.event === "JOINT_ZERO_INVALIDATED"));
  assert.equal(bus.getNodeViews()[0].joint.zeroDeg, null);
  assert.equal(bus.getNodeViews()[0].joint.limitsEnabled, false);
});

test("負の出力軸角度（SHAFT_ANGLE は符号付き i16、FW 0.15）：関節0°・SYNC 後にステップ位置とセンサが一致", async t => {
  const { sim, bus, telemetry } = setup([0]);
  t.after(() => bus.stop());
  await waitFor(() => telemetry.has(0));
  const node = sim.nodes.get(0);
  node.position = Math.round(-111.45 * node.stepsPerRev() / 360);
  await waitFor(() => Math.abs(telemetry.get(0).sensor.shaftDeg + 111.45) < 0.02);
  assert.equal((await bus.execute(0, "JOINT_ZERO_SET", [], "ui")).ok, true);
  const z = bus.getNodeViews()[0].joint.zeroDeg;
  assert.ok(Math.abs(z + 111.45) < 0.02, `zeroDeg=${z}`);
  assert.equal((await bus.execute(0, "SYNC_POSITION", [], "ui")).ok, true);
  await waitFor(() => telemetry.get(0).joint.jointDeg !== null);
  const j = telemetry.get(0).joint;
  assert.ok(Math.abs(j.jointDeg) < 0.05 && Math.abs(j.sensorJointDeg) < 0.05, JSON.stringify(j));
  // センサ無効（0x8000）は null
  node.sensorValid = false;
  await waitFor(() => telemetry.get(0).sensor.shaftDeg === null);
});

test("joints.json の範囲外の関節0°（旧 FW の値・符号なしで読んだ値）は未設定に戻す", () => {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "joints-")), "joints.json");
  fs.writeFileSync(file, JSON.stringify({
    4: { zeroDeg: 610.1, limitMinDeg: -90, limitMaxDeg: 90, limitsEnabled: true, recordedSensorOffset: 0, recordedSensorDir: 0 },
    1: { zeroDeg: -45.26, limitMinDeg: null, limitMaxDeg: null, limitsEnabled: false }
  }));
  const store = new JointStore(file);
  assert.equal(store.get(4).zeroDeg, null);
  assert.equal(store.get(4).limitsEnabled, false);
  assert.equal(store.get(4).recordedSensorOffset, undefined);
  assert.equal(store.get(1).zeroDeg, -45.26);
});

test("電流上限：上限を超える RUN_CURRENT・HOLD_CURRENT の書き込みを拒否", async t => {
  const { bus, telemetry } = setup([0]);
  t.after(() => bus.stop());
  const logs = [];
  bus.on("log", l => logs.push(l));
  await waitFor(() => telemetry.has(0));
  assert.equal(bus.getNodeViews()[0].joint.currentLimitMa, null);
  assert.equal((await bus.execute(0, "WRITE_SETTING", ["RUN_CURRENT", 2500], "ui")).ok, true);
  assert.equal((await bus.execute(0, "JOINT_CONFIG_SET", [{ currentLimitMa: 100 }], "ui")).error, "INVALID_JOINT_CONFIG");
  const set = await bus.execute(0, "JOINT_CONFIG_SET", [{ currentLimitMa: 1200 }], "ui");
  assert.equal(set.joint.currentLimitMa, 1200);
  // 既に上限を超えている RUN_CURRENT=2500 は警告のみ（ノードの値は変えない）
  assert.ok(logs.some(l => l.level === "warn" && /RUN_CURRENT=2500 mA が電流上限 1200 mA/.test(l.text)));
  const over = await bus.execute(0, "WRITE_SETTING", ["RUN_CURRENT", 1300], "ui");
  assert.deepEqual([over.ok, over.error, over.currentLimitMa], [false, "CURRENT_LIMIT", 1200]);
  assert.equal((await bus.execute(0, "WRITE_SETTING", ["HOLD_CURRENT", 1201], "ui")).error, "CURRENT_LIMIT");
  assert.equal((await bus.execute(0, "WRITE_SETTING", ["RUN_CURRENT", 1200], "ui")).ok, true);
  assert.equal(bus.getNodeViews()[0].settings.RUN_CURRENT, 1200);
  assert.equal((await bus.execute(0, "WRITE_SETTING", ["MAX_SPEED", 2000], "ui")).ok, true); // 電流以外は対象外
  // 空欄（null）で上限なしに戻す
  assert.equal((await bus.execute(0, "JOINT_CONFIG_SET", [{ currentLimitMa: null }], "ui")).joint.currentLimitMa, null);
  assert.equal((await bus.execute(0, "WRITE_SETTING", ["RUN_CURRENT", 2500], "ui")).ok, true);
});

test("ESTOP・ノード切断・アダプタ抜き差し", async t => {
  const { sim, bus, telemetry } = setup([0, 1]);
  t.after(() => bus.stop());
  await waitFor(() => telemetry.has(0) && telemetry.has(1));
  await bus.execute(0, "ENABLE", [], "ui");
  await bus.execute(0, "VEL", [1000], "ui");
  const estop = await bus.estop("ui");
  assert.deepEqual(estop.results, [{ nodeId: 0, ok: true }, { nodeId: 1, ok: true }]);
  assert.equal(sim.sent.filter(f => f.id === 0 && f.data[0] === 4).length, 3, "ブロードキャスト ESTOP を 3 回");
  assert.equal(telemetry.get(0).state, 2, "ESTOP は励磁を維持");

  sim.nodes.get(1).respond = false;
  await waitFor(() => !bus.connectedNodes().some(n => n.nodeId === 1));
  sim.nodes.get(1).respond = true;
  await waitFor(() => bus.connectedNodes().some(n => n.nodeId === 1), 3000);

  sim.unplug();
  await waitFor(() => !bus.adapterConnected);
  assert.equal(bus.getNodeViews()[0].link, "unknown");
  await waitFor(() => bus.adapterConnected && bus.connectedNodes().length === 2, 5000);
});

test("IPC 0.3：モニタアプリのクライアントで接続・テレメトリ・コマンド・ESTOP・切断時のジョグ停止", async t => {
  const { bus } = setup([0, 3]);
  const pipePath = `\\\\.\\pipe\\robotarm-ca-test-${process.pid}`;
  const server = new ControlIpcServer(bus, pipePath);
  await server.start();
  const { NamedPipeControlAppClient } = require("../../robot_arm_monitor/dist/main/adapters/control-app-client.js");
  const client = new NamedPipeControlAppClient({ pipePath, reconnectIntervalMs: 100 });
  const frames = [];
  client.on("telemetry", f => frames.push(f));
  t.after(async () => { client.close(); await server.close(); await bus.stop(); });
  await waitFor(() => client.connected && client.nodes.length === 2);
  assert.equal(client.adapter, "connected");
  await waitFor(() => frames.some(f => f.nodeId === 3 && f.joint && typeof f.posDeg === "number"));
  const settings = await client.sendCommand(3, "READ_SETTINGS");
  assert.equal(settings.settings.MICROSTEP, 16);
  assert.equal(settings.settings.VM_UV_FAST_MV, 6000);
  assert.equal(settings.settings.VM_UV_SLOW_MS, 1000);
  assert.equal((await client.sendCommand(3, "WRITE_SETTING", ["VM_UV_FAST_MV", 9000])).ok, false);
  assert.equal((await client.sendCommand(3, "WRITE_SETTING", ["VM_UV_SLOW_MV", 9000])).ok, true);
  assert.equal((await client.sendCommand(3, "WRITE_SETTING", ["VM_UV_FAST_MV", 7000])).ok, true);
  assert.equal((await client.sendCommand(3, "WRITE_SETTING", ["VM_UV_FAST_MS", 200])).ok, true);
  assert.equal((await client.sendCommand(3, "ENABLE")).ok, true);
  assert.equal((await client.sendCommand(3, "MOVETO_DEG", [1])).error, "JOINT_NOT_CONFIGURED");
  assert.equal((await client.sendCommand(3, "JOINT_ZERO_SET")).ok, true);
  assert.equal((await client.sendCommand(3, "JOINT_CONFIG_GET")).joint.limitsEnabled, false);
  assert.equal((await client.sendCommand(3, "VEL", [500])).ok, true);
  assert.equal(bus.getNodeViews()[3].jogging, true);
  const estop = await client.sendEstop();
  assert.deepEqual(estop.results.map(r => r.nodeId), [0, 3]);
  await client.sendCommand(3, "VEL", [500]);
  client.close();
  await waitFor(() => !bus.getNodeViews()[3].jogging, 2000);
});
