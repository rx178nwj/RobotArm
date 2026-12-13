import { EventEmitter } from "node:events";
import {
  BROADCAST_DISABLE, BROADCAST_ESTOP, BROADCAST_STOP, CAN_ID_BROADCAST, CAN_ID_FAULT_BASE, CAN_ID_REQUEST_BASE,
  CAN_ID_RESPONSE_BASE, CMD, CMD_RESULT_NAMES, DEVICE_ID, OP_BAD_REQUEST, OP_READ, OP_READ_RESP, OP_WRITE, OP_WRITE_RESP,
  REG, SETTING_READ_BLOCKS, SETTING_REGISTERS, decodeSettings, decodeValue, encodeValue, fitsType, hex,
  type BusErrorInfo, type CanFrame, type CanTransport
} from "./can/protocol";
import { JointStore, publicJoint, validateJoint } from "./joint-store";
import type {
  AdapterStatus, AppSettings, CommandResult, CommandSource, EstopResult, JointConfig, LastOperation, LogEntry,
  NodeEvent, NodeTelemetry, NodeView, StoredJoint
} from "../shared/types";

/**
 * CAN バスのマスタ。ノードの探索・テレメトリ・コマンド・関節角度とソフトリミット・ESTOP。
 * 正は design/CONTROL_APP_REQUIREMENTS.md 0.4 §3.3〜§4.7・§6。
 */

export const DEFAULT_SETTINGS: AppSettings = {
  telemetryPeriodMs: 100,
  responseTimeoutMs: 50,
  jogPeriodMs: 20,
  discoveryPeriodS: 3,
  nodeNames: {}
};

const READ_RETRIES = 3;
const SAVE_PAUSE_MS = 100;
const DISCONNECT_AFTER_FAILURES = 3;
const ADAPTER_RETRY_MS = 2000;

export const IPC_COMMANDS = new Set([
  "ENABLE", "DISABLE", "STOP", "CLEAR_FAULT", "HOME", "MOVE", "MOVETO", "VEL", "MOVE_DEG", "MOVETO_DEG",
  "SET_POSITION", "SYNC_POSITION", "JOINT_ZERO_SET", "JOINT_CONFIG_GET", "JOINT_CONFIG_SET",
  "READ_SETTINGS", "WRITE_SETTING", "SAVE_SETTINGS", "LOAD_SETTINGS", "FACTORY_SETTINGS", "RESET_ELEC_ANGLE"
]);

const MOTION_COMMANDS = new Set(["MOVE", "MOVETO", "VEL", "MOVE_DEG", "MOVETO_DEG"]);
const POSITION_SETTINGS = new Set(["MICROSTEP", "STEPS_PER_REV", "GEAR_RATIO"]);
const CURRENT_SETTINGS = new Set(["RUN_CURRENT", "HOLD_CURRENT"]);

class RequestError extends Error {
  constructor(readonly code: string, message?: string) { super(message ?? code); }
}

interface Waiter {
  op: number;
  reg: number;
  resolve: (data: Uint8Array) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface NodeRuntime {
  nodeId: number;
  connected: boolean;
  fwVersion?: string;
  unexpected?: string;
  queue: Promise<unknown>;
  waiter?: Waiter;
  pausedUntil: number;
  settings?: Record<string, number>;
  telemetry?: NodeTelemetry;
  telemetryAt?: number;
  failures: number;
  polling: boolean;
  pollTimer?: NodeJS.Timeout;
  positionConfirmed: boolean;
  prevSensorSynced?: boolean;
  prevState?: number;
  prevInput?: number;
  faultNotified: boolean;
  move?: { sawMoving: boolean; polls: number };
  jog?: { velocity: number; source: CommandSource; timer?: NodeJS.Timeout; busy: boolean };
  exceeded: boolean;
  lastOp?: LastOperation;
  autoSyncAfterHome: boolean;
}

export interface NodeBusOptions {
  transportFactory: () => CanTransport;
  joints: JointStore;
  settings?: Partial<AppSettings>;
  simulated?: boolean;
}

export class NodeBus extends EventEmitter {
  private transport?: CanTransport;
  private readonly nodes: NodeRuntime[];
  private settings: AppSettings;
  private adapter: AdapterStatus;
  private discoveryTimer?: NodeJS.Timeout;
  private adapterTimer?: NodeJS.Timeout;
  private stopped = true;
  private opening = false;
  traceFrames = false;

  constructor(private readonly options: NodeBusOptions) {
    super();
    this.settings = { ...DEFAULT_SETTINGS, ...options.settings, nodeNames: { ...options.settings?.nodeNames } };
    this.adapter = {
      state: "disconnected", simulated: Boolean(options.simulated), bus: "unknown", txFrames: 0, rxFrames: 0, errorCount: 0
    };
    this.nodes = Array.from({ length: 8 }, (_, nodeId) => ({
      nodeId, connected: false, queue: Promise.resolve(), pausedUntil: 0, failures: 0, polling: false,
      positionConfirmed: false, faultNotified: false, exceeded: false, autoSyncAfterHome: false
    }));
  }

  // ───────────────────────── 公開 API ─────────────────────────

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.tryOpenAdapter();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.adapterTimer) clearTimeout(this.adapterTimer);
    if (this.discoveryTimer) clearInterval(this.discoveryTimer);
    for (const node of this.nodes) this.stopNodeTimers(node);
    await this.transport?.close().catch(() => undefined);
  }

  getSettings(): AppSettings {
    return { ...this.settings, nodeNames: { ...this.settings.nodeNames } };
  }

  updateSettings(next: Partial<AppSettings>): AppSettings {
    const clamp = (v: unknown, min: number, max: number, fallback: number): number => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
    };
    this.settings = {
      telemetryPeriodMs: clamp(next.telemetryPeriodMs ?? this.settings.telemetryPeriodMs, 50, 1000, 100),
      responseTimeoutMs: clamp(next.responseTimeoutMs ?? this.settings.responseTimeoutMs, 10, 500, 50),
      jogPeriodMs: clamp(next.jogPeriodMs ?? this.settings.jogPeriodMs, 10, 100, 20),
      discoveryPeriodS: clamp(next.discoveryPeriodS ?? this.settings.discoveryPeriodS, 1, 10, 3),
      nodeNames: next.nodeNames ? sanitizeNames(next.nodeNames) : this.settings.nodeNames
    };
    for (const node of this.nodes) if (node.connected) this.startPolling(node);
    if (this.transport?.isOpen) this.startDiscovery();
    this.emitChanged();
    return this.getSettings();
  }

  getAdapterStatus(): AdapterStatus {
    return { ...this.adapter };
  }

  get adapterConnected(): boolean {
    return this.adapter.state === "connected";
  }

  connectedNodes(): Array<{ nodeId: number; fwVersion?: string }> {
    if (!this.adapterConnected) return [];
    return this.nodes.filter(n => n.connected).map(n => ({ nodeId: n.nodeId, ...(n.fwVersion ? { fwVersion: n.fwVersion } : {}) }));
  }

  getNodeViews(): NodeView[] {
    return this.nodes.map(node => ({
      nodeId: node.nodeId,
      name: this.settings.nodeNames[String(node.nodeId)] ?? "",
      link: !this.adapterConnected ? "unknown" : node.connected ? "connected" : "disconnected",
      ...(node.fwVersion ? { fwVersion: node.fwVersion } : {}),
      ...(node.telemetry && node.connected ? { telemetry: node.telemetry, telemetryAt: node.telemetryAt } : {}),
      ...(node.settings ? { settings: { ...node.settings } } : {}),
      joint: publicJoint(this.joint(node.nodeId)),
      positionConfirmed: node.positionConfirmed,
      exceeded: node.exceeded,
      jogging: Boolean(node.jog),
      ...(node.lastOp ? { lastOp: node.lastOp } : {}),
      ...(node.unexpected ? { unexpected: node.unexpected } : {})
    }));
  }

  /** 3 秒周期を待たずに探索する（F-CA-NODE-01） */
  rediscover(): void {
    void this.discover();
  }

  /** ジョグを、その操作元からのものだけ止める（IPC 切断時、S-3） */
  stopJogsFrom(source: CommandSource): void {
    for (const node of this.nodes) {
      if (node.jog?.source === source) void this.execute(node.nodeId, "STOP", [], source);
    }
  }

  /** IPC・画面のコマンド実行（§4.2）。結果はノードの CMD_RESULT を再解釈せずに返す。 */
  async execute(nodeId: number, command: string, args: unknown[] = [], source: CommandSource = "ui"): Promise<CommandResult> {
    const node = this.nodes[nodeId];
    let result: CommandResult;
    if (!node || !IPC_COMMANDS.has(command) || !Array.isArray(args)) {
      result = { ok: false, error: "BAD_ARGS", message: "未知のコマンドまたは引数" };
    } else if (!this.adapterConnected || !node.connected) {
      result = { ok: false, error: "NOT_CONNECTED" };
    } else {
      try {
        result = await this.run(node, command, args, source);
      } catch (error) {
        result = error instanceof RequestError
          ? { ok: false, error: error.code, ...(error.message !== error.code ? { message: error.message } : {}) }
          : { ok: false, error: "FAILED", message: error instanceof Error ? error.message : String(error) };
      }
    }
    if (node && command !== "JOINT_CONFIG_GET" && command !== "READ_SETTINGS") {
      node.lastOp = { command: `${command}${args.length ? ` ${JSON.stringify(args)}` : ""}`, source, result: result.ok ? "OK" : result.error ?? "NG", at: Date.now() };
    }
    if (!(command === "VEL" && result.ok)) {
      this.log(result.ok ? "info" : "warn", source === "ipc" ? "ipc" : "ui",
        `${command}${args.length ? ` ${JSON.stringify(args)}` : ""} → ${result.ok ? "OK" : `${result.error}${result.message ? ` ${result.message}` : ""}`}`, nodeId);
    }
    this.emitChanged();
    return result;
  }

  /** §6：ブロードキャスト ESTOP を 10 ms 間隔で 3 回、その後各ノードの SPEED=0 を確認 */
  async estop(source: CommandSource): Promise<EstopResult> {
    for (const node of this.nodes) this.endJog(node);
    this.log("warn", source === "ipc" ? "ipc" : "ui", "ESTOP（全ノード）");
    if (!this.transport?.isOpen) return { results: [] };
    for (let i = 0; i < 3; i++) {
      await this.sendRaw({ id: CAN_ID_BROADCAST, data: Uint8Array.of(BROADCAST_ESTOP) }).catch(() => undefined);
      if (i < 2) await sleep(10);
    }
    const targets = this.nodes.filter(n => n.connected);
    const results = await Promise.all(targets.map(async node => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const speed = decodeValue("i32", await this.enqueue(node, () => this.readReg(node, REG.SPEED, 4)));
          if (speed === 0) return { nodeId: node.nodeId, ok: true };
        } catch { /* 下で TIMEOUT */ }
        await sleep(20);
      }
      return { nodeId: node.nodeId, ok: false, error: "TIMEOUT" };
    }));
    this.emitChanged();
    return { results };
  }

  /** 全停止（減速）・全脱力（F-CA-CTRL-02） */
  async broadcast(kind: "STOP" | "DISABLE", source: CommandSource): Promise<void> {
    for (const node of this.nodes) this.endJog(node);
    this.log("warn", source === "ipc" ? "ipc" : "ui", kind === "STOP" ? "全停止（減速）" : "全脱力");
    await this.sendRaw({ id: CAN_ID_BROADCAST, data: Uint8Array.of(kind === "STOP" ? BROADCAST_STOP : BROADCAST_DISABLE) });
  }

  /** 終了時：ブロードキャスト STOP → SPEED=0 を最大 2 秒待つ（F-CA-LIFE-02） */
  async shutdown(): Promise<void> {
    if (this.transport?.isOpen && this.nodes.some(n => n.connected)) {
      await this.broadcast("STOP", "ui").catch(() => undefined);
      const end = Date.now() + 2000;
      while (Date.now() < end) {
        const moving = this.nodes.some(n => n.connected && n.telemetry && n.telemetry.speed !== 0);
        if (!moving) break;
        await sleep(100);
      }
    }
    await this.stop();
  }

  anyEnabledOrMoving(): boolean {
    return this.nodes.some(n => n.connected && n.telemetry && (n.telemetry.state === 2 || n.telemetry.speed !== 0));
  }

  // ───────────────────────── アダプタ ─────────────────────────

  private async tryOpenAdapter(): Promise<void> {
    if (this.stopped || this.opening) return;
    this.opening = true;
    const transport = this.options.transportFactory();
    try {
      await transport.open();
      this.transport = transport;
      transport.on("frame", frame => this.onFrame(frame));
      transport.on("busError", info => this.onBusError(info));
      transport.on("error", error => this.log("error", "adapter", error.message));
      transport.on("closed", () => this.onAdapterClosed(transport));
      const info = (transport as { info?: { fclkCan: number; brp: number; adapterCount: number } }).info;
      this.adapter = {
        ...this.adapter, state: "connected", error: undefined, bus: "unknown",
        info: this.options.simulated ? "擬似アダプタ（実機なし）" : info ? `candleLight fclk ${info.fclkCan / 1e6} MHz, 500 kbit/s` : undefined
      };
      if (info && info.adapterCount > 1) this.log("warn", "adapter", "複数のアダプタを検出、1 台目を使用");
      this.log("info", "adapter", `アダプタを開きました${this.adapter.info ? `（${this.adapter.info}）` : ""}`);
      this.emitNodesChanged();
      this.startDiscovery();
      void this.discover();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (this.adapter.error !== message) this.log("warn", "adapter", message);
      this.adapter = { ...this.adapter, state: "disconnected", error: message, bus: "unknown" };
      this.emitChanged();
      this.adapterTimer = setTimeout(() => void this.tryOpenAdapter(), ADAPTER_RETRY_MS);
    } finally {
      this.opening = false;
    }
  }

  private onAdapterClosed(transport: CanTransport): void {
    if (this.transport !== transport) return;
    transport.removeAllListeners();
    this.transport = undefined;
    if (this.discoveryTimer) clearInterval(this.discoveryTimer);
    for (const node of this.nodes) this.markDisconnected(node, false);
    this.adapter = { ...this.adapter, state: "disconnected", bus: "unknown" };
    this.log("warn", "adapter", "アダプタ未接続");
    this.emitNodesChanged();
    if (!this.stopped) this.adapterTimer = setTimeout(() => void this.tryOpenAdapter(), ADAPTER_RETRY_MS);
  }

  private onBusError(info: BusErrorInfo): void {
    if (info.kind === "restart") {
      this.log("info", "can", info.detail);
      return;
    }
    this.adapter.errorCount++;
    this.adapter.lastBusError = info.detail;
    const next = info.kind === "no_ack" ? "no_ack" : "error";
    const repeated = this.adapter.bus === next && info.kind === "no_ack";
    this.adapter.bus = next;
    this.emitChanged();
    if (repeated) return; // ノード未接続中の探索で毎回出るので、状態が変わったときだけ記録する
    this.log("warn", "can", info.kind === "no_ack" ? `${info.detail}（ノードの電源・配線・終端を確認）` : info.detail);
    this.emitChanged();
  }

  private async sendRaw(frame: CanFrame): Promise<void> {
    const transport = this.transport;
    if (!transport?.isOpen) throw new RequestError("NOT_CONNECTED");
    if (this.traceFrames) this.log("info", "can", `TX ${frame.id.toString(16).padStart(3, "0")} [${frame.data.length}] ${hex(frame.data)}`);
    await transport.send(frame);
    this.adapter.txFrames++;
  }

  private onFrame(frame: CanFrame): void {
    this.adapter.rxFrames++;
    if (this.adapter.bus !== "error") this.adapter.bus = "ok";
    if (this.traceFrames) this.log("info", "can", `RX ${frame.id.toString(16).padStart(3, "0")} [${frame.data.length}] ${hex(frame.data)}`);
    if (frame.id >= CAN_ID_RESPONSE_BASE && frame.id < CAN_ID_RESPONSE_BASE + 8) {
      const node = this.nodes[frame.id - CAN_ID_RESPONSE_BASE];
      const waiter = node.waiter;
      if (!waiter || frame.data.length < 2 || frame.data[1] !== waiter.reg) return;
      const op = frame.data[0];
      if (op !== waiter.op && op !== OP_BAD_REQUEST) return;
      clearTimeout(waiter.timer);
      node.waiter = undefined;
      if (op === OP_BAD_REQUEST) waiter.reject(new RequestError("BAD_REQUEST"));
      else waiter.resolve(frame.data.subarray(2));
      return;
    }
    if (frame.id >= CAN_ID_FAULT_BASE && frame.id < CAN_ID_FAULT_BASE + 8 && frame.data.length >= 2) {
      const node = this.nodes[frame.id - CAN_ID_FAULT_BASE];
      node.faultNotified = true;
      this.endJog(node);
      this.emitEvent({ nodeId: node.nodeId, event: "FAULT", state: frame.data[0], fault: frame.data[1] });
    }
  }

  // ───────────────────────── 要求・応答（§3.3） ─────────────────────────

  /** 同一ノードへの要求を直列化する */
  private enqueue<T>(node: NodeRuntime, task: () => Promise<T>): Promise<T> {
    const run = node.queue.then(async () => {
      const wait = node.pausedUntil - Date.now();
      if (wait > 0) await sleep(wait);
      return task();
    });
    node.queue = run.catch(() => undefined);
    return run;
  }

  private exchange(node: NodeRuntime, data: Uint8Array, op: number, reg: number): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (node.waiter?.timer === timer) node.waiter = undefined;
        reject(new RequestError("TIMEOUT"));
      }, this.settings.responseTimeoutMs);
      node.waiter = { op, reg, resolve, reject, timer };
      this.sendRaw({ id: CAN_ID_REQUEST_BASE + node.nodeId, data }).catch(error => {
        if (node.waiter?.timer !== timer) return;
        clearTimeout(timer);
        node.waiter = undefined;
        reject(error instanceof RequestError ? error : new RequestError("TIMEOUT", error instanceof Error ? error.message : String(error)));
      });
    });
  }

  /** 読み出し（最大 3 回再送）。キューの中から呼ぶこと。 */
  private async readReg(node: NodeRuntime, reg: number, len: number, retries = READ_RETRIES): Promise<Uint8Array> {
    let lastError: unknown;
    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        const data = await this.exchange(node, Uint8Array.of(OP_READ, reg, len), OP_READ_RESP, reg);
        if (data.length !== len) throw new RequestError("BAD_REQUEST", "応答の長さが不正");
        return data;
      } catch (error) {
        lastError = error;
        if (error instanceof RequestError && (error.code === "BAD_REQUEST" || error.code === "NOT_CONNECTED")) break;
      }
    }
    throw lastError;
  }

  /** 書き込み（再送しない）。戻り値は CMD_RESULT。キューの中から呼ぶこと。 */
  private async writeReg(node: NodeRuntime, reg: number, bytes: Uint8Array): Promise<number> {
    const data = new Uint8Array(2 + bytes.length);
    data[0] = OP_WRITE;
    data[1] = reg;
    data.set(bytes, 2);
    const response = await this.exchange(node, data, OP_WRITE_RESP, reg);
    return response[0] ?? 3;
  }

  private writeQueued(node: NodeRuntime, reg: number, bytes: Uint8Array): Promise<number> {
    return this.enqueue(node, () => this.writeReg(node, reg, bytes));
  }

  private readQueued(node: NodeRuntime, reg: number, len: number): Promise<Uint8Array> {
    return this.enqueue(node, () => this.readReg(node, reg, len));
  }

  private async command(node: NodeRuntime, cmd: number): Promise<CommandResult> {
    return resultOf(await this.writeQueued(node, REG.COMMAND, Uint8Array.of(cmd)));
  }

  // ───────────────────────── 探索・接続（§3.5） ─────────────────────────

  private startDiscovery(): void {
    if (this.discoveryTimer) clearInterval(this.discoveryTimer);
    this.discoveryTimer = setInterval(() => void this.discover(), this.settings.discoveryPeriodS * 1000);
  }

  private async discover(): Promise<void> {
    if (!this.transport?.isOpen) return;
    await Promise.all(this.nodes.filter(n => !n.connected).map(async node => {
      let data: Uint8Array;
      try {
        data = await this.enqueue(node, () => this.readReg(node, REG.DEVICE_ID, 4, 1));
      } catch {
        return;
      }
      const [deviceId, major, minor, boardId] = data;
      if (deviceId !== DEVICE_ID || boardId !== node.nodeId) {
        const text = `想定外の機器（DEVICE_ID=0x${deviceId.toString(16)}, BOARD_ID=${boardId}）。同じ ID の重複接続の疑い`;
        if (node.unexpected !== text) this.log("warn", "node", text, node.nodeId);
        node.unexpected = text;
        this.emitChanged();
        return;
      }
      node.unexpected = undefined;
      await this.onNodeConnected(node, `${major}.${minor}`);
    }));
  }

  private async onNodeConnected(node: NodeRuntime, fwVersion: string): Promise<void> {
    node.fwVersion = fwVersion;
    node.failures = 0;
    node.prevState = undefined;
    node.prevInput = undefined;
    node.faultNotified = false;
    node.move = undefined;
    node.exceeded = false;
    try {
      await this.refreshSettings(node);
      const sensor = await this.readQueued(node, REG.SENSOR_STATUS, 1);
      node.positionConfirmed = (sensor[0] & 0x10) !== 0;
      node.prevSensorSynced = node.positionConfirmed;
    } catch (error) {
      this.log("warn", "node", `接続時の読み出しに失敗: ${error instanceof Error ? error.message : String(error)}`, node.nodeId);
      return;
    }
    node.connected = true;
    this.log("info", "node", `接続（FW ${fwVersion}）${node.settings?.COMM_TIMEOUT === 0 ? "。COMM_TIMEOUT=0（通信断時に停止しない）" : ""}`, node.nodeId);
    this.emitNodesChanged();
    this.startPolling(node);
  }

  private markDisconnected(node: NodeRuntime, notify = true): void {
    if (!node.connected) return;
    node.connected = false;
    this.stopNodeTimers(node);
    node.jog = undefined;
    node.move = undefined;
    if (notify) {
      this.log("warn", "node", "切断（テレメトリの読み出しが 3 周期続けて失敗）", node.nodeId);
      this.emitNodesChanged();
    }
  }

  private stopNodeTimers(node: NodeRuntime): void {
    if (node.pollTimer) clearInterval(node.pollTimer);
    node.pollTimer = undefined;
    if (node.jog?.timer) clearInterval(node.jog.timer);
  }

  /** 設定キャッシュの更新と、関節 0° の無効化判定（§4.7.2） */
  private async refreshSettings(node: NodeRuntime): Promise<Record<string, number>> {
    const memory = new Map<number, number>();
    for (const [reg, len] of SETTING_READ_BLOCKS) {
      const data = await this.readQueued(node, reg, len);
      data.forEach((b, i) => memory.set(reg + i, b));
    }
    const settings = decodeSettings(memory);
    if (!settings) throw new RequestError("FAILED", "設定の読み出しが不完全");
    node.settings = settings;
    const joint = this.joint(node.nodeId);
    if (joint.zeroDeg !== null && joint.recordedSensorOffset !== undefined) {
      const dir = settings.FLAGS & 0x04;
      if (settings.SENSOR_OFFSET !== joint.recordedSensorOffset || dir !== joint.recordedSensorDir) {
        this.options.joints.set(node.nodeId, { ...joint, zeroDeg: null, limitsEnabled: false, recordedSensorOffset: undefined, recordedSensorDir: undefined });
        this.log("warn", "node", "SENSOR_OFFSET またはセンサ方向が変わったため、関節 0° を未設定に戻しました", node.nodeId);
        this.emitEvent({ nodeId: node.nodeId, event: "JOINT_ZERO_INVALIDATED" });
      }
    }
    return settings;
  }

  // ───────────────────────── テレメトリ（§4.5） ─────────────────────────

  private startPolling(node: NodeRuntime): void {
    if (node.pollTimer) clearInterval(node.pollTimer);
    node.pollTimer = setInterval(() => void this.poll(node), this.settings.telemetryPeriodMs);
    void this.poll(node);
  }

  private async poll(node: NodeRuntime): Promise<void> {
    if (node.polling || !node.connected) return;
    if (Date.now() < node.pausedUntil) return; // SAVE 後の休止
    node.polling = true;
    try {
      const telemetry = await this.enqueue(node, () => this.readTelemetry(node));
      node.failures = 0;
      this.onTelemetry(node, telemetry);
    } catch {
      node.failures++;
      if (node.failures >= DISCONNECT_AFTER_FAILURES) this.markDisconnected(node);
    } finally {
      node.polling = false;
    }
  }

  private async readTelemetry(node: NodeRuntime): Promise<NodeTelemetry> {
    const st = await this.readReg(node, REG.STATE, 4);
    const pos = await this.readReg(node, REG.POSITION, 4);
    const spd = await this.readReg(node, REG.SPEED, 4);
    const pw = await this.readReg(node, REG.VM_MV, 6);
    const sn = await this.readReg(node, REG.CONFIG_STATUS, 6);
    const inp = await this.readReg(node, REG.INPUT_STATUS, 1);
    const enc = node.settings?.J10_MODE === 1 ? await this.readReg(node, REG.ENC_COUNT, 4) : undefined;
    const boardTemp = decodeValue("i16", pw, 2);
    const raw = decodeValue("u16", sn, 2);
    // SHAFT_ANGLE は符号付き（−18000〜+17999、0.01°）、無効は 0x8000（ノード FW requirements 0.15 FR-POS-05）
    const shaft = decodeValue("i16", sn, 4);
    const position = decodeValue("i32", pos);
    const shaftDeg = shaft === SHAFT_ANGLE_INVALID ? null : shaft / 100;
    const sensorStatus = sn[1];
    const n = this.stepsPerRev(node);
    const posDeg = n ? position * 360 / n : null;
    const sensorValid = (sensorStatus & 0x01) !== 0 && shaftDeg !== null;
    const deviationDeg = posDeg !== null && sensorValid && (sensorStatus & 0x10) !== 0 ? normalize180(posDeg - shaftDeg!) : null;
    const joint = this.joint(node.nodeId);
    const z = joint.zeroDeg;
    const stepJointDeg = z !== null && posDeg !== null && node.positionConfirmed ? posDeg - z : null;
    // SHAFT_ANGLE は ±180° で折り返すため、関節角度（センサ）は連続になるよう補正する。
    // 位置確定済みならステップ換算の関節角度に最も近い等価角、そうでなければ ±180° に正規化する
    const sensorJointDeg = z !== null && sensorValid
      ? (stepJointDeg !== null
        ? stepJointDeg + normalize180(shaftDeg! - z - stepJointDeg)
        : normalize180(shaftDeg! - z))
      : null;
    return {
      nodeId: node.nodeId,
      state: st[0], fault: st[1], status: st[2], cmdResult: st[3],
      position, speed: decodeValue("i32", spd),
      vmMv: decodeValue("u16", pw),
      boardTempC: boardTemp === -0x8000 ? null : boardTemp / 10,
      mcuTempC: decodeValue("i16", pw, 4) / 10,
      configStatus: sn[0],
      sensor: { status: sensorStatus, raw: raw === 0xffff ? null : raw, shaftDeg },
      inputStatus: inp[0],
      encCount: enc ? decodeValue("i32", enc) : null,
      posDeg: posDeg === null ? null : round3(posDeg),
      deviationDeg: deviationDeg === null ? null : round3(deviationDeg),
      joint: {
        zeroSet: z !== null,
        zeroDeg: z,
        positionConfirmed: node.positionConfirmed,
        limitsEnabled: joint.limitsEnabled,
        limitMinDeg: joint.limitMinDeg,
        limitMaxDeg: joint.limitMaxDeg,
        jointDeg: z !== null && posDeg !== null && node.positionConfirmed ? round3(posDeg - z) : null,
        sensorJointDeg: sensorJointDeg === null ? null : round3(sensorJointDeg)
      }
    };
  }

  private onTelemetry(node: NodeRuntime, t: NodeTelemetry): void {
    const moving = (t.status & 0x01) !== 0;
    // 位置の確定：ノード起動時の自動同期（SENSOR_STATUS bit4 が 0→1）
    const synced = (t.sensor.status & 0x10) !== 0;
    if (node.prevSensorSynced === false && synced && !node.positionConfirmed) {
      node.positionConfirmed = true;
      t.joint.positionConfirmed = true;
      this.log("info", "node", "センサの初期位置確定により位置を確定にしました", node.nodeId);
    }
    node.prevSensorSynced = synced;

    // FAULT（通知を取りこぼした場合の補完）
    if (t.state === 3 && node.prevState !== undefined && node.prevState !== 3 && !node.faultNotified) {
      this.endJog(node);
      this.emitEvent({ nodeId: node.nodeId, event: "FAULT", state: t.state, fault: t.fault });
    }
    if (t.state !== 3) node.faultNotified = false;
    if (t.state !== 2 && node.jog) this.endJog(node);

    // 原点復帰・リミット
    const prevInput = node.prevInput;
    if (prevInput !== undefined) {
      if ((prevInput & 0x04) && !(t.inputStatus & 0x04)) {
        if (t.inputStatus & 0x08) this.onHomeDone(node);
        else if (t.inputStatus & 0x10) this.emitEvent({ nodeId: node.nodeId, event: "HOME_FAILED" });
      }
      if (!(prevInput & 0x20) && (t.inputStatus & 0x20)) {
        this.endJog(node);
        this.emitEvent({ nodeId: node.nodeId, event: "LIMIT_STOP" });
      }
    }

    // 移動完了
    if (node.move) {
      node.move.polls++;
      if (moving) node.move.sawMoving = true;
      else if (node.move.sawMoving || (t.status & 0x80) || node.move.polls >= 3) {
        node.move = undefined;
        this.emitEvent({ nodeId: node.nodeId, event: "MOVE_DONE" });
      }
    }

    // センサによる監視（§4.7.5）
    const j = t.joint;
    const joint = this.joint(node.nodeId);
    if (j.limitsEnabled && j.sensorJointDeg !== null && j.limitMinDeg !== null && j.limitMaxDeg !== null) {
      const out = j.sensorJointDeg < j.limitMinDeg - joint.sensorToleranceDeg || j.sensorJointDeg > j.limitMaxDeg + joint.sensorToleranceDeg;
      if (out && !node.exceeded) {
        node.exceeded = true;
        this.endJog(node);
        void this.writeQueued(node, REG.COMMAND, Uint8Array.of(CMD.ESTOP)).catch(() => undefined);
        this.log("error", "node", `出力軸センサの関節角度 ${j.sensorJointDeg.toFixed(2)}° が可動範囲外。ESTOP しました`, node.nodeId);
        this.emitEvent({ nodeId: node.nodeId, event: "SOFT_LIMIT_EXCEEDED", sensorJointDeg: j.sensorJointDeg });
      } else if (node.exceeded && j.sensorJointDeg >= j.limitMinDeg && j.sensorJointDeg <= j.limitMaxDeg) {
        node.exceeded = false;
        this.log("info", "node", "関節角度が可動範囲内に戻りました", node.nodeId);
      }
    } else if (node.exceeded && !j.limitsEnabled) {
      node.exceeded = false;
    }

    node.prevState = t.state;
    node.prevInput = t.inputStatus;
    node.telemetry = t;
    node.telemetryAt = Date.now();
    this.emit("telemetry", t);
    this.emitChanged();
  }

  /** 原点復帰の完了：POSITION=0 に再定義されるので未確定。センサが有効なら SYNC_POSITION を自動で送る（§4.7.3） */
  private onHomeDone(node: NodeRuntime): void {
    node.positionConfirmed = false;
    this.emitEvent({ nodeId: node.nodeId, event: "HOME_DONE" });
    void (async () => {
      try {
        const sensor = await this.readQueued(node, REG.SENSOR_STATUS, 1);
        if (!(sensor[0] & 0x01)) return;
        const result = await this.command(node, CMD.SYNC_POSITION);
        if (result.ok) node.positionConfirmed = true;
        this.log(result.ok ? "info" : "warn", "node", `原点復帰後の自動位置合わせ: ${result.ok ? "OK" : result.error}`, node.nodeId);
      } catch { /* 次の操作で利用者が SYNC_POSITION する */ }
    })();
  }

  // ───────────────────────── コマンド（§4.2・§4.7.4） ─────────────────────────

  private async run(node: NodeRuntime, command: string, args: unknown[], source: CommandSource): Promise<CommandResult> {
    const num = (i: number, integer = false): number => {
      const v = args[i];
      if (typeof v !== "number" || !Number.isFinite(v) || (integer && !Number.isInteger(v))) throw new RequestError("BAD_ARGS");
      return v;
    };
    const noArgs = (): void => { if (args.length) throw new RequestError("BAD_ARGS"); };
    const one = (): void => { if (args.length !== 1) throw new RequestError("BAD_ARGS"); };

    switch (command) {
      case "ENABLE": noArgs(); return this.command(node, CMD.ENABLE);
      case "DISABLE": noArgs(); this.endJog(node); return this.command(node, CMD.DISABLE);
      case "STOP": noArgs(); this.endJog(node); return this.command(node, CMD.STOP);
      case "CLEAR_FAULT": noArgs(); return this.command(node, CMD.CLEAR_FAULT);
      case "RESET_ELEC_ANGLE": noArgs(); return this.command(node, CMD.RESET_ELEC_ANGLE);
      case "HOME": {
        one();
        if (args[0] !== "NEG" && args[0] !== "POS") throw new RequestError("BAD_ARGS");
        return this.command(node, args[0] === "NEG" ? CMD.HOME_NEG : CMD.HOME_POS);
      }
      case "MOVE": case "MOVETO": case "MOVE_DEG": case "MOVETO_DEG": {
        one();
        const value = num(0, command === "MOVE" || command === "MOVETO");
        return this.move(node, command, value);
      }
      case "VEL": {
        one();
        return this.velocity(node, num(0, true), source);
      }
      case "SET_POSITION": {
        one();
        const steps = num(0, true);
        if (!fitsType("i32", steps)) throw new RequestError("BAD_ARGS");
        const result = resultOf(await this.writeQueued(node, REG.SET_POSITION, encodeValue("i32", steps)));
        if (result.ok) node.positionConfirmed = false;
        return result;
      }
      case "SYNC_POSITION": {
        noArgs();
        const result = await this.command(node, CMD.SYNC_POSITION);
        if (result.ok) { node.positionConfirmed = true; node.prevSensorSynced = true; }
        return result;
      }
      case "JOINT_ZERO_SET": noArgs(); return this.jointZeroSet(node);
      case "JOINT_CONFIG_GET": noArgs(); return { ok: true, joint: publicJoint(this.joint(node.nodeId)) };
      case "JOINT_CONFIG_SET": {
        one();
        if (!args[0] || typeof args[0] !== "object" || Array.isArray(args[0])) throw new RequestError("BAD_ARGS");
        return this.jointConfigSet(node, args[0] as Record<string, unknown>);
      }
      case "READ_SETTINGS": noArgs(); return { ok: true, settings: await this.refreshSettings(node) };
      case "WRITE_SETTING": {
        if (args.length !== 2 || typeof args[0] !== "string") throw new RequestError("BAD_ARGS");
        const reg = SETTING_REGISTERS.find(r => r.name === args[0]);
        const value = num(1, true);
        if (!reg || !fitsType(reg.type, value)) throw new RequestError(reg ? "INVALID" : "BAD_ARGS");
        const limit = this.joint(node.nodeId).currentLimitMa;
        if (CURRENT_SETTINGS.has(reg.name) && limit !== null && value > limit) {
          return { ok: false, error: "CURRENT_LIMIT", message: `${reg.name}=${value} mA は電流上限 ${limit} mA を超えています`, currentLimitMa: limit };
        }
        const result = resultOf(await this.writeQueued(node, reg.addr, encodeValue(reg.type, value)));
        if (result.ok && POSITION_SETTINGS.has(reg.name) && node.settings?.[reg.name] !== value) {
          node.positionConfirmed = false;
          this.log("warn", "node", `${reg.name} を変えたため位置を未確定にしました（SYNC_POSITION で確定）`, node.nodeId);
        }
        await this.refreshSettings(node).catch(() => undefined);
        return result;
      }
      case "SAVE_SETTINGS": {
        noArgs();
        const result = await this.enqueue(node, async () => {
          const r = resultOf(await this.writeReg(node, REG.COMMAND, Uint8Array.of(CMD.SAVE_SETTINGS)));
          node.pausedUntil = Date.now() + SAVE_PAUSE_MS; // Flash 消去中は受信を取りこぼしうる（§3.3）
          return r;
        });
        return result;
      }
      case "LOAD_SETTINGS": case "FACTORY_SETTINGS": {
        noArgs();
        const result = await this.command(node, command === "LOAD_SETTINGS" ? CMD.LOAD_SETTINGS : CMD.FACTORY_SETTINGS);
        const before = node.settings;
        const after = await this.refreshSettings(node).catch(() => undefined);
        if (after && before && [...POSITION_SETTINGS].some(k => before[k] !== after[k])) node.positionConfirmed = false;
        if (after) this.warnOverCurrentLimit(node, after);
        return result;
      }
      default:
        throw new RequestError("BAD_ARGS");
    }
  }

  private stepsPerRev(node: NodeRuntime): number | undefined {
    const s = node.settings;
    if (!s) return undefined;
    const n = s.GEAR_RATIO * s.STEPS_PER_REV * s.MICROSTEP;
    return n > 0 ? n : undefined;
  }

  private joint(nodeId: number): StoredJoint {
    return this.options.joints.get(nodeId);
  }

  /**
   * ステップ位置の関節角度 − センサの関節角度 [deg]（最新テレメトリ）。ソフトリミットはセンサ基準で判定するため、
   * ステップ位置から求めた角度からこの値を引いてセンサの角度を予測する。ギアのバックラッシュ・歪みで必ず生じる。
   * センサ無効・位置未確定など、どちらかが無いときは 0（ステップ位置で判定）。
   */
  private stepSensorOffsetDeg(node: NodeRuntime): number {
    const j = node.telemetry?.joint;
    return j && j.jointDeg !== null && j.sensorJointDeg !== null ? j.jointDeg - j.sensorJointDeg : 0;
  }

  private async move(node: NodeRuntime, command: string, value: number): Promise<CommandResult> {
    const joint = this.joint(node.nodeId);
    const n = this.stepsPerRev(node);
    if ((command === "MOVE_DEG" || command === "MOVETO_DEG") && !n) throw new RequestError("NOT_CONFIGURED");
    if (command === "MOVETO_DEG" && joint.zeroDeg === null) throw new RequestError("JOINT_NOT_CONFIGURED");

    let target: number; // 絶対 step（MOVE_ABS）または相対 step（MOVE_REL）
    let absolute: boolean;
    switch (command) {
      case "MOVE": target = value; absolute = false; break;
      case "MOVETO": target = value; absolute = true; break;
      case "MOVE_DEG": target = Math.round(value * n! / 360); absolute = false; break;
      default: target = Math.round((joint.zeroDeg! + value) * n! / 360); absolute = true; break;
    }
    if (!fitsType("i32", target)) throw new RequestError("BAD_ARGS");

    const checkLimits = joint.limitsEnabled || node.exceeded;
    const send = async (): Promise<number> => {
      if (checkLimits) {
        if (!node.positionConfirmed) throw new RequestError("POSITION_UNCONFIRMED");
        if (joint.zeroDeg === null || joint.limitMinDeg === null || joint.limitMaxDeg === null || !n) {
          throw new RequestError(n ? "JOINT_NOT_CONFIGURED" : "NOT_CONFIGURED");
        }
        // 相対移動は送る直前の POSITION から目標を決めて判定する
        const current = absolute ? 0 : decodeValue("i32", await this.readReg(node, REG.POSITION, 4));
        const finalSteps = absolute ? target : current + target;
        // 判定はセンサ基準（§4.7.4）: ステップ位置の目標を、今のステップ位置とセンサのずれ分だけずらした関節角度で比べる
        const targetJoint = finalSteps * 360 / n - joint.zeroDeg - this.stepSensorOffsetDeg(node);
        if (targetJoint < joint.limitMinDeg || targetJoint > joint.limitMaxDeg) {
          throw Object.assign(new RequestError("SOFT_LIMIT"), {
            limitMinDeg: joint.limitMinDeg, limitMaxDeg: joint.limitMaxDeg, targetDeg: round3(targetJoint)
          });
        }
      }
      return this.writeReg(node, absolute ? REG.MOVE_ABS : REG.MOVE_REL, encodeValue("i32", target));
    };
    try {
      const result = resultOf(await this.enqueue(node, send));
      if (result.ok) node.move = { sawMoving: false, polls: 0 };
      return result;
    } catch (error) {
      if (error instanceof RequestError && error.code === "SOFT_LIMIT") {
        const e = error as RequestError & { limitMinDeg: number; limitMaxDeg: number; targetDeg: number };
        return { ok: false, error: "SOFT_LIMIT", limitMinDeg: e.limitMinDeg, limitMaxDeg: e.limitMaxDeg, targetDeg: e.targetDeg };
      }
      throw error;
    }
  }

  private async velocity(node: NodeRuntime, speed: number, source: CommandSource): Promise<CommandResult> {
    if (!fitsType("i32", speed)) throw new RequestError("BAD_ARGS");
    if (speed === 0) {
      this.endJog(node);
      return resultOf(await this.writeQueued(node, REG.RUN_SPEED, encodeValue("i32", 0)));
    }
    const joint = this.joint(node.nodeId);
    const n = this.stepsPerRev(node);
    const checkLimits = joint.limitsEnabled || node.exceeded;
    try {
      const code = await this.enqueue(node, async () => {
        if (checkLimits) {
          if (!node.positionConfirmed) throw new RequestError("POSITION_UNCONFIRMED");
          if (joint.zeroDeg === null || joint.limitMinDeg === null || joint.limitMaxDeg === null || !n) throw new RequestError("JOINT_NOT_CONFIGURED");
          const current = decodeValue("i32", await this.readReg(node, REG.POSITION, 4)) * 360 / n - joint.zeroDeg - this.stepSensorOffsetDeg(node);
          const blocked = speed > 0 ? current >= joint.limitMaxDeg - joint.marginDeg : current <= joint.limitMinDeg + joint.marginDeg;
          if (blocked) {
            throw Object.assign(new RequestError("SOFT_LIMIT"), {
              limitMinDeg: joint.limitMinDeg, limitMaxDeg: joint.limitMaxDeg, targetDeg: round3(current)
            });
          }
        }
        return this.writeReg(node, REG.RUN_SPEED, encodeValue("i32", speed));
      });
      const result = resultOf(code);
      if (result.ok) {
        if (node.jog) { node.jog.velocity = speed; node.jog.source = source; }
        else if (checkLimits) this.beginJogWatch(node, speed, source);
        else node.jog = { velocity: speed, source, busy: false };
        node.move = undefined;
      }
      return result;
    } catch (error) {
      if (error instanceof RequestError && error.code === "SOFT_LIMIT") {
        const e = error as RequestError & { limitMinDeg: number; limitMaxDeg: number; targetDeg: number };
        return { ok: false, error: "SOFT_LIMIT", limitMinDeg: e.limitMinDeg, limitMaxDeg: e.limitMaxDeg, targetDeg: e.targetDeg };
      }
      throw error;
    }
  }

  /** ジョグ中は 20 ms 周期で POSITION・SPEED を読み、停止予測位置が限界−余裕に達したら STOP（§4.7.4） */
  private beginJogWatch(node: NodeRuntime, velocity: number, source: CommandSource): void {
    const timer = setInterval(() => {
      const jog = node.jog;
      if (!jog || jog.busy || !node.connected) return;
      jog.busy = true;
      void this.enqueue(node, async () => {
        const joint = this.joint(node.nodeId);
        const n = this.stepsPerRev(node);
        const decel = node.settings?.DECEL ?? 0;
        if (!n || joint.zeroDeg === null || joint.limitMinDeg === null || joint.limitMaxDeg === null || decel <= 0) return;
        const position = decodeValue("i32", await this.readReg(node, REG.POSITION, 4));
        const speed = decodeValue("i32", await this.readReg(node, REG.SPEED, 4));
        const stopSteps = position + Math.sign(speed) * (speed * speed) / (2 * decel);
        const stopJoint = stopSteps * 360 / n - joint.zeroDeg - this.stepSensorOffsetDeg(node);
        const dir = Math.sign(speed || jog.velocity);
        const hit = dir > 0 ? stopJoint >= joint.limitMaxDeg - joint.marginDeg : stopJoint <= joint.limitMinDeg + joint.marginDeg;
        if (hit) {
          await this.writeReg(node, REG.COMMAND, Uint8Array.of(CMD.STOP));
          this.endJog(node);
          this.log("warn", "node", `ソフトリミット手前でジョグを停止（予測 ${stopJoint.toFixed(2)}°）`, node.nodeId);
          this.emitEvent({ nodeId: node.nodeId, event: "SOFT_LIMIT_STOP" });
        }
      }).catch(() => undefined).finally(() => { if (node.jog) node.jog.busy = false; });
    }, this.settings.jogPeriodMs);
    node.jog = { velocity, source, timer, busy: false };
  }

  private endJog(node: NodeRuntime): void {
    if (!node.jog) return;
    if (node.jog.timer) clearInterval(node.jog.timer);
    node.jog = undefined;
  }

  private async jointZeroSet(node: NodeRuntime): Promise<CommandResult> {
    const st = await this.readQueued(node, REG.STATE, 4);
    if (st[2] & 0x01) throw new RequestError("REJECTED", "動作中は設定できません");
    const sn = await this.readQueued(node, REG.CONFIG_STATUS, 6);
    const shaft = decodeValue("i16", sn, 4);
    if (!(sn[1] & 0x01) || shaft === SHAFT_ANGLE_INVALID) throw new RequestError("REJECTED", "出力軸センサが無効です");
    const settings = node.settings ?? await this.refreshSettings(node);
    const joint = this.joint(node.nodeId);
    const next: StoredJoint = {
      ...joint, zeroDeg: shaft / 100, recordedSensorOffset: settings.SENSOR_OFFSET, recordedSensorDir: settings.FLAGS & 0x04
    };
    const invalid = validateJoint(next);
    if (invalid) {
      if (joint.limitsEnabled) throw new RequestError("INVALID_JOINT_CONFIG", invalid);
      next.limitsEnabled = false;
    }
    this.options.joints.set(node.nodeId, next);
    return { ok: true, joint: publicJoint(next) };
  }

  private async jointConfigSet(node: NodeRuntime, input: Record<string, unknown>): Promise<CommandResult> {
    const current = this.joint(node.nodeId);
    const pick = (key: keyof JointConfig): number | null => {
      if (!(key in input)) return current[key] as number | null;
      const v = input[key];
      if (v === null) return null;
      if (typeof v !== "number" || !Number.isFinite(v)) throw new RequestError("BAD_ARGS");
      return v;
    };
    const next: StoredJoint = {
      ...current,
      zeroDeg: pick("zeroDeg"),
      limitMinDeg: pick("limitMinDeg"),
      limitMaxDeg: pick("limitMaxDeg"),
      marginDeg: pick("marginDeg") ?? current.marginDeg,
      sensorToleranceDeg: pick("sensorToleranceDeg") ?? current.sensorToleranceDeg,
      limitsEnabled: "limitsEnabled" in input ? input.limitsEnabled === true : current.limitsEnabled,
      currentLimitMa: pick("currentLimitMa")
    };
    const invalid = validateJoint(next);
    if (invalid) return { ok: false, error: "INVALID_JOINT_CONFIG", message: invalid };
    if (next.zeroDeg !== current.zeroDeg) {
      if (next.zeroDeg === null) { next.recordedSensorOffset = undefined; next.recordedSensorDir = undefined; }
      else {
        const settings = node.settings ?? await this.refreshSettings(node);
        next.recordedSensorOffset = settings.SENSOR_OFFSET;
        next.recordedSensorDir = settings.FLAGS & 0x04;
      }
    }
    this.options.joints.set(node.nodeId, next);
    if (!next.limitsEnabled && current.limitsEnabled) this.log("warn", "node", "ソフトリミットを無効にしました", node.nodeId);
    if (next.currentLimitMa !== current.currentLimitMa) {
      this.log("info", "node", `電流上限を ${next.currentLimitMa === null ? "なし" : `${next.currentLimitMa} mA`} にしました`, node.nodeId);
      if (node.settings) this.warnOverCurrentLimit(node, node.settings);
    }
    return { ok: true, joint: publicJoint(next) };
  }

  /** 電流上限を超える RUN_CURRENT・HOLD_CURRENT がノードに設定されていたら警告する（ノード側の値は変えない） */
  private warnOverCurrentLimit(node: NodeRuntime, settings: Record<string, number>): void {
    const limit = this.joint(node.nodeId).currentLimitMa;
    if (limit === null) return;
    for (const name of CURRENT_SETTINGS) {
      if (settings[name] > limit) this.log("warn", "node", `${name}=${settings[name]} mA が電流上限 ${limit} mA を超えています。上限以下に書き直してください`, node.nodeId);
    }
  }

  // ───────────────────────── 通知 ─────────────────────────

  private emitEvent(event: NodeEvent): void {
    this.log(event.event === "MOVE_DONE" || event.event === "HOME_DONE" ? "info" : "warn", "node", `イベント ${event.event}`, event.nodeId);
    this.emit("event", event);
  }

  private emitNodesChanged(): void {
    this.emit("nodesChanged", this.adapterConnected ? "connected" : "disconnected", this.connectedNodes());
    this.emitChanged();
  }

  private emitChanged(): void {
    this.emit("changed");
  }

  private log(level: LogEntry["level"], source: LogEntry["source"], text: string, nodeId?: number): void {
    this.emit("log", { timestamp: Date.now(), level, source, text, ...(nodeId === undefined ? {} : { nodeId }) } satisfies LogEntry);
  }
}

function resultOf(code: number): CommandResult {
  return code === 0 ? { ok: true } : { ok: false, error: CMD_RESULT_NAMES[code] ?? "FAILED" };
}

/** SHAFT_ANGLE の無効値 0x8000 を i16 で読んだ値 */
const SHAFT_ANGLE_INVALID = -0x8000;

function normalize180(deg: number): number {
  return ((deg + 540) % 360 + 360) % 360 - 180;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function sanitizeNames(names: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (let id = 0; id <= 7; id++) {
    const name = String(names[String(id)] ?? "").trim().slice(0, 16);
    if (name) result[String(id)] = name;
  }
  return result;
}
