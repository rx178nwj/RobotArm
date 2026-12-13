import { SETTING_NAMES } from "../shared/node-defs";
import type {
  AxisMapping,
  AxisView,
  CommandRequest,
  CommandResult,
  ControlEvent,
  EstopResult,
  IpcLogEntry,
  JointConfig,
  LinkState,
  MonitorEvent,
  MonitorSettings,
  MonitorSnapshot,
  NodeConnection,
  NodeTelemetry
} from "../shared/types";
import type { ControlAppClient } from "./adapters/control-app-client";

/** 受信がこれより古いテレメトリは「古い値」として表示する */
export const STALE_MS = 1000;
const PUBLISH_INTERVAL_MS = 100;

export interface MonitorCallbacks {
  snapshot(snapshot: MonitorSnapshot): void;
  event(event: MonitorEvent): void;
  log(entry: IpcLogEntry): void;
  telemetry?(telemetry: NodeTelemetry, axis: AxisMapping | undefined): void;
  command?(request: CommandRequest, nodeId: number | undefined, result: CommandResult | Error): void;
}

interface SettingsSource {
  get(): MonitorSettings;
}

/**
 * 制御アプリ IPC から受け取ったノード単位の情報を論理軸単位にまとめ、
 * 論理軸→ノードIDの変換をしてコマンドを中継する（旧 DeviceManager の置き換え）。
 */
export class MonitorService {
  private readonly telemetry = new Map<number, NodeTelemetry>();
  private readonly nodeSettings = new Map<number, Record<string, number>>();
  private readonly jointConfigs = new Map<number, JointConfig>();
  private readonly refreshing = new Set<number>();
  private connectedNodes = new Map<number, NodeConnection>();
  private dirty = true;
  private timer?: NodeJS.Timeout;
  private logTelemetry = false;
  /** quiet 指定の executeCommand の実行中（送信フレームを同期的に判別する） */
  private quietSend = 0;
  private readonly quietIds = new Set<number>();

  constructor(
    private readonly client: ControlAppClient,
    private readonly settings: SettingsSource,
    private readonly callbacks: MonitorCallbacks,
    private readonly now: () => number = Date.now
  ) {
    client.on("connectionChanged", connected => {
      this.log("info", "connection", connected ? "制御アプリに接続しました" : "制御アプリとの接続が切れました（再接続を試行中）");
      this.markDirty();
    });
    client.on("nodesChanged", (adapter, nodes) => this.onNodesChanged(adapter, nodes));
    client.on("telemetry", telemetry => this.onTelemetry(telemetry));
    client.on("controlEvent", event => this.onControlEvent(event));
    client.on("frame", (direction, frame) => {
      if (frame.type === "telemetry" && !this.logTelemetry) return;
      // quiet 指定の送信（sendCommand 内で同期的に "send" が出る）とその成功応答はログに出さない
      const id = (frame as { id?: unknown }).id;
      if (direction === "send" && this.quietSend > 0 && frame.type === "command" && typeof id === "number") {
        if (this.quietIds.size > 1000) this.quietIds.clear(); // 応答が来なかった id の取り残し対策
        this.quietIds.add(id);
        return;
      }
      if (direction === "recv" && typeof id === "number" && this.quietIds.delete(id) && (frame as { ok?: unknown }).ok === true) return;
      const kind = frame.type === "telemetry" ? "telemetry"
        : frame.type === "event" ? "event"
          : frame.type === "connection_changed" ? "connection"
            : frame.type === "estop" || frame.type === "estop_result" ? "estop"
              : direction === "send" ? "command" : "result";
      this.log(direction, kind, JSON.stringify(frame));
    });
  }

  start(): void {
    if (this.timer) return;
    let ticks = 0;
    this.timer = setInterval(() => {
      ticks++;
      // 受信が止まったことを「古い値」表示へ反映するため、変化がなくても 500 ms ごとに送る
      if (this.dirty || ticks % 5 === 0) this.publish();
    }, PUBLISH_INTERVAL_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  setTelemetryLogging(enabled: boolean): void {
    this.logTelemetry = enabled;
  }

  markDirty(): void {
    this.dirty = true;
  }

  publish(): void {
    this.dirty = false;
    this.callbacks.snapshot(this.getSnapshot());
  }

  getSnapshot(): MonitorSnapshot {
    const now = this.now();
    const pipe = this.client.connected;
    const settings = this.settings.get();
    const axes: AxisView[] = settings.axisMapping.map(mapping => {
      const base = { axisId: mapping.axisId, label: mapping.label };
      if (mapping.nodeId === undefined) return { ...base, link: "unassigned", stale: true };
      const nodeId = mapping.nodeId;
      const connection = this.connectedNodes.get(nodeId);
      const telemetry = this.telemetry.get(nodeId);
      const linked = pipe && connection !== undefined;
      return {
        ...base,
        nodeId,
        link: linked ? "connected" : "disconnected",
        stale: !linked || !telemetry || now - telemetry.receivedAt > STALE_MS,
        ...(telemetry ? { telemetry } : {}),
        ...(this.nodeSettings.has(nodeId) ? { settings: this.nodeSettings.get(nodeId) } : {}),
        ...(this.jointConfigs.has(nodeId) ? { jointConfig: this.jointConfigs.get(nodeId) } : {}),
        ...(connection?.fwVersion ? { fwVersion: connection.fwVersion } : {})
      };
    });
    return {
      timestamp: now,
      connection: {
        pipe,
        adapter: pipe ? this.client.adapter : "unknown",
        nodes: pipe ? [...this.connectedNodes.values()] : []
      },
      axes
    };
  }

  /** マッピングに関係なく、接続中ノードの設定一覧（マッピング画面の取り違え確認用、F-RAM-MAP-01） */
  getNodeSummaries(): Array<NodeConnection & { settings?: Record<string, number> }> {
    return [...this.connectedNodes.values()].map(node => ({
      ...node,
      ...(this.nodeSettings.has(node.nodeId) ? { settings: this.nodeSettings.get(node.nodeId) } : {})
    }));
  }

  /**
   * @param options.quiet 成功時はイベントログ・IPC ログに残さない（DH Lab からの MOVETO_DEG 連続送信用。失敗は残す）
   */
  async executeCommand(request: CommandRequest, options: { quiet?: boolean } = {}): Promise<CommandResult> {
    const mapping = this.settings.get().axisMapping.find(m => m.axisId === request.axisId);
    let nodeId: number | undefined;
    try {
      if (!mapping) throw new Error(`論理軸 ${request.axisId} がありません`);
      if (mapping.nodeId === undefined) throw new Error(`${mapping.label} にノードが割り当てられていません`);
      nodeId = mapping.nodeId;
      validateArgs(request);
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.callbacks.command?.(request, nodeId, failure);
      throw failure;
    }
    if (!this.client.connected) {
      const result = { ok: false, error: "NOT_CONNECTED", message: "制御アプリ未接続" };
      this.callbacks.command?.(request, nodeId, result);
      return result;
    }
    if (!this.connectedNodes.has(nodeId)) {
      const result = { ok: false, error: "NOT_CONNECTED", message: `ノード ${nodeId} は未接続です` };
      this.callbacks.command?.(request, nodeId, result);
      return result;
    }
    try {
      if (options.quiet) this.quietSend++;
      let pending: Promise<CommandResult>;
      try { pending = this.client.sendCommand(nodeId, request.command, request.args); }
      finally { if (options.quiet) this.quietSend--; }
      const result = await pending;
      if (!options.quiet || !result.ok) this.callbacks.command?.(request, nodeId, result);
      this.afterCommand(nodeId, request, result);
      return result;
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.callbacks.command?.(request, nodeId, failure);
      throw failure;
    }
  }

  async estop(): Promise<EstopResult> {
    return this.client.sendEstop();
  }

  /** 設定レジスタと関節設定を読み直す（ノード接続時・起動時、F-RAM-PARAM-01） */
  async refreshNode(nodeId: number): Promise<void> {
    if (this.refreshing.has(nodeId) || !this.client.connected) return;
    this.refreshing.add(nodeId);
    try {
      const settings = await this.client.sendCommand(nodeId, "READ_SETTINGS").catch(() => undefined);
      if (settings?.ok && settings.settings) this.nodeSettings.set(nodeId, settings.settings);
      const joint = await this.client.sendCommand(nodeId, "JOINT_CONFIG_GET").catch(() => undefined);
      if (joint?.ok && joint.joint) this.jointConfigs.set(nodeId, joint.joint);
      this.markDirty();
    } finally {
      this.refreshing.delete(nodeId);
    }
  }

  private afterCommand(nodeId: number, request: CommandRequest, result: CommandResult): void {
    if (!result.ok) return;
    switch (request.command) {
      case "READ_SETTINGS":
        if (result.settings) this.nodeSettings.set(nodeId, result.settings);
        break;
      case "JOINT_CONFIG_GET":
        if (result.joint) this.jointConfigs.set(nodeId, result.joint);
        break;
      case "WRITE_SETTING":
      case "LOAD_SETTINGS":
      case "FACTORY_SETTINGS":
      case "JOINT_CONFIG_SET":
      case "JOINT_ZERO_SET":
        void this.refreshNode(nodeId);
        return;
      default:
        return;
    }
    this.markDirty();
  }

  private onNodesChanged(adapter: LinkState, nodes: NodeConnection[]): void {
    const previous = this.connectedNodes;
    this.connectedNodes = new Map(nodes.map(node => [node.nodeId, node]));
    const list = nodes.map(node => `${node.nodeId}${node.fwVersion ? `(v${node.fwVersion})` : ""}`).join(", ");
    this.log("info", "connection", `アダプタ: ${adapter} / ノード: ${list || "なし"}`);
    for (const node of nodes) {
      if (!previous.has(node.nodeId)) void this.refreshNode(node.nodeId);
    }
    this.markDirty();
  }

  private onTelemetry(telemetry: NodeTelemetry): void {
    const stamped = { ...telemetry, receivedAt: this.now() };
    this.telemetry.set(telemetry.nodeId, stamped);
    this.markDirty();
    if (this.callbacks.telemetry) {
      const mapping = this.settings.get().axisMapping.find(m => m.nodeId === telemetry.nodeId);
      this.callbacks.telemetry(stamped, mapping);
    }
  }

  private onControlEvent(event: ControlEvent): void {
    const mapping = this.settings.get().axisMapping.find(m => m.nodeId === event.nodeId);
    this.callbacks.event({
      ...event,
      timestamp: this.now(),
      ...(mapping ? { axisId: mapping.axisId, axisLabel: mapping.label } : {})
    });
    if (event.event === "JOINT_ZERO_INVALIDATED") void this.refreshNode(event.nodeId);
  }

  private log(direction: IpcLogEntry["direction"], kind: IpcLogEntry["kind"], text: string): void {
    this.callbacks.log({ timestamp: this.now(), direction, kind, text });
  }
}

/** 引数の型と個数の確認。値の範囲はノード・制御アプリが判定する（ここでは丸めない）。 */
export function validateArgs(request: CommandRequest): void {
  const args = request.args ?? [];
  const finite = (index: number, label: string): void => {
    if (typeof args[index] !== "number" || !Number.isFinite(args[index])) throw new Error(`${label}は数値で指定してください`);
  };
  const integer = (index: number, label: string): void => {
    finite(index, label);
    if (!Number.isInteger(args[index])) throw new Error(`${label}は整数で指定してください`);
  };
  switch (request.command) {
    case "HOME":
      if (args.length !== 1 || (args[0] !== "NEG" && args[0] !== "POS")) throw new Error("原点復帰の方向は NEG か POS です");
      return;
    case "MOVE":
    case "MOVETO":
    case "SET_POSITION":
      if (args.length !== 1) throw new Error("ステップ数を1つ指定してください");
      integer(0, "ステップ数");
      return;
    case "VEL":
      if (args.length !== 1) throw new Error("速度を1つ指定してください");
      integer(0, "速度");
      return;
    case "MOVE_DEG":
    case "MOVETO_DEG":
      if (args.length !== 1) throw new Error("角度を1つ指定してください");
      finite(0, "角度");
      return;
    case "WRITE_SETTING":
      if (args.length !== 2 || typeof args[0] !== "string" || !SETTING_NAMES.includes(args[0])) {
        throw new Error("WRITE_SETTING は [レジスタ名, 値] で指定してください");
      }
      integer(1, String(args[0]));
      return;
    case "JOINT_CONFIG_SET":
      if (args.length !== 1 || !args[0] || typeof args[0] !== "object") throw new Error("関節設定の形式が不正です");
      return;
    default:
      if (args.length !== 0) throw new Error(`${request.command} は引数を取りません`);
  }
}
