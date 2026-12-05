import { app, BrowserWindow, ipcMain } from "electron";
import path from "node:path";
import type { CommandRequest, MonitorSettings } from "../shared/types";
import type { ActualAxisInput, EditSource } from "../shared/dh-lab";
import { NamedPipeControlAppClient } from "./adapters/control-app-client";
import { EventLogger, TelemetryCsvLogger } from "./csv-logger";
import { DhLabService } from "./dh-lab-service";
import { MonitorService } from "./monitor-service";
import { SettingsStore } from "./settings-store";

let window: BrowserWindow | null = null;
/** DH 3D シミュレーション（別ウィンドウ） */
let simWindow: BrowserWindow | null = null;
let dhLab: DhLabService;
let settingsStore: SettingsStore;
let monitor: MonitorService;
let eventLogger: EventLogger;
const telemetryLogger = new TelemetryCsvLogger();

const send = (channel: string, payload: unknown): void => {
  if (window && !window.isDestroyed()) window.webContents.send(channel, payload);
};

/**
 * DH Lab の軸 i ↔ モニタの軸マッピング i 番目。モーター角度はノードが返す出力軸角度
 * （"step": ステップ換算 posDeg / "sensor": センサ shaftDeg）。
 */
function actualInputs(source: unknown): ActualAxisInput[] {
  const useSensor = source === "sensor";
  return monitor.getSnapshot().axes.map(axis => {
    const t = axis.telemetry;
    const label = `${axis.label}${axis.nodeId === undefined ? "" : ` (Node ${axis.nodeId})`}`;
    if (axis.link === "unassigned") return { label, motorDeg: null, note: "未割当" };
    if (!t || axis.link !== "connected") return { label, motorDeg: null, note: "未接続" };
    const value = useSensor ? t.sensor.shaftDeg : t.posDeg;
    return { label, motorDeg: value, note: value === null ? (useSensor ? "センサ無効" : "位置未確定") : axis.stale ? "受信途絶" : "" };
  });
}

function registerIpc(): void {
  /**
   * DH Lab の状態を変える操作。結果の LabState を呼び出し元以外のウィンドウにも配信し、
   * メイン画面の DH Robot Lab と 3D シミュレーション画面を連動させる。
   */
  const handleLab = (channel: string, fn: (...args: any[]) => unknown): void => {
    ipcMain.handle(channel, async (event, ...args) => {
      const result = await fn(event, ...args);
      if (result) {
        for (const target of BrowserWindow.getAllWindows()) {
          if (!target.isDestroyed() && target.webContents !== event.sender) target.webContents.send("dh-lab:changed", result);
        }
      }
      return result;
    });
  };
  ipcMain.handle("dh-lab:state", () => dhLab.getState());
  handleLab("dh-lab:edit", (_event, index: number, source: EditSource, value: number) => dhLab.edit(index, source, value));
  handleLab("dh-lab:replace", (_event, config: unknown, save?: boolean) => dhLab.replace(config, save === true));
  handleLab("dh-lab:save", () => dhLab.save());
  handleLab("dh-lab:import", () => dhLab.importFile());
  ipcMain.handle("dh-lab:export", () => dhLab.exportFile());
  handleLab("dh-lab:connect", () => dhLab.connect());
  handleLab("dh-lab:disconnect", () => dhLab.disconnect());
  handleLab("dh-lab:arm", () => dhLab.arm());
  handleLab("dh-lab:disarm", () => dhLab.disarm());
  handleLab("dh-lab:send", () => dhLab.send());
  handleLab("dh-lab:estop", () => dhLab.emergencyStop());
  handleLab("dh-lab:clear-stop", () => dhLab.clearStop());
  ipcMain.handle("dh-lab:actual", (_event, source: unknown) => dhLab.actual(actualInputs(source)));
  handleLab("dh-lab:adopt-actual", (_event, source: unknown) => dhLab.adoptActual(actualInputs(source)));
  handleLab("dh-lab:zero-from-actual", (_event, source: unknown) => dhLab.zeroFromActual(actualInputs(source)));
  ipcMain.handle("sim:open", () => { openSimWindow(); });

  ipcMain.handle("monitor:snapshot", () => monitor.getSnapshot());
  ipcMain.handle("monitor:nodes", () => monitor.getNodeSummaries());
  ipcMain.handle("settings:get", () => settingsStore.get());
  ipcMain.handle("settings:set", (_event, value: MonitorSettings) => {
    const saved = settingsStore.set(value);
    monitor.publish();
    return saved;
  });
  ipcMain.handle("control:command", (_event, request: CommandRequest) => monitor.executeCommand(request));
  ipcMain.handle("control:refresh-node", (_event, axisId: number) => {
    const nodeId = settingsStore.get().axisMapping.find(m => m.axisId === axisId)?.nodeId;
    return nodeId === undefined ? undefined : monitor.refreshNode(nodeId);
  });
  ipcMain.handle("control:estop", async () => {
    try {
      const result = await monitor.estop();
      eventLogger.logEstop(result);
      return result;
    } catch (error) {
      eventLogger.logEstop(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  });
  ipcMain.handle("log:telemetry-frames", (_event, enabled: boolean) => monitor.setTelemetryLogging(Boolean(enabled)));
  ipcMain.handle("log:csv-state", () => telemetryLogger.getState());
  ipcMain.handle("log:csv-start", () => {
    if (!window) throw new Error("ウィンドウが準備できていません");
    return telemetryLogger.start(window, app.getPath("documents"));
  });
  ipcMain.handle("log:csv-stop", () => telemetryLogger.stop());
  ipcMain.handle("log:event-file", () => eventLogger.getFilePath());
}

function openSimWindow(): void {
  if (simWindow && !simWindow.isDestroyed()) {
    if (simWindow.isMinimized()) simWindow.restore();
    simWindow.focus();
    return;
  }
  simWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    title: "DH 3D シミュレーション - Robot Arm Monitor",
    backgroundColor: "#0b111b",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  simWindow.on("closed", () => { simWindow = null; });
  void simWindow.loadFile(path.join(__dirname, "../renderer/sim.html"));
}

app.whenReady().then(async () => {
  dhLab = new DhLabService(app.getPath("userData"));
  await dhLab.init();
  settingsStore = new SettingsStore();
  eventLogger = new EventLogger(path.join(app.getPath("userData"), "logs"));
  console.log(`[event-log] ${eventLogger.getFilePath()}`);

  const client = new NamedPipeControlAppClient({
    ...(process.env.ROBOTARM_PIPE ? { pipePath: process.env.ROBOTARM_PIPE } : {})
  });
  monitor = new MonitorService(client, settingsStore, {
    snapshot: snapshot => send("monitor:update", snapshot),
    event: event => {
      eventLogger.logEvent(event);
      send("monitor:event", event);
    },
    log: entry => send("monitor:log", entry),
    telemetry: (telemetry, axis) => telemetryLogger.append(telemetry, axis),
    command: (request, nodeId, result) => eventLogger.logCommand(request, nodeId, result)
  });
  monitor.start();
  registerIpc();

  window = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 640,
    title: "Robot Arm Monitor",
    backgroundColor: "#0b111b",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  window.on("closed", () => {
    window = null;
    // メイン画面を閉じたらシミュレーション画面も閉じる（アプリ終了）
    if (simWindow && !simWindow.isDestroyed()) simWindow.close();
  });
  void window.loadFile(path.join(__dirname, "../renderer/index.html"));
});

app.on("window-all-closed", () => {
  monitor?.stop();
  void telemetryLogger.stop();
  if (process.platform !== "darwin") app.quit();
});
