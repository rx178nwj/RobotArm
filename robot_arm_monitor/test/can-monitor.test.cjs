// CAN 構成（IPC 0.3）向け main 側ロジックの試験。模擬制御アプリ（mock-control-app-server.js）に実際に Named Pipe で接続する。
const test = require("node:test");
const assert = require("node:assert/strict");
const { startMock } = require("./mock-control-app-server.js");
const client = require("../dist/main/adapters/control-app-client.js");
const { MonitorService, validateArgs, STALE_MS } = require("../dist/main/monitor-service.js");
const { normalizeMapping, SettingsStore } = require("../dist/main/settings-store.js");

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await pause(20);
  }
  throw new Error("timed out");
}

class MemoryBackend {
  constructor() { this.data = { canAxisMapping: [], deviationThresholdDeg: 1, graphWindowSeconds: 60 }; }
  get(key) { return this.data[key]; }
  set(key, value) { this.data[key] = value; }
}

test("telemetry フレームの解析：必須値が欠けたら捨て、無効値は null、未知フィールドは無視", () => {
  const frame = {
    type: "telemetry", nodeId: 3, state: 2, fault: 0, status: 128, cmdResult: 0, position: 3200, speed: 0,
    vmMv: 24010, boardTempC: 35.2, mcuTempC: 38.0, configStatus: 1,
    sensor: { status: 17, raw: 1820, shaftDeg: 160.0 }, inputStatus: 8, encCount: null,
    posDeg: 160.0, deviationDeg: 0.0, unknownField: "x",
    joint: { zeroSet: true, zeroDeg: 120, positionConfirmed: true, limitsEnabled: true, limitMinDeg: -90, limitMaxDeg: 90, jointDeg: 40, sensorJointDeg: 40 }
  };
  const t = client.parseTelemetryFrame(frame, 1000);
  assert.equal(t.nodeId, 3);
  assert.equal(t.sensor.shaftDeg, 160);
  assert.equal(t.encCount, null);
  assert.equal(t.joint.jointDeg, 40);
  assert.equal(t.receivedAt, 1000);
  assert.equal("unknownField" in t, false);
  assert.equal(client.parseTelemetryFrame({ ...frame, nodeId: 8 }), undefined);
  assert.equal(client.parseTelemetryFrame({ ...frame, position: "x" }), undefined);
  const noJoint = client.parseTelemetryFrame({ ...frame, joint: undefined, sensor: { status: 8, raw: null, shaftDeg: null } });
  assert.equal(noJoint.joint, null);
  assert.equal(noJoint.sensor.shaftDeg, null);
});

test("connection_changed：アダプタ未接続ならノード一覧は空", () => {
  assert.deepEqual(client.parseConnectionChanged({ adapter: "connected", nodes: [{ nodeId: 3, fwVersion: "0.4" }, { nodeId: 0 }, { nodeId: 9 }] }),
    { adapter: "connected", nodes: [{ nodeId: 0 }, { nodeId: 3, fwVersion: "0.4" }] });
  assert.deepEqual(client.parseConnectionChanged({ adapter: "disconnected", nodes: [{ nodeId: 3 }] }), { adapter: "disconnected", nodes: [] });
});

test("軸マッピング：8軸に正規化、ノードIDの重複・範囲外を拒否", () => {
  const mapping = normalizeMapping([{ axisId: 2, label: " Base ", nodeId: 3 }]);
  assert.equal(mapping.length, 8);
  assert.deepEqual(mapping[1], { axisId: 2, label: "Base", nodeId: 3 });
  assert.deepEqual(mapping[0], { axisId: 1, label: "J1" });
  assert.throws(() => normalizeMapping([{ axisId: 1, nodeId: 3 }, { axisId: 2, nodeId: 3 }]), /重複/);
  assert.throws(() => normalizeMapping([{ axisId: 1, nodeId: 8 }]), /ノードID/);
  assert.throws(() => normalizeMapping([{ axisId: 9 }]), /論理軸/);
});

test("コマンド引数の検証", () => {
  assert.doesNotThrow(() => validateArgs({ axisId: 1, command: "MOVE_DEG", args: [1.5] }));
  assert.doesNotThrow(() => validateArgs({ axisId: 1, command: "WRITE_SETTING", args: ["GEAR_RATIO", 30] }));
  assert.throws(() => validateArgs({ axisId: 1, command: "MOVE", args: [1.5] }), /整数/);
  assert.throws(() => validateArgs({ axisId: 1, command: "HOME", args: ["UP"] }), /NEG/);
  assert.throws(() => validateArgs({ axisId: 1, command: "WRITE_SETTING", args: ["NOPE", 1] }), /WRITE_SETTING/);
  assert.throws(() => validateArgs({ axisId: 1, command: "ENABLE", args: [1] }), /引数/);
});

test("模擬制御アプリと接続し、テレメトリ集約・設定の自動読込・コマンド中継・ESTOP", async t => {
  const pipePath = `\\\\.\\pipe\\robotarm-test-${process.pid}`;
  const mock = await startMock({ pipePath, nodeIds: [0, 3], periodMs: 50 });
  const ipc = new client.NamedPipeControlAppClient({ pipePath, reconnectIntervalMs: 100 });
  const store = new SettingsStore(new MemoryBackend());
  store.set({ axisMapping: [{ axisId: 1, label: "Base", nodeId: 3 }, { axisId: 2, label: "Shoulder", nodeId: 5 }], deviationThresholdDeg: 1, graphWindowSeconds: 60 });
  const events = [];
  const commands = [];
  const service = new MonitorService(ipc, store, {
    snapshot: () => {}, event: e => events.push(e), log: () => {},
    command: (request, nodeId, result) => commands.push({ request, nodeId, result })
  });
  t.after(async () => { ipc.close(); await mock.close(); });

  await waitFor(() => service.getSnapshot().axes[0].telemetry && service.getSnapshot().axes[0].settings && service.getSnapshot().axes[0].jointConfig);
  let snap = service.getSnapshot();
  assert.equal(snap.connection.pipe, true);
  assert.equal(snap.connection.adapter, "connected");
  assert.deepEqual(snap.connection.nodes.map(n => n.nodeId), [0, 3]);
  assert.equal(snap.axes[0].link, "connected");
  assert.equal(snap.axes[0].nodeId, 3);
  assert.equal(snap.axes[0].stale, false);
  assert.equal(snap.axes[0].settings.GEAR_RATIO, 35);
  assert.equal(snap.axes[1].link, "disconnected", "割当済みで未接続のノード");
  assert.equal(snap.axes[2].link, "unassigned");
  // READ_SETTINGS / JOINT_CONFIG_GET を接続時に自動発行している
  assert.ok(mock.received.some(r => r.command === "READ_SETTINGS" && r.nodeId === 3));
  assert.ok(mock.received.some(r => r.command === "JOINT_CONFIG_GET" && r.nodeId === 3));

  // 論理軸 → nodeId に変換して中継
  assert.equal((await service.executeCommand({ axisId: 1, command: "ENABLE" })).ok, true);
  assert.equal(mock.received.at(-1).nodeId, 3);
  assert.equal(mock.received.at(-1).command, "ENABLE");
  const soft = await service.executeCommand({ axisId: 1, command: "MOVETO_DEG", args: [120] });
  assert.equal(soft.ok, false);
  assert.equal(soft.error, "SOFT_LIMIT");
  assert.equal(soft.limitMaxDeg, 90);
  assert.equal((await service.executeCommand({ axisId: 1, command: "MOVE_DEG", args: [2] })).ok, true);
  await waitFor(() => events.some(e => e.event === "MOVE_DONE" && e.axisLabel === "Base"));

  // 未接続ノード・未割当軸
  const notConnected = await service.executeCommand({ axisId: 2, command: "ENABLE" });
  assert.equal(notConnected.error, "NOT_CONNECTED");
  await assert.rejects(service.executeCommand({ axisId: 3, command: "ENABLE" }), /割り当てられていません/);

  // WRITE_SETTING の後は設定を読み直す
  assert.equal((await service.executeCommand({ axisId: 1, command: "WRITE_SETTING", args: ["GEAR_RATIO", 40] })).ok, true);
  await waitFor(() => service.getSnapshot().axes[0].settings.GEAR_RATIO === 40);
  assert.equal((await service.executeCommand({ axisId: 1, command: "WRITE_SETTING", args: ["GEAR_RATIO", 5000] })).error, "INVALID");
  // VM 低電圧しきい値・判定時間（FAST < SLOW の制約はノードが INVALID で拒否）
  assert.equal(service.getSnapshot().axes[0].settings.VM_UV_FAST_MV, 6000);
  assert.equal((await service.executeCommand({ axisId: 1, command: "WRITE_SETTING", args: ["VM_UV_FAST_MV", 9000] })).error, "INVALID");
  assert.equal((await service.executeCommand({ axisId: 1, command: "WRITE_SETTING", args: ["VM_UV_FAST_MS", 200] })).ok, true);

  // FAULT イベントは論理軸名つきで届く
  mock.fault(3, 0x02);
  await waitFor(() => events.some(e => e.event === "FAULT" && e.fault === 2 && e.axisId === 1));

  const estop = await service.estop();
  assert.deepEqual(estop.results.map(r => r.nodeId), [0, 3]);
  assert.ok(estop.results.every(r => r.ok));
  assert.ok(commands.length >= 5);

  // ノード切断 → 未接続表示、受信途絶で stale
  mock.setNodes([0]);
  await waitFor(() => service.getSnapshot().axes[0].link === "disconnected");
  assert.equal(service.getSnapshot().axes[0].stale, true);
  assert.ok(STALE_MS >= 500);
});

test("電流上限：関節設定と CURRENT_LIMIT 結果の解析", () => {
  const r = client.parseCommandResult({ ok: false, error: "CURRENT_LIMIT", message: "RUN_CURRENT=1300 mA は電流上限 1200 mA を超えています", currentLimitMa: 1200 });
  assert.deepEqual([r.error, r.currentLimitMa], ["CURRENT_LIMIT", 1200]);
  assert.equal(client.parseJointConfig({ currentLimitMa: 1500 }).currentLimitMa, 1500);
  assert.equal(client.parseJointConfig({}).currentLimitMa, null);
});
