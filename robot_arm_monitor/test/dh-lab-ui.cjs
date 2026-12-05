const { app, BrowserWindow } = require('electron');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const folder = mkdtempSync(path.join(tmpdir(), 'dh-lab-ui-'));
app.setPath('userData', folder);
app.on('browser-window-created', (_event, window) => window.hide());
require('../dist/main/main.js');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function js(window, source) { return window.webContents.executeJavaScript(source); }
async function waitFor(window, source, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if (await js(window, source)) return; } catch {}
    await pause(100);
  }
  throw new Error(`Timed out: ${source}`);
}
async function main() {
  await app.whenReady();
  let window;
  for (let i = 0; i < 100; i++) { window = BrowserWindow.getAllWindows()[0]; if (window) break; await pause(100); }
  assert.ok(window, 'main window opened');
  await waitFor(window, 'document.querySelectorAll("#dh-rows tr").length === 6');
  await js(window, 'document.querySelector("[data-app-tab=dh-lab]").click()');
  assert.equal(await js(window, 'document.querySelector("#tab-dh-lab").hidden'), false);
  await js(window, `(() => { const input = document.querySelector('#dh-rows input[data-axis="0"][data-source="q"][data-numeric]'); input.value = '30'; input.dispatchEvent(new Event('change', {bubbles:true})); })()`);
  await waitFor(window, 'Math.abs(Number(document.querySelector("#dh-rows input[data-source=motor]").value) - 30) < 0.001');
  assert.equal(await js(window, 'Number(document.querySelector("#dh-rows input[data-source=control]").value)'), 1750);
  assert.match(await js(window, 'document.querySelector("#dh-matrix-list").textContent'), /J0/);
  await js(window, `(() => { const input = document.querySelector('#dh-rows input[data-axis="0"][data-source="motor"]'); input.value = '20'; input.dispatchEvent(new Event('change', {bubbles:true})); })()`);
  await waitFor(window, 'Math.abs(Number(document.querySelector("#dh-rows input[data-source=q][data-numeric]").value) - 20) < 0.001');
  await js(window, `(() => { const input = document.querySelector('#dh-rows input[data-axis="0"][data-source="control"]'); input.value = '1500'; input.dispatchEvent(new Event('change', {bubbles:true})); })()`);
  await waitFor(window, 'Math.abs(Number(document.querySelector("#dh-rows input[data-source=q][data-numeric]").value)) < 0.001');
  await js(window, `(() => { const input = document.querySelector('#dh-rows input[data-axis="0"][data-source="thetaFixed"]'); input.value = '15'; input.dispatchEvent(new Event('change', {bubbles:true})); })()`);
  await waitFor(window, 'document.querySelector("#dh-json").value.includes("\\\"thetaFixedDeg\\\": 15")');
  assert.equal(await js(window, 'Number(document.querySelector("#dh-rows input[data-source=q][data-numeric]").value)'), 0);
  // DH パラメータ手動入力表: a / alpha を変更 → JSON と姿勢に反映、変更欄はハイライト、調整前に戻せる
  assert.equal(await js(window, 'document.querySelectorAll("#dh-param-rows tr").length'), 6);
  const poseBefore = await js(window, 'document.querySelector("#dh-pose-summary").textContent');
  const original = await js(window, '(() => { const c = JSON.parse(document.querySelector("#dh-json").value); return [c.axes[1].dh.aMm, c.axes[2].dh.alphaDeg]; })()');
  await js(window, `(() => { const input = document.querySelector('#dh-param-rows input[data-axis="1"][data-param="aMm"]'); input.value = '123.5'; input.dispatchEvent(new Event('change', {bubbles:true})); })()`);
  await waitFor(window, 'JSON.parse(document.querySelector("#dh-json").value).axes[1].dh.aMm === 123.5');
  assert.notEqual(await js(window, 'document.querySelector("#dh-pose-summary").textContent'), poseBefore);
  assert.equal(await js(window, `document.querySelector('#dh-param-rows input[data-axis="1"][data-param="aMm"]').classList.contains('dh-changed')`), true);
  await js(window, `(() => { const input = document.querySelector('#dh-param-rows input[data-axis="2"][data-param="alphaDeg"]'); input.value = '-45'; input.dispatchEvent(new Event('change', {bubbles:true})); })()`);
  await waitFor(window, 'JSON.parse(document.querySelector("#dh-json").value).axes[2].dh.alphaDeg === -45');
  assert.match(await js(window, 'document.querySelector("#dh-save-state").textContent'), /未保存/);
  await js(window, 'window.confirm = () => true; 0');
  await js(window, 'document.querySelector("#dh-param-revert").click()');
  await waitFor(window, 'document.querySelectorAll("#dh-param-rows input.dh-changed").length === 0');
  assert.deepEqual(await js(window, '(() => { const c = JSON.parse(document.querySelector("#dh-json").value); return [c.axes[1].dh.aMm, c.axes[2].dh.alphaDeg]; })()'), original);
  assert.equal(await js(window, 'document.querySelector("#dh-save-state").textContent'), '保存済み');
  // 「保存時に戻す」は J0 の thetaFixed(15) も保存値に戻すので、後続テスト用に再設定して保存する
  await js(window, `(() => { const input = document.querySelector('#dh-param-rows input[data-axis="0"][data-param="thetaFixedDeg"]'); input.value = '15'; input.dispatchEvent(new Event('change', {bubbles:true})); })()`);
  await waitFor(window, 'document.querySelector("#dh-json").value.includes("\\\"thetaFixedDeg\\\": 15")');
  await js(window, 'document.querySelector("#dh-save").click()');
  await waitFor(window, 'document.querySelector("#dh-save-state").textContent === "保存済み"');
  // 軸の追加・削除
  await js(window, 'document.querySelector("#dh-axis-add").click()');
  await waitFor(window, 'document.querySelectorAll("#dh-param-rows tr").length === 7 && document.querySelectorAll("#dh-rows tr").length === 7');
  assert.equal(await js(window, 'document.querySelector("#dh-axis-count").textContent'), '7');
  assert.equal(await js(window, 'JSON.parse(document.querySelector("#dh-json").value).axes[6].id'), 'J6');
  await js(window, `(() => { const input = document.querySelector('#dh-param-rows input[data-axis="6"][data-param="dMm"]'); input.value = '60'; input.dispatchEvent(new Event('change', {bubbles:true})); })()`);
  await waitFor(window, 'JSON.parse(document.querySelector("#dh-json").value).axes[6].dh.dMm === 60');
  assert.equal(await js(window, 'document.querySelectorAll("#dh-matrix-list details").length'), 8);
  await js(window, 'document.querySelector("#dh-axis-remove").click()');
  await waitFor(window, 'document.querySelectorAll("#dh-param-rows tr").length === 6');
  const before = await js(window, 'document.querySelector("#dh-pose-summary").textContent');
  await js(window, `(() => {const s=document.querySelector('#dh-unit'); s.value='rad';s.dispatchEvent(new Event('change')); const j=document.querySelector('#dh-index');j.value='1';j.dispatchEvent(new Event('change')); const v=document.querySelector('#dh-view');v.value='fixed';v.dispatchEvent(new Event('change'));})()`);
  await waitFor(window, 'document.querySelector("#dh-rows tr td").textContent === "J1"');
  assert.equal(await js(window, 'JSON.parse(document.querySelector("#dh-json").value).jointIndexBase'), 1);
  assert.equal(await js(window, 'document.querySelector("#dh-pose-summary").textContent'), before.replace(' deg', ' rad'));
  await js(window, 'document.querySelector("#dh-connect").click()');
  await waitFor(window, 'document.querySelector("#dh-mode").textContent.includes("接続中")');
  await js(window, 'document.querySelector("#dh-arm").click()');
  await waitFor(window, 'document.querySelector("#dh-mode").textContent.includes("Armed")');
  await js(window, 'document.querySelector("#dh-send").click()');
  await waitFor(window, 'document.querySelector("#dh-log").textContent.includes("ALL")');
  await js(window, 'document.querySelector("#dh-estop").click()');
  await waitFor(window, 'document.querySelector("#dh-mode").textContent.includes("STOP")');
  assert.equal(await js(window, 'document.querySelector("#dh-send").disabled'), true);
  assert.equal((await js(window, 'document.querySelector("#dh-canvas").getContext("2d").getImageData(450,250,1,1).data[3]')) , 255);
  // 3D ビューのズーム: ボタン・ホイール・リセット
  await js(window, 'document.querySelector("#dh-zoom-in").click()');
  assert.equal(await js(window, 'document.querySelector("#dh-zoom-level").textContent'), '125%');
  await js(window, `(() => { const c=document.querySelector('#dh-canvas'); const r=c.getBoundingClientRect(); c.dispatchEvent(new WheelEvent('wheel', {deltaY: 200, clientX: r.left + 10, clientY: r.top + 10, bubbles: true, cancelable: true})); })()`);
  assert.ok(Number.parseInt(await js(window, 'document.querySelector("#dh-zoom-level").textContent')) < 125);
  await js(window, 'document.querySelector("#dh-view-reset").click()');
  assert.equal(await js(window, 'document.querySelector("#dh-zoom-level").textContent'), '100%');
  // 移動: ボタンと矢印キーで平行移動し、リセットで戻る
  const pan = `(() => { const c = document.querySelector('#dh-canvas'); return c.dataset.panX + ',' + c.dataset.panY; })()`;
  assert.equal(await js(window, pan), '0,0');
  await js(window, 'document.querySelector("[data-pan=right]").click()');
  assert.equal(await js(window, pan), '40,0');
  await js(window, `document.querySelector('#dh-canvas').dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowUp', bubbles: true}))`);
  assert.equal(await js(window, pan), '40,-40');
  await js(window, 'document.querySelector("#dh-view-reset").click()');
  assert.equal(await js(window, pan), '0,0');
  await js(window, `(() => { const box=document.querySelector('#dh-json'); const c=JSON.parse(box.value); c.axes[0].dh.aMm=10; box.value=JSON.stringify(c); document.querySelector('#dh-apply').click(); })()`);
  await waitFor(window, 'document.querySelector("#dh-json").value.includes("\\\"aMm\\\": 10")');
  await window.webContents.reload();
  await waitFor(window, 'document.querySelectorAll("#dh-rows tr").length === 6');
  assert.equal(await js(window, 'JSON.parse(document.querySelector("#dh-json").value).axes[0].dh.aMm'), 10);
  assert.equal(await js(window, 'document.querySelector("#dh-mode").textContent.includes("Preview")'), true);
  console.log('DH Lab UI smoke: q/motor/control, thetaFixed, matrices, canvas, units, labels, view, Mock, ESTOP, reload OK');
}
main().then(() => { try { rmSync(folder, {recursive:true, force:true}); } catch {} app.exit(0); }).catch(error => { console.error(error); try { rmSync(folder, {recursive:true, force:true}); } catch {} app.exit(1); });
