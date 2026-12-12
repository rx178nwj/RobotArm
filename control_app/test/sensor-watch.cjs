// 出力軸センサ（AS5600）の状態をリアルタイムで表示する（読み出しのみ、モータは動かさない）。
//   node test/sensor-watch.cjs [秒数=0(無制限)] [ノードID...=0 1]
// 制御アプリと同時には使えない（アダプタを専有するため）。Ctrl+C で終了すると集計を表示する。
const { GsUsbTransport } = require("../dist/main/can/gs-usb-transport.js");
const P = require("../dist/main/can/protocol.js");

const seconds = Number(process.argv[2] ?? 0);
const nodeIds = process.argv.slice(3).map(Number).filter(n => n >= 0 && n <= 7);
if (!nodeIds.length) nodeIds.push(0, 1);
const PERIOD_MS = 200;

const t = new GsUsbTransport();
const waiters = new Map();
t.on("frame", f => {
  const id = f.id - P.CAN_ID_RESPONSE_BASE;
  const w = waiters.get(id);
  if (w && f.data[1] === w.reg) { waiters.delete(id); clearTimeout(w.timer); w.resolve(f.data.subarray(2)); }
});
t.on("busError", e => console.log(`${ts()} [bus] ${e.kind}: ${e.detail}`));

function read(nodeId, reg, len) {
  return new Promise(resolve => {
    const timer = setTimeout(() => { waiters.delete(nodeId); resolve(undefined); }, 50);
    waiters.set(nodeId, { reg, resolve, timer });
    t.send({ id: P.CAN_ID_REQUEST_BASE + nodeId, data: Uint8Array.of(2, reg, len) }).catch(() => { clearTimeout(timer); waiters.delete(nodeId); resolve(undefined); });
  });
}

function ts() { return new Date().toLocaleTimeString("ja-JP", { hour12: false }) + "." + String(Date.now() % 1000).padStart(3, "0"); }

function describe(status) {
  if (status & 0x08) return "応答なし";
  const parts = [];
  parts.push(status & 0x01 ? "有効" : "無効(磁石なし)");
  if (status & 0x02) parts.push("磁石が強すぎ(MH)");
  if (status & 0x04) parts.push("磁石が弱すぎ(ML)");
  parts.push(status & 0x10 ? "初期位置確定" : "未確定");
  return parts.join("・");
}

const stats = new Map(nodeIds.map(id => [id, { samples: 0, noCan: 0, byState: new Map(), transitions: 0, last: undefined, min: Infinity, max: -Infinity }]));

async function main() {
  await t.open();
  console.log(`監視開始: ノード ${nodeIds.join(", ")}（${PERIOD_MS} ms 周期、状態が変わった時と 2 秒ごとに表示）`);
  const end = seconds > 0 ? Date.now() + seconds * 1000 : Infinity;
  let tick = 0;
  while (Date.now() < end) {
    const start = Date.now();
    const lines = [];
    for (const id of nodeIds) {
      const s = stats.get(id);
      const d = await read(id, 0x18, 6);
      if (!d) {
        s.noCan++;
        if (s.last !== "CAN") { lines.push(`ノード${id}: CAN 応答なし（ノードの電源・配線）`); s.last = "CAN"; s.transitions++; }
        continue;
      }
      const status = d[1];
      const raw = P.decodeValue("u16", d, 2);
      const ang = P.decodeValue("u16", d, 4);
      const text = describe(status);
      s.samples++;
      s.byState.set(text, (s.byState.get(text) ?? 0) + 1);
      if (raw !== 0xffff) { s.min = Math.min(s.min, raw); s.max = Math.max(s.max, raw); }
      const changed = s.last !== text;
      if (changed && s.last !== undefined) s.transitions++;
      if (changed || tick % 10 === 0) {
        lines.push(`ノード${id}: ${changed && s.last !== undefined ? "★変化 " : ""}${text}  RAW=${raw === 0xffff ? "—" : raw}  角度=${ang === 0xffff ? "—" : (ang / 100).toFixed(2) + "°"}  (STATUS=0x${status.toString(16).padStart(2, "0")})`);
      }
      s.last = text;
    }
    if (lines.length) console.log(`${ts()}  ${lines.join("  |  ")}`);
    tick++;
    const wait = PERIOD_MS - (Date.now() - start);
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
  }
  await finish();
}

async function finish() {
  console.log("\n── 集計");
  for (const [id, s] of stats) {
    const states = [...s.byState].map(([k, v]) => `${k} ${v}回`).join(", ") || "—";
    console.log(`ノード${id}: 読み出し ${s.samples} 回, CAN 無応答 ${s.noCan} 回, 状態変化 ${s.transitions} 回, 内訳 [${states}]${Number.isFinite(s.min) ? `, RAW 範囲 ${s.min}〜${s.max}` : ""}`);
  }
  await t.close().catch(() => {});
  setTimeout(() => process.exit(0), 200);
}

process.on("SIGINT", () => void finish());
main().catch(e => { console.error(e.message); process.exit(1); });
