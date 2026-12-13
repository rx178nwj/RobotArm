import { promises as fs, readFileSync } from "node:fs";
import path from "node:path";
import type { JointConfig, StoredJoint } from "../shared/types";

export const DEFAULT_JOINT: StoredJoint = {
  zeroDeg: null,
  limitMinDeg: null,
  limitMaxDeg: null,
  limitsEnabled: false,
  marginDeg: 1.0,
  sensorToleranceDeg: 2.0,
  currentLimitMa: null
};

/** ノードが受け付ける電流の範囲（RUN_CURRENT・HOLD_CURRENT、usb_interface.md 8.4） */
export const CURRENT_MIN_MA = 250;
export const CURRENT_MAX_MA = 3000;

/** joints.json（ノード ID ごとの関節設定、CONTROL_APP_REQUIREMENTS.md §4.7.2）。書き込みは一時ファイル経由で置き換える。 */
export class JointStore {
  private readonly joints = new Map<number, StoredJoint>();
  private writeQueue: Promise<void> = Promise.resolve();
  loadError?: string;

  constructor(private readonly filePath?: string) {
    if (!filePath) return;
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
      for (const [key, value] of Object.entries(parsed)) {
        const nodeId = Number(key);
        if (Number.isInteger(nodeId) && nodeId >= 0 && nodeId <= 7 && value && typeof value === "object") {
          this.joints.set(nodeId, sanitize(value as Record<string, unknown>));
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.loadError = `joints.json を読めません（全関節を未設定・リミット無効として起動）: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
  }

  get(nodeId: number): StoredJoint {
    return { ...(this.joints.get(nodeId) ?? DEFAULT_JOINT) };
  }

  set(nodeId: number, joint: StoredJoint): void {
    this.joints.set(nodeId, { ...joint });
    this.persist();
  }

  private persist(): void {
    if (!this.filePath) return;
    const filePath = this.filePath;
    const data = JSON.stringify(Object.fromEntries([...this.joints].map(([id, j]) => [String(id), j])), null, 2);
    this.writeQueue = this.writeQueue.then(async () => {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.tmp`;
      await fs.writeFile(tmp, data, "utf8");
      await fs.rename(tmp, filePath);
    }).catch(() => undefined);
  }

  flush(): Promise<void> {
    return this.writeQueue;
  }
}

export function publicJoint(joint: StoredJoint): JointConfig {
  return {
    zeroDeg: joint.zeroDeg,
    limitMinDeg: joint.limitMinDeg,
    limitMaxDeg: joint.limitMaxDeg,
    limitsEnabled: joint.limitsEnabled,
    marginDeg: joint.marginDeg,
    sensorToleranceDeg: joint.sensorToleranceDeg,
    currentLimitMa: joint.currentLimitMa
  };
}

/** §4.7.2 の検証。不正なら理由を返す。 */
export function validateJoint(joint: JointConfig): string | undefined {
  const z = joint.zeroDeg;
  const min = joint.limitMinDeg;
  const max = joint.limitMaxDeg;
  // 出力軸角度は原点（SENSOR_OFFSET）からの符号付き角度 −180〜+180°（ノード FW requirements 0.15 FR-POS-05）
  if (z !== null && !(z >= -180 && z < 180)) return "関節 0° の出力軸角度は −180 以上 180 未満です";
  if ((min === null) !== (max === null)) return "可動範囲は最小・最大の両方を設定してください";
  if (min !== null && max !== null && !(min < max)) return "可動範囲は 最小 < 最大 にしてください";
  if (!(joint.marginDeg >= 0) || !(joint.sensorToleranceDeg >= 0)) return "余裕・許容差は 0 以上です";
  const c = joint.currentLimitMa;
  if (c !== null && !(Number.isInteger(c) && c >= CURRENT_MIN_MA && c <= CURRENT_MAX_MA)) {
    return `電流上限は ${CURRENT_MIN_MA}〜${CURRENT_MAX_MA} mA の整数です（空欄は上限なし）`;
  }
  if (z !== null && min !== null && max !== null && !(z + min > -180 && z + max < 180)) {
    return `可動範囲（出力軸 ${(z + min).toFixed(1)}°〜${(z + max).toFixed(1)}°）が出力軸センサの ±180°（原点の反対側）をまたぎます。SENSOR_OFFSET で原点を可動範囲の中央付近へ移してください`;
  }
  if (joint.limitsEnabled && (z === null || min === null || max === null)) {
    return "ソフトリミットを有効にするには、関節 0° と可動範囲をすべて設定してください";
  }
  return undefined;
}

function sanitize(value: Record<string, unknown>): StoredJoint {
  const num = (v: unknown): number | null => typeof v === "number" && Number.isFinite(v) ? v : null;
  const joint: StoredJoint = {
    zeroDeg: num(value.zeroDeg),
    limitMinDeg: num(value.limitMinDeg),
    limitMaxDeg: num(value.limitMaxDeg),
    limitsEnabled: value.limitsEnabled === true,
    marginDeg: num(value.marginDeg) ?? DEFAULT_JOINT.marginDeg,
    sensorToleranceDeg: num(value.sensorToleranceDeg) ?? DEFAULT_JOINT.sensorToleranceDeg,
    currentLimitMa: num(value.currentLimitMa),
    ...(num(value.recordedSensorOffset) !== null ? { recordedSensorOffset: num(value.recordedSensorOffset)! } : {}),
    ...(num(value.recordedSensorDir) !== null ? { recordedSensorDir: num(value.recordedSensorDir)! } : {})
  };
  const c = joint.currentLimitMa;
  if (c !== null && !(Number.isInteger(c) && c >= CURRENT_MIN_MA && c <= CURRENT_MAX_MA)) joint.currentLimitMa = null;
  // 範囲外の Z（旧 FW の 0〜360° や、符号付き値を符号なしで読んだ 360° 超の値）は意味が変わっているので未設定に戻す
  if (joint.zeroDeg !== null && !(joint.zeroDeg >= -180 && joint.zeroDeg < 180)) {
    joint.zeroDeg = null;
    delete joint.recordedSensorOffset;
    delete joint.recordedSensorDir;
  }
  if (validateJoint(joint)) joint.limitsEnabled = false; // 壊れた設定ではリミットを有効にしない
  return joint;
}
