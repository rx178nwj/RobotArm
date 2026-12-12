import { EventEmitter } from "node:events";
import net from "node:net";
import { CONTROL_COMMANDS } from "../../shared/node-defs";
import type {
  CommandResult,
  ControlEvent,
  EstopResult,
  JointConfig,
  JointTelemetry,
  LinkState,
  NodeConnection,
  NodeTelemetry
} from "../../shared/types";

export const CONTROL_APP_PIPE_PATH = "\\\\.\\pipe\\robotarm-control-app";

/** 制御アプリ IPC 0.3 クライアント（CONTROL_APP_REQUIREMENTS.md §5.1） */
export interface ControlAppClient extends EventEmitter {
  readonly connected: boolean;
  readonly adapter: LinkState;
  readonly nodes: NodeConnection[];
  sendCommand(nodeId: number, command: string, args?: unknown[]): Promise<CommandResult>;
  sendEstop(): Promise<EstopResult>;
  on(event: "connectionChanged", listener: (connected: boolean) => void): this;
  on(event: "nodesChanged", listener: (adapter: LinkState, nodes: NodeConnection[]) => void): this;
  on(event: "controlEvent", listener: (event: ControlEvent) => void): this;
  on(event: "telemetry", listener: (telemetry: NodeTelemetry) => void): this;
  on(event: "frame", listener: (direction: "send" | "recv", frame: Record<string, unknown>) => void): this;
}

interface ClientOptions {
  pipePath?: string;
  reconnectIntervalMs?: number;
  requestTimeoutMs?: number;
  autoStart?: boolean;
}

interface PendingRequest {
  resolve: (value: Record<string, unknown>) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

const COMMANDS = new Set<string>(CONTROL_COMMANDS);

export class NamedPipeControlAppClient extends EventEmitter implements ControlAppClient {
  private socket?: net.Socket;
  private retryTimer?: NodeJS.Timeout;
  private receiveBuffer = "";
  private nextRequestId = 1;
  private connecting = false;
  private stopped = false;
  private connectedState = false;
  private adapterState: LinkState = "unknown";
  private nodesState: NodeConnection[] = [];
  private readonly pending = new Map<number, PendingRequest>();
  private readonly pipePath: string;
  private readonly reconnectIntervalMs: number;
  private readonly requestTimeoutMs: number;

  constructor(options: ClientOptions = {}) {
    super();
    this.pipePath = options.pipePath ?? CONTROL_APP_PIPE_PATH;
    this.reconnectIntervalMs = options.reconnectIntervalMs ?? 3000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 6000;
    if (options.autoStart !== false) this.start();
  }

  get connected(): boolean { return this.connectedState; }
  get adapter(): LinkState { return this.adapterState; }
  get nodes(): NodeConnection[] { return this.nodesState; }

  start(): void {
    if (!this.stopped && (this.connectedState || this.connecting)) return;
    this.stopped = false;
    this.clearRetry();
    this.connecting = true;
    const socket = net.connect({ path: this.pipePath });
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      if (this.socket !== socket) return;
      this.connecting = false;
      this.receiveBuffer = "";
      this.setConnected(true);
    });
    socket.on("data", chunk => {
      if (this.socket === socket) this.handleData(String(chunk));
    });
    socket.on("error", () => {
      // 接続失敗でも close が来るので、再試行は close で予約する
    });
    socket.on("close", () => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.connecting = false;
      this.receiveBuffer = "";
      this.setConnected(false);
      this.rejectPending(new Error("制御アプリとのIPC接続が切れました"));
      this.scheduleRetry();
    });
  }

  close(): void {
    this.stopped = true;
    this.clearRetry();
    const socket = this.socket;
    this.socket = undefined;
    this.connecting = false;
    this.receiveBuffer = "";
    socket?.destroy();
    this.setConnected(false);
    this.rejectPending(new Error("制御アプリIPCクライアントを閉じました"));
  }

  async sendCommand(nodeId: number, command: string, args?: unknown[]): Promise<CommandResult> {
    if (!Number.isInteger(nodeId) || nodeId < 0 || nodeId > 7) throw new Error("ノードIDは0〜7です");
    if (!COMMANDS.has(command)) throw new Error(`未対応のコマンドです: ${command}`);
    if (args !== undefined && !Array.isArray(args)) throw new Error("引数は配列で指定してください");
    const response = await this.request({
      type: "command",
      nodeId,
      command,
      ...(args === undefined ? {} : { args })
    });
    if (response.type !== "result" || typeof response.ok !== "boolean") {
      throw new Error("制御アプリの応答形式が不正です");
    }
    return parseCommandResult(response);
  }

  async sendEstop(): Promise<EstopResult> {
    const response = await this.request({ type: "estop" });
    if (response.type !== "estop_result" || !Array.isArray(response.results)) {
      throw new Error("制御アプリのESTOP応答形式が不正です");
    }
    return {
      results: response.results.flatMap(item => {
        if (!isRecord(item) || !Number.isInteger(item.nodeId) || typeof item.ok !== "boolean") return [];
        return [{
          nodeId: item.nodeId as number,
          ok: item.ok,
          ...(typeof item.error === "string" ? { error: item.error } : {})
        }];
      })
    };
  }

  private request(frame: Record<string, unknown>): Promise<Record<string, unknown>> {
    const socket = this.socket;
    if (!this.connectedState || !socket || socket.destroyed || !socket.writable) {
      return Promise.reject(new Error("制御アプリに接続していません"));
    }
    const id = this.nextRequestId++;
    if (this.nextRequestId > Number.MAX_SAFE_INTEGER) this.nextRequestId = 1;
    const full = { id, ...frame };
    this.emit("frame", "send", full);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("制御アプリの応答がタイムアウトしました"));
      }, this.requestTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      socket.write(`${JSON.stringify(full)}\n`, error => {
        if (!error) return;
        const pending = this.pending.get(id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(id);
        pending.reject(error);
      });
    });
  }

  private handleData(chunk: string): void {
    this.receiveBuffer += chunk;
    let newline = this.receiveBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.receiveBuffer.slice(0, newline).trim();
      this.receiveBuffer = this.receiveBuffer.slice(newline + 1);
      if (line) this.handleFrame(line);
      newline = this.receiveBuffer.indexOf("\n");
    }
  }

  private handleFrame(line: string): void {
    let frame: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed) || Array.isArray(parsed)) return;
      frame = parsed;
    } catch {
      return; // 不正な JSON は捨てる（§5 堅牢性）
    }
    this.emit("frame", "recv", frame);
    if (frame.type === "telemetry") {
      const telemetry = parseTelemetryFrame(frame);
      if (telemetry) this.emit("telemetry", telemetry);
      return;
    }
    if (frame.type === "event") {
      const event = parseEventFrame(frame);
      if (event) this.emit("controlEvent", event);
      return;
    }
    if (frame.type === "connection_changed") {
      const parsed = parseConnectionChanged(frame);
      if (parsed) this.setNodes(parsed.adapter, parsed.nodes);
      return;
    }
    if (typeof frame.id !== "number" || !Number.isSafeInteger(frame.id)) return;
    const pending = this.pending.get(frame.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(frame.id);
    pending.resolve(frame);
  }

  private setConnected(connected: boolean): void {
    if (!connected) this.setNodes("unknown", []);
    if (this.connectedState === connected) return;
    this.connectedState = connected;
    this.emit("connectionChanged", connected);
  }

  private setNodes(adapter: LinkState, nodes: NodeConnection[]): void {
    const same = adapter === this.adapterState
      && JSON.stringify(nodes) === JSON.stringify(this.nodesState);
    this.adapterState = adapter;
    this.nodesState = nodes;
    if (!same) this.emit("nodesChanged", adapter, nodes);
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private scheduleRetry(): void {
    if (this.stopped || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.start();
    }, this.reconnectIntervalMs);
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }
}

export function parseCommandResult(frame: Record<string, unknown>): CommandResult {
  const result: CommandResult = { ok: frame.ok === true };
  if (typeof frame.error === "string") result.error = frame.error;
  if (typeof frame.message === "string") result.message = frame.message;
  if (isRecord(frame.settings)) {
    const settings: Record<string, number> = {};
    for (const [name, value] of Object.entries(frame.settings)) {
      if (typeof value === "number" && Number.isFinite(value)) settings[name] = value;
    }
    result.settings = settings;
  }
  if (isRecord(frame.joint)) result.joint = parseJointConfig(frame.joint);
  for (const key of ["limitMinDeg", "limitMaxDeg", "targetDeg", "currentLimitMa"] as const) {
    if (typeof frame[key] === "number") result[key] = frame[key] as number;
  }
  return result;
}

export function parseJointConfig(value: Record<string, unknown>): JointConfig {
  return {
    zeroDeg: nullableNumber(value.zeroDeg),
    limitMinDeg: nullableNumber(value.limitMinDeg),
    limitMaxDeg: nullableNumber(value.limitMaxDeg),
    limitsEnabled: value.limitsEnabled === true,
    marginDeg: nullableNumber(value.marginDeg) ?? 1.0,
    sensorToleranceDeg: nullableNumber(value.sensorToleranceDeg) ?? 2.0,
    currentLimitMa: nullableNumber(value.currentLimitMa)
  };
}

export function parseConnectionChanged(
  frame: Record<string, unknown>
): { adapter: LinkState; nodes: NodeConnection[] } | undefined {
  const adapter: LinkState = frame.adapter === "connected" ? "connected"
    : frame.adapter === "disconnected" ? "disconnected" : "unknown";
  if (!Array.isArray(frame.nodes)) return { adapter, nodes: [] };
  const nodes: NodeConnection[] = [];
  for (const item of frame.nodes) {
    if (!isRecord(item) || !isNodeId(item.nodeId)) continue;
    nodes.push({
      nodeId: item.nodeId,
      ...(typeof item.fwVersion === "string" ? { fwVersion: item.fwVersion } : {})
    });
  }
  nodes.sort((a, b) => a.nodeId - b.nodeId);
  return { adapter, nodes: adapter === "connected" ? nodes : [] };
}

export function parseEventFrame(frame: Record<string, unknown>): ControlEvent | undefined {
  if (!isNodeId(frame.nodeId) || typeof frame.event !== "string") return undefined;
  const { type: _type, ...rest } = frame;
  return { ...rest, nodeId: frame.nodeId, event: frame.event } as ControlEvent;
}

/** `telemetry` フレームを型に落とす。必須の生値が欠けていれば捨てる。未知のフィールドは無視する。 */
export function parseTelemetryFrame(frame: Record<string, unknown>, now = Date.now()): NodeTelemetry | undefined {
  if (!isNodeId(frame.nodeId)) return undefined;
  const required = ["state", "fault", "status", "position", "speed"] as const;
  if (required.some(key => typeof frame[key] !== "number" || !Number.isFinite(frame[key]))) return undefined;
  const sensor = isRecord(frame.sensor) ? frame.sensor : {};
  return {
    nodeId: frame.nodeId,
    state: frame.state as number,
    fault: frame.fault as number,
    status: frame.status as number,
    cmdResult: nullableNumber(frame.cmdResult) ?? 0,
    position: frame.position as number,
    speed: frame.speed as number,
    vmMv: nullableNumber(frame.vmMv),
    boardTempC: nullableNumber(frame.boardTempC),
    mcuTempC: nullableNumber(frame.mcuTempC),
    configStatus: nullableNumber(frame.configStatus) ?? 0,
    sensor: {
      status: nullableNumber(sensor.status) ?? 0,
      raw: nullableNumber(sensor.raw),
      shaftDeg: nullableNumber(sensor.shaftDeg)
    },
    inputStatus: nullableNumber(frame.inputStatus) ?? 0,
    encCount: nullableNumber(frame.encCount),
    posDeg: nullableNumber(frame.posDeg),
    deviationDeg: nullableNumber(frame.deviationDeg),
    joint: isRecord(frame.joint) ? parseJointTelemetry(frame.joint) : null,
    receivedAt: now
  };
}

function parseJointTelemetry(value: Record<string, unknown>): JointTelemetry {
  return {
    zeroSet: value.zeroSet === true,
    zeroDeg: nullableNumber(value.zeroDeg),
    positionConfirmed: value.positionConfirmed === true,
    limitsEnabled: value.limitsEnabled === true,
    limitMinDeg: nullableNumber(value.limitMinDeg),
    limitMaxDeg: nullableNumber(value.limitMaxDeg),
    jointDeg: nullableNumber(value.jointDeg),
    sensorJointDeg: nullableNumber(value.sensorJointDeg)
  };
}

function nullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isNodeId(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 7;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
