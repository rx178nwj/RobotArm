import { contextBridge, ipcRenderer } from "electron";
import type { AppSettings, AppSnapshot, CommandResult, EstopResult, LogEntry } from "../shared/types";

contextBridge.exposeInMainWorld("controlAppApi", {
  getSnapshot: (): Promise<AppSnapshot> => ipcRenderer.invoke("app:snapshot"),
  getLogs: (): Promise<LogEntry[]> => ipcRenderer.invoke("app:logs"),
  command: (nodeId: number, command: string, args?: unknown[]): Promise<CommandResult> =>
    ipcRenderer.invoke("node:command", nodeId, command, args),
  estop: (): Promise<EstopResult> => ipcRenderer.invoke("bus:estop"),
  broadcast: (kind: "STOP" | "DISABLE"): Promise<void> => ipcRenderer.invoke("bus:broadcast", kind),
  rediscover: (): Promise<void> => ipcRenderer.invoke("bus:rediscover"),
  setTrace: (enabled: boolean): Promise<void> => ipcRenderer.invoke("bus:trace", enabled),
  saveSettings: (settings: Partial<AppSettings>): Promise<AppSettings> => ipcRenderer.invoke("settings:set", settings),
  onSnapshot: (callback: (snapshot: AppSnapshot) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, snapshot: AppSnapshot) => callback(snapshot);
    ipcRenderer.on("app:snapshot", listener);
    return () => ipcRenderer.removeListener("app:snapshot", listener);
  },
  onLog: (callback: (entry: LogEntry) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, entry: LogEntry) => callback(entry);
    ipcRenderer.on("app:log", listener);
    return () => ipcRenderer.removeListener("app:log", listener);
  }
});
