// UI スモーク試験：模擬制御アプリに接続して各タブを操作する。SCREENSHOT_DIR を指定すると各タブの画像を保存する。
const { app, BrowserWindow } = require("electron");
const { mkdtempSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { startMock } = require("./mock-control-app-server.js");

const pipePath = `\\\\.\\pipe\\robotarm-ui-test-${process.pid}`;
process.env.ROBOTARM_PIPE = pipePath;
app.setPath("userData", mkdtempSync(path.join(tmpdir(), "ram-ui-")));
const show = Boolean(process.env.SCREENSHOT_DIR);
app.on("browser-window-created", (_e, window) => { if (!show) window.hide(); });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

let mock;
async function js(window, source) { return window.webContents.executeJavaScript(source); }
async function waitFor(window, source, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if (await js(window, source)) return; } catch {}
    await pause(100);
  }
  throw new Error(`Timed out: ${source}`);
}
async function shot(window, name) {
  if (!process.env.SCREENSHOT_DIR) return;
  await pause(400);
  const image = await window.webContents.capturePage();
  writeFileSync(path.join(process.env.SCREENSHOT_DIR, `${name}.png`), image.toPNG());
}
const click = (window, selector) => js(window, `document.querySelector(${JSON.stringify(selector)}).click()`);

async function main() {
  mock = await startMock({ pipePath, nodeIds: [0, 1, 2, 3, 4, 5] });
  require("../dist/main/main.js");
  await app.whenReady();
  let window;
  for (let i = 0; i < 100 && !window; i++) { window = BrowserWindow.getAllWindows()[0]; await pause(100); }
  assert.ok(window, "window opened");
  window.setSize(1360, 900);
  window.webContents.on("dialog", () => {});
  await waitFor(window, `document.querySelector("#conn-pipe").classList.contains("ok")`);
  await waitFor(window, `document.querySelector("#conn-nodes b").textContent.includes("6台")`);
  // window.confirm を自動承認
  await js(window, "window.confirm = () => true; true");

  // 設定タブで軸を割り当て
  await click(window, "[data-app-tab=settings]");
  await waitFor(window, `document.querySelectorAll("#mapping-rows tr").length === 8`);
  await js(window, `(() => {
    const names = ["Base", "Shoulder", "Elbow", "Wrist1", "Wrist2", "Wrist3"];
    document.querySelectorAll("#mapping-rows tr").forEach((row, i) => {
      if (i >= 6) return;
      row.querySelector("[data-map-label]").value = names[i];
      row.querySelector("[data-map-node]").value = String(i);
    });
  })()`);
  await click(window, "#mapping-save");
  await waitFor(window, `document.querySelector("#mapping-message").textContent === "保存しました"`);
  // 重複割当は拒否
  await js(window, `document.querySelectorAll("#mapping-rows [data-map-node]")[6].value = "0"`);
  await click(window, "#mapping-save");
  await waitFor(window, `document.querySelector("#mapping-message").classList.contains("error")`);
  await js(window, `document.querySelectorAll("#mapping-rows [data-map-node]")[6].value = ""`);
  await waitFor(window, `document.querySelector("#settings-rows [data-setting=GEAR_RATIO] td:nth-child(2)").textContent.trim() === "20 :1"`);
  await shot(window, "4-settings");

  // モニタ：6枚のカード
  await click(window, "[data-app-tab=monitor]");
  await waitFor(window, `document.querySelectorAll("#axis-cards .axis-card").length === 6`);
  await waitFor(window, `document.querySelector("#axis-cards [data-axis='1'] .big").textContent.endsWith("°")`);
  assert.match(await js(window, `document.querySelector("#axis-cards [data-axis='3'] .card-warn").textContent`), /通信タイムアウト無効/);
  assert.match(await js(window, `document.querySelector("#axis-cards [data-axis='6'] .big").textContent`), /0°未設定/);

  // 軸詳細：励磁 → +回転 → MOVE_DONE イベント
  await click(window, "#axis-cards [data-axis='1']");
  await waitFor(window, `!document.querySelector("#tab-detail").hidden`);
  await click(window, "#detail-control [data-cmd=ENABLE]");
  await waitFor(window, `document.querySelector("#detail-state").textContent === "ENABLED"`);
  await click(window, "#detail-control [data-move-deg='1']");
  await waitFor(window, `document.querySelector("#control-message").textContent.includes("OK")`);
  await js(window, `document.querySelector("#target-deg").value = "150"`);
  await click(window, "#moveto-deg");
  await waitFor(window, `document.querySelector("#control-message").textContent.includes("SOFT_LIMIT")`);
  assert.match(await js(window, `document.querySelector("#control-message").textContent`), /可動範囲 -90.0°〜90.0°/);
  await js(window, `document.querySelector("#detail-raw").parentElement.open = true`);
  await pause(1500);
  await shot(window, "2-detail");

  // 関節検証
  await click(window, "[data-app-tab=verify]");
  await waitFor(window, `document.querySelectorAll("#verify-rows tr[data-verify-axis]").length === 6`);
  await click(window, "#verify-rows [data-verify-axis='1'] [data-vrot='-1']");
  await waitFor(window, `document.querySelector("#verify-message").textContent.includes("OK")`);
  await shot(window, "3-verify");

  // FAULT はカードを強調しイベントに残る
  mock.fault(1, 0x02);
  await click(window, "[data-app-tab=monitor]");
  await waitFor(window, `document.querySelector("#axis-cards [data-axis='2']").classList.contains("faulted")`);
  await waitFor(window, `document.querySelector("#event-list").textContent.includes("過電流")`);
  await shot(window, "1-monitor");

  // ESTOP
  await click(window, "#estop");
  await waitFor(window, `document.querySelector("#estop-result").textContent.includes("停止確認")`);

  // 比較
  await click(window, "[data-app-tab=compare]");
  await pause(800);
  await shot(window, "5-compare");

  // 制御アプリ切断 → 未接続表示・ESTOP無効
  await mock.close();
  await waitFor(window, `document.querySelector("#conn-pipe").classList.contains("ng")`);
  await waitFor(window, `document.querySelector("#estop").disabled`);
  assert.equal(await js(window, `document.querySelector("#conn-adapter b").textContent`), "不明");
  await click(window, "[data-app-tab=monitor]");
  await waitFor(window, `document.querySelector("#axis-cards [data-axis='1']").classList.contains("stale")`);
  await shot(window, "6-disconnected");

  // DH Lab タブは従来どおり
  await click(window, "[data-app-tab=dh-lab]");
  assert.equal(await js(window, `document.querySelector("#tab-dh-lab").hidden`), false);
  assert.equal(await js(window, `document.querySelectorAll("#dh-rows tr").length`), 6);

  console.log("CAN monitor UI smoke: mapping, cards, detail control, soft limit, verify, fault, ESTOP, disconnect, DH Lab OK");
}

main().then(() => app.exit(0)).catch(async error => {
  console.error(error);
  await mock?.close().catch(() => {});
  app.exit(1);
});
