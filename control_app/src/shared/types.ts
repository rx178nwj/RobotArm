// 制御アプリ（CAN 版）の型。IPC の形式は design/CONTROL_APP_REQUIREMENTS.md 0.4 を正とする。

/** IPC `telemetry` フレームの中身（§4.5） */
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
  sensor: { status: number; raw: number | null; shaftDeg: number | null };
  inputStatus: number;
  encCount: number | null;
  posDeg: number | null;
  deviationDeg: number | null;
  joint: JointTelemetry;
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

/** 関節設定（§4.7.2） */
export interface JointConfig {
  zeroDeg: number | null;
  limitMinDeg: number | null;
  limitMaxDeg: number | null;
  limitsEnabled: boolean;
  marginDeg: number;
  sensorToleranceDeg: number;
  /** 運転電流・保持電流の上限 [mA]（アプリ側の保護）。null は上限なし（ノードの範囲 250〜3000 のみ） */
  currentLimitMa: number | null;
}

/** joints.json に保存する形。Z を決めたときの SENSOR_OFFSET と FLAGS bit2 を記録する */
export interface StoredJoint extends JointConfig {
  recordedSensorOffset?: number;
  recordedSensorDir?: number;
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

export type CommandSource = "ui" | "ipc";

export interface LastOperation {
  command: string;
  source: CommandSource;
  result: string;
  at: number;
}

export type NodeLink = "connected" | "disconnected" | "unknown";

export interface NodeView {
  nodeId: number;
  name: string;
  link: NodeLink;
  fwVersion?: string;
  telemetry?: NodeTelemetry;
  telemetryAt?: number;
  settings?: Record<string, number>;
  joint: JointConfig;
  positionConfirmed: boolean;
  exceeded: boolean;
  jogging: boolean;
  lastOp?: LastOperation;
  unexpected?: string;
}

export interface AdapterStatus {
  state: "connected" | "disconnected";
  simulated: boolean;
  error?: string;
  bus: "ok" | "no_ack" | "error" | "unknown";
  lastBusError?: string;
  txFrames: number;
  rxFrames: number;
  errorCount: number;
  info?: string;
}

export interface AppSettings {
  telemetryPeriodMs: number;
  responseTimeoutMs: number;
  jogPeriodMs: number;
  discoveryPeriodS: number;
  nodeNames: Record<string, string>;
}

export interface AppSnapshot {
  adapter: AdapterStatus;
  ipcClientConnected: boolean;
  nodes: NodeView[];
  settings: AppSettings;
}

export interface LogEntry {
  timestamp: number;
  level: "info" | "warn" | "error";
  source: "system" | "adapter" | "node" | "ipc" | "ui" | "can";
  nodeId?: number;
  text: string;
}

export interface NodeEvent {
  nodeId: number;
  event: string;
  [key: string]: unknown;
}

export interface EstopResult {
  results: Array<{ nodeId: number; ok: boolean; error?: string }>;
}
