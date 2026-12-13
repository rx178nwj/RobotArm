// Robot Arm Monitor（CAN 構成）renderer。データ源は main プロセスの MonitorService だけ。
type MonitorSnapshot = import("../shared/types").MonitorSnapshot;
type AxisView = import("../shared/types").AxisView;
type NodeTelemetry = import("../shared/types").NodeTelemetry;
type MonitorSettings = import("../shared/types").MonitorSettings;
type MonitorEvent = import("../shared/types").MonitorEvent;
type IpcLogEntry = import("../shared/types").IpcLogEntry;
type CommandRequest = import("../shared/types").CommandRequest;
type CommandResult = import("../shared/types").CommandResult;
type EstopResult = import("../shared/types").EstopResult;
type JointConfig = import("../shared/types").JointConfig;
type TelemetryLogState = import("../shared/types").TelemetryLogState;
type NodeConnection = import("../shared/types").NodeConnection;
type DhLabState = import("../main/dh-lab-service").LabState;

interface Window {
  uPlot: any;
  nodeDefs: typeof import("../shared/node-defs");
  robotArmApi: {
    dhLabState(): Promise<DhLabState>;
    dhLabEdit(index: number, source: import("../shared/dh-lab").EditSource, value: number): Promise<DhLabState>;
    dhLabReplace(config: unknown, save?: boolean): Promise<DhLabState>;
    dhLabSave(): Promise<DhLabState>;
    dhLabImport(): Promise<DhLabState | null>;
    dhLabExport(): Promise<string | null>;
    dhLabConnect(): Promise<DhLabState>;
    dhLabDisconnect(): Promise<DhLabState>;
    dhLabArm(): Promise<DhLabState>;
    dhLabDisarm(): Promise<DhLabState>;
    dhLabSend(): Promise<DhLabState>;
    dhLabEstop(): Promise<DhLabState>;
    dhLabClearStop(): Promise<DhLabState>;
    dhLabOutput(target: string): Promise<DhLabState>;
    dhLabStream(q: number[]): Promise<DhLabState>;
    /** 実機の関節角度（センサ, 0 位置設定済み）から求めた姿勢 */
    dhLabActual(): Promise<import("../shared/dh-lab").ActualPose>;
    dhLabAdoptActual(): Promise<DhLabState>;
    onDhLabChanged(callback: (state: DhLabState) => void): () => void;
    openSimWindow(): Promise<void>;
    getSnapshot(): Promise<MonitorSnapshot>;
    getNodes(): Promise<Array<NodeConnection & { settings?: Record<string, number> }>>;
    getSettings(): Promise<MonitorSettings>;
    saveSettings(value: MonitorSettings): Promise<MonitorSettings>;
    sendCommand(request: CommandRequest): Promise<CommandResult>;
    refreshNode(axisId: number): Promise<void>;
    sendEstop(): Promise<EstopResult>;
    setTelemetryFrameLog(enabled: boolean): Promise<void>;
    getCsvState(): Promise<TelemetryLogState>;
    startCsv(): Promise<TelemetryLogState>;
    stopCsv(): Promise<TelemetryLogState>;
    getEventLogFile(): Promise<string>;
    confirm(message: string): boolean;
    onSnapshot(callback: (snapshot: MonitorSnapshot) => void): () => void;
    onEvent(callback: (event: MonitorEvent) => void): () => void;
    onLog(callback: (entry: IpcLogEntry) => void): () => void;
  };
}

const Defs = window.nodeDefs;
const api = window.robotArmApi;

type AppTab = "monitor" | "detail" | "verify" | "compare" | "settings" | "dh-lab";

let snapshot: MonitorSnapshot = {
  timestamp: 0,
  connection: { pipe: false, adapter: "unknown", nodes: [] },
  axes: []
};
let settings: MonitorSettings = { axisMapping: [], deviationThresholdDeg: 1, graphWindowSeconds: 60 };
let activeTab: AppTab = "monitor";
let detailAxis = 1;
let settingsAxis = 1;
let trends: TrendCharts.Dashboard;
let trendPaused = false;
let csvState: TelemetryLogState = { active: false };
const events: MonitorEvent[] = [];
const logLines: string[] = [];
/** SOFT_LIMIT_EXCEEDED を受けた軸（センサの関節角度が範囲内に戻るまで強調する） */
const exceededAxes = new Set<number>();
let verifySignature = "";
let mappingSignature = "";
let settingsSignature = "";
let jointSignature = "";

interface JogState { axisId: number; timer: number; pointerId: number; button: HTMLElement }
let jog: JogState | undefined;

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const esc = (value: unknown): string => String(value ?? "").replace(/[&<>"']/g, c => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" } as Record<string, string>
)[c]);

// ───────────────────────── 書式 ─────────────────────────

/** 丸めると 0 になる負数を "-0.00" と出さない */
function round(value: number, digits: number): number {
  const rounded = Number(value.toFixed(digits));
  return rounded === 0 ? 0 : rounded;
}

function fmt(value: number | null | undefined, digits = 2, unit = ""): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${round(value, digits).toFixed(digits)}${unit}`;
}

function fmtSigned(value: number | null | undefined, digits = 2, unit = "°"): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const v = round(value, digits);
  return `${v >= 0 ? "+" : ""}${v.toFixed(digits)}${unit}`;
}

function axisOf(axisId: number): AxisView | undefined {
  return snapshot.axes.find(axis => axis.axisId === axisId);
}

function isMoving(t: NodeTelemetry | undefined): boolean {
  return Defs.hasBit(t?.status, 0);
}

function sensorUsable(t: NodeTelemetry | undefined): boolean {
  if (!t) return false;
  const s = t.sensor.status;
  return Defs.hasBit(s, 0) && !Defs.hasBit(s, 1) && !Defs.hasBit(s, 2) && !Defs.hasBit(s, 3) && t.sensor.shaftDeg !== null;
}

function sensorProblem(t: NodeTelemetry | undefined): string {
  if (!t) return "";
  const s = t.sensor.status;
  if (Defs.hasBit(s, 3)) return "センサ応答なし";
  if (Defs.hasBit(s, 1)) return "磁石が強すぎ";
  if (Defs.hasBit(s, 2)) return "磁石が弱すぎ";
  if (!Defs.hasBit(s, 0)) return "センサ無効";
  return "";
}

function deviationWarn(t: NodeTelemetry | undefined): boolean {
  return !!t && !isMoving(t) && t.deviationDeg !== null && Math.abs(t.deviationDeg) > settings.deviationThresholdDeg;
}

function jointText(t: NodeTelemetry | undefined, which: "jointDeg" | "sensorJointDeg"): string {
  const j = t?.joint;
  if (!t || !j) return "—";
  if (!j.zeroSet) return "0°未設定";
  const value = j[which];
  if (value === null) return which === "jointDeg" ? "位置未確定" : sensorProblem(t) || "—";
  return fmt(value, 2, "°");
}

function canOperate(axis: AxisView | undefined): boolean {
  return !!axis && snapshot.connection.pipe && axis.link === "connected";
}

function resultText(result: CommandResult): string {
  if (result.ok) return "OK";
  let text = Defs.errorText(result.error);
  if (result.error === "SOFT_LIMIT") {
    text += `（目標 ${fmt(result.targetDeg, 1, "°")}、可動範囲 ${fmt(result.limitMinDeg, 1, "°")}〜${fmt(result.limitMaxDeg, 1, "°")}）`;
  }
  if (result.message && !text.includes(result.message)) text += `：${result.message}`;
  return text;
}

function setMessage(id: string, text: string, error = false): void {
  const element = $(id);
  element.textContent = text;
  element.classList.toggle("error", error);
}

// ───────────────────────── コマンド ─────────────────────────

async function command(
  axisId: number,
  name: CommandRequest["command"],
  args: unknown[] | undefined,
  messageId: string,
  label: string = name
): Promise<CommandResult | undefined> {
  const axis = axisOf(axisId);
  const prefix = `${axis?.label ?? `J${axisId}`} ${label}`;
  try {
    const result = await api.sendCommand({ axisId, command: name, ...(args ? { args } : {}) });
    setMessage(messageId, `${prefix}: ${resultText(result)}`, !result.ok);
    return result;
  } catch (error) {
    setMessage(messageId, `${prefix}: ${error instanceof Error ? error.message : String(error)}`, true);
    return undefined;
  }
}

function confirmAction(text: string): boolean {
  // window.confirm() は閉じた後に入力欄へ打てなくなる（Electron/Windows）ためメインのダイアログを使う
  return api.confirm(text);
}

async function syncPosition(axisId: number, messageId: string): Promise<void> {
  const label = axisOf(axisId)?.label ?? `J${axisId}`;
  if (!confirmAction(`${label}: 出力軸センサの角度から位置（POSITION）を書き換えます。よろしいですか？`)) return;
  await command(axisId, "SYNC_POSITION", undefined, messageId, "センサから位置合わせ");
}

async function jointZeroSet(axisId: number, messageId: string): Promise<void> {
  const label = axisOf(axisId)?.label ?? `J${axisId}`;
  if (!confirmAction(`${label}: 現在の姿勢を関節0°にします（関節0°を置き換えます）。\n関節が基準姿勢にあることを確認しましたか？`)) return;
  await command(axisId, "JOINT_ZERO_SET", undefined, messageId, "関節0°設定");
}

function startJog(axisId: number, direction: -1 | 1, speed: number, pointerId: number, button: HTMLElement, messageId: string): void {
  stopJog();
  if (!Number.isFinite(speed) || speed <= 0) {
    setMessage(messageId, "ジョグ速度は正の数で指定してください", true);
    return;
  }
  const velocity = Math.round(direction * speed);
  const send = (): void => {
    void api.sendCommand({ axisId, command: "VEL", args: [velocity] }).then(result => {
      if (!result.ok) {
        setMessage(messageId, `ジョグ: ${resultText(result)}`, true);
        stopJog(false);
      }
    }).catch(error => {
      setMessage(messageId, `ジョグ: ${error instanceof Error ? error.message : String(error)}`, true);
      stopJog(false);
    });
  };
  send();
  // COMM_TIMEOUT の生存通知は制御アプリのテレメトリ読み出しが兼ねる。VEL は押下中の意思表示として 200 ms ごとに再送する
  const timer = window.setInterval(send, 200);
  jog = { axisId, timer, pointerId, button };
  button.classList.add("pressed");
  setMessage(messageId, `ジョグ中（${velocity} step/s）`);
}

function stopJog(sendStop = true): void {
  if (!jog) return;
  const current = jog;
  jog = undefined;
  window.clearInterval(current.timer);
  current.button.classList.remove("pressed");
  if (sendStop) void api.sendCommand({ axisId: current.axisId, command: "STOP" }).catch(() => undefined);
}

async function estop(): Promise<void> {
  stopJog(false);
  const element = $("estop-result");
  element.textContent = "ESTOP送信中…";
  try {
    const result = await api.sendEstop();
    const parts = result.results.map(r => {
      const label = snapshot.axes.find(a => a.nodeId === r.nodeId)?.label ?? `Node ${r.nodeId}`;
      return `${label}:${r.ok ? "停止確認" : r.error === "TIMEOUT" ? "応答なし" : r.error ?? "NG"}`;
    });
    element.textContent = `${parts.join(" / ") || "対象ノードなし"} — 励磁は維持。脱力は各軸の「脱力」で`;
    element.classList.toggle("error", result.results.some(r => !r.ok));
  } catch (error) {
    element.textContent = `ESTOP失敗: ${error instanceof Error ? error.message : String(error)}`;
    element.classList.add("error");
  }
}

// ───────────────────────── ヘッダ（F-RAM-CONN-01） ─────────────────────────

function renderConnection(): void {
  const c = snapshot.connection;
  const set = (id: string, state: "ok" | "ng" | "unknown", text: string): void => {
    const element = $(id);
    element.className = `conn ${state}`;
    element.querySelector("b")!.textContent = text;
  };
  set("conn-pipe", c.pipe ? "ok" : "ng", c.pipe ? "接続中" : "未接続（再接続中）");
  if (!c.pipe) {
    set("conn-adapter", "unknown", "不明");
    set("conn-nodes", "unknown", "不明");
  } else {
    set("conn-adapter", c.adapter === "connected" ? "ok" : c.adapter === "disconnected" ? "ng" : "unknown",
      c.adapter === "connected" ? "接続中" : c.adapter === "disconnected" ? "未接続" : "不明");
    if (c.adapter !== "connected") set("conn-nodes", "unknown", "不明");
    else set("conn-nodes", c.nodes.length ? "ok" : "ng",
      c.nodes.length ? `${c.nodes.length}台 (ID ${c.nodes.map(n => n.nodeId).join(",")})` : "なし");
  }
  $<HTMLButtonElement>("estop").disabled = !c.pipe;
  if (!c.pipe) $("estop-result").textContent = "制御アプリ未接続のため使用不可";
  else if ($("estop-result").textContent === "制御アプリ未接続のため使用不可") $("estop-result").textContent = "全ノードを即停止";
}

// ───────────────────────── モニタ：軸カード ─────────────────────────

function axisWarnings(axis: AxisView): string[] {
  const t = axis.telemetry;
  const warnings: string[] = [];
  if (!t) return warnings;
  if (exceededAxes.has(axis.axisId)) warnings.push("可動範囲外を検出しESTOP");
  if (axis.settings && axis.settings.COMM_TIMEOUT === 0) warnings.push("通信タイムアウト無効");
  if (Defs.hasBit(t.configStatus, 1)) warnings.push("設定未保存");
  if (t.joint && !t.joint.limitsEnabled) warnings.push("リミット無効");
  if (Defs.hasBit(t.status, 5)) warnings.push("温度警告");
  if (Defs.hasBit(t.inputStatus, 4)) warnings.push("原点失敗");
  if (Defs.hasBit(t.inputStatus, 5)) warnings.push("リミット停止");
  return warnings;
}

function statusChips(t: NodeTelemetry): string[] {
  const chips: string[] = [];
  if (Defs.hasBit(t.inputStatus, 2)) chips.push("原点復帰中");
  else if (isMoving(t)) chips.push("動作中");
  else if (Defs.hasBit(t.status, 6)) chips.push("保持");
  else if (Defs.hasBit(t.status, 7)) chips.push("到達");
  else chips.push("停止");
  if (Defs.hasBit(t.inputStatus, 3)) chips.push("原点確定");
  return chips;
}

function rangeBar(t: NodeTelemetry): string {
  const j = t.joint;
  if (!j || j.limitMinDeg === null || j.limitMaxDeg === null || j.limitMaxDeg <= j.limitMinDeg) return "";
  const span = j.limitMaxDeg - j.limitMinDeg;
  const marker = (value: number | null, cls: string): string => {
    if (value === null) return "";
    const pct = Math.min(100, Math.max(0, ((value - j.limitMinDeg!) / span) * 100));
    return `<i class="${cls}" style="left:${pct.toFixed(1)}%"></i>`;
  };
  return `<div class="range ${j.limitsEnabled ? "" : "disabled"}">
    <div class="range-track">${marker(j.sensorJointDeg, "m-sensor")}${marker(j.jointDeg, "m-step")}</div>
    <div class="range-labels"><span>${fmt(j.limitMinDeg, 0, "°")}</span><span>${fmt(j.limitMaxDeg, 0, "°")}</span></div>
  </div>`;
}

function renderCard(axis: AxisView): string {
  const t = axis.telemetry;
  const head = `<div class="card-head"><div><h3>${esc(axis.label)}</h3><small>${axis.nodeId === undefined ? "ノード未割当" : `Node ${axis.nodeId}${axis.fwVersion ? ` · FW ${esc(axis.fwVersion)}` : ""}`}</small></div>`;
  if (axis.link === "unassigned") return `${head}<span class="state">未割当</span></div><p class="card-empty">設定タブでノードを割り当ててください</p>`;
  if (!t) return `${head}<span class="state s-off">未接続</span></div><p class="card-empty">${axis.link === "connected" ? "テレメトリ待ち" : "ノードが接続されていません"}</p>`;
  const state = Defs.stateName(t.state);
  const stateLabel = axis.link === "connected" ? state : "未接続";
  const faults = t.state === 3 ? Defs.bitNames(t.fault, Defs.FAULT_BITS, false) : [];
  // 関節0°未設定の軸は、関節角度の代わりに出力軸センサの角度を見せる（0°設定の目安）
  const zeroSet = !!t.joint?.zeroSet;
  const sensorLabel = zeroSet ? "センサ" : "出力軸";
  const sensorJoint = zeroSet ? jointText(t, "sensorJointDeg") : sensorUsable(t) ? fmt(t.sensor.shaftDeg, 2, "°") : sensorProblem(t) || "—";
  const warn = deviationWarn(t);
  const warnings = axisWarnings(axis);
  return `${head}<span class="state s-${axis.link === "connected" ? state : "off"}">${stateLabel}</span></div>
    ${t.state === 3 ? `<div class="fault-line">FAULT: ${esc(faults.join(" · ") || "不明")}</div>` : ""}
    <div class="card-angle">
      <div><span class="big">${esc(jointText(t, "jointDeg"))}</span><small>関節角度</small></div>
      <div class="card-angle-sub">
        <span>${sensorLabel} <b>${esc(sensorJoint)}</b></span>
        <span class="${warn ? "warn" : ""}">差 <b>${t.deviationDeg === null ? "未確定" : fmtSigned(t.deviationDeg)}</b></span>
      </div>
    </div>
    ${rangeBar(t)}
    <div class="card-foot">
      <span>${statusChips(t).map(esc).join(" · ")}</span>
      <span>${fmt(t.vmMv === null ? null : t.vmMv / 1000, 1, " V")} · <span class="${Defs.hasBit(t.status, 5) ? "warn" : ""}">${fmt(t.boardTempC, 1, " °C")}</span></span>
    </div>
    ${warnings.length ? `<div class="card-warn">${warnings.map(w => `<span>${esc(w)}</span>`).join("")}</div>` : ""}`;
}

function renderCards(): void {
  const container = $("axis-cards");
  const axes = snapshot.axes.filter(axis => axis.link !== "unassigned");
  const showAxes = axes.length ? axes : snapshot.axes.slice(0, 1);
  const signature = showAxes.map(a => a.axisId).join(",");
  if (container.dataset.signature !== signature) {
    container.dataset.signature = signature;
    container.innerHTML = showAxes.map(axis => `<article class="axis-card" data-axis="${axis.axisId}" tabindex="0"></article>`).join("");
  }
  for (const axis of showAxes) {
    const card = container.querySelector<HTMLElement>(`[data-axis="${axis.axisId}"]`);
    if (!card) continue;
    const t = axis.telemetry;
    card.className = [
      "axis-card",
      axis.link,
      axis.stale && axis.link !== "unassigned" ? "stale" : "",
      t?.state === 3 || exceededAxes.has(axis.axisId) ? "faulted" : ""
    ].filter(Boolean).join(" ");
    card.innerHTML = renderCard(axis);
  }
}

// ───────────────────────── 軸詳細 ─────────────────────────

function renderAxisButtons(containerId: string, selected: number): void {
  const container = $(containerId);
  const html = snapshot.axes.map(axis => {
    const cls = [axis.axisId === selected ? "active" : "", axis.link, axis.telemetry?.state === 3 ? "faulted" : ""].join(" ");
    return `<button class="${cls}" data-select-axis="${axis.axisId}">${esc(axis.label)}${axis.nodeId === undefined ? "" : `<small>N${axis.nodeId}</small>`}</button>`;
  }).join("");
  if (container.dataset.html !== html) {
    container.dataset.html = html;
    container.innerHTML = html;
  }
}

function kv(rows: Array<[string, string, string?]>): string {
  return `<dl class="kv">${rows.map(([k, v, cls]) => `<div class="${cls ?? ""}"><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>`;
}

function renderDetail(): void {
  renderAxisButtons("detail-axis-buttons", detailAxis);
  const axis = axisOf(detailAxis);
  const t = axis?.telemetry;
  $("detail-title").textContent = axis ? `${axis.label}${axis.nodeId === undefined ? "" : `（Node ${axis.nodeId}）`}` : "状態";
  const stateEl = $("detail-state");
  if (!axis || axis.link === "unassigned") {
    stateEl.textContent = "未割当"; stateEl.className = "state";
  } else if (!t || axis.link !== "connected") {
    stateEl.textContent = "未接続"; stateEl.className = "state s-off";
  } else {
    stateEl.textContent = Defs.stateName(t.state); stateEl.className = `state s-${Defs.stateName(t.state)}`;
  }

  const status = $("detail-status");
  if (!axis || !t) {
    status.innerHTML = `<p class="empty">${axis?.link === "unassigned" ? "ノードが割り当てられていません（設定タブ）" : "テレメトリがありません"}</p>`;
  } else {
    const j = t.joint;
    const faults = Defs.bitNames(t.fault, Defs.FAULT_BITS);
    status.innerHTML = `
      ${axis.stale ? `<p class="stale-note">表示値は最終受信値です（更新停止）</p>` : ""}
      ${t.state === 3 ? `<div class="fault-line">FAULT: ${esc(faults.join("・") || "不明")} — 原因を取り除いて「異常解除」</div>` : ""}
      ${exceededAxes.has(axis.axisId) ? `<div class="fault-line">可動範囲外を検出し ESTOP しました。範囲内へ戻す操作だけが受け付けられます</div>` : ""}
      <h3>関節</h3>
      ${kv([
        ["関節角度（ステップ）", jointText(t, "jointDeg")],
        ["関節角度（センサ）", jointText(t, "sensorJointDeg")],
        ["差", t.deviationDeg === null ? "未確定" : fmtSigned(t.deviationDeg), deviationWarn(t) ? "warn" : ""],
        ["可動範囲", j && j.limitMinDeg !== null ? `${fmt(j.limitMinDeg, 1, "°")} 〜 ${fmt(j.limitMaxDeg, 1, "°")}${j.limitsEnabled ? "" : "（リミット無効）"}` : "未設定", j && !j.limitsEnabled ? "warn" : ""],
        ["関節0°の出力軸角度", j?.zeroSet ? fmt(j.zeroDeg, 2, "°") : "未設定"],
        ["位置", j?.positionConfirmed ? "確定" : "未確定", j && !j.positionConfirmed ? "warn" : ""]
      ])}
      <h3>モータ</h3>
      ${kv([
        ["動作", statusChips(t).join("・")],
        ["位置", `${t.position} step`],
        ["出力軸角度（ステップ換算）", fmt(t.posDeg, 2, "°")],
        ["速度", `${t.speed} step/s`],
        ["電源", fmt(t.vmMv === null ? null : t.vmMv / 1000, 2, " V")],
        ["基板温度 / MCU", `${fmt(t.boardTempC, 1, " °C")} / ${fmt(t.mcuTempC, 1, " °C")}`, Defs.hasBit(t.status, 5) ? "warn" : ""],
        ["原点・入力", Defs.bitNames(t.inputStatus, Defs.INPUT_BITS).join("・") || "—"],
        ...(t.encCount !== null && axis.settings?.J10_MODE === 1 ? [["エンコーダ", `${t.encCount} count`] as [string, string]] : [])
      ])}
      <h3>出力軸センサ（AS5600）</h3>
      ${kv([
        ["出力軸角度", sensorUsable(t) ? fmt(t.sensor.shaftDeg, 2, "°") : "—"],
        ["生値", t.sensor.raw === null ? "—" : `${t.sensor.raw} / 4095`],
        ["状態", Defs.bitNames(t.sensor.status, Defs.SENSOR_BITS).join("・") || "—", sensorProblem(t) ? "warn" : ""]
      ])}`;
  }
  updateDetailControls(axis);
  renderRawTable(axis);
}

function updateDetailControls(axis: AxisView | undefined): void {
  const ok = canOperate(axis);
  const t = axis?.telemetry;
  const moving = isMoving(t);
  const homeCapable = axis?.settings?.J10_MODE === 2;
  const panel = $("detail-control");
  panel.classList.toggle("disabled", !ok);
  panel.querySelectorAll<HTMLButtonElement>("button").forEach(button => {
    let enabled = ok;
    if (button.dataset.home) enabled = ok && homeCapable && !moving;
    if (button.id === "sync-position") enabled = ok && !moving;
    if (button.id === "joint-zero") enabled = ok && !moving && sensorUsable(t);
    if (button.dataset.jog && jog?.button === button) enabled = true;
    button.disabled = !enabled;
  });
  $("detail-control-note").textContent = !snapshot.connection.pipe ? "制御アプリ未接続"
    : !axis || axis.link === "unassigned" ? "ノード未割当"
      : axis.link !== "connected" ? "ノード未接続"
        : homeCapable ? "" : "原点復帰は J10モード=原点・リミット のノードのみ";
  if (!ok && jog && jog.axisId === axis?.axisId) stopJog(false);
}

function renderRawTable(axis: AxisView | undefined): void {
  const raw = $("detail-raw");
  if (!(raw.parentElement as HTMLDetailsElement).open) return;
  const t = axis?.telemetry;
  if (!t) { raw.innerHTML = `<p class="empty">テレメトリがありません</p>`; return; }
  const hex = (v: number): string => `0x${v.toString(16).toUpperCase().padStart(2, "0")}`;
  const rows: Array<[string, string, string]> = [
    ["state", String(t.state), Defs.stateName(t.state)],
    ["fault", hex(t.fault), Defs.bitNames(t.fault, Defs.FAULT_BITS, false).join(" ") || "—"],
    ["status", hex(t.status), Defs.bitNames(t.status, Defs.STATUS_BITS, false).join(" ") || "—"],
    ["cmdResult", String(t.cmdResult), ["OK", "REJECTED", "INVALID", "FAILED"][t.cmdResult] ?? "—"],
    ["position", String(t.position), `${t.position} step`],
    ["speed", String(t.speed), `${t.speed} step/s`],
    ["vmMv", String(t.vmMv), fmt(t.vmMv === null ? null : t.vmMv / 1000, 3, " V")],
    ["boardTempC", String(t.boardTempC), fmt(t.boardTempC, 1, " °C")],
    ["mcuTempC", String(t.mcuTempC), fmt(t.mcuTempC, 1, " °C")],
    ["configStatus", hex(t.configStatus), Defs.bitNames(t.configStatus, Defs.CONFIG_STATUS_BITS, false).join(" ") || "—"],
    ["sensor.status", hex(t.sensor.status), Defs.bitNames(t.sensor.status, Defs.SENSOR_BITS, false).join(" ") || "—"],
    ["sensor.raw", String(t.sensor.raw), t.sensor.raw === null ? "無効" : `${t.sensor.raw} count`],
    ["sensor.shaftDeg", String(t.sensor.shaftDeg), fmt(t.sensor.shaftDeg, 2, "°")],
    ["inputStatus", hex(t.inputStatus), Defs.bitNames(t.inputStatus, Defs.INPUT_BITS, false).join(" ") || "—"],
    ["encCount", String(t.encCount), t.encCount === null ? "—" : `${t.encCount} count`],
    ["posDeg", String(t.posDeg), fmt(t.posDeg, 3, "°")],
    ["deviationDeg", String(t.deviationDeg), fmtSigned(t.deviationDeg, 3)],
    ...Object.entries(t.joint ?? {}).map(([k, v]) => [`joint.${k}`, String(v), typeof v === "number" ? fmt(v, 3, "°") : String(v)] as [string, string, string]),
    ["受信時刻", new Date(t.receivedAt).toLocaleTimeString(), axis?.stale ? "古い値" : "最新"]
  ];
  raw.innerHTML = `<table class="data-table compact"><thead><tr><th>フィールド</th><th>生値</th><th>意味・単位付き</th></tr></thead><tbody>${
    rows.map(([k, v, m]) => `<tr><td>${esc(k)}</td><td class="mono">${esc(v)}</td><td>${esc(m)}</td></tr>`).join("")
  }</tbody></table>`;
}

// ───────────────────────── 関節検証 ─────────────────────────

function renderVerify(): void {
  const axes = snapshot.axes.filter(axis => axis.link !== "unassigned");
  const signature = axes.map(a => `${a.axisId}:${a.label}`).join(",");
  const tbody = $("verify-rows");
  if (signature !== verifySignature) {
    verifySignature = signature;
    tbody.innerHTML = axes.length ? axes.map(axis => `
      <tr data-verify-axis="${axis.axisId}">
        <td><b>${esc(axis.label)}</b><small>Node ${axis.nodeId}</small></td>
        <td class="big-cell" data-v="joint"></td>
        <td class="big-cell" data-v="sensor"></td>
        <td data-v="dev"></td>
        <td data-v="shaft"></td>
        <td data-v="zero"></td>
        <td data-v="range"></td>
        <td data-v="enc"></td>
        <td class="nowrap"><button class="small" data-vrot="-1">−</button><button class="small" data-vrot="1">+</button></td>
        <td class="nowrap"><input type="number" step="0.1" class="narrow" data-vtarget aria-label="目標関節角"><button class="small" data-vmoveto>移動</button></td>
        <td class="nowrap"><button class="small" data-vsync>位置合わせ</button><button class="small" data-vzero>0°設定</button></td>
      </tr>`).join("") : `<tr><td colspan="11" class="empty">割り当て済みの軸がありません（設定タブで割り当て）</td></tr>`;
  }
  for (const axis of axes) {
    const row = tbody.querySelector<HTMLElement>(`[data-verify-axis="${axis.axisId}"]`);
    if (!row) continue;
    const t = axis.telemetry;
    const j = t?.joint;
    const cell = (key: string, text: string): void => { row.querySelector(`[data-v="${key}"]`)!.textContent = text; };
    row.classList.toggle("stale", axis.stale);
    row.classList.toggle("faulted", t?.state === 3);
    cell("joint", jointText(t, "jointDeg"));
    cell("sensor", jointText(t, "sensorJointDeg"));
    cell("dev", t ? (t.deviationDeg === null ? "未確定" : fmtSigned(t.deviationDeg)) : "—");
    cell("shaft", t ? `${fmt(t.posDeg, 2, "°")} / ${sensorUsable(t) ? fmt(t.sensor.shaftDeg, 2, "°") : "—"}` : "—");
    cell("zero", j?.zeroSet ? fmt(j.zeroDeg, 2, "°") : "未設定");
    cell("range", j && j.limitMinDeg !== null ? `${fmt(j.limitMinDeg, 0, "°")}〜${fmt(j.limitMaxDeg, 0, "°")}${j.limitsEnabled ? "" : " 無効"}` : "—");
    cell("enc", axis.settings?.J10_MODE === 1 && t?.encCount !== null && t ? String(t.encCount) : "—");
    const ok = canOperate(axis);
    const moving = isMoving(t);
    row.querySelectorAll<HTMLButtonElement>("button").forEach(button => {
      let enabled = ok;
      if (button.hasAttribute("data-vsync")) enabled = ok && !moving;
      if (button.hasAttribute("data-vzero")) enabled = ok && !moving && sensorUsable(t);
      if (jog?.button === button) enabled = true;
      button.disabled = !enabled;
    });
  }
}

// ───────────────────────── 設定：マッピング ─────────────────────────

async function renderMapping(force = false): Promise<void> {
  const nodes = snapshot.connection.nodes;
  const signature = JSON.stringify([settings.axisMapping, nodes, snapshot.axes.map(a => a.settings)]);
  if (!force && signature === mappingSignature) return;
  const tbody = $("mapping-rows");
  // 入力中の行は作り直さない
  if (!force && tbody.contains(document.activeElement)) return;
  mappingSignature = signature;
  const summaries = await api.getNodes().catch(() => []);
  const byNode = new Map(summaries.map(n => [n.nodeId, n]));
  tbody.innerHTML = settings.axisMapping.map(mapping => {
    const node = mapping.nodeId === undefined ? undefined : byNode.get(mapping.nodeId);
    const s = node?.settings;
    const options = [`<option value="">未割当</option>`, ...Defs.NODE_IDS.map(id => {
      const connected = byNode.has(id);
      return `<option value="${id}" ${mapping.nodeId === id ? "selected" : ""}>${id}${connected ? " ●接続中" : ""}</option>`;
    })].join("");
    const linked = mapping.nodeId === undefined ? "—" : node ? "接続中" : "未接続";
    return `<tr data-map-axis="${mapping.axisId}">
      <td>${mapping.axisId}</td>
      <td><input data-map-label value="${esc(mapping.label)}" maxlength="32" class="narrow-wide"></td>
      <td><select data-map-node>${options}</select></td>
      <td class="${node ? "ok-text" : mapping.nodeId === undefined ? "" : "warn"}">${linked}</td>
      <td>${esc(node?.fwVersion ?? "—")}</td>
      <td>${s?.GEAR_RATIO ?? "—"}</td>
      <td>${s?.STEPS_PER_REV ?? "—"}</td>
      <td>${s?.MICROSTEP ?? "—"}</td>
      <td>${s?.J10_MODE === undefined ? "—" : esc(Defs.J10_MODE_NAMES[s.J10_MODE] ?? s.J10_MODE)}</td>
    </tr>`;
  }).join("");
  const unmapped = summaries.filter(n => !settings.axisMapping.some(m => m.nodeId === n.nodeId));
  $("mapping-unassigned").textContent = unmapped.length
    ? `未割当の接続中ノード: ${unmapped.map(n => `ID ${n.nodeId}（ギヤ比 ${n.settings?.GEAR_RATIO ?? "?"}）`).join("、")}`
    : "";
}

async function saveMapping(): Promise<void> {
  const rows = Array.from($("mapping-rows").querySelectorAll<HTMLElement>("[data-map-axis]"));
  const axisMapping = rows.map(row => {
    const nodeValue = row.querySelector<HTMLSelectElement>("[data-map-node]")!.value;
    return {
      axisId: Number(row.dataset.mapAxis),
      label: row.querySelector<HTMLInputElement>("[data-map-label]")!.value,
      ...(nodeValue === "" ? {} : { nodeId: Number(nodeValue) })
    };
  });
  try {
    settings = await api.saveSettings({ ...settings, axisMapping });
    verifySignature = "";
    setMessage("mapping-message", "保存しました");
    await renderMapping(true);
  } catch (error) {
    setMessage("mapping-message", error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : String(error), true);
  }
}

// ───────────────────────── 設定：ノード設定（F-RAM-PARAM-01/02） ─────────────────────────

function renderNodeSettings(): void {
  renderAxisButtons("settings-axis-buttons", settingsAxis);
  const axis = axisOf(settingsAxis);
  const t = axis?.telemetry;
  const values = axis?.settings;
  const ok = canOperate(axis);
  const moving = isMoving(t);
  const notices: string[] = [];
  if (!ok) notices.push(!snapshot.connection.pipe ? "制御アプリ未接続" : axis?.link === "unassigned" ? "ノード未割当" : "ノード未接続");
  if (values?.COMM_TIMEOUT === 0) notices.push("通信タイムアウトが無効（0）です。制御アプリが止まってもノードは停止しません");
  if (Defs.hasBit(t?.configStatus, 1)) notices.push("未保存の変更があります。電源を切っても残すには「保存（Flash）」");
  if (Defs.hasBit(t?.configStatus, 2)) notices.push("前回の保存に失敗しています");
  if (Defs.hasBit(t?.configStatus, 3)) notices.push("読み込み時に範囲外の値を補正しました");
  const currentLimit = axis?.jointConfig?.currentLimitMa ?? null;
  for (const name of CURRENT_SETTINGS) {
    const v = values?.[name];
    if (currentLimit !== null && v !== undefined && v > currentLimit) notices.push(`${name}=${v} mA が電流上限 ${currentLimit} mA を超えています。上限以下に書き直してください`);
  }
  $("settings-notice").innerHTML = notices.map(n => `<p>${esc(n)}</p>`).join("");
  for (const id of ["settings-read", "settings-save", "settings-load", "settings-factory"]) {
    $<HTMLButtonElement>(id).disabled = !ok || (id !== "settings-read" && moving);
  }

  const signature = JSON.stringify([settingsAxis, values ?? null, currentLimit]);
  const tbody = $("settings-rows");
  if (signature !== settingsSignature && !tbody.contains(document.activeElement)) {
    settingsSignature = signature;
    tbody.innerHTML = Defs.SETTING_DEFS.map(def => {
      const current = values?.[def.name];
      const max = CURRENT_SETTINGS.has(def.name) && currentLimit !== null && def.max !== undefined ? Math.min(def.max, currentLimit) : def.max;
      const range = def.choices ? "" : `${def.min ?? ""}〜${max ?? ""}${max !== def.max ? "（上限）" : ""}`;
      let currentText = current === undefined ? "—" : `${current}${def.unit ? ` ${def.unit}` : ""}`;
      if (def.choices && current !== undefined) currentText = def.choices.find(c => c.value === current)?.label ?? String(current);
      if (def.name === "FLAGS" && current !== undefined) currentText = `0x${current.toString(16).toUpperCase().padStart(2, "0")}`;
      let input: string;
      if (def.name === "FLAGS") {
        input = `<div class="flags">${Defs.FLAGS_BITS.map(bit => `<label class="check"><input type="checkbox" data-flag-bit="${bit.bit}" ${Defs.hasBit(current, bit.bit) ? "checked" : ""}> ${esc(bit.label)}</label>`).join("")}</div>`;
      } else if (def.choices) {
        input = `<select data-setting-input>${def.choices.map(c => `<option value="${c.value}" ${c.value === current ? "selected" : ""}>${esc(c.label)}</option>`).join("")}</select>`;
      } else {
        input = `<input type="number" step="1" data-setting-input value="${current ?? ""}" ${def.min !== undefined ? `min="${def.min}"` : ""} ${max !== undefined ? `max="${max}"` : ""} class="narrow-wide"><small>${esc(range)} ${esc(def.unit)}</small>`;
      }
      return `<tr data-setting="${def.name}">
        <td>${esc(def.label)}<small class="mono">${def.name}</small>${def.hint ? `<small>${esc(def.hint)}</small>` : ""}</td>
        <td class="mono">${esc(currentText)}</td>
        <td>${input}</td>
        <td><button class="small" data-setting-write>書込</button></td>
      </tr>`;
    }).join("");
  }
  tbody.querySelectorAll<HTMLElement>("[data-setting]").forEach(row => {
    const def = Defs.SETTING_DEFS.find(d => d.name === row.dataset.setting)!;
    row.querySelector<HTMLButtonElement>("[data-setting-write]")!.disabled = !ok || (!!def.stopOnly && moving) || values === undefined;
  });
}

async function writeSetting(name: string, row: HTMLElement): Promise<void> {
  const def = Defs.SETTING_DEFS.find(d => d.name === name)!;
  let value: number;
  if (name === "FLAGS") {
    value = Array.from(row.querySelectorAll<HTMLInputElement>("[data-flag-bit]"))
      .reduce((acc, box) => acc | (box.checked ? 1 << Number(box.dataset.flagBit) : 0), 0);
  } else {
    const raw = row.querySelector<HTMLInputElement | HTMLSelectElement>("[data-setting-input]")!.value;
    value = Number(raw);
    if (raw.trim() === "" || !Number.isInteger(value)) {
      setMessage("settings-message", `${def.label}: 整数で入力してください`, true);
      return;
    }
    const limit = axisOf(settingsAxis)?.jointConfig?.currentLimitMa ?? null;
    if (CURRENT_SETTINGS.has(name) && limit !== null && value > limit) {
      setMessage("settings-message", `${def.label}: 電流上限 ${limit} mA 以下で入力してください（上限は関節設定で変更）`, true);
      return;
    }
  }
  const label = axisOf(settingsAxis)?.label ?? `J${settingsAxis}`;
  if (def.confirm || (name === "FLAGS" && ((value ^ (axisOf(settingsAxis)?.settings?.FLAGS ?? value)) & 0b100))) {
    const extra = def.affectsPosition ? "\n角度換算と位置の単位が変わるため、変更後に位置の再確定（センサから位置合わせ／原点復帰）が必要です。"
      : name === "SENSOR_OFFSET" || name === "FLAGS" ? "\n出力軸角度の基準が変わるため、関節0°が無効になります。" : "";
    if (!confirmAction(`${label}: ${def.label} を ${value} に変更します。${extra}`)) return;
  }
  const result = await command(settingsAxis, "WRITE_SETTING", [name, value], "settings-message", `${def.label}=${value}`);
  if (result?.ok && def.affectsPosition) {
    setMessage("settings-message", `${label} ${def.label}=${value}: OK — 位置の再確定（センサから位置合わせ または 原点復帰）が必要です`);
  }
}

async function settingsCommand(name: "SAVE_SETTINGS" | "LOAD_SETTINGS" | "FACTORY_SETTINGS"): Promise<void> {
  const label = axisOf(settingsAxis)?.label ?? `J${settingsAxis}`;
  if (name === "LOAD_SETTINGS" && !confirmAction(`${label}: Flash に保存された設定を読み直します。未保存の変更は失われます。`)) return;
  if (name === "FACTORY_SETTINGS" && !confirmAction(`${label}: 設定を工場出荷値に戻します（RAMのみ。残すには保存）。関節0°が無効になる場合があります。`)) return;
  const text = { SAVE_SETTINGS: "保存", LOAD_SETTINGS: "Flashから読込", FACTORY_SETTINGS: "工場出荷値" }[name];
  await command(settingsAxis, name, undefined, "settings-message", text);
}

// ───────────────────────── 設定：関節設定（F-RAM-PARAM-03） ─────────────────────────

const JOINT_FIELDS = ["zeroDeg", "limitMinDeg", "limitMaxDeg", "marginDeg", "sensorToleranceDeg", "currentLimitMa"] as const;
const CURRENT_SETTINGS = new Set(["RUN_CURRENT", "HOLD_CURRENT"]);

function renderJointConfig(): void {
  const axis = axisOf(settingsAxis);
  const config = axis?.jointConfig;
  const signature = JSON.stringify([settingsAxis, config ?? null]);
  const form = $("tab-settings");
  const editing = JOINT_FIELDS.some(f => document.activeElement === $(`joint-${f}`));
  if (signature !== jointSignature && !editing) {
    jointSignature = signature;
    for (const field of JOINT_FIELDS) {
      const value = config?.[field];
      $<HTMLInputElement>(`joint-${field}`).value = value === null || value === undefined ? "" : String(value);
    }
    $<HTMLInputElement>("joint-limitsEnabled").checked = config?.limitsEnabled ?? false;
  }
  const ok = canOperate(axis);
  for (const id of ["joint-read", "joint-write"]) $<HTMLButtonElement>(id).disabled = !ok;
  $<HTMLButtonElement>("joint-zero-settings").disabled = !ok || isMoving(axis?.telemetry) || !sensorUsable(axis?.telemetry);
  void form;
}

async function writeJointConfig(): Promise<void> {
  const number = (field: typeof JOINT_FIELDS[number]): number | undefined => {
    const raw = $<HTMLInputElement>(`joint-${field}`).value.trim();
    return raw === "" ? undefined : Number(raw);
  };
  const config: Record<string, unknown> = { limitsEnabled: $<HTMLInputElement>("joint-limitsEnabled").checked };
  for (const field of JOINT_FIELDS) {
    const value = number(field);
    if (value !== undefined) {
      if (!Number.isFinite(value)) { setMessage("joint-message", `${field} が数値ではありません`, true); return; }
      config[field] = value;
    } else if (field === "currentLimitMa") {
      config[field] = null; // 空欄は上限なし
    }
  }
  const current = axisOf(settingsAxis)?.jointConfig;
  if (current?.limitsEnabled && !config.limitsEnabled
    && !confirmAction("ソフトリミットを無効にします。可動範囲外への移動指令も拒否されなくなります。よろしいですか？")) return;
  const result = await command(settingsAxis, "JOINT_CONFIG_SET", [config], "joint-message", "関節設定");
  if (result && !result.ok && result.error === "INVALID_JOINT_CONFIG") {
    setMessage("joint-message", `${resultText(result)}（可動範囲が出力軸センサの ±180°（原点の反対側）をまたぐ場合は、ノード設定の SENSOR_OFFSET で原点を可動範囲の中央付近へ移してください）`, true);
  }
}

// ───────────────────────── 表示・記録 ─────────────────────────

function renderCsvState(): void {
  $("csv-toggle").textContent = csvState.active ? "テレメトリCSV記録 停止" : "テレメトリCSV記録 開始";
  $("csv-state").textContent = csvState.error ? `書き込みエラー: ${csvState.error}`
    : csvState.active ? `記録中: ${csvState.filePath}（${csvState.rows ?? 0} 行）`
      : csvState.filePath ? `停止: ${csvState.filePath}` : "";
}

// ───────────────────────── イベント・ログ ─────────────────────────

function onEvent(event: MonitorEvent): void {
  if (event.event === "SOFT_LIMIT_EXCEEDED" && event.axisId !== undefined) exceededAxes.add(event.axisId);
  if (event.event === "FAULT" || event.event === "SOFT_LIMIT_EXCEEDED") stopJog(false);
  events.unshift(event);
  if (events.length > 200) events.length = 200;
  renderEvents();
}

function renderEvents(): void {
  const list = $("event-list");
  if (!events.length) { list.innerHTML = `<li class="empty">イベントはまだありません</li>`; return; }
  list.innerHTML = events.slice(0, 60).map(event => {
    const severe = ["FAULT", "SOFT_LIMIT_EXCEEDED", "HOME_FAILED", "LIMIT_STOP", "JOINT_ZERO_INVALIDATED"].includes(event.event);
    let detail = Defs.EVENT_TEXT[event.event] ?? "";
    if (event.event === "FAULT" && typeof event.fault === "number") {
      detail += `：${Defs.bitNames(event.fault, Defs.FAULT_BITS).join("・") || "不明"}`;
    }
    return `<li class="${severe ? "severe" : ""}"><time>${new Date(event.timestamp).toLocaleTimeString()}</time>
      <b>${esc(event.axisLabel ?? `Node ${event.nodeId}`)}</b><span class="mono">${esc(event.event)}</span><span>${esc(detail)}</span></li>`;
  }).join("");
}

function onLog(entry: IpcLogEntry): void {
  const arrow = entry.direction === "send" ? "→" : entry.direction === "recv" ? "←" : "·";
  logLines.push(`${new Date(entry.timestamp).toLocaleTimeString()} ${arrow} ${entry.text}`);
  if (logLines.length > 400) logLines.splice(0, logLines.length - 400);
  const details = $("ipc-log").closest("details") as HTMLDetailsElement;
  if (details.open) scheduleLogRender();
}

let logRenderQueued = false;
function scheduleLogRender(): void {
  if (logRenderQueued) return;
  logRenderQueued = true;
  requestAnimationFrame(() => {
    logRenderQueued = false;
    const pre = $("ipc-log");
    pre.textContent = logLines.slice(-200).join("\n");
    pre.scrollTop = pre.scrollHeight;
  });
}

// ───────────────────────── 全体更新 ─────────────────────────

function onSnapshot(next: MonitorSnapshot): void {
  snapshot = next;
  for (const axisId of [...exceededAxes]) {
    const j = axisOf(axisId)?.telemetry?.joint;
    if (j && j.sensorJointDeg !== null && j.limitMinDeg !== null && j.limitMaxDeg !== null
      && j.sensorJointDeg >= j.limitMinDeg && j.sensorJointDeg <= j.limitMaxDeg) exceededAxes.delete(axisId);
  }
  if (jog && !canOperate(axisOf(jog.axisId))) stopJog(false);
  trends?.add(next);
  if (activeTab === "dh-lab") DhLabUi.refreshActual();
  renderConnection();
  renderActive();
}

function renderActive(): void {
  if (activeTab === "monitor") renderCards();
  if (activeTab === "detail") renderDetail();
  if (activeTab === "verify") renderVerify();
  if (activeTab === "settings") {
    void renderMapping();
    renderNodeSettings();
    renderJointConfig();
  }
}

function switchTab(tab: AppTab): void {
  activeTab = tab;
  for (const name of ["monitor", "detail", "verify", "compare", "settings", "dh-lab"] as AppTab[]) {
    $(`tab-${name}`).hidden = name !== tab;
  }
  document.querySelectorAll<HTMLButtonElement>("[data-app-tab]").forEach(button => {
    button.classList.toggle("active", button.dataset.appTab === tab);
  });
  trends?.setActiveViews(tab === "detail", tab === "compare");
  if (tab === "dh-lab") { DhLabUi.draw(); DhLabUi.refreshActual(); }
  if (tab === "settings") { mappingSignature = ""; settingsSignature = ""; jointSignature = ""; }
  renderActive();
}

function openDetail(axisId: number): void {
  detailAxis = axisId;
  trends.setAxis(axisId);
  switchTab("detail");
}

// ───────────────────────── イベント結線 ─────────────────────────

function bindControls(): void {
  document.querySelectorAll<HTMLButtonElement>("[data-app-tab]").forEach(button => {
    button.addEventListener("click", () => switchTab(button.dataset.appTab as AppTab));
  });
  $("estop").addEventListener("click", () => void estop());
  $("events-clear").addEventListener("click", () => { events.length = 0; renderEvents(); });

  $("axis-cards").addEventListener("click", event => {
    const card = (event.target as HTMLElement).closest<HTMLElement>("[data-axis]");
    if (card) openDetail(Number(card.dataset.axis));
  });
  $("axis-cards").addEventListener("keydown", event => {
    const card = (event.target as HTMLElement).closest<HTMLElement>("[data-axis]");
    if (card && (event.key === "Enter" || event.key === " ")) openDetail(Number(card.dataset.axis));
  });

  $("detail-axis-buttons").addEventListener("click", event => {
    const button = (event.target as HTMLElement).closest<HTMLElement>("[data-select-axis]");
    if (!button) return;
    stopJog();
    detailAxis = Number(button.dataset.selectAxis);
    trends.setAxis(detailAxis);
    renderDetail();
  });
  $("settings-axis-buttons").addEventListener("click", event => {
    const button = (event.target as HTMLElement).closest<HTMLElement>("[data-select-axis]");
    if (!button) return;
    settingsAxis = Number(button.dataset.selectAxis);
    setMessage("settings-message", "");
    setMessage("joint-message", "");
    renderNodeSettings();
    renderJointConfig();
  });

  // 軸詳細：操作
  const detail = $("detail-control");
  detail.addEventListener("click", event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button");
    if (!button || button.disabled) return;
    const id = detailAxis;
    if (button.dataset.cmd) {
      const name = button.dataset.cmd as CommandRequest["command"];
      void command(id, name, undefined, "control-message", button.textContent ?? name);
    } else if (button.dataset.moveDeg) {
      const deg = Number($<HTMLInputElement>("step-deg").value) * Number(button.dataset.moveDeg);
      if (!Number.isFinite(deg) || deg === 0) { setMessage("control-message", "回転角度を入力してください", true); return; }
      void command(id, "MOVE_DEG", [deg], "control-message", `${fmtSigned(deg, 2)} 回転`);
    } else if (button.id === "moveto-deg") {
      const raw = $<HTMLInputElement>("target-deg").value;
      if (raw.trim() === "" || !Number.isFinite(Number(raw))) { setMessage("control-message", "目標角度を入力してください", true); return; }
      void command(id, "MOVETO_DEG", [Number(raw)], "control-message", `目標 ${Number(raw)}° へ移動`);
    } else if (button.dataset.moveStep) {
      const steps = Number($<HTMLInputElement>("move-steps").value);
      if (!Number.isInteger(steps)) { setMessage("control-message", "ステップ数は整数で入力してください", true); return; }
      const name = button.dataset.moveStep as "MOVE" | "MOVETO";
      void command(id, name, [steps], "control-message", `${name} ${steps}`);
    } else if (button.dataset.home) {
      void command(id, "HOME", [button.dataset.home], "control-message", `原点復帰（${button.dataset.home === "NEG" ? "−" : "+"}側）`);
    } else if (button.id === "sync-position") {
      void syncPosition(id, "control-message");
    } else if (button.id === "joint-zero") {
      void jointZeroSet(id, "control-message");
    }
  });
  detail.addEventListener("pointerdown", event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-jog]");
    if (!button || button.disabled) return;
    button.setPointerCapture(event.pointerId);
    startJog(detailAxis, Number(button.dataset.jog) as -1 | 1, Number($<HTMLInputElement>("jog-speed").value),
      event.pointerId, button, "control-message");
  });

  // 関節検証
  const verify = $("verify-rows");
  verify.addEventListener("click", event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button");
    const row = button?.closest<HTMLElement>("[data-verify-axis]");
    if (!button || !row || button.disabled) return;
    const id = Number(row.dataset.verifyAxis);
    if (button.dataset.vrot && $<HTMLSelectElement>("verify-mode").value === "angle") {
      const deg = Number($<HTMLInputElement>("verify-step").value) * Number(button.dataset.vrot);
      if (!Number.isFinite(deg) || deg === 0) { setMessage("verify-message", "回転角度を入力してください", true); return; }
      void command(id, "MOVE_DEG", [deg], "verify-message", `${fmtSigned(deg, 2)} 回転`);
    } else if (button.hasAttribute("data-vmoveto")) {
      const raw = row.querySelector<HTMLInputElement>("[data-vtarget]")!.value;
      if (raw.trim() === "" || !Number.isFinite(Number(raw))) { setMessage("verify-message", "目標角度を入力してください", true); return; }
      void command(id, "MOVETO_DEG", [Number(raw)], "verify-message", `目標 ${Number(raw)}° へ移動`);
    } else if (button.hasAttribute("data-vsync")) {
      void syncPosition(id, "verify-message");
    } else if (button.hasAttribute("data-vzero")) {
      void jointZeroSet(id, "verify-message");
    }
  });
  verify.addEventListener("pointerdown", event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-vrot]");
    const row = button?.closest<HTMLElement>("[data-verify-axis]");
    if (!button || !row || button.disabled || $<HTMLSelectElement>("verify-mode").value !== "jog") return;
    button.setPointerCapture(event.pointerId);
    startJog(Number(row.dataset.verifyAxis), Number(button.dataset.vrot) as -1 | 1,
      Number($<HTMLInputElement>("verify-speed").value), event.pointerId, button, "verify-message");
  });

  const endJog = (event: PointerEvent): void => { if (jog && jog.pointerId === event.pointerId) stopJog(); };
  window.addEventListener("pointerup", endJog);
  window.addEventListener("pointercancel", endJog);
  window.addEventListener("blur", () => stopJog());

  // トレンド
  $<HTMLSelectElement>("trend-window").addEventListener("change", event => {
    const seconds = Number((event.target as HTMLSelectElement).value);
    trends.setWindow(seconds);
    $<HTMLSelectElement>("compare-window").value = String(seconds);
  });
  $<HTMLSelectElement>("compare-window").addEventListener("change", event => {
    const seconds = Number((event.target as HTMLSelectElement).value);
    trends.setWindow(seconds);
    $<HTMLSelectElement>("trend-window").value = String(seconds);
  });
  $("trend-pause").addEventListener("click", () => {
    trendPaused = !trendPaused;
    trends.setPaused(trendPaused);
    $("trend-pause").textContent = trendPaused ? "再開" : "一時停止";
  });
  $("trend-clear").addEventListener("click", () => trends.clear());
  const metric = $<HTMLSelectElement>("compare-metric");
  metric.innerHTML = TrendCharts.METRICS.map(m => `<option value="${m.value}">${esc(m.label)}</option>`).join("");
  metric.addEventListener("change", () => trends.setMetric(metric.value as TrendMetric));
  ($("detail-raw").parentElement as HTMLDetailsElement).addEventListener("toggle", () => renderRawTable(axisOf(detailAxis)));

  // 設定
  $("mapping-save").addEventListener("click", () => void saveMapping());
  $("settings-rows").addEventListener("click", event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-setting-write]");
    const row = button?.closest<HTMLElement>("[data-setting]");
    if (button && row && !button.disabled) void writeSetting(row.dataset.setting!, row);
  });
  $("settings-read").addEventListener("click", () => {
    settingsSignature = "";
    void command(settingsAxis, "READ_SETTINGS", undefined, "settings-message", "設定読み出し");
  });
  $("settings-save").addEventListener("click", () => void settingsCommand("SAVE_SETTINGS"));
  $("settings-load").addEventListener("click", () => void settingsCommand("LOAD_SETTINGS"));
  $("settings-factory").addEventListener("click", () => void settingsCommand("FACTORY_SETTINGS"));
  $("joint-read").addEventListener("click", () => {
    jointSignature = "";
    void command(settingsAxis, "JOINT_CONFIG_GET", undefined, "joint-message", "関節設定読み出し");
  });
  $("joint-write").addEventListener("click", () => void writeJointConfig());
  $("joint-zero-settings").addEventListener("click", () => void jointZeroSet(settingsAxis, "joint-message"));

  $("display-save").addEventListener("click", async () => {
    try {
      settings = await api.saveSettings({ ...settings, deviationThresholdDeg: Number($<HTMLInputElement>("threshold").value) });
      trends.setThreshold(settings.deviationThresholdDeg);
      setMessage("display-message", "保存しました");
    } catch (error) {
      setMessage("display-message", error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : String(error), true);
    }
  });
  $("csv-toggle").addEventListener("click", async () => {
    try {
      csvState = csvState.active ? await api.stopCsv() : await api.startCsv();
    } catch (error) {
      csvState = { ...csvState, error: error instanceof Error ? error.message : String(error) };
    }
    renderCsvState();
  });
  $<HTMLInputElement>("log-telemetry").addEventListener("change", event => {
    void api.setTelemetryFrameLog((event.target as HTMLInputElement).checked);
  });
  $("log-clear").addEventListener("click", () => { logLines.length = 0; scheduleLogRender(); });
  ($("ipc-log").closest("details") as HTMLDetailsElement).addEventListener("toggle", () => scheduleLogRender());
}

async function init(): Promise<void> {
  await DhLabUi.init(window.robotArmApi);
  trends = new TrendCharts.Dashboard(window.uPlot, {
    speed: $("trend-speed"),
    position: $("trend-position"),
    angle: $("trend-angle"),
    power: $("trend-power"),
    comparison: $("trend-comparison")
  });
  settings = await api.getSettings();
  trends.setThreshold(settings.deviationThresholdDeg);
  trends.setWindow(settings.graphWindowSeconds);
  $<HTMLSelectElement>("trend-window").value = String(settings.graphWindowSeconds);
  $<HTMLSelectElement>("compare-window").value = String(settings.graphWindowSeconds);
  $<HTMLInputElement>("threshold").value = String(settings.deviationThresholdDeg);
  const firstAssigned = settings.axisMapping.find(m => m.nodeId !== undefined)?.axisId ?? 1;
  detailAxis = firstAssigned;
  settingsAxis = firstAssigned;
  trends.setAxis(detailAxis);
  bindControls();
  api.onSnapshot(onSnapshot);
  api.onEvent(onEvent);
  api.onLog(onLog);
  csvState = await api.getCsvState();
  renderCsvState();
  $("event-log-path").textContent = `イベント・操作ログ: ${await api.getEventLogFile()}`;
  window.setInterval(async () => {
    if (activeTab === "settings" && csvState.active) { csvState = await api.getCsvState(); renderCsvState(); }
  }, 1000);
  onSnapshot(await api.getSnapshot());
}

void init();
