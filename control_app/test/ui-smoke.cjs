// 制御アプリの画面スモーク試験（擬似アダプタ）。SCREENSHOT_DIR を指定すると画像を保存する。
const { app, BrowserWindow } = require("electron");
const { mkdtempSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");

process.env.CONTROL_APP_SIM = "1";
process.env.ROBOTARM_PIPE = `\\\\.\\pipe\\robotarm-ca-ui-${process.pid}`;
app.setPath("userData", mkdtempSync(path.join(tmpdir(), "ca-ui-")));
app.on("browser-window-created", (_e, w) => { if (!process.env.SCREENSHOT_DIR) w.hide(); });
const pause = ms => new Promise(r => setTimeout(r, ms));
const js = (w, s) => w.webContents.executeJavaScript(s);
async function waitFor(w, s, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await js(w, s)) return; } catch {} await pause(100); }
  throw new Error(`Timed out: ${s} / joint-msg=${await js(w, "document.querySelector(\"#joint-msg\").textContent")} / ops-msg=${await js(w, "document.querySelector(\"#ops-msg\").textContent")}`);
}
const click = (w, sel) => js(w, `document.querySelector(${JSON.stringify(sel)}).click(); true`);

async function main() {
  require("../dist/main/main.js");
  await app.whenReady();
  let w;
  for (let i = 0; i < 100 && !w; i++) { w = BrowserWindow.getAllWindows()[0]; await pause(100); }
  await js(w, "window.confirm = () => true; true");
  await waitFor(w, `document.querySelector("#st-adapter b").textContent.includes("擬似")`);
  await waitFor(w, `document.querySelectorAll("#node-rows tr:not(.off)").length === 3`);
  assert.match(await js(w, `document.querySelector("#warn-band").textContent`), /ソフトリミット無効/);
  await click(w, "#node-rows [data-node='1']");
  await waitFor(w, `document.querySelector("#detail-state").textContent === "DISABLED"`);
  await click(w, "#ops [data-cmd=ENABLE]");
  await waitFor(w, `document.querySelector("#detail-state").textContent === "ENABLED"`);
  await waitFor(w, `!document.querySelector("#joint-zero").disabled`); // 動作中は無効
  await click(w, "#joint-zero");
  await waitFor(w, `document.querySelector("#joint-msg").textContent.includes("OK")`);
  await waitFor(w, `document.querySelector("#j-zeroDeg").value !== ""`);
  await js(w, `document.querySelector("#j-limitMinDeg").value = "-45"; document.querySelector("#j-limitMaxDeg").value = "45"; document.querySelector("#j-limitsEnabled").checked = true; document.querySelector("#joint-msg").textContent = ""; true`);
  await click(w, "#joint-save");
  await waitFor(w, `document.querySelector("#joint-msg").textContent.includes("OK")`);
  await click(w, "#ops [data-rel='1']");
  await waitFor(w, `document.querySelector("#ops-msg").textContent.includes("OK")`);
  await js(w, `document.querySelector("#abs-deg").value = "90"; true`);
  await click(w, "#moveto-deg");
  await waitFor(w, `document.querySelector("#ops-msg").textContent.includes("SOFT_LIMIT")`);
  // 範囲外の設定値は送らない
  await js(w, `document.querySelector("#set-rows [data-set=RUN_CURRENT] [data-in]").value = "100"; true`);
  await click(w, "#set-rows [data-set=RUN_CURRENT] [data-write]");
  await waitFor(w, `document.querySelector("#set-msg").classList.contains("error")`);
  // Esc で ESTOP
  await js(w, `window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); true`);
  await waitFor(w, `document.querySelector("#ops-msg").textContent.includes("ESTOP")`);
  assert.match(await js(w, `document.querySelector("#log").textContent`), /ESTOP/);
  if (process.env.SCREENSHOT_DIR) {
    await pause(500);
    writeFileSync(path.join(process.env.SCREENSHOT_DIR, "control-app.png"), (await w.webContents.capturePage()).toPNG());
  }
  console.log("Control app UI smoke: nodes, enable, move, joint zero/limits, soft limit, setting range, Esc ESTOP OK");
}

main().then(() => app.exit(0)).catch(e => { console.error(e); app.exit(1); });
