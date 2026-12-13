import { dialog } from "electron";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { LabConfig, AxisResult, EditSource, Pose, ActualAxisInput, ActualPose } from "../shared/dh-lab";
import { actualPose, pose, resolveAxis, validateConfig } from "../shared/dh-lab";

export interface AxisCommand { axisId: string; qDeg: number; motorDeg: number; control: number; /** DH 軸の番号（0 始まり） */ index: number }
export interface Telemetry { axes: Record<string, number>; timestamp: number }
export interface MotorDriver {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  isConnected(): boolean;
  sendAxisCommand(axisId: string, command: AxisCommand): Promise<void>;
  sendAll(commands: AxisCommand[]): Promise<void>;
  emergencyStop(): Promise<void>;
  readTelemetry?(): Promise<Telemetry>;
  /** 出力を止めたとき（エラー・Preview に戻す）に動作中の軸を減速停止させる */
  halt?(): Promise<void>;
  /** 現在値（Lab の表示用） */
  snapshot(): Telemetry;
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
    this.trim();
    this.log.unshift(`${new Date().toISOString()} ${axisId} control=${command.control} motor=${command.motorDeg.toFixed(3)}°`);
  }
  async sendAll(commands: AxisCommand[]): Promise<void> {
    await this.wait();
    for (const command of commands) this.angles[command.axisId] = command.qDeg;
    this.trim();
    this.log.unshift(`${new Date().toISOString()} ALL ${commands.map(c => `${c.axisId}:${c.control}`).join(" ")}`);
  }
  async emergencyStop(): Promise<void> { this.stopped = true; this.log.unshift(`${new Date().toISOString()} EMERGENCY STOP`); }
  resetStop(): void { this.stopped = false; }
  private trim(): void { if (this.log.length > 200) this.log.length = 200; }
  async readTelemetry(): Promise<Telemetry> { return { axes: { ...this.angles }, timestamp: Date.now() }; }
  snapshot(): Telemetry { return { axes: { ...this.angles }, timestamp: Date.now() }; }
}

/** DH 軸 i の実機（軸マッピング i 番目の CAN ノード）の状態 */
export interface HardwareAxisStatus {
  label: string;
  /** MOVETO_DEG を送ってよい状態か（ENABLED・0 位置設定済み・位置確定・センサ有効・受信中） */
  ready: boolean;
  /** ready でない理由 */
  reason?: string;
  /** 関節角度（センサ, 0 位置設定済み）。DH の q と同じ基準 */
  qDeg: number | null;
}
export interface HardwareMoveResult { ok: boolean; error?: string; message?: string }
/**
 * 実機への経路（robot_arm_monitor → 制御アプリ → CAN ノード）。main.ts が MonitorService で実装する。
 * DH 軸 i ↔ 軸マッピング i 番目。q はそのまま MOVETO_DEG（関節 0° 基準の絶対角度）の引数になる。
 */
export interface HardwareLink {
  /** 制御アプリに接続しているか */
  connected(): boolean;
  status(axisCount: number): HardwareAxisStatus[];
  moveTo(index: number, qDeg: number): Promise<HardwareMoveResult>;
  /** 指定軸を減速停止（STOP） */
  stop(indices: number[]): Promise<void>;
  /** 全ノード ESTOP（制御アプリ経由） */
  estop(): Promise<void>;
}

/**
 * 実機ドライバ: 制御アプリの MOVETO_DEG で各関節の目標角度を送る。
 * 送るたびに全対象軸の状態を確かめ、1 軸でも送れない・目標と実機の差が大きすぎる・ノードが拒否した場合は
 * 例外を投げる（DhLabService が Preview に戻し、halt() で全軸を STOP する）。
 */
export class ControlAppMotorDriver implements MotorDriver {
  private connectedState = false;
  private sent = new Set<number>();
  private last: Record<string, number> = {};
  readonly log: string[] = [];
  constructor(readonly link: HardwareLink, readonly maxTrackingErrorDeg = HARDWARE_MAX_TRACKING_ERROR_DEG) {}
  async connect(): Promise<void> {
    if (!this.link.connected()) throw new Error("制御アプリに接続していません（制御アプリを起動し、モニタの接続を確認してください）");
    this.connectedState = true;
    this.push("実機（制御アプリ経由）に接続");
  }
  async disconnect(): Promise<void> { this.connectedState = false; this.push("実機出力を切断"); }
  isConnected(): boolean { return this.connectedState && this.link.connected(); }
  async sendAxisCommand(_axisId: string, command: AxisCommand): Promise<void> { await this.sendAll([command]); }
  async sendAll(commands: AxisCommand[]): Promise<void> {
    if (!this.isConnected()) throw new Error("制御アプリとの接続が切れています");
    if (!commands.length) return;
    const status = this.link.status(Math.max(...commands.map(c => c.index)) + 1);
    const problems: string[] = [];
    for (const c of commands) {
      const s = status[c.index];
      if (!s?.ready) { problems.push(`${c.axisId}(${s?.label ?? "未割当"}): ${s?.reason ?? "未割当"}`); continue; }
      if (s.qDeg !== null && Math.abs(c.qDeg - s.qDeg) > this.maxTrackingErrorDeg) {
        problems.push(`${c.axisId}: 目標 ${c.qDeg.toFixed(1)}° と実機 ${s.qDeg.toFixed(1)}° の差が ${this.maxTrackingErrorDeg}° を超えています`);
      }
    }
    if (problems.length) throw new Error(`実機へ送れません: ${problems.join(" / ")}`);
    const results = await Promise.all(commands.map(async c => {
      this.sent.add(c.index);
      const q = Math.round(c.qDeg * 1000) / 1000;
      try { return { c, q, r: await this.link.moveTo(c.index, q) }; }
      catch (error) { return { c, q, r: { ok: false, error: "EXCEPTION", message: error instanceof Error ? error.message : String(error) } as HardwareMoveResult }; }
    }));
    const failed = results.filter(x => !x.r.ok);
    for (const x of results) if (x.r.ok) this.last[x.c.axisId] = x.q;
    if (failed.length) throw new Error(`実機が拒否: ${failed.map(x => `${x.c.axisId} ${x.r.error ?? ""}${x.r.message ? ` ${x.r.message}` : ""}`).join(" / ")}`);
    this.push(`MOVETO_DEG ${results.map(x => `${x.c.axisId}:${x.q.toFixed(2)}`).join(" ")}`);
  }
  async emergencyStop(): Promise<void> { this.push("EMERGENCY STOP (制御アプリ ESTOP)"); await this.link.estop(); }
  async halt(): Promise<void> {
    const indices = [...this.sent];
    this.sent.clear();
    if (!indices.length || !this.link.connected()) return;
    this.push(`STOP ${indices.join(",")}`);
    await this.link.stop(indices);
  }
  snapshot(): Telemetry { return { axes: { ...this.last }, timestamp: Date.now() }; }
  private push(text: string): void {
    this.log.unshift(`${new Date().toISOString()} ${text}`);
    if (this.log.length > 200) this.log.length = 200;
  }
}

/** 実機: 送信間隔 [ms]（ノードは動作中の MOVE_ABS 再指定を台形加減速のまま受け付ける） */
export const HARDWARE_SEND_INTERVAL_MS = 100;
/** 実機: 送信する目標と実機関節角度（センサ）の差の上限 [deg]。超えたら出力を止める（大きな飛び・脱調の検出） */
export const HARDWARE_MAX_TRACKING_ERROR_DEG = 20;
/** 実機: Armed に切り替えるときの目標 q と実機関節角度の差の上限 [deg]（切替直後の急な動きを防ぐ） */
export const HARDWARE_ARM_TOLERANCE_DEG = 3;
/** 実機 Armed 中の状態監視の周期 [ms] */
export const HARDWARE_WATCHDOG_MS = 250;
export type OutputTarget = "mock" | "hardware";

export interface LabState {
  config: LabConfig; axes: AxisResult[]; commanded: Pose; fixed: Pose;
  connected: boolean; mode: "Preview" | "Armed"; estopped: boolean;
  log: string[]; current: Telemetry | null;
  /** 出力先（Mock / 実機（制御アプリ経由）） */
  output: OutputTarget;
  /** 実機出力が使えるか（制御アプリの経路がある） */
  hardwareAvailable: boolean;
  /** 保存ファイルと異なる未保存の変更があるか */
  dirty: boolean; savedFile: string;
}
export class DhLabService {
  private config!: LabConfig;
  private readonly mock = new MockMotorDriver();
  private hardware: ControlAppMotorDriver | null = null;
  private driver: MotorDriver = this.mock;
  private output: OutputTarget = "mock";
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
  private watchdog: ReturnType<typeof setInterval> | undefined;
  /** 監視などサービス側の都合で状態が変わったときの通知（main.ts が全ウィンドウへ配信） */
  onChange?: (state: LabState) => void;

  constructor(userData: string, link?: HardwareLink) {
    if (link) this.hardware = new ControlAppMotorDriver(link);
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
      log: [...this.events, ...(this.driver as MockMotorDriver | ControlAppMotorDriver).log].slice(0, 60),
      current: this.driver.isConnected() ? this.driver.snapshot() : null,
      dirty: this.dirty, savedFile: this.userFile,
      output: this.output, hardwareAvailable: this.hardware !== null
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
  /** 実機の関節角度（センサ, 0 位置設定済み）から求めた姿勢（設定は変更しない） */
  actual(inputs: ActualAxisInput[]): ActualPose { return actualPose(this.config, inputs); }
  /** 実機の姿勢を目標 q に取り込む（角度が取れた軸のみ。Lab の可動範囲でクランプ） */
  async adoptActual(inputs: ActualAxisInput[]): Promise<LabState> {
    const result = actualPose(this.config, inputs);
    if (!result.axes.some(a => a.qDeg !== null)) throw new Error("実機の角度が取得できる軸がありません");
    const next = structuredClone(this.config);
    next.axes.forEach((axis, i) => { const q = result.axes[i].qDeg; if (q !== null) axis.qDeg = q; });
    return this.replace(next);
  }
  /** 出力先を切り替える（切断・Preview に戻してから） */
  async setOutput(target: OutputTarget): Promise<LabState> {
    if (target !== "mock" && target !== "hardware") throw new Error("Invalid output target");
    if (target === "hardware" && !this.hardware) throw new Error("実機出力は使えません");
    if (target === this.output) return this.getState();
    await this.disconnect();
    this.output = target;
    this.driver = target === "hardware" ? this.hardware! : this.mock;
    this.events.unshift(`${new Date().toISOString()} 出力先: ${target === "hardware" ? "実機（制御アプリ経由）" : "Mock"}`);
    return this.getState();
  }
  async connect(): Promise<LabState> { await this.driver.connect(); return this.getState(); }
  async disconnect(): Promise<LabState> { await this.disarmAndHalt(); await this.driver.disconnect(); return this.getState(); }
  /**
   * Armed に切り替える。実機出力では、送る全軸が送信可能で、目標 q と実機の関節角度（センサ）の差が
   * HARDWARE_ARM_TOLERANCE_DEG 以内であることを確かめる（切替直後に実機が大きく動かないように）。
   */
  arm(): LabState {
    if (!this.driver.isConnected() || this.estopped) throw new Error(this.output === "hardware" ? "実機出力に接続し、非常停止を解除してから Armed にしてください" : "Connect Mock and clear emergency stop before arming");
    if (this.output === "hardware") {
      const targets = this.config.axes.map((axis, index) => ({ axis, index })).filter(t => t.axis.enabled);
      if (!targets.length) throw new Error("有効な軸がありません");
      const status = this.link().status(this.config.axes.length);
      const problems: string[] = [];
      for (const { axis, index } of targets) {
        const s = status[index];
        if (!s?.ready) { problems.push(`${axis.id}(${s?.label ?? "未割当"}): ${s?.reason ?? "未割当"}`); continue; }
        const q = resolveAxis(axis).qDeg;
        if (s.qDeg === null || Math.abs(q - s.qDeg) > HARDWARE_ARM_TOLERANCE_DEG) {
          problems.push(`${axis.id}: 目標 ${q.toFixed(1)}° と実機 ${s.qDeg === null ? "—" : s.qDeg.toFixed(1)}° の差が ${HARDWARE_ARM_TOLERANCE_DEG}° を超えています（「実機姿勢を目標 q に取り込む」で合わせてください）`);
        }
      }
      if (problems.length) throw new Error(`Armed にできません: ${problems.join(" / ")}`);
      this.events.unshift(`${new Date().toISOString()} 実機出力 Armed（${targets.map(t => t.axis.id).join(", ")}）`);
    }
    this.mode = "Armed";
    if (this.output === "hardware") this.startWatchdog();
    return this.getState();
  }
  private link(): HardwareLink {
    if (!this.hardware) throw new Error("実機出力は使えません");
    return this.hardware.link;
  }
  /** 実機 Armed 中の監視: 対象軸が送信不可（FAULT・脱力・切断・センサ無効など）になったら Preview に戻して STOP */
  private startWatchdog(): void {
    this.stopWatchdog();
    this.watchdog = setInterval(() => {
      if (this.mode !== "Armed" || this.output !== "hardware") { this.stopWatchdog(); return; }
      const status = this.link().status(this.config.axes.length);
      const bad = this.config.axes.map((axis, i) => ({ axis, s: status[i] })).filter(x => x.axis.enabled && !x.s?.ready);
      if (!this.link().connected() || bad.length) {
        const why = !this.link().connected() ? "制御アプリとの接続が切れました" : bad.map(x => `${x.axis.id}: ${x.s?.reason ?? "未割当"}`).join(" / ");
        this.events.unshift(`${new Date().toISOString()} Output stopped: ${why}`);
        this.disarm();
        this.onChange?.(this.getState());
      }
    }, HARDWARE_WATCHDOG_MS);
  }
  private stopWatchdog(): void { if (this.watchdog) clearInterval(this.watchdog); this.watchdog = undefined; }
  disarm(): LabState {
    const wasArmed = this.mode === "Armed";
    this.mode = "Preview";
    this.stopWatchdog();
    if (this.pending) clearTimeout(this.pending);
    this.pending = undefined;
    // 実機出力中に Preview に戻したら動作中の軸を減速停止させる
    if (wasArmed && this.driver.halt) void this.driver.halt().catch(error => this.events.unshift(`STOP failed: ${error instanceof Error ? error.message : String(error)}`));
    return this.getState();
  }
  private async disarmAndHalt(): Promise<void> {
    const wasArmed = this.mode === "Armed";
    this.mode = "Preview";
    this.stopWatchdog();
    if (this.pending) clearTimeout(this.pending);
    this.pending = undefined;
    if (wasArmed && this.driver.halt) await this.driver.halt().catch(() => undefined);
  }
  async emergencyStop(): Promise<LabState> {
    this.mode = "Preview";
    this.stopWatchdog();
    if (this.pending) clearTimeout(this.pending);
    this.pending = undefined;
    this.estopped = true;
    // 実機出力では接続状態にかかわらず制御アプリへ ESTOP を送る
    if (this.driver.isConnected() || this.output === "hardware") await this.driver.emergencyStop();
    return this.getState();
  }
  clearStop(): LabState { this.estopped = false; this.mock.resetStop(); return this.getState(); }
  /**
   * 関節角 q をまとめて目標にする（3D シミュレーションからの連続反映）。Armed を解除しない。
   * 各軸は Lab の可動範囲・校正範囲でクランプする。Armed なら送信予約する。
   */
  async stream(qDeg: unknown): Promise<LabState> {
    if (!Array.isArray(qDeg) || qDeg.length !== this.config.axes.length || !qDeg.every(v => typeof v === "number" && Number.isFinite(v))) throw new Error("Invalid q stream");
    const next = structuredClone(this.config);
    next.axes.forEach((axis, i) => { axis.qDeg = resolveAxis(axis, "q", qDeg[i] as number).qDeg; });
    this.config = validateConfig(next);
    this.warnings.clear();
    this.dirty = true;
    this.scheduleSend();
    return this.getState();
  }
  private commands(): AxisCommand[] {
    return this.config.axes.map(axis => {
      const r = resolveAxis(axis);
      if (r.warnings.length || ![r.qDeg, r.motorDeg, r.control].every(Number.isFinite)) throw new Error(`${axis.id}: command violates a limit`);
      const control = axis.control.integerOutput ? Math.round(r.control) : r.control;
      if (control < axis.control.min || control > axis.control.max) throw new Error(`${axis.id}: rounded control violates a limit`);
      return { axisId: axis.id, qDeg: r.qDeg, motorDeg: r.motorDeg, control, index: this.config.axes.indexOf(axis) };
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
      this.events.unshift(`${new Date().toISOString()} Output stopped: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    } finally {
      this.sending = false;
    }
    return this.getState();
  }
  private scheduleSend(): void {
    if (this.mode !== "Armed" || this.estopped || !this.driver.isConnected()) return;
    if (this.pending) clearTimeout(this.pending);
    const interval = this.output === "hardware" ? HARDWARE_SEND_INTERVAL_MS : 200;
    const delay = Math.max(this.output === "hardware" ? 0 : interval, interval - (Date.now() - this.lastSend));
    this.pending = setTimeout(() => {
      if (this.sending) { this.scheduleSend(); return; }
      void this.send().catch(() => this.onChange?.(this.getState()));
    }, delay);
  }
}
