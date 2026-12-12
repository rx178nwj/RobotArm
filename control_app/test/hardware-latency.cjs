// 実機：テレメトリと同じ読み出しを続け、応答時間・タイムアウト・周期の乱れを計測する（読み出しのみ、モータは動かさない）。
//   node test/hardware-latency.cjs [秒数=60] [ノードID=0]
const { GsUsbTransport } = require("../dist/main/can/gs-usb-transport.js");
const P = require("../dist/main/can/protocol.js");

const seconds = Number(process.argv[2] ?? 60);
const nodeId = Number(process.argv[3] ?? 0);
const TIMEOUT = 50;
const READS = [[0x04, 4], [0x08, 4], [0x0c, 4], [0x10, 6], [0x18, 6], [0x1e, 1]];

const t = new GsUsbTransport();
let waiter;
const busErrors = [];
const faults = [];
t.on("frame", f => {
  if (f.id === P.CAN_ID_FAULT_BASE + nodeId) faults.push({ at: Date.now(), data: P.hex(f.data) });
  if (waiter && f.id === P.CAN_ID_RESPONSE_BASE + nodeId && f.data[1] === waiter.reg) { const w = waiter; waiter = undefined; w.resolve(f); }
});
t.on("busError", e => busErrors.push({ at: Date.now(), ...e }));

function read(reg, len) {
  return new Promise(resolve => {
    const start = process.hrtime.bigint();
    const timer = setTimeout(() => { waiter = undefined; resolve({ ok: false, ms: TIMEOUT, reason: "timeout" }); }, TIMEOUT);
    waiter = { reg, resolve: () => { clearTimeout(timer); resolve({ ok: true, ms: Number(process.hrtime.bigint() - start) / 1e6 }); } };
    t.send({ id: P.CAN_ID_REQUEST_BASE + nodeId, data: Uint8Array.of(2, reg, len) })
      .catch(e => { clearTimeout(timer); waiter = undefined; resolve({ ok: false, ms: 0, reason: e.message }); });
  });
}

(async () => {
  await t.open();
  const rtts = [];
  const failures = [];
  const cycles = [];
  let consecutive = 0, worstConsecutive = 0;
  const end = Date.now() + seconds * 1000;
  let lastCycle = Date.now();
  while (Date.now() < end) {
    const cycleStart = Date.now();
    cycles.push(cycleStart - lastCycle);
    lastCycle = cycleStart;
    let cycleOk = true;
    for (const [reg, len] of READS) {
      let r;
      for (let attempt = 0; attempt < 3; attempt++) {
        r = await read(reg, len);
        if (r.ok) break;
        failures.push({ at: new Date().toISOString(), reg: `0x${reg.toString(16)}`, attempt, reason: r.reason });
      }
      if (r.ok) rtts.push(r.ms); else cycleOk = false;
    }
    consecutive = cycleOk ? 0 : consecutive + 1;
    worstConsecutive = Math.max(worstConsecutive, consecutive);
    const wait = 100 - (Date.now() - cycleStart);
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
  }
  rtts.sort((a, b) => a - b);
  if (!rtts.length) rtts.push(NaN);
  const pct = p => rtts[Math.min(rtts.length - 1, Math.floor(rtts.length * p))].toFixed(2);
  const gaps = cycles.slice(1).filter(c => c > 200);
  console.log(`期間 ${seconds}s, 読み出し ${rtts.length} 回成功, 失敗（再送前の個々）${failures.length} 回`);
  console.log(`応答時間 ms: 中央値 ${pct(0.5)}, 95% ${pct(0.95)}, 99% ${pct(0.99)}, 最大 ${rtts.at(-1).toFixed(2)}`);
  console.log(`応答 >20ms: ${rtts.filter(x => x > 20).length} 回, >40ms: ${rtts.filter(x => x > 40).length} 回`);
  console.log(`周期 >200ms: ${gaps.length} 回${gaps.length ? `（最大 ${Math.max(...gaps)} ms）` : ""}, 連続失敗周期の最大: ${worstConsecutive}`);
  console.log(`バスエラー: ${busErrors.length} 件, 異常通知: ${faults.length} 件`);
  failures.slice(0, 20).forEach(f => console.log("  失敗", JSON.stringify(f)));
  busErrors.slice(0, 10).forEach(e => console.log("  バス", new Date(e.at).toISOString(), e.kind, e.detail));
  await t.close();
  setTimeout(() => process.exit(0), 200);
})().catch(e => { console.error(e.message); process.exit(1); });
