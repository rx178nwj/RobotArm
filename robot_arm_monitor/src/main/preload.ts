import { contextBridge, ipcRenderer } from "electron";
import type {
  CommandRequest,
  CommandResult,
  EstopResult,
  IpcLogEntry,
  MonitorEvent,
  MonitorSettings,
  MonitorSnapshot,
  NodeConnection,
  TelemetryLogState
} from "../shared/types";

function subscribe<T>(channel: string, callback: (value: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, value: T) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld("robotArmApi", {
  dhLabState: () => ipcRenderer.invoke("dh-lab:state"),
  dhLabEdit: (index: number, source: string, value: number) => ipcRenderer.invoke("dh-lab:edit", index, source, value),
  dhLabReplace: (config: unknown, save?: boolean) => ipcRenderer.invoke("dh-lab:replace", config, save === true),
  dhLabSave: () => ipcRenderer.invoke("dh-lab:save"),
  dhLabImport: () => ipcRenderer.invoke("dh-lab:import"),
  dhLabExport: () => ipcRenderer.invoke("dh-lab:export"),
  dhLabConnect: () => ipcRenderer.invoke("dh-lab:connect"),
  dhLabDisconnect: () => ipcRenderer.invoke("dh-lab:disconnect"),
  dhLabArm: () => ipcRenderer.invoke("dh-lab:arm"),
  dhLabDisarm: () => ipcRenderer.invoke("dh-lab:disarm"),
  dhLabSend: () => ipcRenderer.invoke("dh-lab:send"),
  dhLabEstop: () => ipcRenderer.invoke("dh-lab:estop"),
  dhLabClearStop: () => ipcRenderer.invoke("dh-lab:clear-stop"),
  /** 出力先の切替（"mock" / "hardware"） */
  dhLabOutput: (target: string) => ipcRenderer.invoke("dh-lab:output", target),
  /** 関節角 q を一括で Lab の目標にする（Armed を解除しない。3D シミュレーションからの連続反映） */
  dhLabStream: (q: number[]) => ipcRenderer.invoke("dh-lab:stream", q),
  dhLabActual: () => ipcRenderer.invoke("dh-lab:actual"),
  dhLabAdoptActual: () => ipcRenderer.invoke("dh-lab:adopt-actual"),
  /** 他ウィンドウでの DH Lab 変更通知（メイン画面 ↔ 3D シミュレーション画面の連動） */
  onDhLabChanged: (callback: (state: unknown) => void) => subscribe("dh-lab:changed", callback),
  openSimWindow: (): Promise<void> => ipcRenderer.invoke("sim:open"),
  /** window.confirm() の代替（閉じた後もキーボード入力できるようフォーカスを戻す） */
  confirm: (message: string): boolean => ipcRenderer.sendSync("dialog:confirm", message) === true,

  getSnapshot: (): Promise<MonitorSnapshot> => ipcRenderer.invoke("monitor:snapshot"),
  getNodes: (): Promise<Array<NodeConnection & { settings?: Record<string, number> }>> => ipcRenderer.invoke("monitor:nodes"),
  getSettings: (): Promise<MonitorSettings> => ipcRenderer.invoke("settings:get"),
  saveSettings: (value: MonitorSettings): Promise<MonitorSettings> => ipcRenderer.invoke("settings:set", value),
  sendCommand: (request: CommandRequest): Promise<CommandResult> => ipcRenderer.invoke("control:command", request),
  refreshNode: (axisId: number): Promise<void> => ipcRenderer.invoke("control:refresh-node", axisId),
  sendEstop: (): Promise<EstopResult> => ipcRenderer.invoke("control:estop"),
  setTelemetryFrameLog: (enabled: boolean): Promise<void> => ipcRenderer.invoke("log:telemetry-frames", enabled),
  getCsvState: (): Promise<TelemetryLogState> => ipcRenderer.invoke("log:csv-state"),
  startCsv: (): Promise<TelemetryLogState> => ipcRenderer.invoke("log:csv-start"),
  stopCsv: (): Promise<TelemetryLogState> => ipcRenderer.invoke("log:csv-stop"),
  getEventLogFile: (): Promise<string> => ipcRenderer.invoke("log:event-file"),

  onSnapshot: (callback: (snapshot: MonitorSnapshot) => void) => subscribe("monitor:update", callback),
  onEvent: (callback: (event: MonitorEvent) => void) => subscribe("monitor:event", callback),
  onLog: (callback: (entry: IpcLogEntry) => void) => subscribe("monitor:log", callback)
});
