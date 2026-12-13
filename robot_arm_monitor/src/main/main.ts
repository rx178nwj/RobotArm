import { app, BrowserWindow, dialog, ipcMain } from "electron";
import path from "node:path";
import type { CommandRequest, MonitorSettings } from "../shared/types";
import type { ActualAxisInput, EditSource } from "../shared/dh-lab";
import { NamedPipeControlAppClient } from "./adapters/control-app-client";
import { EventLogger, TelemetryCsvLogger } from "./csv-logger";
import { DhLabService } from "./dh-lab-service";
import type { HardwareAxisStatus, HardwareLink, LabState, OutputTarget } from "./dh-lab-service";

/**
 * 実機出力ではセンサの関節角度を正とする。ギアのバックラッシュ・歪みでステップ位置の関節角度とは必ずずれるので、
 * MOVETO_DEG（ステップ位置基準）には「目標 + (ステップ位置の関節角度 − センサの関節角度)」を送り、センサが目標に来るようにする。
 */
/** センサの目標をソフトリミットの内側に収めるときの余裕 [deg]（制御アプリと補正に使うテレメトリの時刻差・ステップ丸めで越えないように） */
const SOFT_LIMIT_INSET_DEG = 0.5;
const sensorCompensatedTarget = (qDeg: number, stepJointDeg: number | null, sensorJointDeg: number | null): number =>
  stepJointDeg === null || sensorJointDeg === null ? qDeg : qDeg + (stepJointDeg - sensorJointDeg);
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

/** 角度を (−180, 180] に直す（回転としては同じ姿勢） */
const wrap180 = (deg: number): number => {
  const v = ((deg + 180) % 360 + 360) % 360 - 180;
  return v === -180 ? 180 : v;
};
/**
 * 関節角度が ±180° を超えたときの説明。出力軸角度は原点（SENSOR_OFFSET）からの符号付き −180〜+180°
 * （ノード FW requirements 0.15）なので、関節0° Z が原点の反対側（±180°）の近くにあり、関節がそこをまたいでいる
 */
const wrapNote = (raw: number): string => `センサ±180°またぎ（${raw.toFixed(1)}° → ${wrap180(raw).toFixed(1)}° として表示）`;

/**
 * DH Lab の軸 i ↔ モニタの軸マッピング i 番目。3D 姿勢・座標系・シミュレーションの実機関節角は、
 * 制御アプリで 0 位置設定済みの関節角度（センサ）joint.sensorJointDeg をそのまま q として使う。
 */
function actualInputs(): ActualAxisInput[] {
  return monitor.getSnapshot().axes.map(axis => {
    const t = axis.telemetry;
    const label = `${axis.label}${axis.nodeId === undefined ? "" : ` (Node ${axis.nodeId})`}`;
    if (axis.link === "unassigned") return { label, qDeg: null, note: "未割当" };
    if (!t || axis.link !== "connected") return { label, qDeg: null, note: "未接続" };
    const raw = t.joint?.sensorJointDeg ?? null;
    // 姿勢の表示・取り込みでは回転として同じ (−180, 180] に直す（実機出力の判定は hardwareLink.status で別に行う）
    const q = raw === null ? null : wrap180(raw);
    const note = raw !== null ? [axis.stale ? "受信途絶" : "", Math.abs(raw) > 180 ? wrapNote(raw) : ""].filter(Boolean).join(" · ")
      : !t.joint?.zeroSet ? "0位置未設定" : "センサ無効";
    return { label, qDeg: q, note };
  });
}

/**
 * DH Lab の実機出力経路。DH 軸 i ↔ 軸マッピング i 番目のノード。q は MOVETO_DEG（関節 0° 基準）にそのまま渡す。
 * 送信可能: 制御アプリ接続・ノード接続中で受信途絶なし・ENABLED・FAULT でない・関節 0° 設定済み・位置確定・センサ有効・可動範囲外でない。
 */
const hardwareLink: HardwareLink = {
  connected: () => monitor.getSnapshot().connection.pipe,
  status: (count: number): HardwareAxisStatus[] => {
    const axes = monitor.getSnapshot().axes;
    return Array.from({ length: count }, (_, i): HardwareAxisStatus => {
      const axis = axes[i];
      if (!axis) return { label: "未割当", ready: false, reason: "軸マッピングにありません", qDeg: null };
      const label = `${axis.label}${axis.nodeId === undefined ? "" : ` (Node ${axis.nodeId})`}`;
      const t = axis.telemetry;
      const q = t?.joint?.sensorJointDeg ?? null;
      const fail = (reason: string): HardwareAxisStatus => ({ label, ready: false, reason, qDeg: q });
      if (axis.link === "unassigned") return fail("ノード未割当");
      if (axis.link !== "connected" || !t) return fail("ノード未接続");
      if (axis.stale) return fail("テレメトリ受信途絶");
      if (t.state === 3) return fail("FAULT");
      if (t.state !== 2) return fail("脱力中（ENABLE してください）");
      if (!t.joint?.zeroSet) return fail("関節0°未設定");
      if (!t.joint.positionConfirmed) return fail("位置未確定（センサから位置を合わせてください）");
      if (q === null) return fail("センサ無効");
      // MOVETO_DEG はステップ位置（原点から ±半回転）基準の絶対角度。関節角度が ±180° を超えるのは関節0°(Z) が
      // 原点の反対側（センサ ±180°）の近くにあり可動範囲がそこをまたいでいるため。この状態で送ると逆回りに約 1 回転しうる
      if (Math.abs(q) > 180 || (t.joint.jointDeg !== null && Math.abs(t.joint.jointDeg) > 180)) {
        return fail(`関節角度 ${q.toFixed(1)}°（${wrap180(q).toFixed(1)}° 相当）が出力軸センサの ±180°（原点の反対側）をまたいでいます。制御アプリで SENSOR_OFFSET を調整して原点を可動範囲の中央付近へ移し、SYNC_POSITION・関節0°設定をやり直してください（関節0° Z=${t.joint.zeroDeg ?? "—"}°）`);
      }
      // ステップ位置とセンサのずれ（バックラッシュ・歪み）は送信不可にしない。moveTo でセンサ基準に補正して送る
      if (t.joint.limitsEnabled && t.joint.limitMinDeg !== null && t.joint.limitMaxDeg !== null && (q < t.joint.limitMinDeg || q > t.joint.limitMaxDeg)) return fail("可動範囲外");
      return { label, ready: true, qDeg: q };
    });
  },
  moveTo: async (index, qDeg) => {
    const axis = monitor.getSnapshot().axes[index];
    if (!axis) return { ok: false, error: "NOT_CONNECTED", message: "軸マッピングにありません" };
    const joint = axis.telemetry?.joint;
    // 制御アプリのソフトリミット判定もセンサ基準（CONTROL_APP_REQUIREMENTS §4.7.4）。センサの目標 q をリミット内
    // （ステップ丸め・センサ分解能の分だけ内側）に収めてから、ステップ位置とのずれを補正して送る
    let sensorTarget = qDeg;
    if (joint?.limitsEnabled && joint.limitMinDeg !== null && joint.limitMaxDeg !== null && joint.limitMinDeg < joint.limitMaxDeg) {
      const inset = Math.min(SOFT_LIMIT_INSET_DEG, (joint.limitMaxDeg - joint.limitMinDeg) / 2);
      sensorTarget = Math.max(joint.limitMinDeg + inset, Math.min(joint.limitMaxDeg - inset, qDeg));
    }
    let target = sensorCompensatedTarget(sensorTarget, joint?.jointDeg ?? null, joint?.sensorJointDeg ?? null);
    target = Math.round(target * 1000) / 1000;
    const result = await monitor.executeCommand({ axisId: axis.axisId, command: "MOVETO_DEG", args: [target] }, { quiet: true });
    if (!result.ok && result.error === "SOFT_LIMIT") {
      const f = (v: number | undefined): string => typeof v === "number" ? `${v.toFixed(1)}°` : "—";
      return { ...result, message: `目標 ${qDeg.toFixed(1)}°（送信 ${target.toFixed(1)}°）が範囲 ${f(result.limitMinDeg)}〜${f(result.limitMaxDeg)} の外（判定値 ${f(result.targetDeg)}）` };
    }
    return result;
  },
  stop: async indices => {
    const axes = monitor.getSnapshot().axes;
    await Promise.all(indices.map(i => axes[i] ? monitor.executeCommand({ axisId: axes[i].axisId, command: "STOP" }).catch(() => undefined) : undefined));
  },
  estop: async () => {
    try {
      const result = await monitor.estop();
      eventLogger.logEstop(result);
    } catch (error) {
      eventLogger.logEstop(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }
};

/** DH Lab の状態を全ウィンドウへ配信（except を除く） */
function broadcastLab(state: LabState, except?: Electron.WebContents): void {
  for (const target of BrowserWindow.getAllWindows()) {
    if (!target.isDestroyed() && target.webContents !== except) target.webContents.send("dh-lab:changed", state);
  }
}

function registerIpc(): void {
  /**
   * DH Lab の状態を変える操作。結果の LabState を呼び出し元以外のウィンドウにも配信し、
   * メイン画面の DH Robot Lab と 3D シミュレーション画面を連動させる。
   */
  const handleLab = (channel: string, fn: (...args: any[]) => unknown): void => {
    ipcMain.handle(channel, async (event, ...args) => {
      const result = await fn(event, ...args);
      if (result) broadcastLab(result as LabState, event.sender);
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
  handleLab("dh-lab:output", (_event, target: OutputTarget) => dhLab.setOutput(target));
  handleLab("dh-lab:stream", (_event, q: unknown) => dhLab.stream(q));
  ipcMain.handle("dh-lab:actual", () => dhLab.actual(actualInputs()));
  handleLab("dh-lab:adopt-actual", () => dhLab.adoptActual(actualInputs()));
  ipcMain.handle("sim:open", () => { openSimWindow(); });
  /**
   * 確認ダイアログ（同期）。renderer の window.confirm() は Windows の Electron で
   * 閉じた後にキーボードフォーカスが戻らず、入力欄に数値を打てなくなるため、
   * メインプロセスのダイアログを使い、閉じた後にフォーカスを明示的に戻す。
   */
  ipcMain.on("dialog:confirm", (event, message: unknown) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options = {
      type: "question" as const,
      buttons: ["OK", "キャンセル"],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
      title: "確認",
      message: String(message)
    };
    const choice = owner ? dialog.showMessageBoxSync(owner, options) : dialog.showMessageBoxSync(options);
    if (owner && !owner.isDestroyed()) {
      owner.focus();
      owner.webContents.focus();
    }
    event.returnValue = choice === 0;
  });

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
  dhLab = new DhLabService(app.getPath("userData"), hardwareLink);
  await dhLab.init();
  dhLab.onChange = state => broadcastLab(state);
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
