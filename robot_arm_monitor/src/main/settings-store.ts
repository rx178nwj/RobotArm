import Store from "electron-store";
import { MAX_AXES } from "../shared/node-defs";
import type { AxisMapping, MonitorSettings } from "../shared/types";

interface SettingsSchema {
  /** CAN 構成の軸マッピング（旧 `axisMapping` キーとは別に保存し、旧設定は読まない） */
  canAxisMapping: Array<{ axisId: number; label: string; nodeId?: number }>;
  deviationThresholdDeg: number;
  graphWindowSeconds: number;
}

const defaults: SettingsSchema = {
  canAxisMapping: [],
  deviationThresholdDeg: 1.0,
  graphWindowSeconds: 60
};

export interface SettingsBackend {
  get<K extends keyof SettingsSchema>(key: K): SettingsSchema[K];
  set<K extends keyof SettingsSchema>(key: K, value: SettingsSchema[K]): void;
}

export class SettingsStore {
  private readonly backend: SettingsBackend;

  constructor(backend?: SettingsBackend) {
    this.backend = backend ?? new Store<SettingsSchema>({ name: "settings", defaults });
  }

  get(): MonitorSettings {
    let axisMapping: AxisMapping[];
    try {
      axisMapping = normalizeMapping(this.backend.get("canAxisMapping") ?? []);
    } catch {
      axisMapping = normalizeMapping([]);
    }
    return {
      axisMapping,
      deviationThresholdDeg: positiveOr(this.backend.get("deviationThresholdDeg"), 1.0),
      graphWindowSeconds: [10, 30, 60, 300].includes(this.backend.get("graphWindowSeconds"))
        ? this.backend.get("graphWindowSeconds") : 60
    };
  }

  set(value: MonitorSettings): MonitorSettings {
    const axisMapping = normalizeMapping(value.axisMapping);
    const threshold = Number(value.deviationThresholdDeg);
    if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 90) {
      throw new Error("角度差の警告閾値は 0 より大きく 90° 以下で指定してください");
    }
    const windowSeconds = [10, 30, 60, 300].includes(Number(value.graphWindowSeconds))
      ? Number(value.graphWindowSeconds) : 60;
    this.backend.set("canAxisMapping", axisMapping.map(m => ({ ...m })));
    this.backend.set("deviationThresholdDeg", threshold);
    this.backend.set("graphWindowSeconds", windowSeconds);
    return this.get();
  }
}

/** 論理軸 1〜MAX_AXES を必ず全部返す。ノードIDの重複は拒否する（F-RAM-MAP-01）。 */
export function normalizeMapping(input: unknown): AxisMapping[] {
  if (!Array.isArray(input)) throw new Error("軸マッピングの形式が不正です");
  const byAxis = new Map<number, AxisMapping>();
  const usedNodes = new Map<number, string>();
  for (const item of input) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    const axisId = Number(entry.axisId);
    if (!Number.isInteger(axisId) || axisId < 1 || axisId > MAX_AXES) {
      throw new Error(`論理軸番号が不正です: ${String(entry.axisId)}`);
    }
    if (byAxis.has(axisId)) throw new Error(`論理軸 ${axisId} が重複しています`);
    const label = String(entry.label ?? "").trim().slice(0, 32) || `J${axisId}`;
    let nodeId: number | undefined;
    if (entry.nodeId !== undefined && entry.nodeId !== null && entry.nodeId !== "") {
      nodeId = Number(entry.nodeId);
      if (!Number.isInteger(nodeId) || nodeId < 0 || nodeId > 7) {
        throw new Error(`${label} のノードIDが不正です（0〜7）`);
      }
      const other = usedNodes.get(nodeId);
      if (other !== undefined) {
        throw new Error(`ノード ${nodeId} が ${other} と ${label} に重複して割り当てられています`);
      }
      usedNodes.set(nodeId, label);
    }
    byAxis.set(axisId, { axisId, label, ...(nodeId === undefined ? {} : { nodeId }) });
  }
  const result: AxisMapping[] = [];
  for (let axisId = 1; axisId <= MAX_AXES; axisId++) {
    result.push(byAxis.get(axisId) ?? { axisId, label: `J${axisId}` });
  }
  return result;
}

function positiveOr(value: unknown, fallback: number): number {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}
