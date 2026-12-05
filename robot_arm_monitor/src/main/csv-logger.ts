import { promises as fs } from "node:fs";
import path from "node:path";
import { BrowserWindow, dialog } from "electron";
import { FAULT_BITS, bitNames } from "../shared/node-defs";
import type {
  AxisMapping,
  CommandRequest,
  CommandResult,
  EstopResult,
  MonitorEvent,
  NodeTelemetry,
  TelemetryLogState
} from "../shared/types";

const TELEMETRY_HEADER = [
  "timestamp", "axis", "node_id", "state", "fault", "status", "cmd_result", "position", "speed",
  "vm_mv", "board_temp_c", "mcu_temp_c", "config_status", "sensor_status", "sensor_raw", "shaft_deg",
  "input_status", "enc_count", "pos_deg", "deviation_deg",
  "joint_zero_set", "joint_zero_deg", "position_confirmed", "limits_enabled", "limit_min_deg", "limit_max_deg",
  "joint_deg", "sensor_joint_deg"
];

const EVENT_HEADER = ["timestamp", "kind", "axis", "node_id", "name", "detail"];

/** F-RAM-LOG：テレメトリの CSV 記録（利用者が開始・停止する） */
export class TelemetryCsvLogger {
  private state: TelemetryLogState = { active: false };
  private writeQueue: Promise<void> = Promise.resolve();
  private buffer: string[] = [];
  private flushTimer?: NodeJS.Timeout;

  getState(): TelemetryLogState {
    return { ...this.state };
  }

  async start(owner: BrowserWindow, defaultDir: string): Promise<TelemetryLogState> {
    if (this.state.active) return this.getState();
    const result = await dialog.showSaveDialog(owner, {
      title: "テレメトリCSVの保存先",
      defaultPath: path.join(defaultDir, `telemetry_${fileTimestamp(Date.now())}.csv`),
      filters: [{ name: "CSV", extensions: ["csv"] }],
      properties: ["createDirectory", "showOverwriteConfirmation"]
    });
    if (result.canceled || !result.filePath) return this.getState();
    await fs.writeFile(result.filePath, `﻿${csvRow(TELEMETRY_HEADER)}\r\n`, "utf8");
    this.state = { active: true, filePath: result.filePath, rows: 0 };
    this.flushTimer = setInterval(() => this.flush(), 1000);
    return this.getState();
  }

  async stop(): Promise<TelemetryLogState> {
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushTimer = undefined;
    this.flush();
    await this.writeQueue;
    this.state = { ...this.state, active: false };
    return this.getState();
  }

  append(telemetry: NodeTelemetry, axis: AxisMapping | undefined): void {
    if (!this.state.active) return;
    const j = telemetry.joint;
    this.buffer.push(csvRow([
      new Date(telemetry.receivedAt).toISOString(), axis?.label ?? "", telemetry.nodeId,
      telemetry.state, telemetry.fault, telemetry.status, telemetry.cmdResult, telemetry.position, telemetry.speed,
      telemetry.vmMv, telemetry.boardTempC, telemetry.mcuTempC, telemetry.configStatus,
      telemetry.sensor.status, telemetry.sensor.raw, telemetry.sensor.shaftDeg,
      telemetry.inputStatus, telemetry.encCount, telemetry.posDeg, telemetry.deviationDeg,
      j?.zeroSet, j?.zeroDeg, j?.positionConfirmed, j?.limitsEnabled, j?.limitMinDeg, j?.limitMaxDeg,
      j?.jointDeg, j?.sensorJointDeg
    ]));
    this.state.rows = (this.state.rows ?? 0) + 1;
  }

  private flush(): void {
    if (!this.buffer.length || !this.state.filePath) return;
    const text = `${this.buffer.join("\r\n")}\r\n`;
    this.buffer = [];
    const filePath = this.state.filePath;
    this.writeQueue = this.writeQueue
      .then(() => fs.appendFile(filePath, text, "utf8"))
      .catch(error => {
        this.state = { ...this.state, active: false, error: error instanceof Error ? error.message : String(error) };
      });
  }
}

/** F-RAM-LOG：イベントと操作（コマンドと結果）を常時記録する。保存先はユーザーデータの logs フォルダ。 */
export class EventLogger {
  private readonly filePath: string;
  private writeQueue: Promise<void>;

  constructor(dir: string) {
    this.filePath = path.join(dir, `events_${fileTimestamp(Date.now())}.csv`);
    this.writeQueue = fs.mkdir(dir, { recursive: true })
      .then(() => fs.writeFile(this.filePath, `﻿${csvRow(EVENT_HEADER)}\r\n`, "utf8"))
      .catch(() => {});
  }

  getFilePath(): string {
    return this.filePath;
  }

  logEvent(event: MonitorEvent): void {
    const { nodeId, event: name, timestamp, axisId: _a, axisLabel, ...rest } = event;
    let detail = JSON.stringify(rest);
    if (name === "FAULT" && typeof event.fault === "number") {
      detail = `${bitNames(event.fault, FAULT_BITS, false).join("|") || "-"} ${detail}`;
    }
    this.append(timestamp, "event", axisLabel ?? "", nodeId, name, detail);
  }

  logCommand(request: CommandRequest, nodeId: number | undefined, result: CommandResult | Error): void {
    const outcome = result instanceof Error
      ? `EXCEPTION ${result.message}`
      : result.ok ? "OK" : `ERR ${result.error ?? "UNKNOWN"}${result.message ? ` ${result.message}` : ""}`;
    this.append(Date.now(), "command", `axis${request.axisId}`, nodeId ?? "", request.command,
      `args=${JSON.stringify(request.args ?? [])} -> ${outcome}`);
  }

  logEstop(result: EstopResult | Error): void {
    const detail = result instanceof Error
      ? `EXCEPTION ${result.message}`
      : result.results.map(r => `${r.nodeId}:${r.ok ? "OK" : r.error ?? "NG"}`).join(" ");
    this.append(Date.now(), "estop", "ALL", "", "ESTOP", detail);
  }

  private append(timestamp: number, kind: string, axis: string, nodeId: unknown, name: string, detail: string): void {
    const line = `${csvRow([new Date(timestamp).toISOString(), kind, axis, nodeId, name, detail])}\r\n`;
    this.writeQueue = this.writeQueue.then(() => fs.appendFile(this.filePath, line, "utf8")).catch(() => {});
  }
}

export function csvRow(values: unknown[]): string {
  return values.map(value => {
    if (value === null || value === undefined) return "";
    const text = String(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, "\"\"")}"` : text;
  }).join(",");
}

export function fileTimestamp(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}
