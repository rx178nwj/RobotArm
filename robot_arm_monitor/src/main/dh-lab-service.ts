import { dialog } from "electron";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { LabConfig, AxisResult, EditSource, Pose, ActualAxisInput, ActualPose } from "../shared/dh-lab";
import { actualPose, pose, resolveAxis, validateConfig } from "../shared/dh-lab";

export interface AxisCommand { axisId: string; qDeg: number; motorDeg: number; control: number }
export interface Telemetry { axes: Record<string, number>; timestamp: number }
export interface MotorDriver {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  isConnected(): boolean;
  sendAxisCommand(axisId: string, command: AxisCommand): Promise<void>;
  sendAll(commands: AxisCommand[]): Promise<void>;
  emergencyStop(): Promise<void>;
  readTelemetry?(): Promise<Telemetry>;
}
export class MockMotorDriver implements MotorDriver {
  private connected = false;
  private stopped = false;
  private angles: Record<string, number> = {};
  latencyMs = 0;
  failNext = false;
  readonly log: string[] = [];
  async connect(): Promise<void> { this.connected = true; this.stopped = false; this.log.unshift("Mock connected"); }
  async disconnect(): Promise<void> { this.connected = false; this.log.unshift("Mock disconnected"); }
  isConnected(): boolean { return this.connected; }
  private async wait(): Promise<void> {
    if (!this.connected || this.stopped) throw new Error("Mock is disconnected or stopped");
    if (this.latencyMs) await new Promise(resolve => setTimeout(resolve, this.latencyMs));
    if (!this.connected || this.stopped) throw new Error("Mock is disconnected or stopped");
    if (this.failNext) { this.failNext = false; throw new Error("Injected mock failure"); }
  }
  async sendAxisCommand(axisId: string, command: AxisCommand): Promise<void> {
    await this.wait(); this.angles[axisId] = command.qDeg;
    this.log.unshift(`${new Date().toISOString()} ${axisId} control=${command.control} motor=${command.motorDeg.toFixed(3)}°`);
  }
  async sendAll(commands: AxisCommand[]): Promise<void> {
    await this.wait();
    for (const command of commands) this.angles[command.axisId] = command.qDeg;
    this.log.unshift(`${new Date().toISOString()} ALL ${commands.map(c => `${c.axisId}:${c.control}`).join(" ")}`);
  }
  async emergencyStop(): Promise<void> { this.stopped = true; this.log.unshift(`${new Date().toISOString()} EMERGENCY STOP`); }
  resetStop(): void { this.stopped = false; }
  async readTelemetry(): Promise<Telemetry> { return { axes: { ...this.angles }, timestamp: Date.now() }; }
  snapshot(): Telemetry { return { axes: { ...this.angles }, timestamp: Date.now() }; }
}

/** Extension point: implement an actual protocol only after its transport and safety contract are known. */
export abstract class HardwareMotorDriver implements MotorDriver {
  abstract connect(): Promise<void>;
  abstract disconnect(): Promise<void>;
  abstract isConnected(): boolean;
  abstract sendAxisCommand(axisId: string, command: AxisCommand): Promise<void>;
  abstract sendAll(commands: AxisCommand[]): Promise<void>;
  abstract emergencyStop(): Promise<void>;
  readTelemetry?(): Promise<Telemetry>;
}

export interface LabState {
  config: LabConfig; axes: AxisResult[]; commanded: Pose; fixed: Pose;
  connected: boolean; mode: "Preview" | "Armed"; estopped: boolean;
  log: string[]; current: Telemetry | null;
  /** 保存ファイルと異なる未保存の変更があるか */
  dirty: boolean; savedFile: string;
}
export class DhLabService {
  private config!: LabConfig;
  private readonly driver = new MockMotorDriver();
  private mode: "Preview" | "Armed" = "Preview";
  private estopped = false;
  private pending: ReturnType<typeof setTimeout> | undefined;
  private lastSend = 0;
  private sending = false;
  private readonly userFile: string;
  private readonly defaultFile: string;
  private readonly events: string[] = [];
  private readonly warnings = new Map<number, string[]>();
  private dirty = false;

  constructor(userData: string) {
    this.defaultFile = path.resolve(__dirname, "../../config/robot-config.json");
    this.userFile = path.join(userData, "dh-robot-lab.json");
  }
  async init(): Promise<void> {
    try { this.config = validateConfig(JSON.parse(await readFile(this.userFile, "utf8"))); }
    catch { this.config = validateConfig(JSON.parse(await readFile(this.defaultFile, "utf8"))); }
    this.config.commandOutputEnabled = false;
    for (const axis of this.config.axes) axis.qDeg = resolveAxis(axis).qDeg;
  }
  getState(): LabState {
    const axes = this.config.axes.map((axis, index) => {
      const result = resolveAxis(axis);
      result.warnings.push(...(this.warnings.get(index) ?? []));
      return result;
    });
    return {
      config: structuredClone(this.config), axes,
      commanded: pose(this.config), fixed: pose(this.config, true),
      connected: this.driver.isConnected(), mode: this.mode, estopped: this.estopped,
      log: [...this.events, ...this.driver.log].slice(0, 60),
      current: this.driver.isConnected() ? this.driver.snapshot() : null,
      dirty: this.dirty, savedFile: this.userFile
    };
  }
  async edit(index: number, source: EditSource, value: number): Promise<LabState> {
    if (!Number.isInteger(index) || index < 0 || index >= this.config.axes.length || !["q", "motor", "control", "thetaFixed"].includes(source) || !Number.isFinite(value)) throw new Error("Invalid Lab edit");
    const next = structuredClone(this.config);
    const axis = next.axes[index];
    this.warnings.delete(index);
    if (source === "thetaFixed") axis.dh.thetaFixedDeg = value;
    else {
      const result = resolveAxis(axis, source, value);
      axis.qDeg = result.qDeg;
      this.warnings.set(index, result.warnings);
    }
    this.config = validateConfig(next);
    this.dirty = true;
    if (source !== "thetaFixed") this.scheduleSend();
    return this.getState();
  }
  /** 設定を差し替える。save=true のときは保存ファイルにも書き込む（JSON 適用・読込）。 */
  async replace(raw: unknown, save = false): Promise<LabState> {
    const next = validateConfig(raw);
    for (const axis of next.axes) axis.qDeg = resolveAxis(axis).qDeg;
    next.commandOutputEnabled = false;
    this.disarm();
    this.warnings.clear();
    this.config = structuredClone(next);
    this.dirty = true;
    if (save) await this.save();
    return this.getState();
  }
  async save(): Promise<LabState> {
    await this.persist();
    this.dirty = false;
    return this.getState();
  }
  async importFile(): Promise<LabState | null> {
    const choice = await dialog.showOpenDialog({ properties: ["openFile"], filters: [{ name: "JSON", extensions: ["json"] }] });
    if (choice.canceled || !choice.filePaths.length) return null;
    return this.replace(JSON.parse(await readFile(choice.filePaths[0], "utf8")), true);
  }
  async exportFile(): Promise<string | null> {
    const choice = await dialog.showSaveDialog({ defaultPath: "dh-robot-lab.json", filters: [{ name: "JSON", extensions: ["json"] }] });
    if (choice.canceled || !choice.filePath) return null;
    await writeFile(choice.filePath, JSON.stringify(this.config, null, 2) + "\n", "utf8");
    return choice.filePath;
  }
  private persist(): Promise<void> { return writeFile(this.userFile, JSON.stringify(this.config, null, 2) + "\n", "utf8"); }
  /** 実機モーター角度から求めた姿勢（設定は変更しない） */
  actual(inputs: ActualAxisInput[]): ActualPose { return actualPose(this.config, inputs); }
  /** 実機の姿勢を目標 q に取り込む（角度が取れた軸のみ。Lab の可動範囲でクランプ） */
  async adoptActual(inputs: ActualAxisInput[]): Promise<LabState> {
    const result = actualPose(this.config, inputs);
    if (!result.axes.some(a => a.qDeg !== null)) throw new Error("実機の角度が取得できる軸がありません");
    const next = structuredClone(this.config);
    next.axes.forEach((axis, i) => { const q = result.axes[i].qDeg; if (q !== null) axis.qDeg = q; });
    return this.replace(next);
  }
  /**
   * 現在の実機モーター角度が「現在の目標 q」に一致するよう motor zero を補正する。
   * 実機を既知の姿勢（例: 直立）に置き、Lab の q をその姿勢に合わせてから実行する。
   */
  async zeroFromActual(inputs: ActualAxisInput[]): Promise<LabState> {
    const next = structuredClone(this.config);
    let count = 0;
    next.axes.forEach((axis, i) => {
      const motor = inputs[i]?.motorDeg;
      if (typeof motor !== "number" || !Number.isFinite(motor)) return;
      axis.motor.zeroDeg = motor - axis.motor.direction * axis.motor.gearRatio * (axis.qDeg - axis.joint.zeroDeg);
      count++;
    });
    if (!count) throw new Error("実機の角度が取得できる軸がありません");
    this.disarm();
    this.warnings.clear();
    this.config = validateConfig(next);
    this.dirty = true;
    return this.getState();
  }
  async connect(): Promise<LabState> { await this.driver.connect(); return this.getState(); }
  async disconnect(): Promise<LabState> { this.disarm(); await this.driver.disconnect(); return this.getState(); }
  arm(): LabState {
    if (!this.driver.isConnected() || this.estopped) throw new Error("Connect Mock and clear emergency stop before arming");
    this.mode = "Armed";
    return this.getState();
  }
  disarm(): LabState {
    this.mode = "Preview";
    if (this.pending) clearTimeout(this.pending);
    this.pending = undefined;
    return this.getState();
  }
  async emergencyStop(): Promise<LabState> {
    this.disarm(); this.estopped = true;
    if (this.driver.isConnected()) await this.driver.emergencyStop();
    return this.getState();
  }
  clearStop(): LabState { this.estopped = false; this.driver.resetStop(); return this.getState(); }
  private commands(): AxisCommand[] {
    return this.config.axes.map(axis => {
      const r = resolveAxis(axis);
      if (r.warnings.length || ![r.qDeg, r.motorDeg, r.control].every(Number.isFinite)) throw new Error(`${axis.id}: command violates a limit`);
      const control = axis.control.integerOutput ? Math.round(r.control) : r.control;
      if (control < axis.control.min || control > axis.control.max) throw new Error(`${axis.id}: rounded control violates a limit`);
      return { axisId: axis.id, qDeg: r.qDeg, motorDeg: r.motorDeg, control };
    }).filter(command => this.config.axes.find(axis => axis.id === command.axisId)!.enabled);
  }
  async send(): Promise<LabState> {
    if (this.mode !== "Armed" || this.estopped || !this.driver.isConnected()) throw new Error("Lab output is not armed");
    if (this.sending) throw new Error("A Mock command is already in progress");
    if (this.pending) clearTimeout(this.pending);
    this.pending = undefined;
    this.sending = true;
    try {
      const commands = this.commands();
      await this.driver.sendAll(commands);
      this.lastSend = Date.now();
    } catch (error) {
      this.disarm();
      this.events.unshift(`Output stopped: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    } finally {
      this.sending = false;
    }
    return this.getState();
  }
  private scheduleSend(): void {
    if (this.mode !== "Armed" || this.estopped || !this.driver.isConnected()) return;
    if (this.pending) clearTimeout(this.pending);
    const delay = Math.max(200, 200 - (Date.now() - this.lastSend));
    this.pending = setTimeout(() => {
      if (this.sending) { this.scheduleSend(); return; }
      void this.send().catch(() => undefined);
    }, delay);
  }
}
