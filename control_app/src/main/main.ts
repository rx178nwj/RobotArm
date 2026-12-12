import { app, BrowserWindow, dialog, ipcMain } from "electron";
import { promises as fs, readFileSync } from "node:fs";
import path from "node:path";
import type { AppSettings, AppSnapshot, LogEntry } from "../shared/types";
import { GsUsbTransport } from "./can/gs-usb-transport";
import { SimCanTransport } from "./can/sim-transport";
import { ControlIpcServer } from "./ipc-server";
import { JointStore } from "./joint-store";
import { DEFAULT_SETTINGS, NodeBus } from "./node-bus";

const simulated = process.env.CONTROL_APP_SIM === "1";

// F-CA-LIFE-01：二重起動を防ぐ（アダプタと Named Pipe を専有するため）
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let window: BrowserWindow | null = null;
  let quitting = false;
  const logs: LogEntry[] = [];
  const userData = app.getPath("userData");
  const settingsPath = path.join(userData, "settings.json");
  const logDir = path.join(userData, "logs");

  const joints = new JointStore(path.join(userData, "joints.json"));
  const bus = new NodeBus({
    transportFactory: () => simulated ? new SimCanTransport([0, 1, 2]) : new GsUsbTransport(),
    joints,
    settings: loadSettings(),
    simulated
  });
  const ipcServer = new ControlIpcServer(bus, process.env.ROBOTARM_PIPE || undefined);

  let publishQueued = false;
  const publish = (): void => {
    if (publishQueued) return;
    publishQueued = true;
    setTimeout(() => {
      publishQueued = false;
      if (window && !window.isDestroyed()) window.webContents.send("app:snapshot", snapshot());
    }, 50);
  };

  function snapshot(): AppSnapshot {
    return {
      adapter: bus.getAdapterStatus(),
      ipcClientConnected: ipcServer.clientConnected,
      nodes: bus.getNodeViews(),
      settings: bus.getSettings()
    };
  }

  let logWrite: Promise<void> = Promise.resolve();
  function log(entry: LogEntry): void {
    logs.push(entry);
    if (logs.length > 500) logs.splice(0, logs.length - 500);
    if (window && !window.isDestroyed()) window.webContents.send("app:log", entry);
    // F-CA-LOG：1 日 1 ファイル（CAN フレームトレースはファイルに残さない）
    if (entry.source === "can" && (entry.text.startsWith("TX ") || entry.text.startsWith("RX "))) return;
    const day = new Date(entry.timestamp);
    const file = path.join(logDir, `control_${day.getFullYear()}${pad(day.getMonth() + 1)}${pad(day.getDate())}.log`);
    const line = `${day.toISOString()}\t${entry.level}\t${entry.source}\t${entry.nodeId ?? "-"}\t${entry.text}\n`;
    logWrite = logWrite.then(() => fs.appendFile(file, line, "utf8")).catch(() => undefined);
  }

  function loadSettings(): Partial<AppSettings> {
    try {
      return JSON.parse(readFileSync(settingsPath, "utf8")) as Partial<AppSettings>;
    } catch {
      return {};
    }
  }

  async function saveSettings(settings: AppSettings): Promise<void> {
    await fs.mkdir(userData, { recursive: true });
    await fs.writeFile(`${settingsPath}.tmp`, JSON.stringify(settings, null, 2), "utf8");
    await fs.rename(`${settingsPath}.tmp`, settingsPath);
  }

  async function pruneLogs(): Promise<void> {
    try {
      await fs.mkdir(logDir, { recursive: true });
      const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
      for (const name of await fs.readdir(logDir)) {
        const file = path.join(logDir, name);
        if ((await fs.stat(file)).mtimeMs < cutoff) await fs.unlink(file);
      }
    } catch { /* ログ整理の失敗は無視 */ }
  }

  bus.on("changed", publish);
  bus.on("log", log);
  ipcServer.on("clientConnectionChanged", publish);
  ipcServer.on("log", (text: string) => log({ timestamp: Date.now(), level: "info", source: "ipc", text }));

  process.on("uncaughtException", error => {
    log({ timestamp: Date.now(), level: "error", source: "system", text: `未処理の例外: ${error.stack ?? error.message}` });
  });

  app.on("second-instance", () => {
    if (window) { if (window.isMinimized()) window.restore(); window.focus(); }
  });

  app.whenReady().then(async () => {
    await pruneLogs();
    ipcMain.handle("app:snapshot", snapshot);
    ipcMain.handle("app:logs", () => [...logs]);
    ipcMain.handle("node:command", (_e, nodeId: number, command: string, args?: unknown[]) => bus.execute(nodeId, command, args ?? [], "ui"));
    ipcMain.handle("bus:estop", () => bus.estop("ui"));
    ipcMain.handle("bus:broadcast", (_e, kind: "STOP" | "DISABLE") => bus.broadcast(kind === "DISABLE" ? "DISABLE" : "STOP", "ui"));
    ipcMain.handle("bus:rediscover", () => bus.rediscover());
    ipcMain.handle("bus:trace", (_e, enabled: boolean) => { bus.traceFrames = Boolean(enabled); });
    ipcMain.handle("settings:set", async (_e, next: Partial<AppSettings>) => {
      const saved = bus.updateSettings(next);
      await saveSettings(saved).catch(error => log({ timestamp: Date.now(), level: "error", source: "system", text: `設定を保存できません: ${error.message}` }));
      return saved;
    });

    window = new BrowserWindow({
      width: 1280,
      height: 800,
      minWidth: 960,
      minHeight: 600,
      title: simulated ? "Robot Arm Control（擬似アダプタ）" : "Robot Arm Control",
      backgroundColor: "#0b111b",
      webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false }
    });
    // F-CA-LIFE-02：励磁中・動作中のノードがあれば終了前に確認する
    window.on("close", event => {
      if (quitting || !bus.anyEnabledOrMoving()) return;
      const choice = dialog.showMessageBoxSync(window!, {
        type: "warning",
        buttons: ["終了する（全ノードを減速停止）", "キャンセル"],
        defaultId: 1,
        cancelId: 1,
        message: "励磁中または動作中のノードがあります",
        detail: "終了すると全ノードへ STOP を送ります。脱力はしません（関節の落下を避けるため）。"
      });
      if (choice !== 0) event.preventDefault();
    });
    window.on("closed", () => { window = null; });
    await window.loadFile(path.join(__dirname, "../renderer/index.html"));

    if (joints.loadError) log({ timestamp: Date.now(), level: "error", source: "system", text: joints.loadError });
    try {
      await ipcServer.start();
      log({ timestamp: Date.now(), level: "info", source: "ipc", text: "Named Pipe を待ち受け中" });
    } catch (error) {
      log({ timestamp: Date.now(), level: "error", source: "ipc", text: `Named Pipe を開始できません（別の制御アプリまたは模擬サーバが起動中？）: ${error instanceof Error ? error.message : String(error)}` });
    }
    if (simulated) log({ timestamp: Date.now(), level: "warn", source: "system", text: "擬似アダプタで起動しました（CONTROL_APP_SIM=1、実機には送信しません）" });
    bus.start();
    publish();
  });

  app.on("before-quit", event => {
    if (quitting) return;
    quitting = true;
    event.preventDefault();
    void (async () => {
      await bus.shutdown().catch(() => undefined);
      await ipcServer.close().catch(() => undefined);
      await joints.flush();
      await logWrite;
      app.exit(0);
    })();
  });

  app.on("window-all-closed", () => app.quit());
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

void DEFAULT_SETTINGS;
