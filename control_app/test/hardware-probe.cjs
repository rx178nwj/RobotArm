// 実機プローブ（読み出しのみ。モータは動かさない）。
//   npm run build && node test/hardware-probe.cjs
// SH-C30L を開き、ノード ID 0〜7 を探索して、見つかったノードの状態と設定を表示する。
const { GsUsbTransport } = require("../dist/main/can/gs-usb-transport.js");
const P = require("../dist/main/can/protocol.js");

const transport = new GsUsbTransport();
const waiters = [];
transport.on("frame", frame => {
  const i = waiters.findIndex(w => w.match(frame));
  if (i >= 0) { const [w] = waiters.splice(i, 1); clearTimeout(w.timer); w.resolve(frame); }
  else if ((frame.id & 0x780) === P.CAN_ID_FAULT_BASE) console.log(`  異常通知 node ${frame.id - 0x80}: ${P.hex(frame.data)}`);
});
transport.on("busError", info => console.log(`  [bus] ${info.kind}: ${info.detail}`));
transport.on("error", error => console.log(`  [error] ${error.message}`));

async function read(nodeId, reg, len, timeoutMs = 50) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = new Promise(resolve => {
      const w = {
        match: f => f.id === P.CAN_ID_RESPONSE_BASE + nodeId && (f.data[0] === P.OP_READ_RESP || f.data[0] === P.OP_BAD_REQUEST) && f.data[1] === reg,
        resolve,
        timer: setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); resolve(undefined); }, timeoutMs)
      };
      waiters.push(w);
    });
    try {
      await transport.send({ id: P.CAN_ID_REQUEST_BASE + nodeId, data: Uint8Array.from([P.OP_READ, reg, len]) });
    } catch (error) {
      return { error: error.message };
    }
    const frame = await response;
    if (frame) return frame.data[0] === P.OP_BAD_REQUEST ? { error: "BAD_REQUEST" } : { data: frame.data.subarray(2) };
  }
  return { error: "TIMEOUT" };
}

async function main() {
  await transport.open();
  const info = transport.info;
  console.log(`アダプタ: fclk=${info.fclkCan} Hz, BRP=${info.brp}, sw=${info.swVersion}, hw=${info.hwVersion}, 台数=${info.adapterCount}`);
  const found = [];
  for (let id = 0; id <= 7; id++) {
    const r = await read(id, 0x00, 4);
    if (r.error) { console.log(`ID ${id}: ${r.error === "TIMEOUT" ? "応答なし" : r.error}`); if (/ACK/.test(r.error)) break; continue; }
    const [dev, maj, min, board] = r.data;
    const ok = dev === P.DEVICE_ID && board === id;
    console.log(`ID ${id}: DEVICE_ID=0x${dev.toString(16)} FW ${maj}.${min} BOARD_ID=${board} ${ok ? "← ノード" : "← 想定外の機器"}`);
    if (ok) found.push(id);
  }
  for (const id of found) {
    const st = await read(id, 0x04, 4);
    const pos = await read(id, 0x08, 4);
    const pw = await read(id, 0x10, 6);
    const sens = await read(id, 0x18, 6);
    const inp = await read(id, 0x1e, 1);
    console.log(`\n── ノード ${id}`);
    if (st.data) console.log(`  STATE=${["NO_VM", "DISABLED", "ENABLED", "FAULT"][st.data[0]] ?? st.data[0]} FAULT=0x${st.data[1].toString(16)} STATUS=0x${st.data[2].toString(16)} CMD_RESULT=${st.data[3]}`);
    if (pos.data) console.log(`  POSITION=${P.decodeValue("i32", pos.data)} step`);
    if (pw.data) {
      const bt = P.decodeValue("i16", pw.data, 2);
      console.log(`  VM=${P.decodeValue("u16", pw.data)} mV, 基板温度=${bt === -0x8000 ? "無効" : (bt / 10).toFixed(1) + " °C"}, MCU=${(P.decodeValue("i16", pw.data, 4) / 10).toFixed(1)} °C`);
    }
    if (sens.data) {
      const raw = P.decodeValue("u16", sens.data, 2);
      const ang = P.decodeValue("u16", sens.data, 4);
      console.log(`  CONFIG_STATUS=0x${sens.data[0].toString(16)} SENSOR_STATUS=0x${sens.data[1].toString(16)} RAW=${raw === 0xffff ? "無効" : raw} SHAFT=${ang === 0xffff ? "無効" : (ang / 100).toFixed(2) + "°"}`);
    }
    if (inp.data) console.log(`  INPUT_STATUS=0x${inp.data[0].toString(16)}`);
    const memory = new Map();
    for (const [reg, len] of P.SETTING_READ_BLOCKS) {
      const r = await read(id, reg, len);
      if (r.data) r.data.forEach((b, i) => memory.set(reg + i, b));
    }
    const settings = P.decodeSettings(memory);
    console.log(`  設定: ${settings ? Object.entries(settings).map(([k, v]) => `${k}=${v}`).join(" ") : "読み出し失敗"}`);
  }
  if (!found.length) console.log("\nノードが見つかりません。ノードの電源、CAN 配線（CANH/CANL）、終端（両端の DIP 4 番）を確認してください。");
  await transport.close();
}

main().catch(async error => { console.error(error.message); await transport.close().catch(() => {}); process.exitCode = 1; })
  .finally(() => setTimeout(() => process.exit(), 200));
