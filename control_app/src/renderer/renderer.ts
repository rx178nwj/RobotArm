// 制御アプリの画面（REQUIREMENTS.md §5）
type AppSnapshot = import("../shared/types").AppSnapshot;
type NodeView = import("../shared/types").NodeView;
type CommandResult = import("../shared/types").CommandResult;
type LogEntry = import("../shared/types").LogEntry;
type AppSettings = import("../shared/types").AppSettings;

interface Window {
  controlAppApi: {
    getSnapshot(): Promise<AppSnapshot>;
    getLogs(): Promise<LogEntry[]>;
    command(nodeId: number, command: string, args?: unknown[]): Promise<CommandResult>;
    estop(): Promise<import("../shared/types").EstopResult>;
    broadcast(kind: "STOP" | "DISABLE"): Promise<void>;
    rediscover(): Promise<void>;
    setTrace(enabled: boolean): Promise<void>;
    saveSettings(settings: Partial<AppSettings>): Promise<AppSettings>;
    onSnapshot(callback: (snapshot: AppSnapshot) => void): () => void;
    onLog(callback: (entry: LogEntry) => void): () => void;
  };
}

const capi = window.controlAppApi;
const STATES = ["NO_VM", "DISABLED", "ENABLED", "FAULT"];
const FAULTS = ["OPD 開放負荷", "ISD 過電流", "TSD ドライバ過熱", "VM_UV 電源低下", "VM_OV 電源過大", "OVERTEMP 基板過熱"];
const SENSOR = ["有効", "MH 磁石強", "ML 磁石弱", "応答なし", "初期位置確定", "Z"];
const INPUT = ["HOME1", "HOME2", "原点復帰中", "原点確定", "原点失敗", "リミット停止"];
const FLAG_BITS = ["方向反転", "ローカルジョグ", "センサDIR", "AGC", "HOME入力High"];
const ERRORS: Record<string, string> = {
  REJECTED: "今の状態では受け付けません（脱力中の移動、動作中の設定変更など）",
  INVALID: "値が範囲外です", FAILED: "実行しましたが失敗しました", BAD_REQUEST: "要求形式の誤り", TIMEOUT: "ノードの応答なし",
  NOT_CONNECTED: "ノード未接続", NOT_CONFIGURED: "角度換算の設定が未取得", BAD_ARGS: "引数が不正",
  SOFT_LIMIT: "可動範囲外のため拒否", POSITION_UNCONFIRMED: "位置が未確定。「センサから位置を合わせる」を実行してください",
  JOINT_NOT_CONFIGURED: "関節0°が未設定", INVALID_JOINT_CONFIG: "関節設定が不正",
  CURRENT_LIMIT: "電流上限を超えるため拒否"
};

interface SettingDef { name: string; label: string; unit: string; min: number; max: number; choices?: number[]; stopOnly?: boolean; confirm?: string; hint?: string }
const SETTINGS: SettingDef[] = [
  { name: "RUN_CURRENT", label: "運転電流", unit: "mA", min: 250, max: 3000 },
  { name: "HOLD_CURRENT", label: "保持電流", unit: "mA", min: 250, max: 3000 },
  { name: "MICROSTEP", label: "マイクロステップ", unit: "", min: 1, max: 32, choices: [1, 2, 4, 8, 16, 32], stopOnly: true, confirm: "位置が未確定になります（変更後に「センサから位置を合わせる」）" },
  { name: "FLAGS", label: "FLAGS", unit: "", min: 0, max: 0x1f },
  { name: "COMM_TIMEOUT", label: "通信タイムアウト", unit: "ms", min: 0, max: 65535 },
  { name: "MAX_SPEED", label: "最高速度", unit: "step/s", min: 1, max: 100000 },
  { name: "ACCEL", label: "加速度", unit: "step/s²", min: 1, max: 10000000 },
  { name: "DECEL", label: "減速度", unit: "step/s²", min: 1, max: 10000000 },
  { name: "START_SPEED", label: "起動速度", unit: "step/s", min: 1, max: 100000 },
  { name: "JOG_SPEED", label: "前面ジョグ速度", unit: "step/s", min: 1, max: 100000 },
  { name: "HOLD_DELAY", label: "保持電流までの時間", unit: "ms", min: 0, max: 65535 },
  { name: "STEPS_PER_REV", label: "1回転ステップ数", unit: "", min: 1, max: 65535, confirm: "位置が未確定になります" },
  { name: "GEAR_RATIO", label: "ギヤ比", unit: ":1", min: 1, max: 1000, confirm: "位置が未確定になります" },
  { name: "SENSOR_OFFSET", label: "センサオフセット", unit: "count", min: 0, max: 4095, confirm: "関節0°が無効になります" },
  { name: "PA7_MODE", label: "PA7モード", unit: "", min: 0, max: 2, choices: [0, 1, 2] },
  { name: "J10_MODE", label: "J10モード", unit: "", min: 0, max: 2, choices: [0, 1, 2], stopOnly: true, confirm: "入力の使い方が変わります" },
  { name: "HOME_SPEED", label: "原点復帰速度", unit: "step/s", min: 1, max: 65535 },
  { name: "VM_UV_FAST_MV", label: "VM低電圧 一発判定しきい値", unit: "mV", min: 1000, max: 27000, hint: "FAULT(VM_UV)。SLOWしきい値より小さく。下げる側はこちらから書く" },
  { name: "VM_UV_FAST_MS", label: "VM低電圧 一発判定時間", unit: "ms", min: 10, max: 60000, hint: "10 ms周期の積算。未満がこの時間続くとFAULT" },
  { name: "VM_UV_SLOW_MV", label: "VM低電圧 継続判定しきい値", unit: "mV", min: 1000, max: 27000, hint: "電源OK下限も兼ねる。FASTしきい値より大きく。上げる側はこちらから書く" },
  { name: "VM_UV_SLOW_MS", label: "VM低電圧 継続判定時間", unit: "ms", min: 10, max: 60000, hint: "10 ms周期の積算。未満がこの時間続くとFAULT" }
];
const CURRENT_SETTINGS = new Set(["RUN_CURRENT", "HOLD_CURRENT"]);
const CHOICE_LABEL: Record<string, string[]> = { PA7_MODE: ["AD_IN", "DIR", "Z"], J10_MODE: ["未使用", "エンコーダ", "原点・リミット"] };

let snap: AppSnapshot | undefined;
let selected = 0;
let settingsSig = "";
let jointSig = "";
let appSig = "";
const logLines: string[] = [];
let jog: { nodeId: number; timer: number; button: HTMLElement; pointerId: number } | undefined;

const el = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const h = (v: unknown): string => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" } as Record<string, string>)[c]);
const bit = (v: number | undefined, b: number): boolean => v !== undefined && (v & (1 << b)) !== 0;
const bits = (v: number | undefined, names: string[]): string => names.filter((_, i) => bit(v, i)).join("・") || "—";
const f = (v: number | null | undefined, d = 2, u = ""): string => v === null || v === undefined || !Number.isFinite(v) ? "—" : `${(Number(v.toFixed(d)) || 0).toFixed(d)}${u}`;
const node = (): NodeView | undefined => snap?.nodes[selected];
const stepsPerRev = (n?: NodeView): number | undefined => {
  const s = n?.settings;
  return s ? s.GEAR_RATIO * s.STEPS_PER_REV * s.MICROSTEP || undefined : undefined;
};
const usable = (n?: NodeView): boolean => !!n && n.link === "connected";
const moving = (n?: NodeView): boolean => bit(n?.telemetry?.status, 0);
const label = (n: NodeView): string => `ID ${n.nodeId}${n.name ? ` ${n.name}` : ""}`;

function msg(id: string, text: string, error = false): void {
  const e = el(id);
  e.textContent = text;
  e.classList.toggle("error", error);
}

function resultText(r: CommandResult): string {
  if (r.ok) return "OK";
  let t = `${r.error}: ${ERRORS[r.error ?? ""] ?? ""}`;
  if (r.error === "SOFT_LIMIT") t += `（目標 ${f(r.targetDeg, 1, "°")}、範囲 ${f(r.limitMinDeg, 1, "°")}〜${f(r.limitMaxDeg, 1, "°")}）`;
  if (r.message) t += ` ${r.message}`;
  return t;
}

async function cmd(command: string, args: unknown[] = [], out = "ops-msg", text = command): Promise<CommandResult | undefined> {
  const n = node();
  if (!n) return undefined;
  try {
    const r = await capi.command(n.nodeId, command, args);
    msg(out, `${label(n)} ${text}: ${resultText(r)}`, !r.ok);
    return r;
  } catch (error) {
    msg(out, `${text}: ${error instanceof Error ? error.message : String(error)}`, true);
    return undefined;
  }
}

// ───────────── ヘッダ ─────────────
function renderHeader(s: AppSnapshot): void {
  const pill = (id: string, cls: string, text: string): void => { el(id).className = `pill ${cls}`; el(id).querySelector("b")!.textContent = text; };
  const a = s.adapter;
  pill("st-adapter", a.state === "connected" ? (a.simulated ? "warn" : "ok") : "ng", a.state === "connected" ? (a.simulated ? "擬似（実機なし）" : "接続中") : "未接続");
  pill("st-bus", a.state !== "connected" ? "" : a.bus === "ok" ? "ok" : a.bus === "unknown" ? "" : a.bus === "no_ack" ? "ng" : "warn",
    a.state !== "connected" ? "不明" : a.bus === "ok" ? "正常" : a.bus === "no_ack" ? "ACKなし" : a.bus === "error" ? `エラー（${a.lastBusError ?? ""}）` : "—");
  pill("st-ipc", s.ipcClientConnected ? "ok" : "", s.ipcClientConnected ? "接続中" : "未接続");
  el("st-counters").textContent = a.state === "connected" ? `TX ${a.txFrames} / RX ${a.rxFrames} / エラー ${a.errorCount}` : "";
  el("adapter-error").textContent = a.state === "connected" ? "" : a.error ?? "";
  const connected = s.nodes.filter(n => n.link === "connected");
  const warns: string[] = [];
  const list = (pred: (n: NodeView) => boolean): string => connected.filter(pred).map(n => n.nodeId).join(",");
  const noLimit = list(n => !n.joint.limitsEnabled);
  const noZero = list(n => n.joint.zeroDeg === null);
  const noTimeout = list(n => n.settings?.COMM_TIMEOUT === 0);
  if (noLimit) warns.push(`ソフトリミット無効: ID ${noLimit}`);
  if (noZero) warns.push(`関節0°未設定: ID ${noZero}`);
  if (noTimeout) warns.push(`COMM_TIMEOUT=0（通信断で止まらない）: ID ${noTimeout}`);
  if (a.bus === "no_ack" && a.state === "connected") warns.unshift("ACK なし：ノードの電源・配線・終端を確認");
  el("warn-band").hidden = !warns.length;
  el("warn-band").textContent = warns.join("　｜　");
  for (const id of ["estop", "all-stop", "all-disable", "rediscover"]) el<HTMLButtonElement>(id).disabled = a.state !== "connected";
}

// ───────────── ノード一覧 ─────────────
function renderNodes(s: AppSnapshot): void {
  el("node-rows").innerHTML = s.nodes.map(n => {
    const t = n.telemetry;
    const on = n.link === "connected";
    const chips: string[] = [];
    if (on) {
      if (n.settings?.COMM_TIMEOUT === 0) chips.push("TIMEOUT=0");
      if (!n.joint.limitsEnabled) chips.push("リミット無効");
      if (n.joint.zeroDeg === null) chips.push("0°未設定");
      if (!n.positionConfirmed) chips.push("位置未確定");
      if (bit(t?.configStatus, 1)) chips.push("未保存");
      if (bit(t?.configStatus, 2)) chips.push("保存失敗");
      if (bit(t?.configStatus, 3)) chips.push("補正");
      if (bit(t?.status, 5)) chips.push("温度警告");
      if (n.exceeded) chips.push("範囲外ESTOP");
    }
    if (n.unexpected) chips.push("想定外の機器");
    const state = t ? STATES[t.state] ?? t.state : "—";
    return `<tr data-node="${n.nodeId}" class="${n.nodeId === selected ? "selected" : ""} ${on ? "" : "off"} ${t?.state === 3 || n.exceeded ? "faulted" : ""}">
      <td><b>${n.nodeId}</b></td><td>${h(n.name)}</td>
      <td>${n.link === "connected" ? "接続中" : n.link === "unknown" ? "不明" : "未接続"}</td>
      <td>${h(n.fwVersion ?? "—")}</td>
      <td>${on ? `<span class="state s-${state}">${state}</span>` : "—"}</td>
      <td class="mono">${on ? (t?.joint.jointDeg === null || t?.joint.jointDeg === undefined ? "—" : f(t.joint.jointDeg, 2, "°")) : "—"}</td>
      <td class="mono">${on ? f(t?.sensor.shaftDeg, 2, "°") : "—"}</td>
      <td>${on ? (n.positionConfirmed ? "確定" : "<span class=warn>未確定</span>") : "—"}</td>
      <td>${on ? (n.joint.zeroDeg === null ? "<span class=warn>未設定</span>" : f(n.joint.zeroDeg, 2, "°")) : "—"}</td>
      <td>${on ? (n.joint.limitsEnabled ? `${f(n.joint.limitMinDeg, 0)}〜${f(n.joint.limitMaxDeg, 0)}°` : "<span class=warn>無効</span>") : "—"}</td>
      <td class="mono">${on ? f(t?.vmMv === null || t?.vmMv === undefined ? null : t.vmMv / 1000, 1, " V") : "—"}</td>
      <td class="chips">${chips.map(c => `<span>${h(c)}</span>`).join("")}</td>
      <td><small>${n.lastOp ? `${h(n.lastOp.command)} → ${h(n.lastOp.result)}（${n.lastOp.source === "ipc" ? "モニタ" : "画面"}）` : ""}</small></td>
    </tr>`;
  }).join("");
}

// ───────────── 詳細 ─────────────
function kv(rows: Array<[string, string, boolean?]>): string {
  return `<dl class="kv">${rows.map(([k, v, w]) => `<div class="${w ? "warn" : ""}"><dt>${h(k)}</dt><dd>${h(v)}</dd></div>`).join("")}</dl>`;
}

function renderDetail(): void {
  const n = node();
  if (!n) return;
  const t = n.telemetry;
  el("detail-title").textContent = `ノード ${label(n)}`;
  const st = el("detail-state");
  if (!usable(n) || !t) { st.textContent = n.link === "connected" ? "読み出し待ち" : "未接続"; st.className = "state"; }
  else { st.textContent = STATES[t.state] ?? String(t.state); st.className = `state s-${STATES[t.state]}`; }
  el("detail-status").innerHTML = !usable(n) || !t ? `<p class="unit">${n.link === "unknown" ? "アダプタ未接続" : "ノードが接続されていません"}</p>` : `
    ${t.state === 3 ? `<div class="fault-line">FAULT: ${h(bits(t.fault, FAULTS))} — 原因を除いて「異常解除」</div>` : ""}
    ${n.exceeded ? `<div class="fault-line">センサの関節角度が可動範囲外のため ESTOP しました。範囲内へ戻す操作だけを受け付けます</div>` : ""}
    ${kv([
      ["関節角度（ステップ）", t.joint.jointDeg === null ? (n.joint.zeroDeg === null ? "0°未設定" : "位置未確定") : f(t.joint.jointDeg, 2, "°")],
      ["関節角度（センサ）", t.joint.sensorJointDeg === null ? "—" : f(t.joint.sensorJointDeg, 2, "°")],
      ["角度差", t.deviationDeg === null ? "未確定" : f(t.deviationDeg, 3, "°"), t.deviationDeg !== null && Math.abs(t.deviationDeg) > 1 && !moving(n)],
      ["POSITION", `${t.position} step`],
      ["SPEED", `${t.speed} step/s`],
      ["出力軸（ステップ換算）", f(t.posDeg, 2, "°")],
      ["出力軸（センサ）", f(t.sensor.shaftDeg, 2, "°")],
      ["センサ", `${bits(t.sensor.status, SENSOR)}（RAW ${t.sensor.raw ?? "—"}）`, !bit(t.sensor.status, 0)],
      ["STATUS", [moving(n) ? "動作中" : "停止", bit(t.status, 7) ? "目標到達" : "", bit(t.status, 6) ? "保持電流" : "", bit(t.status, 5) ? "温度警告" : ""].filter(Boolean).join("・")],
      ["VM", f(t.vmMv === null ? null : t.vmMv / 1000, 2, " V")],
      ["温度 基板 / MCU", `${f(t.boardTempC, 1, "°C")} / ${f(t.mcuTempC, 1, "°C")}`, bit(t.status, 5)],
      ["入力", bits(t.inputStatus, INPUT)],
      ...(t.encCount !== null ? [["ENC_COUNT", String(t.encCount)] as [string, string]] : []),
      ["CONFIG_STATUS", bits(t.configStatus, ["読込済", "未保存", "保存失敗", "補正"]), bit(t.configStatus, 1)]
    ])}`;

  // 操作
  const ok = usable(n);
  el("ops").classList.toggle("disabled", !ok);
  el("ops").querySelectorAll<HTMLButtonElement>("button").forEach(b => {
    let enabled = ok;
    if (b.dataset.home) enabled = ok && n.settings?.J10_MODE === 2 && !moving(n);
    if (b.id === "sync") enabled = ok && !moving(n);
    if (jog?.button === b) enabled = true;
    b.disabled = !enabled;
  });
  el("ops-note").textContent = !ok ? "ノード未接続" : n.settings?.J10_MODE === 2 ? "" : "原点復帰は J10モード=原点・リミット のみ";
  const N = stepsPerRev(n);
  const dps = Number(el<HTMLInputElement>("jog-speed").value);
  el("jog-steps").textContent = N && Number.isFinite(dps) ? `= ${Math.round(dps * N / 360)} step/s` : "";
  if (jog && (!ok || jog.nodeId !== n.nodeId)) stopJog(false);

  renderJoint(n);
  renderSettings(n);
}

function renderJoint(n: NodeView): void {
  const j = n.joint;
  const sig = JSON.stringify([n.nodeId, j]);
  const editing = document.activeElement?.id.startsWith("j-");
  if (sig !== jointSig && !editing) {
    jointSig = sig;
    for (const k of ["zeroDeg", "limitMinDeg", "limitMaxDeg", "marginDeg", "sensorToleranceDeg", "currentLimitMa"] as const) {
      el<HTMLInputElement>(`j-${k}`).value = j[k] === null ? "" : String(j[k]);
    }
    el<HTMLInputElement>("j-limitsEnabled").checked = j.limitsEnabled;
  }
  // 出力軸角度の帯（−180〜+180°、中央が原点）上に可動範囲と現在角度を描く
  const z = numOrNull("j-zeroDeg"), lo = numOrNull("j-limitMinDeg"), hi = numOrNull("j-limitMaxDeg");
  const shaft = n.telemetry?.sensor.shaftDeg ?? null;
  const pct = (deg: number): string => `${Math.min(100, Math.max(0, (deg + 180) / 360 * 100)).toFixed(2)}%`;
  let range = "";
  if (z !== null && lo !== null && hi !== null && hi > lo) {
    const a = z + lo, b = z + hi;
    const bad = a <= -180 || b >= 180;
    range = `<div class="range ${bad ? "bad" : ""}" style="left:${pct(a)};width:calc(${pct(b)} - ${pct(a)})" title="${bad ? "センサの ±180° をまたいでいます" : ""}"></div>`;
  }
  el("joint-band").innerHTML = `<div class="track"></div>${range}${z !== null ? `<div class="zero" style="left:${pct(z)}"></div>` : ""}${shaft !== null ? `<div class="mark" style="left:${pct(shaft)}" title="現在 ${shaft}°"></div>` : ""}
    <div class="labels"><span>−180°</span><span>出力軸角度（白=関節0°、黄=現在 ${f(shaft, 1, "°")}）</span><span>+180°</span></div>`;
  const ok = usable(n);
  el<HTMLButtonElement>("joint-save").disabled = !ok;
  el<HTMLButtonElement>("joint-zero").disabled = !ok || moving(n) || !bit(n.telemetry?.sensor.status, 0);
}

function numOrNull(id: string): number | null {
  const v = el<HTMLInputElement>(id).value.trim();
  return v === "" || !Number.isFinite(Number(v)) ? null : Number(v);
}

function renderSettings(n: NodeView): void {
  const s = n.settings;
  const ok = usable(n);
  const notices: string[] = [];
  if (s?.COMM_TIMEOUT === 0) notices.push("COMM_TIMEOUT=0：制御アプリが止まってもノードは停止しません。運用では 500 ms を推奨");
  if (bit(n.telemetry?.configStatus, 1)) notices.push("未保存の変更があります（電源を切ると消えます）");
  const limit = n.joint.currentLimitMa;
  for (const name of ["RUN_CURRENT", "HOLD_CURRENT"]) {
    if (limit !== null && s?.[name] !== undefined && s[name] > limit) notices.push(`${name}=${s[name]} mA が電流上限 ${limit} mA を超えています。上限以下に書き直してください`);
  }
  el("set-notice").innerHTML = ok ? notices.map(t => `<p>${h(t)}</p>`).join("") : "";
  for (const id of ["set-read", "set-save", "set-load", "set-factory", "apply-recommended"]) {
    el<HTMLButtonElement>(id).disabled = !ok || (id !== "set-read" && moving(n));
  }
  const sig = JSON.stringify([n.nodeId, s ?? null, limit]);
  const tbody = el("set-rows");
  if (sig !== settingsSig && !tbody.contains(document.activeElement)) {
    settingsSig = sig;
    tbody.innerHTML = SETTINGS.map(d => {
      const v = s?.[d.name];
      let cur = v === undefined ? "—" : `${v}${d.unit ? ` ${d.unit}` : ""}`;
      if (d.name === "FLAGS" && v !== undefined) cur = `0x${v.toString(16).toUpperCase().padStart(2, "0")}`;
      if (CHOICE_LABEL[d.name] && v !== undefined) cur = `${v} ${CHOICE_LABEL[d.name][v] ?? ""}`;
      if (d.name === "MAX_SPEED" && v !== undefined && stepsPerRev(n)) cur += `（${(v * 360 / stepsPerRev(n)!).toFixed(1)} °/s）`;
      const max = CURRENT_SETTINGS.has(d.name) && limit !== null ? Math.min(d.max, limit) : d.max;
      let input: string;
      if (d.name === "FLAGS") input = `<div class="flags">${FLAG_BITS.map((b, i) => `<label class="check"><input type="checkbox" data-bit="${i}" ${bit(v, i) ? "checked" : ""}>${b}</label>`).join("")}</div>`;
      else if (d.choices) input = `<select data-in>${d.choices.map(c => `<option value="${c}" ${c === v ? "selected" : ""}>${c}${CHOICE_LABEL[d.name] ? ` ${CHOICE_LABEL[d.name][c]}` : ""}</option>`).join("")}</select>`;
      else input = `<input type="number" data-in class="narrow" min="${d.min}" max="${max}" value="${v ?? ""}"> <small style="display:inline">${d.min}〜${max}${max !== d.max ? "（上限）" : ""}</small>`;
      return `<tr data-set="${d.name}"><td>${h(d.label)}<small class="mono">${d.name}</small>${d.hint ? `<small>${h(d.hint)}</small>` : ""}</td><td class="mono">${h(cur)}</td><td>${input}</td><td><button class="small" data-write>書込</button></td></tr>`;
    }).join("");
  }
  tbody.querySelectorAll<HTMLElement>("[data-set]").forEach(row => {
    const d = SETTINGS.find(x => x.name === row.dataset.set)!;
    row.querySelector<HTMLButtonElement>("[data-write]")!.disabled = !ok || !s || (!!d.stopOnly && moving(n));
  });
}

function renderApp(s: AppSnapshot): void {
  const sig = JSON.stringify(s.settings);
  const panel = el("app-save").closest(".panel")!;
  if (sig === appSig || panel.contains(document.activeElement)) return;
  appSig = sig;
  for (const k of ["telemetryPeriodMs", "responseTimeoutMs", "jogPeriodMs", "discoveryPeriodS"] as const) {
    el<HTMLInputElement>(`a-${k}`).value = String(s.settings[k]);
  }
  el("names").innerHTML = Array.from({ length: 8 }, (_, id) =>
    `<label>${id} <input data-name="${id}" maxlength="16" value="${h(s.settings.nodeNames[String(id)] ?? "")}"></label>`).join("");
}

// ───────────── ジョグ ─────────────
function startJog(dir: -1 | 1, button: HTMLElement, pointerId: number): void {
  const n = node();
  const N = stepsPerRev(n);
  const dps = Number(el<HTMLInputElement>("jog-speed").value);
  if (!n || !N || !(dps > 0)) { msg("ops-msg", "ジョグ速度（°/s）と設定の読み込みを確認してください", true); return; }
  stopJog(false);
  const speed = Math.max(1, Math.round(dps * N / 360)) * dir;
  const send = (): void => {
    void capi.command(n.nodeId, "VEL", [speed]).then(r => {
      if (!r.ok) { msg("ops-msg", `ジョグ: ${resultText(r)}`, true); stopJog(false); }
    });
  };
  send();
  jog = { nodeId: n.nodeId, timer: window.setInterval(send, 250), button, pointerId };
  button.classList.add("pressed");
  msg("ops-msg", `ジョグ中 ${dir > 0 ? "+" : "−"}${dps} °/s（${speed} step/s）`);
}

function stopJog(sendStop = true): void {
  if (!jog) return;
  const j = jog;
  jog = undefined;
  clearInterval(j.timer);
  j.button.classList.remove("pressed");
  if (sendStop) void capi.command(j.nodeId, "STOP");
}

// ───────────── 全体 ─────────────
async function doEstop(): Promise<void> {
  stopJog(false);
  try {
    const r = await capi.estop();
    msg("ops-msg", `ESTOP: ${r.results.map(x => `ID ${x.nodeId} ${x.ok ? "停止確認" : x.error}`).join(" / ") || "対象なし"}（励磁は維持）`, r.results.some(x => !x.ok));
  } catch (error) {
    msg("ops-msg", `ESTOP 失敗: ${error instanceof Error ? error.message : String(error)}`, true);
  }
}

function onLog(e: LogEntry): void {
  const time = new Date(e.timestamp).toLocaleTimeString();
  logLines.push(`${time} ${e.level === "error" ? "✖" : e.level === "warn" ? "!" : " "} [${e.source}${e.nodeId === undefined ? "" : ` ${e.nodeId}`}] ${e.text}`);
  if (logLines.length > 600) logLines.splice(0, logLines.length - 600);
  const pre = el("log");
  const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
  pre.textContent = logLines.join("\n");
  if (atBottom) pre.scrollTop = pre.scrollHeight;
}

function render(s: AppSnapshot): void {
  snap = s;
  renderHeader(s);
  renderNodes(s);
  renderDetail();
  renderApp(s);
}

function bind(): void {
  el("estop").addEventListener("click", () => void doEstop());
  window.addEventListener("keydown", e => { if (e.key === "Escape") { e.preventDefault(); void doEstop(); } });
  el("all-stop").addEventListener("click", () => { stopJog(false); void capi.broadcast("STOP"); });
  el("all-disable").addEventListener("click", () => {
    if (confirm("全ノードを脱力します。重力のかかる関節は落ちる恐れがあります。よろしいですか？")) { stopJog(false); void capi.broadcast("DISABLE"); }
  });
  el("rediscover").addEventListener("click", () => void capi.rediscover());
  el("node-rows").addEventListener("click", e => {
    const row = (e.target as HTMLElement).closest<HTMLElement>("[data-node]");
    if (!row) return;
    stopJog();
    selected = Number(row.dataset.node);
    settingsSig = ""; jointSig = "";
    msg("ops-msg", ""); msg("joint-msg", ""); msg("set-msg", "");
    if (snap) render(snap);
  });

  const ops = el("ops");
  ops.addEventListener("click", e => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button");
    if (!b || b.disabled || b.dataset.jog) return;
    if (b.dataset.cmd) void cmd(b.dataset.cmd, [], "ops-msg", b.textContent ?? b.dataset.cmd);
    else if (b.dataset.rel) {
      const d = Number(el<HTMLInputElement>("rel-deg").value) * Number(b.dataset.rel);
      if (!Number.isFinite(d) || d === 0) return msg("ops-msg", "角度を入力してください", true);
      void cmd("MOVE_DEG", [d], "ops-msg", `${d > 0 ? "+" : ""}${d}° 回転`);
    } else if (b.id === "moveto-deg") {
      const v = numOrNull("abs-deg");
      if (v === null) return msg("ops-msg", "目標角度を入力してください", true);
      void cmd("MOVETO_DEG", [v], "ops-msg", `目標 ${v}°`);
    } else if (b.dataset.step) {
      const v = Number(el<HTMLInputElement>("steps").value);
      if (!Number.isInteger(v)) return msg("ops-msg", "ステップは整数です", true);
      void cmd(b.dataset.step, [v], "ops-msg", `${b.dataset.step} ${v}`);
    } else if (b.dataset.home) void cmd("HOME", [b.dataset.home], "ops-msg", `原点復帰 ${b.dataset.home}`);
    else if (b.id === "sync") {
      if (confirm("出力軸センサの角度から POSITION を書き換えます。よろしいですか？")) void cmd("SYNC_POSITION", [], "ops-msg", "センサから位置合わせ");
    }
  });
  ops.addEventListener("pointerdown", e => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-jog]");
    if (!b || b.disabled) return;
    b.setPointerCapture(e.pointerId);
    startJog(Number(b.dataset.jog) as -1 | 1, b, e.pointerId);
  });
  const end = (e: PointerEvent): void => { if (jog?.pointerId === e.pointerId) stopJog(); };
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
  window.addEventListener("blur", () => stopJog());
  el("jog-speed").addEventListener("input", () => renderDetail());

  // 関節設定
  for (const k of ["zeroDeg", "limitMinDeg", "limitMaxDeg"]) el(`j-${k}`).addEventListener("input", () => { const n = node(); if (n) renderJoint(n); });
  el("joint-zero").addEventListener("click", () => {
    if (confirm("現在の姿勢を関節0°にします。関節が基準姿勢（DH の 0°）にあることを確認しましたか？")) void cmd("JOINT_ZERO_SET", [], "joint-msg", "関節0°設定").then(() => { jointSig = ""; });
  });
  el("joint-save").addEventListener("click", () => {
    const n = node();
    if (!n) return;
    const config: Record<string, unknown> = { limitsEnabled: el<HTMLInputElement>("j-limitsEnabled").checked };
    for (const k of ["zeroDeg", "limitMinDeg", "limitMaxDeg", "marginDeg", "sensorToleranceDeg", "currentLimitMa"]) config[k] = numOrNull(`j-${k}`);
    if (config.marginDeg === null) delete config.marginDeg;
    if (config.sensorToleranceDeg === null) delete config.sensorToleranceDeg;
    if (n.joint.limitsEnabled && !config.limitsEnabled && !confirm("ソフトリミットを無効にします。可動範囲外への指令も拒否されなくなります。よろしいですか？")) return;
    void cmd("JOINT_CONFIG_SET", [config], "joint-msg", "関節設定").then(() => { jointSig = ""; });
  });

  // ノード設定
  el("set-rows").addEventListener("click", e => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-write]");
    const row = b?.closest<HTMLElement>("[data-set]");
    const n = node();
    if (!b || !row || !n) return;
    const d = SETTINGS.find(x => x.name === row.dataset.set)!;
    let v: number;
    if (d.name === "FLAGS") v = Array.from(row.querySelectorAll<HTMLInputElement>("[data-bit]")).reduce((a, c) => a | (c.checked ? 1 << Number(c.dataset.bit) : 0), 0);
    else {
      const raw = row.querySelector<HTMLInputElement | HTMLSelectElement>("[data-in]")!.value;
      v = Number(raw);
      if (raw.trim() === "" || !Number.isInteger(v) || v < d.min || v > d.max) return msg("set-msg", `${d.label}: ${d.min}〜${d.max} の整数で入力してください`, true);
      const limit = n.joint.currentLimitMa;
      if (CURRENT_SETTINGS.has(d.name) && limit !== null && v > limit) return msg("set-msg", `${d.label}: 電流上限 ${limit} mA 以下で入力してください（上限は関節設定で変更）`, true);
    }
    const old = n.settings?.[d.name];
    let warn = d.confirm;
    if (d.name === "FLAGS" && old !== undefined && ((old ^ v) & 0b101)) warn = "方向反転・センサDIR の変更は回転方向と関節0°に影響します（センサDIR を変えると関節0°は無効）";
    if (warn && old !== v && !confirm(`${d.label} を ${old} → ${v} に変更します。${warn}`)) return;
    void cmd("WRITE_SETTING", [d.name, v], "set-msg", `${d.name}=${v}`).then(() => { settingsSig = ""; });
  });
  el("set-read").addEventListener("click", () => { settingsSig = ""; void cmd("READ_SETTINGS", [], "set-msg", "設定の読み直し"); });
  el("set-save").addEventListener("click", () => void cmd("SAVE_SETTINGS", [], "set-msg", "保存"));
  el("set-load").addEventListener("click", () => { if (confirm("Flash の設定を読み直します。未保存の変更は失われます。")) void cmd("LOAD_SETTINGS", [], "set-msg", "Flashから読込"); });
  el("set-factory").addEventListener("click", () => { if (confirm("工場出荷値に戻します（保存は別操作）。関節0°が無効になる場合があります。")) void cmd("FACTORY_SETTINGS", [], "set-msg", "工場出荷値"); });
  el("apply-recommended").addEventListener("click", async () => {
    if (!confirm("COMM_TIMEOUT=500 ms を書き込んで保存します。制御アプリが止まると 0.5 秒でノードが減速停止するようになります。")) return;
    const r = await cmd("WRITE_SETTING", ["COMM_TIMEOUT", 500], "set-msg", "COMM_TIMEOUT=500");
    if (r?.ok) await cmd("SAVE_SETTINGS", [], "set-msg", "COMM_TIMEOUT=500 を保存");
  });

  // アプリ設定
  el("app-save").addEventListener("click", async () => {
    const next: Partial<AppSettings> = { nodeNames: {} };
    for (const k of ["telemetryPeriodMs", "responseTimeoutMs", "jogPeriodMs", "discoveryPeriodS"] as const) next[k] = Number(el<HTMLInputElement>(`a-${k}`).value);
    el("names").querySelectorAll<HTMLInputElement>("[data-name]").forEach(i => { if (i.value.trim()) next.nodeNames![i.dataset.name!] = i.value.trim(); });
    const saved = await capi.saveSettings(next);
    appSig = "";
    const timeouts = snap?.nodes.filter(n => n.link === "connected" && (n.settings?.COMM_TIMEOUT ?? 0) > 0 && saved.telemetryPeriodMs * 3 > n.settings!.COMM_TIMEOUT) ?? [];
    msg("app-msg", timeouts.length
      ? `保存しました。注意: テレメトリ周期が COMM_TIMEOUT の 1/3 を超えるノードがあります（ID ${timeouts.map(n => n.nodeId).join(",")}）`
      : "保存しました", timeouts.length > 0);
  });
  el<HTMLInputElement>("trace").addEventListener("change", e => void capi.setTrace((e.target as HTMLInputElement).checked));
  el("log-clear").addEventListener("click", () => { logLines.length = 0; el("log").textContent = ""; });
}

async function initApp(): Promise<void> {
  bind();
  (await capi.getLogs()).forEach(onLog);
  capi.onLog(onLog);
  capi.onSnapshot(render);
  render(await capi.getSnapshot());
}

void initApp();
