// IPC 0.3（CAN 構成）の型定義。正は design/CONTROL_APP_REQUIREMENTS.md 0.4 §3.2・§4・§5。
import type { ControlCommand } from "./node-defs";

export type { ControlCommand };

/** 制御アプリの `telemetry` フレーム（§4.5）。生値はレジスタ値そのまま、無効値は null。 */
export interface NodeTelemetry {
  nodeId: number;
  state: number;
  fault: number;
  status: number;
  cmdResult: number;
  position: number;
  speed: number;
  vmMv: number | null;
  boardTempC: number | null;
  mcuTempC: number | null;
  configStatus: number;
  sensor: {
    status: number;
    raw: number | null;
    shaftDeg: number | null;
  };
  inputStatus: number;
  encCount: number | null;
  posDeg: number | null;
  deviationDeg: number | null;
  joint: JointTelemetry | null;
  /** 本アプリが受信した時刻（ms） */
  receivedAt: number;
}

export interface JointTelemetry {
  zeroSet: boolean;
  zeroDeg: number | null;
  positionConfirmed: boolean;
  limitsEnabled: boolean;
  limitMinDeg: number | null;
  limitMaxDeg: number | null;
  jointDeg: number | null;
  sensorJointDeg: number | null;
}

/** 関節設定（§4.7.2）。JOINT_CONFIG_GET の結果 */
export interface JointConfig {
  zeroDeg: number | null;
  limitMinDeg: number | null;
  limitMaxDeg: number | null;
  limitsEnabled: boolean;
  marginDeg: number;
  sensorToleranceDeg: number;
  /** 運転電流・保持電流の上限 [mA]（制御アプリが超える書き込みを拒否）。null は上限なし */
  currentLimitMa: number | null;
}

export interface NodeConnection {
  nodeId: number;
  fwVersion?: string;
}

export type LinkState = "connected" | "disconnected" | "unknown";

/** F-RAM-CONN-01 の3段階 */
export interface ConnectionStatus {
  pipe: boolean;
  adapter: LinkState;
  nodes: NodeConnection[];
}

export interface AxisMapping {
  axisId: number;
  label: string;
  nodeId?: number;
}

export interface MonitorSettings {
  axisMapping: AxisMapping[];
  deviationThresholdDeg: number;
  graphWindowSeconds: number;
}

export type AxisLinkState = "unassigned" | "disconnected" | "connected";

export interface AxisView {
  axisId: number;
  label: string;
  nodeId?: number;
  link: AxisLinkState;
  /** 表示値が古い（通信断・受信途絶） */
  stale: boolean;
  telemetry?: NodeTelemetry;
  settings?: Record<string, number>;
  jointConfig?: JointConfig;
  fwVersion?: string;
}

export interface MonitorSnapshot {
  timestamp: number;
  connection: ConnectionStatus;
  axes: AxisView[];
}

export interface ControlEvent {
  nodeId: number;
  event: string;
  state?: number;
  fault?: number;
  [key: string]: unknown;
}

export interface MonitorEvent extends ControlEvent {
  timestamp: number;
  axisId?: number;
  axisLabel?: string;
}

export interface CommandRequest {
  axisId: number;
  command: ControlCommand;
  args?: unknown[];
}

export interface CommandResult {
  ok: boolean;
  error?: string;
  message?: string;
  settings?: Record<string, number>;
  joint?: JointConfig;
  limitMinDeg?: number;
  limitMaxDeg?: number;
  targetDeg?: number;
  currentLimitMa?: number;
}

export interface EstopNodeResult {
  nodeId: number;
  ok: boolean;
  error?: string;
}

export interface EstopResult {
  results: EstopNodeResult[];
}

export type IpcLogDirection = "send" | "recv" | "info";

export interface IpcLogEntry {
  timestamp: number;
  direction: IpcLogDirection;
  kind: "command" | "result" | "event" | "connection" | "telemetry" | "estop";
  text: string;
}

export interface TelemetryLogState {
  active: boolean;
  filePath?: string;
  rows?: number;
  error?: string;
}
