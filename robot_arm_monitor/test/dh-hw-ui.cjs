// DH Lab / 3D シミュレーションの実機出力（制御アプリ経由 MOVETO_DEG）の E2E テスト。
// 模擬制御アプリ（mock-control-app-server.js）を専用の名前付きパイプで起動し、
// 軸マッピング → 関節0°・ENABLE → Lab 出力先「実機」→ 取り込み → Armed →
// シミュレーションのヤコビ制御を連続反映 → 模擬ノードが目標へ動く → Emergency Stop を確認する。
// SIM_SCREENSHOT=<path> を指定するとシミュレーション画面の PNG を保存する。
const { app, BrowserWindow, dialog } = require('electron');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { startMock } = require('./mock-control-app-server.js');

const folder = mkdtempSync(path.join(tmpdir(), 'dh-hw-ui-'));
app.setPath('userData', folder);
const pipePath = `\\\\.\\pipe\\robotarm-dh-hw-test-${process.pid}`;
process.env.ROBOTARM_PIPE = pipePath;
// 確認ダイアログは常に OK（テスト用）
dialog.showMessageBoxSync = () => 0;
const shot = process.env.SIM_SCREENSHOT;
// 非表示ウィンドウでも requestAnimationFrame（シミュレーションのループ）を止めない
app.on('browser-window-created', (_event, window) => { window.webContents.setBackgroundThrottling(false); if (!shot) window.hide(); });
require('../dist/main/main.js');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function js(window, source) {
  try { return await window.webContents.executeJavaScript(source); }
  catch (error) { throw new Error(`${error.message}\n  script: ${source}`); }
}
async function waitFor(window, source, ms = 10000, describe) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { if (await js(window, source)) return; } catch (error) { last = error; }
    await pause(100);
  }
  const extra = describe ? ` | ${await js(window, describe).catch(e => e.message)}` : '';
  throw new Error(`Timed out: ${source}${last ? ` (${last.message})` : ''}${extra}`);
}
const change = (selector, value) => `(() => { const e = document.querySelector('${selector}'); e.value = '${value}'; e.dispatchEvent(new Event('change', {bubbles:true})); })()`;

async function main() {
  const mock = await startMock({ pipePath, periodMs: 50 });
  await app.whenReady();
  let window;
  for (let i = 0; i < 100; i++) { window = BrowserWindow.getAllWindows()[0]; if (window) break; await pause(100); }
  assert.ok(window, 'main window opened');
  await waitFor(window, 'document.querySelectorAll("#dh-rows tr").length === 6');

  // 軸マッピング: 論理軸 1〜6 ↔ ノード 0〜5。ノード 5 は関節0°未設定なので設定し、全軸 ENABLE
  await js(window, `(async () => {
    const s = await robotArmApi.getSettings();
    s.axisMapping = s.axisMapping.map((m, i) => i < 6 ? { ...m, nodeId: i } : { ...m, nodeId: undefined });
    await robotArmApi.saveSettings(s);
    return true;
  })()`);
  await waitFor(window, '(async () => { const s = await robotArmApi.getSnapshot(); return s.axes.slice(0, 6).every(a => a.link === "connected" && a.telemetry); })()');
  const ids = await js(window, '(async () => (await robotArmApi.getSnapshot()).axes.slice(0, 6).map(a => a.axisId))()');
  assert.equal((await js(window, `robotArmApi.sendCommand({ axisId: ${ids[5]}, command: "JOINT_ZERO_SET" })`)).ok, true);
  for (const axisId of ids) assert.equal((await js(window, `robotArmApi.sendCommand({ axisId: ${axisId}, command: "ENABLE" })`)).ok, true);
  await waitFor(window, '(async () => { const s = await robotArmApi.getSnapshot(); return s.axes.slice(0, 6).every(a => a.telemetry.state === 2 && a.telemetry.joint.sensorJointDeg !== null); })()');

  // Lab: 出力先「実機」→ 接続 → まだ取り込んでいなければ Armed できない → 取り込み → Armed
  await js(window, 'document.querySelector("[data-app-tab=dh-lab]").click()');
  await js(window, change('#dh-output', 'hardware'));
  await waitFor(window, 'document.querySelector("#dh-connect").textContent === "実機 接続"');
  await js(window, 'document.querySelector("#dh-connect").click()');
  await waitFor(window, 'document.querySelector("#dh-mode").textContent.includes("実機 接続中")');
  // 目標 q を実機から 10° ずらすと Armed にできない
  await js(window, `(() => { const input = document.querySelector('#dh-rows input[data-axis="1"][data-source="q"][data-numeric]'); input.value = '10'; input.dispatchEvent(new Event('change', {bubbles:true})); })()`);
  await pause(300);
  await js(window, 'document.querySelector("#dh-arm").click()');
  await waitFor(window, 'document.querySelector("#dh-message").textContent.includes("Armed にできません")');
  // 関節0° Z を現在の出力軸角度の反対側に置くと（関節角度が ±180° 超 = センサ ±180° またぎ）送信不可。
  // 表示・取り込みでは回転として同じ (−180, 180] に直す
  const saved = await js(window, `robotArmApi.sendCommand({ axisId: ${ids[0]}, command: "JOINT_CONFIG_GET" })`);
  // Z = 出力軸角度 ∓ 200° なら 関節角度 = ±200°（∓160° 相当）。Z は −180〜+180° に収める
  const snapshotShaft = Math.round(await js(window, '(async () => (await robotArmApi.getSnapshot()).axes[0].telemetry.sensor.shaftDeg)()') * 100) / 100;
  assert.equal((await js(window, `robotArmApi.sendCommand({ axisId: ${ids[0]}, command: "JOINT_CONFIG_SET", args: [{ zeroDeg: ${snapshotShaft >= 0 ? snapshotShaft - 200 : snapshotShaft + 200}, limitsEnabled: false, limitMinDeg: null, limitMaxDeg: null }] })`)).ok, true);
  await waitFor(window, '(async () => Math.abs((await robotArmApi.getSnapshot()).axes[0].telemetry.joint.sensorJointDeg) > 180)()');
  const wrapped = await js(window, 'robotArmApi.dhLabActual()');
  assert.ok(Math.abs(Math.abs(wrapped.axes[0].qDeg) - 160) < 1, `wrapped q: ${wrapped.axes[0].qDeg}`);
  assert.match(wrapped.axes[0].note, /センサ±180°またぎ/);
  await js(window, 'document.querySelector("#dh-arm").click()');
  await waitFor(window, 'document.querySelector("#dh-message").textContent.includes("センサの ±180°（原点の反対側）をまたいでいます")');
  assert.equal((await js(window, `robotArmApi.sendCommand({ axisId: ${ids[0]}, command: "JOINT_CONFIG_SET", args: [${JSON.stringify({ zeroDeg: saved.joint.zeroDeg, limitMinDeg: saved.joint.limitMinDeg, limitMaxDeg: saved.joint.limitMaxDeg, limitsEnabled: saved.joint.limitsEnabled })}] })`)).ok, true);
  await waitFor(window, '(async () => Math.abs((await robotArmApi.getSnapshot()).axes[0].telemetry.joint.sensorJointDeg) < 5)()');

  await js(window, 'document.querySelector("#dh-adopt-actual").click()');
  await pause(300);
  await js(window, 'document.querySelector("#dh-arm").click()');
  await waitFor(window, 'document.querySelector("#dh-mode").textContent.startsWith("Armed · 実機")', 5000, 'document.querySelector("#dh-message").textContent');

  // シミュレーション: ヤコビ行列・手動目標、遅めの速度で連続反映
  await js(window, 'document.querySelector("#dh-open-sim").click()');
  let sim;
  for (let i = 0; i < 100; i++) { sim = BrowserWindow.getAllWindows().find(w => w !== window); if (sim) break; await pause(100); }
  await waitFor(sim, 'window.dhSimReady === true', 15000);
  await waitFor(sim, 'document.querySelector("#sim-lab-state").textContent.includes("Armed · 実機")');
  await js(sim, change('#sim-follow', 'jacobian'));
  await js(sim, change('#sim-speed', '6'));
  await js(sim, change('#sim-ik-linear', '15'));
  const movesBefore = mock.received.filter(r => r.command === 'MOVETO_DEG').length;
  await js(sim, '(() => { const c = document.querySelector("#sim-stream"); c.checked = true; c.dispatchEvent(new Event("change")); })()');
  await waitFor(sim, 'document.querySelector("#sim-stream-state").textContent === "反映: 実機へ出力中"');
  // 手先目標を -X 20 mm（基台寄り）・+Z 20 mm
  await js(sim, 'document.querySelector("#sim-ik-jog-step").value = "20"; document.querySelector(\'[data-ik-jog="0:-1"]\').click(); document.querySelector(\'[data-ik-jog="2:1"]\').click()');
  await waitFor(sim, 'document.querySelector("#sim-motion-state").textContent.startsWith("ヤコビ追従中")', 5000);
  await waitFor(sim, 'document.querySelector("#sim-motion-state").textContent === "目標到達"', 20000, 'document.querySelector("#sim-motion-state").textContent');
  // 実機（模擬ノード）が Lab 目標に追いつく: 目標−実機 EE 距離 < 1.5 mm
  const distance = 'Number((document.querySelector("#sim-info").textContent.match(/目標−実機 EE 距離: ([\\d.]+)/) || [])[1])';
  await waitFor(sim, `${distance} < 1.5`, 20000, 'document.querySelector("#sim-info").textContent');
  const moves = mock.received.filter(r => r.command === 'MOVETO_DEG');
  const debug = async () => `${await js(sim, 'document.querySelector("#sim-stream-state").textContent + " | " + document.querySelector("#sim-message").textContent')} | ${await js(window, 'document.querySelector("#dh-log").textContent.slice(0, 600)')}`;
  assert.ok(moves.length - movesBefore >= 6, `MOVETO_DEG sent: ${moves.length - movesBefore} | ${await debug()}`);
  assert.deepEqual([...new Set(moves.map(m => m.nodeId))].sort(), [0, 1, 2, 3, 4, 5]);
  assert.equal(await js(window, 'document.querySelector("#dh-mode").textContent.startsWith("Armed")'), true);
  console.log(`MOVETO_DEG frames: ${moves.length - movesBefore}, EE distance: ${await js(sim, distance)} mm`);

  if (shot) {
    await js(sim, 'document.querySelector("#sim-ik-panel").scrollIntoView()');
    await pause(300);
    writeFileSync(shot, (await sim.webContents.capturePage()).toPNG());
    console.log(`screenshot: ${shot}`);
  }

  // ノードが FAULT → 監視で Preview に戻り、連続反映も止まる
  mock.fault(3, 0x02);
  await waitFor(window, 'document.querySelector("#dh-mode").textContent.startsWith("Preview")', 5000);
  await waitFor(sim, 'document.querySelector("#sim-stream-state").textContent === "反映: 停止"');
  assert.match(await js(sim, 'document.querySelector("#sim-message").textContent'), /FAULT/);

  // シミュレーション画面の Emergency Stop → 制御アプリの ESTOP
  const estops = mock.received.filter(r => r.type === 'estop').length;
  await js(sim, 'document.querySelector("#sim-estop").click()');
  await waitFor(sim, 'document.querySelector("#sim-lab-state").textContent.includes("STOP")');
  assert.equal(mock.received.filter(r => r.type === 'estop').length, estops + 1);
  console.log('DH hardware output E2E: mapping, arm checks, Jacobian streaming to MOVETO_DEG, FAULT watchdog, ESTOP OK');
  await mock.close?.();
}
main().then(() => { try { rmSync(folder, { recursive: true, force: true }); } catch {} app.exit(0); })
  .catch(error => { console.error(error); try { rmSync(folder, { recursive: true, force: true }); } catch {} app.exit(1); });
