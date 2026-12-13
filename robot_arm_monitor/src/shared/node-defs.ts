/**
 * StepperMotorDriver-Node の値の意味（ビット名・単位・設定範囲）の唯一の定義。
 * 正はノード側 firmware/docs/usb_interface.md 8.4〜8.5 章。ノード側の仕様が変わったらここだけ直す。
 *
 * main プロセスからは通常の import、renderer からは index.html で読み込んだ
 * `window.nodeDefs`（このファイルのコンパイル結果）として使う。
 */

export const MAX_AXES = 8;
export const NODE_IDS = [0, 1, 2, 3, 4, 5, 6, 7] as const;

export const STATE_NAMES: Record<number, string> = {
  0: "NO_VM",
  1: "DISABLED",
  2: "ENABLED",
  3: "FAULT"
};

export interface BitDef {
  bit: number;
  name: string;
  label: string;
}

export const FAULT_BITS: BitDef[] = [
  { bit: 0, name: "OPD", label: "開放負荷" },
  { bit: 1, name: "ISD", label: "過電流" },
  { bit: 2, name: "TSD", label: "ドライバ過熱" },
  { bit: 3, name: "VM_UV", label: "電源低下" },
  { bit: 4, name: "VM_OV", label: "電源過大" },
  { bit: 5, name: "OVERTEMP", label: "基板過熱" }
];

export const STATUS_BITS: BitDef[] = [
  { bit: 0, name: "MOVING", label: "動作中" },
  { bit: 2, name: "EXT_5V", label: "外部5V" },
  { bit: 3, name: "SW1", label: "SW1" },
  { bit: 4, name: "SW2", label: "SW2" },
  { bit: 5, name: "TEMP_WARN", label: "温度警告" },
  { bit: 6, name: "HOLD", label: "保持電流中" },
  { bit: 7, name: "REACHED", label: "目標到達" }
];

export const SENSOR_BITS: BitDef[] = [
  { bit: 0, name: "VALID", label: "有効" },
  { bit: 1, name: "MH", label: "磁石が強すぎ" },
  { bit: 2, name: "ML", label: "磁石が弱すぎ" },
  { bit: 3, name: "NO_RESPONSE", label: "応答なし" },
  { bit: 4, name: "SYNCED", label: "初期位置確定" },
  { bit: 5, name: "Z", label: "Zレベル" }
];

export const INPUT_BITS: BitDef[] = [
  { bit: 0, name: "HOME1", label: "HOME1作動" },
  { bit: 1, name: "HOME2", label: "HOME2作動" },
  { bit: 2, name: "HOMING", label: "原点復帰中" },
  { bit: 3, name: "HOMED", label: "原点確定" },
  { bit: 4, name: "HOME_FAILED", label: "原点失敗" },
  { bit: 5, name: "LIMIT_STOP", label: "リミット停止" }
];

export const CONFIG_STATUS_BITS: BitDef[] = [
  { bit: 0, name: "LOADED", label: "読込済" },
  { bit: 1, name: "UNSAVED", label: "未保存の変更あり" },
  { bit: 2, name: "SAVE_FAILED", label: "保存失敗" },
  { bit: 3, name: "CORRECTED", label: "読込時に補正" }
];

export const FLAGS_BITS: BitDef[] = [
  { bit: 0, name: "DIR_INVERT", label: "方向反転" },
  { bit: 1, name: "LOCAL_JOG", label: "ローカルジョグ有効" },
  { bit: 2, name: "SENSOR_DIR", label: "センサDIR" },
  { bit: 3, name: "AGC", label: "AGC" },
  { bit: 4, name: "HOME_ACTIVE_HIGH", label: "HOME入力アクティブHigh" }
];

export const J10_MODE_NAMES: Record<number, string> = { 0: "未使用", 1: "エンコーダ", 2: "原点・リミット" };
export const PA7_MODE_NAMES: Record<number, string> = { 0: "AD_IN", 1: "DIR", 2: "Z" };

export interface SettingDef {
  name: string;
  label: string;
  unit: string;
  min?: number;
  max?: number;
  /** 取りうる値が限られる場合 */
  choices?: Array<{ value: number; label: string }>;
  /** 停止中のみ変更可（ノード側の受付条件） */
  stopOnly?: boolean;
  /** 変更前に確認ダイアログ（F-RAM-SAFETY） */
  confirm?: boolean;
  /** 変更すると角度換算・位置の単位が変わる（F-RAM-PARAM-02） */
  affectsPosition?: boolean;
  /** 設定行に添える補足 */
  hint?: string;
}

export const SETTING_DEFS: SettingDef[] = [
  { name: "RUN_CURRENT", label: "運転電流", unit: "mA", min: 250, max: 3000 },
  { name: "HOLD_CURRENT", label: "保持電流", unit: "mA", min: 250, max: 3000 },
  {
    name: "MICROSTEP", label: "マイクロステップ", unit: "", stopOnly: true, confirm: true, affectsPosition: true,
    choices: [1, 2, 4, 8, 16, 32].map(value => ({ value, label: `1/${value}` }))
  },
  { name: "FLAGS", label: "FLAGS", unit: "", min: 0, max: 0x1f },
  { name: "COMM_TIMEOUT", label: "通信タイムアウト", unit: "ms", min: 0, max: 65535 },
  { name: "MAX_SPEED", label: "最高速度", unit: "step/s", min: 1, max: 100000 },
  { name: "ACCEL", label: "加速度", unit: "step/s²", min: 1, max: 10000000 },
  { name: "DECEL", label: "減速度", unit: "step/s²", min: 1, max: 10000000 },
  { name: "START_SPEED", label: "起動速度", unit: "step/s", min: 1, max: 100000 },
  { name: "JOG_SPEED", label: "ジョグ速度", unit: "step/s", min: 1, max: 100000 },
  { name: "HOLD_DELAY", label: "保持電流までの時間", unit: "ms", min: 0, max: 65535 },
  { name: "STEPS_PER_REV", label: "1回転ステップ数", unit: "step", min: 1, max: 65535, confirm: true, affectsPosition: true },
  { name: "GEAR_RATIO", label: "ギヤ比", unit: ":1", min: 1, max: 1000, confirm: true, affectsPosition: true },
  { name: "SENSOR_OFFSET", label: "センサオフセット", unit: "count", min: 0, max: 4095, confirm: true },
  {
    name: "PA7_MODE", label: "PA7モード", unit: "",
    choices: Object.entries(PA7_MODE_NAMES).map(([value, label]) => ({ value: Number(value), label: `${value} ${label}` }))
  },
  {
    name: "J10_MODE", label: "J10モード", unit: "", stopOnly: true, confirm: true,
    choices: Object.entries(J10_MODE_NAMES).map(([value, label]) => ({ value: Number(value), label: `${value} ${label}` }))
  },
  { name: "HOME_SPEED", label: "原点復帰速度", unit: "step/s", min: 1, max: 65535 },
  { name: "VM_UV_FAST_MV", label: "VM低電圧 一発判定しきい値", unit: "mV", min: 1000, max: 27000, hint: "FAULT(VM_UV)。SLOWしきい値より小さく。下げる側はこちらから書く" },
  { name: "VM_UV_FAST_MS", label: "VM低電圧 一発判定時間", unit: "ms", min: 10, max: 60000, hint: "10 ms周期の積算。未満がこの時間続くとFAULT" },
  { name: "VM_UV_SLOW_MV", label: "VM低電圧 継続判定しきい値", unit: "mV", min: 1000, max: 27000, hint: "電源OK下限も兼ねる。FASTしきい値より大きく。上げる側はこちらから書く" },
  { name: "VM_UV_SLOW_MS", label: "VM低電圧 継続判定時間", unit: "ms", min: 10, max: 60000, hint: "10 ms周期の積算。未満がこの時間続くとFAULT" }
];

export const SETTING_NAMES = SETTING_DEFS.map(def => def.name);

/** 制御アプリへ中継するコマンド（CONTROL_APP_REQUIREMENTS.md 0.4 §4.2）。ここが唯一のホワイトリスト。 */
export const CONTROL_COMMANDS = [
  "ENABLE", "DISABLE", "STOP", "CLEAR_FAULT", "HOME",
  "MOVE", "MOVETO", "VEL", "MOVE_DEG", "MOVETO_DEG", "SET_POSITION", "SYNC_POSITION",
  "JOINT_ZERO_SET", "JOINT_CONFIG_GET", "JOINT_CONFIG_SET",
  "READ_SETTINGS", "WRITE_SETTING", "SAVE_SETTINGS", "LOAD_SETTINGS", "FACTORY_SETTINGS", "RESET_ELEC_ANGLE"
] as const;

export type ControlCommand = typeof CONTROL_COMMANDS[number];

/** 制御アプリ・ノードが返すエラーコードの利用者向け文言（F-RAM-CTRL-01） */
export const ERROR_TEXT: Record<string, string> = {
  REJECTED: "今の状態では受け付けられません（例：脱力中の移動指令、動作中の設定変更）",
  INVALID: "値が範囲外です（ノードが拒否しました）",
  FAILED: "実行しましたが失敗しました（例：センサ無効で位置合わせ不可）",
  BAD_REQUEST: "制御アプリの要求形式の誤りです",
  TIMEOUT: "ノードの応答がありません",
  NOT_CONNECTED: "アダプタまたはノードが未接続です",
  NOT_CONFIGURED: "角度換算の設定（ギヤ比等）が未取得です",
  BAD_ARGS: "コマンドまたは引数が不正です",
  SOFT_LIMIT: "目標が可動範囲外のため拒否しました",
  POSITION_UNCONFIRMED: "位置が未確定です。「センサから位置を合わせる」を実行してください",
  JOINT_NOT_CONFIGURED: "関節0°が未設定です。関節設定で0°を設定してください",
  INVALID_JOINT_CONFIG: "関節設定が不正です",
  CURRENT_LIMIT: "電流上限を超えるため拒否しました（上限は関節設定で変更）"
};

export const EVENT_TEXT: Record<string, string> = {
  FAULT: "異常発生",
  HOME_DONE: "原点復帰完了",
  HOME_FAILED: "原点復帰失敗",
  MOVE_DONE: "移動完了",
  LIMIT_STOP: "リミット停止",
  SOFT_LIMIT_STOP: "ソフトリミット手前で停止",
  SOFT_LIMIT_EXCEEDED: "可動範囲外を検出しESTOP",
  JOINT_ZERO_INVALIDATED: "関節0°が無効になりました"
};

export function bitNames(value: number | null | undefined, defs: BitDef[], useLabel = true): string[] {
  if (value === null || value === undefined) return [];
  return defs.filter(def => (value & (1 << def.bit)) !== 0).map(def => useLabel ? def.label : def.name);
}

export function hasBit(value: number | null | undefined, bit: number): boolean {
  return value !== null && value !== undefined && (value & (1 << bit)) !== 0;
}

export function stateName(state: number | null | undefined): string {
  if (state === null || state === undefined) return "—";
  return STATE_NAMES[state] ?? `UNKNOWN(${state})`;
}

export function errorText(code: string | undefined): string {
  if (!code) return "";
  return ERROR_TEXT[code] ? `${code}: ${ERROR_TEXT[code]}` : code;
}
