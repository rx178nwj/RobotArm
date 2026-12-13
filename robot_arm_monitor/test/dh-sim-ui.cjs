// DH 3D シミュレーション画面（別ウィンドウ）のスモークテスト。
// 起動 → メイン画面のボタンで開く → three.js 描画 → メイン ↔ シミュレーションの q 連動 → ウェイポイント再生。
// SIM_SCREENSHOT=<path> を指定するとシミュレーション画面の PNG を保存する。
const { app, BrowserWindow } = require('electron');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const folder = mkdtempSync(path.join(tmpdir(), 'dh-sim-ui-'));
app.setPath('userData', folder);
const shot = process.env.SIM_SCREENSHOT;
app.on('browser-window-created', (_event, window) => { window.webContents.setBackgroundThrottling(false); if (!shot) window.hide(); });
require('../dist/main/main.js');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function js(window, source) {
  try { return await window.webContents.executeJavaScript(source); }
  catch (error) { throw new Error(`${error.message}\n  script: ${source}`); }
}
async function waitFor(window, source, ms = 10000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { if (await js(window, source)) return; } catch (error) { last = error; }
    await pause(100);
  }
  throw new Error(`Timed out: ${source}${last ? ` (${last.message})` : ''}`);
}
async function main() {
  await app.whenReady();
  let window;
  for (let i = 0; i < 100; i++) { window = BrowserWindow.getAllWindows()[0]; if (window) break; await pause(100); }
  assert.ok(window, 'main window opened');
  await waitFor(window, 'document.querySelectorAll("#dh-rows tr").length === 6');
  await js(window, 'document.querySelector("[data-app-tab=dh-lab]").click()');
  await js(window, 'document.querySelector("#dh-open-sim").click()');
  let sim;
  for (let i = 0; i < 100; i++) { sim = BrowserWindow.getAllWindows().find(w => w !== window); if (sim) break; await pause(100); }
  assert.ok(sim, 'simulation window opened');
  await waitFor(sim, 'window.dhSimReady === true', 15000);
  assert.equal(await js(sim, 'document.querySelectorAll("#sim-joints .sim-joint").length'), 6);
  assert.equal(await js(sim, 'document.querySelector("#sim-viewport canvas") !== null'), true);
  assert.equal(await js(sim, 'document.querySelector("#sim-message").textContent'), '');
  // 2 回目のボタン押下は同じウィンドウを前面に出すだけ
  await js(window, 'document.querySelector("#dh-open-sim").click()');
  await pause(300);
  assert.equal(BrowserWindow.getAllWindows().length, 2);

  // メイン画面の q 変更 → シミュレーション画面のスライダーに反映
  await js(window, `(() => { const input = document.querySelector('#dh-rows input[data-axis="1"][data-source="q"][data-numeric]'); input.value = '40'; input.dispatchEvent(new Event('change', {bubbles:true})); })()`);
  await waitFor(sim, 'Math.abs(Number(document.querySelector(\'#sim-joints input[type=range][data-axis="1"]\').value) - 40) < 0.001');
  // 速度制限つき補間で最終的に目標へ到達する
  await waitFor(sim, 'document.querySelector("#sim-motion-state").textContent === "目標到達"', 8000);
  // シミュレーション画面のスライダー → メイン画面の表に反映
  await js(sim, `(() => { const input = document.querySelector('#sim-joints input[type=range][data-axis="0"]'); input.value = '-30'; input.dispatchEvent(new Event('input', {bubbles:true})); })()`);
  await waitFor(window, 'Math.abs(Number(document.querySelector(\'#dh-rows input[data-axis="0"][data-source="q"][data-numeric]\').value) + 30) < 0.001');
  assert.match(await js(sim, 'document.querySelector("#sim-info").textContent'), /シミュレーション EE/);

  // 床の高さを上げると干渉判定が出る
  await js(sim, `(() => { const f = document.querySelector('#sim-floor'); f.value = '150'; f.dispatchEvent(new Event('change')); })()`);
  await waitFor(sim, 'document.querySelector("#sim-floor-state").textContent.includes("J")');
  await js(sim, `(() => { const f = document.querySelector('#sim-floor'); f.value = '0'; f.dispatchEvent(new Event('change')); })()`);
  await waitFor(sim, 'document.querySelector("#sim-floor-state").textContent === "床干渉: なし"');

  // ウェイポイント: 記録 2 点 → 再生 → 終了
  await js(sim, 'document.querySelector("#sim-wp-add").click()');
  await js(sim, `(() => { const input = document.querySelector('#sim-joints input[type=number][data-axis="2"]'); input.value = '60'; input.dispatchEvent(new Event('change', {bubbles:true})); })()`);
  await waitFor(window, 'Math.abs(Number(document.querySelector(\'#dh-rows input[data-axis="2"][data-source="q"][data-numeric]\').value) - 60) < 0.001');
  await js(sim, 'document.querySelector("#sim-wp-add").click()');
  assert.equal(await js(sim, 'document.querySelectorAll("#sim-wp-list li").length'), 2);
  await js(sim, `(() => { const s = document.querySelector('#sim-speed'); s.value = '360'; s.dispatchEvent(new Event('change')); document.querySelector('#sim-wp-play').click(); })()`);
  await waitFor(sim, 'document.querySelector("#sim-motion-state").textContent.startsWith("再生中")');
  await waitFor(sim, 'document.querySelector("#sim-motion-state").textContent === "目標到達"', 10000);
  // 「Lab へ」で 1 点目を Lab に適用
  await js(sim, 'document.querySelector("[data-wp-goto=\\"0\\"]").click()');
  await waitFor(window, 'Math.abs(Number(document.querySelector(\'#dh-rows input[data-axis="2"][data-source="q"][data-numeric]\').value)) < 0.001');

  // ヤコビ制御: 手先目標（手動）へ追従 → 到達。届かない目標では停滞を表示
  const setValue = (selector, value, event = 'change') => js(sim, `(() => { const e = document.querySelector('${selector}'); e.value = '${value}'; e.dispatchEvent(new Event('${event}', {bubbles:true})); })()`);
  await setValue('#sim-follow', 'jacobian');
  await waitFor(sim, 'document.querySelector("#sim-motion-state").textContent === "目標到達"', 5000);
  const before = await js(sim, 'Number(document.querySelector("[data-ik-field=\\"2\\"]").value)');
  await js(sim, 'document.querySelector("#sim-ik-jog-step").value = "40"; document.querySelector("[data-ik-jog=\\"2:-1\\"]").click(); document.querySelector("[data-ik-jog=\\"0:1\\"]").click()');
  assert.ok(Math.abs(await js(sim, 'Number(document.querySelector("[data-ik-field=\\"2\\"]").value)') - (before - 40)) < 0.05);
  await waitFor(sim, 'document.querySelector("#sim-motion-state").textContent.startsWith("ヤコビ追従中")', 3000);
  await waitFor(sim, 'document.querySelector("#sim-motion-state").textContent === "目標到達"', 10000).catch(async e => { console.log(await js(sim, 'document.querySelector("#sim-motion-state").textContent + " | " + document.querySelector("#sim-info").textContent')); throw e; });
  assert.match(await js(sim, 'document.querySelector("#sim-info").textContent'), /ヤコビ制御 誤差: 位置 0\.[0-4]\d mm/);
  await setValue('[data-ik-field="0"]', '5000');
  await waitFor(sim, 'document.querySelector("#sim-motion-state").textContent.startsWith("停滞")', 15000);
  // 到達可能な目標に戻し、sim の q を Lab へ適用
  await js(sim, 'document.querySelector("#sim-ik-from-ee").click()');
  await waitFor(sim, 'document.querySelector("#sim-motion-state").textContent === "目標到達"', 5000);
  await js(sim, 'document.querySelector("#sim-ik-apply-lab").click()');
  await waitFor(sim, 'document.querySelector("#sim-message").textContent.includes("Lab の目標 q に適用")');
  // Lab 目標の手先姿勢をヤコビで追う
  await setValue('#sim-ik-source', 'lab');
  await js(window, `(() => { const input = document.querySelector('#dh-rows input[data-axis="1"][data-source="q"][data-numeric]'); input.value = '-20'; input.dispatchEvent(new Event('change', {bubbles:true})); })()`);
  await waitFor(sim, 'document.querySelector("#sim-motion-state").textContent === "目標到達"', 10000);
  await setValue('#sim-ik-source', 'manual');
  await js(sim, 'document.querySelector("[data-ik-jog=\\"1:1\\"]").click()');
  await pause(400);

  // 作業領域・表示切替
  await js(sim, 'document.querySelector("#sim-workspace-sample").click()');
  await js(sim, 'document.querySelectorAll("[data-camera]").forEach(b => b.click()); document.querySelector("[data-camera=iso]").click()');
  await pause(500);
  await js(sim, `document.querySelector("#sim-ik-panel").scrollIntoView()`);
  await pause(200);
  const pixels = await sim.webContents.capturePage();
  assert.ok(pixels.getSize().width > 100, 'simulation rendered');
  if (shot) { writeFileSync(shot, pixels.toPNG()); console.log(`screenshot: ${shot}`); }
  console.log('DH 3D simulation UI smoke: open, sync main<->sim, trajectory, floor check, waypoints, jacobian IK, workspace OK');
}
main().then(() => { try { rmSync(folder, { recursive: true, force: true }); } catch {} app.exit(0); }).catch(error => { console.error(error); try { rmSync(folder, { recursive: true, force: true }); } catch {} app.exit(1); });
