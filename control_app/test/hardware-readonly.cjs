// 実機の結合試験（動作なし）：SH-C30L → NodeBus → IPC サーバ → robot_arm_monitor のクライアント。
// ENABLE・移動は送らない（読み出し・READ_SETTINGS・JOINT_CONFIG_GET・STOP のみ）。
//   npm run test:hardware
const assert = require("node:assert/strict");
const { NodeBus } = require("../dist/main/node-bus.js");
const { GsUsbTransport } = require("../dist/main/can/gs-usb-transport.js");
const { JointStore } = require("../dist/main/joint-store.js");
const { ControlIpcServer } = require("../dist/main/ipc-server.js");
const { NamedPipeControlAppClient } = require("../../robot_arm_monitor/dist/main/adapters/control-app-client.js");

const pause = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(check, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return; await pause(20); }
  throw new Error(`タイムアウト: ${what}`);
}

async function main() {
  const bus = new NodeBus({ transportFactory: () => new GsUsbTransport(), joints: new JointStore() });
  bus.on("log", e => console.log(`  [${e.level}] ${e.nodeId ?? "-"} ${e.text}`));
  const pipePath = `\\\\.\\pipe\\robotarm-hw-test-${process.pid}`;
  const server = new ControlIpcServer(bus, pipePath);
  await server.start();
  bus.start();
  const client = new NamedPipeControlAppClient({ pipePath, reconnectIntervalMs: 200 });
  const frames = [];
  client.on("telemetry", t => frames.push(t));
  try {
    await waitFor(() => client.connected && client.adapter === "connected", 5000, "アダプタ接続");
    await waitFor(() => client.nodes.length > 0, 5000, "ノード検出（電源・配線・終端を確認）");
    const ids = client.nodes.map(n => n.nodeId);
    console.log(`検出ノード: ${client.nodes.map(n => `ID ${n.nodeId} (FW ${n.fwVersion})`).join(", ")}`);
    const start = Date.now();
    await pause(2000);
    for (const id of ids) {
      const mine = frames.filter(f => f.nodeId === id);
      const rate = mine.length / ((Date.now() - start) / 1000);
      const t = mine.at(-1);
      assert.ok(t, `ID ${id} のテレメトリが届かない`);
      console.log(`ID ${id}: ${rate.toFixed(1)} Hz, STATE=${t.state}, POSITION=${t.position}, posDeg=${t.posDeg}, shaft=${t.sensor.shaftDeg}, 差=${t.deviationDeg}, VM=${t.vmMv} mV`);
      assert.ok(rate > 5, "テレメトリ周期が遅すぎる");
      const settings = await client.sendCommand(id, "READ_SETTINGS");
      assert.equal(settings.ok, true);
      console.log(`  設定: GEAR_RATIO=${settings.settings.GEAR_RATIO} STEPS_PER_REV=${settings.settings.STEPS_PER_REV} MICROSTEP=${settings.settings.MICROSTEP} COMM_TIMEOUT=${settings.settings.COMM_TIMEOUT}`);
      const joint = await client.sendCommand(id, "JOINT_CONFIG_GET");
      assert.equal(joint.ok, true);
      assert.equal((await client.sendCommand(id, "STOP")).ok, true, "STOP（状態不問で OK）");
    }
    const status = bus.getAdapterStatus();
    console.log(`バス: ${status.bus}, TX ${status.txFrames}, RX ${status.rxFrames}, エラー ${status.errorCount}`);
    assert.equal(status.errorCount, 0);
    console.log("実機結合試験（動作なし）OK");
  } finally {
    client.close();
    await server.close();
    await bus.stop();
  }
}

main().then(() => process.exit(0)).catch(e => { console.error(e.message); process.exit(1); });
