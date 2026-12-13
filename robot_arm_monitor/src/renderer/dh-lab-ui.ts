namespace DhLabUi {
  type State = import("../main/dh-lab-service").LabState;
  type Config = import("../shared/dh-lab").LabConfig;
  type Api = Window["robotArmApi"];
  let api: Api;
  let state: State;
  let unit: "deg" | "rad" = "deg";
  let indexBase: 0 | 1 = 0;
  let view: "overlay" | "commanded" | "fixed" | "actual" = "overlay";
  type ActualPose = import("../shared/dh-lab").ActualPose;
  // 実機（CAN ノードのモーター角度）から求めた姿勢
  /** "sensor" = 0 位置設定済みの関節角度（センサ）で実機姿勢を描く */
  let actualSource: "sensor" | "off" = "sensor";
  let actual: ActualPose | null = null;
  let actualBusy = false;
  let actualAgain = false;
  const ACTUAL_COLOR = "#e49cff";
  const DEFAULT_YAW = -0.6, DEFAULT_PITCH = 0.45;
  const MIN_ZOOM = 0.2, MAX_ZOOM = 20;
  let yaw = DEFAULT_YAW;
  let pitch = DEFAULT_PITCH;
  // 3D ビューのズーム倍率と平行移動量（canvas 画素単位）
  let zoom = 1;
  let panX = 0;
  let panY = 0;
  let busy: Promise<void> = Promise.resolve();
  let sliderTimer: number | undefined;
  // shared/dh-lab.ts の MIN_AXES / MAX_AXES と同じ値（renderer は型 import のみのため複製）
  const MIN_AXES = 1, MAX_AXES = 12;
  const element = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
  const angle = (deg: number): number => unit === "deg" ? deg : deg * Math.PI / 180;
  const deg = (value: number): number => unit === "deg" ? value : value * 180 / Math.PI;
  const fmt = (n: number, places = 3): string => Number.isFinite(n) ? n.toFixed(places) : "—";
  const label = (i: number): string => `J${i + indexBase}`;
  const message = (text: string, error = false): void => {
    const node = element("dh-message"); node.textContent = text; node.className = error ? "message error" : "message";
  };
  const safe = (text: string): string => text.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&#39;" })[c]!);
  function apply(next: State, syncJson = false, preserveRows = false): void {
    state = next;
    // baseline = 最後に保存した設定（ハイライトと「保存時に戻す」の基準）
    if (!baseline || !next.dirty) baseline = structuredClone(next.config);
    indexBase = state.config.jointIndexBase;
    element<HTMLSelectElement>("dh-index").value = String(indexBase);
    render(preserveRows && element("dh-rows").children.length === state.config.axes.length);
    refreshActual();
    if (syncJson) element<HTMLTextAreaElement>("dh-json").value = JSON.stringify(state.config, null, 2);
  }
  function run(action: () => Promise<State | null>, syncJson = false, preserveRows = false): void {
    busy = busy.then(async () => {
      try {
        const result = await action(); if (result) apply(result, syncJson, preserveRows);
        message("");
        if (result?.mode === "Armed") setTimeout(() => { void api.dhLabState().then(next => apply(next, false, preserveRows)).catch(() => undefined); }, 300);
      }
      catch (error) { message(error instanceof Error ? error.message : String(error), true); }
    });
  }
  function render(preserveRows = false): void {
    const config = state.config;
    const hw = state.output === "hardware";
    const target = hw ? "実機" : "Mock";
    element("dh-mode").textContent = `${state.mode} · ${target} ${state.connected ? "接続中" : "未接続"}${state.estopped ? " · STOP" : ""}`;
    element("dh-mode").className = state.estopped ? "state dh-stop" : hw && state.mode === "Armed" ? "state dh-hw-armed" : "state";
    const output = element<HTMLSelectElement>("dh-output");
    output.value = state.output;
    output.disabled = state.mode === "Armed";
    output.querySelector<HTMLOptionElement>('option[value="hardware"]')!.disabled = !state.hardwareAvailable;
    element("dh-send").textContent = `${target} へ送信`;
    element<HTMLButtonElement>("dh-send").disabled = state.mode !== "Armed" || !state.connected || state.estopped;
    element<HTMLButtonElement>("dh-arm").disabled = state.mode === "Armed" || !state.connected || state.estopped;
    element<HTMLButtonElement>("dh-clear-stop").disabled = !state.estopped;
    element("dh-connect").textContent = state.connected ? `${target} 切断` : `${target} 接続`;
    element("dh-arm").textContent = state.mode === "Armed" ? "Preview に戻す" : "Armed に切替";
    const saveState = element("dh-save-state");
    saveState.textContent = state.dirty ? "未保存の変更あり" : "保存済み";
    saveState.className = state.dirty ? "state dh-dirty" : "state";
    saveState.title = `保存先: ${state.savedFile}`;
    element("dh-axis-count").textContent = String(config.axes.length);
    element<HTMLButtonElement>("dh-axis-remove").disabled = config.axes.length <= MIN_AXES;
    element<HTMLButtonElement>("dh-axis-add").disabled = config.axes.length >= MAX_AXES;
    if (!preserveRows) element("dh-rows").innerHTML = config.axes.map((axis, i) => {
      const r = state.axes[i], step = unit === "deg" ? "0.1" : "0.001";
      const numeric = (source: string, value: number, width = "") => `<input type="number" step="${step}" data-source="${source}" data-axis="${i}" value="${fmt(angle(value), 5)}" ${width}>`;
      return `<tr>
        <td title="${safe(axis.id)}">${label(i)}</td>
        <td>${numeric("q", r.qDeg)}</td>
        <td><input type="range" data-source="q" data-axis="${i}" min="${angle(axis.joint.minDeg)}" max="${angle(axis.joint.maxDeg)}" step="${step}" value="${angle(r.qDeg)}"></td>
        <td>${numeric("motor", r.motorDeg)}</td>
        <td class="dh-actual" data-actual="${i}">—</td>
        <td><input type="number" step="any" data-source="control" data-axis="${i}" value="${fmt(r.control, 4)}"></td>
        <td>${numeric("thetaFixed", axis.dh.thetaFixedDeg)}</td>
        <td><select data-field="direction" data-axis="${i}"><option value="1" ${axis.motor.direction === 1 ? "selected" : ""}>+1</option><option value="-1" ${axis.motor.direction === -1 ? "selected" : ""}>-1</option></select></td>
        <td><input type="number" step="any" min="0.001" data-field="gearRatio" data-axis="${i}" value="${axis.motor.gearRatio}"></td>
        <td><input type="number" step="any" data-field="minDeg" data-axis="${i}" value="${fmt(angle(axis.joint.minDeg), 3)}"> / <input type="number" step="any" data-field="maxDeg" data-axis="${i}" value="${fmt(angle(axis.joint.maxDeg), 3)}"></td>
        <td class="${r.warnings.length || r.atLimit ? "dh-warning" : "dh-ok"}">${safe(r.warnings.join("; ") || (r.atLimit ? "limit" : "OK"))}</td>
        <td><input type="checkbox" data-field="enabled" data-axis="${i}" ${axis.enabled ? "checked" : ""}></td>
      </tr>`;
    }).join("");
    else config.axes.forEach((axis, i) => {
      const row = element("dh-rows").children[i];
      if (!row) return;
      const q = row.querySelector<HTMLInputElement>('input[data-numeric][data-source="q"]');
      const motor = row.querySelector<HTMLInputElement>('input[data-source="motor"]');
      const control = row.querySelector<HTMLInputElement>('input[data-source="control"]');
      if (q) q.value = fmt(angle(state.axes[i].qDeg), 5);
      if (motor) motor.value = fmt(angle(state.axes[i].motorDeg), 5);
      if (control) control.value = fmt(state.axes[i].control, 4);
      const status = row.children[10] as HTMLElement;
      status.textContent = state.axes[i].warnings.join("; ") || (state.axes[i].atLimit ? "limit" : "OK");
      status.className = state.axes[i].warnings.length || state.axes[i].atLimit ? "dh-warning" : "dh-ok";
    });
    renderParams(preserveRows);
    renderActual();
    element("dh-matrix-list").innerHTML = state.commanded.matrices.map((matrix, i) => `<details ${i === config.axes.length ? "open" : ""}><summary>${i === 0 ? "Base" : label(i - 1)} T · XYZ ${fmt(matrix[3])}, ${fmt(matrix[7])}, ${fmt(matrix[11])} mm</summary><pre>${[0, 1, 2, 3].map(row => matrix.slice(row * 4, row * 4 + 4).map(v => fmt(v, 6).padStart(12)).join(" ")).join("\n")}</pre></details>`).join("");
    element("dh-log").textContent = state.log.join("\n") || "送信履歴なし";
    draw();
  }
  // DH パラメータ手動入力表。length=true の欄は mm のまま、それ以外は角度単位(deg/rad)で表示する。
  type ParamField = "dMm" | "aMm" | "alphaDeg" | "thetaFixedDeg" | "jointZeroDeg" | "motorZeroDeg";
  const PARAM_FIELDS: { field: ParamField; length: boolean }[] = [
    { field: "dMm", length: true }, { field: "aMm", length: true }, { field: "alphaDeg", length: false },
    { field: "thetaFixedDeg", length: false }, { field: "jointZeroDeg", length: false }, { field: "motorZeroDeg", length: false }
  ];
  let baseline: Config | undefined;
  function paramValue(config: Config, i: number, field: ParamField): number {
    const axis = config.axes[i];
    if (!axis) return NaN;
    if (field === "jointZeroDeg") return axis.joint.zeroDeg;
    if (field === "motorZeroDeg") return axis.motor.zeroDeg;
    return axis.dh[field];
  }
  function setParam(config: Config, i: number, field: ParamField, value: number): void {
    const axis = config.axes[i];
    if (field === "jointZeroDeg") axis.joint.zeroDeg = value;
    else if (field === "motorZeroDeg") axis.motor.zeroDeg = value;
    else axis.dh[field] = value;
  }
  function renderParams(preserveRows: boolean): void {
    const body = element("dh-param-rows");
    if (preserveRows && body.children.length === state.axes.length) {
      state.axes.forEach((r, i) => { const cell = body.children[i]?.lastElementChild; if (cell) cell.textContent = `${fmt(angle(r.thetaEffectiveDeg), 4)} ${unit}`; });
      return;
    }
    const step = unit === "deg" ? "0.1" : "0.001";
    body.innerHTML = state.config.axes.map((axis, i) => {
      const cells = PARAM_FIELDS.map(({ field, length }) => {
        const value = paramValue(state.config, i, field);
        const base = baseline ? paramValue(baseline, i, field) : value;
        const changed = !Number.isFinite(base) || Math.abs(base - value) > 1e-9;
        const shown = length ? fmt(value, 3) : fmt(angle(value), 5);
        const title = Number.isFinite(base) ? `保存時: ${length ? fmt(base, 3) : fmt(angle(base), 5)}` : "未保存の新規軸";
        return `<td><input type="number" step="${length ? "0.1" : step}" data-param="${field}" data-axis="${i}" value="${shown}" title="${title}" class="${changed ? "dh-changed" : ""}"></td>`;
      }).join("");
      return `<tr><td title="${safe(axis.id)}">${label(i)}</td>${cells}<td>${fmt(angle(state.axes[i].thetaEffectiveDeg), 4)} ${unit}</td></tr>`;
    }).join("");
  }
  function point(x: number, y: number, z: number, scale: number, w: number, h: number): [number, number, number] {
    const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
    const xx = cy * x - sy * y, yy = sy * x + cy * y;
    const vertical = cp * z - sp * yy, depth = sp * z + cp * yy;
    return [w / 2 + panX + xx * scale, h * 0.58 + panY - vertical * scale, depth];
  }
  function line(ctx: CanvasRenderingContext2D, a: number[], b: number[], color: string, width = 2, dashed = false): void {
    ctx.beginPath(); ctx.setLineDash(dashed ? [5, 5] : []); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.strokeStyle = color; ctx.lineWidth = width; ctx.stroke(); ctx.setLineDash([]);
  }
  /** 実機の q と警告を表・要約に反映する（行は render() が作る） */
  function renderActual(): void {
    if (!state) return;
    const rows = element("dh-rows");
    state.config.axes.forEach((_axis, i) => {
      const cell = rows.querySelector<HTMLElement>(`td[data-actual="${i}"]`);
      if (!cell) return;
      const a = actual?.axes[i];
      if (!a) { cell.textContent = actualSource === "off" ? "—" : "取得中"; cell.className = "dh-actual"; cell.title = ""; return; }
      cell.textContent = a.qDeg === null ? a.note : `${fmt(angle(a.qDeg), 2)} ${unit}${a.note ? ` (${a.note})` : ""}`;
      cell.title = a.label;
      cell.className = a.qDeg === null || a.note ? "dh-actual dh-warning" : "dh-actual";
    });
    const live = actual?.axes.filter(a => a.qDeg !== null).length ?? 0;
    const badge = element("dh-actual-state");
    badge.textContent = actualSource === "off" ? "実機: 表示しない" : !actual ? "実機: 取得中" : `実機: ${live}/${actual.axes.length} 軸`;
    badge.className = live ? "state dh-actual-live" : "state";
    element<HTMLButtonElement>("dh-adopt-actual").disabled = !live;
    const end = state.commanded.end, fixed = state.fixed.end;
    let actualText: string;
    if (actual && live) {
      const diff = actual.axes.map((a, i) => a.qDeg === null ? "—" : fmt(angle(state.axes[i].qDeg - a.qDeg), 2));
      actualText = ` · 実機 XYZ: ${actual.pose.end.map(v => fmt(v, 1)).join(", ")} mm${actual.complete ? "" : "（角度なしの軸は目標 q で描画）"} · 目標−実機 q: ${diff.join(", ")} ${unit}`;
    } else {
      const mock = state.current?.axes ?? {};
      const diff = state.config.axes.map((a, i) => mock[a.id] === undefined ? null : angle(state.axes[i].qDeg - mock[a.id]));
      actualText = ` · Mock 差 q: ${diff.map(v => v === null ? "—" : fmt(v, 3)).join(", ")} ${unit}`;
    }
    element("dh-pose-summary").textContent = `目標 XYZ: ${end.map(v => fmt(v, 6)).join(", ")} mm · 固定 theta: ${fixed.map(v => fmt(v, 6)).join(", ")} mm${actualText}`;
  }
  /** CAN ノードの関節角度（センサ, 0 位置設定済み）から実機姿勢を取り直す（同時に 1 要求まで、取りこぼしは直後に再取得） */
  export function refreshActual(): void {
    if (!api || !state) return;
    if (actualSource === "off") { actual = null; renderActual(); draw(); return; }
    if (actualBusy) { actualAgain = true; return; }
    actualBusy = true;
    const source = actualSource;
    void api.dhLabActual().then(result => {
      if (actualSource === source) { actual = result; renderActual(); draw(); }
    }).catch(error => message(`実機角度の取得に失敗: ${error instanceof Error ? error.message : String(error)}`, true)).finally(() => {
      actualBusy = false;
      if (actualAgain) { actualAgain = false; refreshActual(); }
    });
  }
  function drawPose(ctx: CanvasRenderingContext2D, pose: State["commanded"], scale: number, w: number, h: number, color: string, kind: "fixed" | "commanded" | "actual"): void {
    const dashed = kind === "fixed";
    const warn = (i: number): boolean => kind === "commanded" ? state.axes[i].atLimit : kind === "actual" ? !!actual?.axes[i]?.outOfRange : false;
    const projected = pose.positions.map(p => point(p[0], p[1], p[2], scale, w, h));
    for (let i = 1; i < projected.length; i++) line(ctx, projected[i - 1], projected[i], warn(i - 1) ? "#ffc46b" : color, dashed ? 2 : 4, dashed);
    pose.matrices.forEach((m, i) => {
      const origin = pose.positions[i];
      const p = projected[i];
      const radius = i === pose.matrices.length - 1 ? 5 : 3.5;
      ctx.beginPath(); ctx.arc(p[0], p[1], radius, 0, Math.PI * 2); ctx.fillStyle = i > 0 && warn(i - 1) ? "#ffc46b" : color; ctx.fill();
      // 座標軸とラベルは主に見る姿勢にだけ描く（重ね合わせ時は目標、実機のみ表示時は実機）
      if (kind === "commanded" || (kind === "actual" && view === "actual")) {
        [[m[0], m[4], m[8]], [m[1], m[5], m[9]], [m[2], m[6], m[10]]].forEach((v, j) => {
          const dest = point(origin[0] + v[0] * 24, origin[1] + v[1] * 24, origin[2] + v[2] * 24, scale, w, h);
          line(ctx, p, dest, ["#f77b88", "#69d6a1", "#66aaff"][j], 1.5);
        });
        ctx.fillStyle = "#e8edf5"; ctx.font = "11px Segoe UI"; ctx.fillText(i === 0 ? "Base" : label(i - 1), p[0] + 6, p[1] - 6);
      }
    });
  }
  export function draw(): void {
    if (!state) return;
    const canvas = element<HTMLCanvasElement>("dh-canvas");
    const ctx = canvas.getContext("2d"); if (!ctx) return;
    const w = canvas.width, h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "#0b1422"; ctx.fillRect(0, 0, w, h);
    const showActual = !!actual && actualSource !== "off" && (view === "overlay" || view === "actual");
    const all = [...state.commanded.positions, ...state.fixed.positions, ...(showActual ? actual!.pose.positions : [])];
    const max = Math.max(200, ...all.flatMap(p => p.map(Math.abs)));
    const scale = Math.min(w * 0.37, h * 0.36) / max * 2 * zoom;
    element("dh-zoom-level").textContent = `${Math.round(zoom * 100)}%`;
    canvas.dataset.panX = String(Math.round(panX)); canvas.dataset.panY = String(Math.round(panY));
    // The base triad and both poses use the exact matrices shown in the matrix panel.
    if (view === "fixed" || view === "overlay") drawPose(ctx, state.fixed, scale, w, h, "#71839c", "fixed");
    if (view === "commanded" || view === "overlay") drawPose(ctx, state.commanded, scale, w, h, "#61d8da", "commanded");
    if (showActual) drawPose(ctx, actual!.pose, scale, w, h, ACTUAL_COLOR, "actual");
    ctx.fillStyle = "#aab7ca"; ctx.font = "12px Segoe UI";
    ctx.fillText("X red · Y green · Z blue · cyan target · purple actual (sensor joint angle) · dashed fixed theta", 15, h - 18);
  }
  export async function init(labApi: Api): Promise<void> {
    api = labApi;
    apply(await api.dhLabState(), true);
    // 3D シミュレーション画面での変更（スライダー等）をこちらにも反映する
    api.onDhLabChanged(next => { busy = busy.then(() => apply(next, true)); });
    element("dh-open-sim").onclick = () => { void api.openSimWindow().catch(error => message(String(error), true)); };
    const canvas = element<HTMLCanvasElement>("dh-canvas");
    // 表示サイズ(CSS px)と canvas 内部解像度の比。パン量・ズーム中心は canvas 画素で扱う。
    const ratio = (): number => canvas.width / Math.max(1, canvas.getBoundingClientRect().width);
    let drag: "rotate" | "pan" | null = null, lastX = 0, lastY = 0;
    canvas.oncontextmenu = event => event.preventDefault();
    canvas.onpointerdown = event => {
      drag = event.button === 2 || event.button === 1 || event.shiftKey ? "pan" : "rotate";
      lastX = event.clientX; lastY = event.clientY; canvas.setPointerCapture(event.pointerId);
    };
    canvas.onpointerup = () => { drag = null; };
    canvas.onpointermove = event => {
      if (!drag) return;
      const dx = event.clientX - lastX, dy = event.clientY - lastY;
      if (drag === "pan") { panX += dx * ratio(); panY += dy * ratio(); }
      else { yaw += dx * 0.01; pitch = Math.max(-1.4, Math.min(1.4, pitch + dy * 0.01)); }
      lastX = event.clientX; lastY = event.clientY; draw();
    };
    // 指定点 (canvas 画素) を固定したまま倍率を factor 倍する
    const zoomAt = (factor: number, sx = canvas.width / 2 + panX, sy = canvas.height * 0.58 + panY): void => {
      const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom * factor));
      const f = next / zoom;
      if (f === 1) return;
      const cx = canvas.width / 2 + panX, cy = canvas.height * 0.58 + panY;
      panX += (sx - cx) * (1 - f); panY += (sy - cy) * (1 - f);
      zoom = next; draw();
    };
    canvas.addEventListener("wheel", event => {
      event.preventDefault();
      const rect = canvas.getBoundingClientRect(), r = ratio();
      zoomAt(Math.exp(-event.deltaY * 0.0015), (event.clientX - rect.left) * r, (event.clientY - rect.top) * r);
    }, { passive: false });
    const resetView = (): void => { zoom = 1; panX = 0; panY = 0; yaw = DEFAULT_YAW; pitch = DEFAULT_PITCH; draw(); };
    canvas.ondblclick = resetView;
    element("dh-zoom-in").onclick = () => zoomAt(1.25);
    element("dh-zoom-out").onclick = () => zoomAt(1 / 1.25);
    element("dh-view-reset").onclick = resetView;
    // ボタン/矢印キーでの平行移動（canvas 画素単位。Shift で大きく動かす）
    const PAN_STEP = 40;
    const panBy = (dir: string, step = PAN_STEP): void => {
      if (dir === "left") panX -= step; else if (dir === "right") panX += step;
      else if (dir === "up") panY -= step; else if (dir === "down") panY += step;
      else return;
      draw();
    };
    document.querySelectorAll<HTMLButtonElement>("[data-pan]").forEach(button => {
      button.onclick = event => panBy(button.dataset.pan!, event.shiftKey ? PAN_STEP * 4 : PAN_STEP);
    });
    canvas.tabIndex = 0;
    canvas.addEventListener("keydown", event => {
      const keys: Record<string, string> = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" };
      if (keys[event.key]) panBy(keys[event.key], event.shiftKey ? PAN_STEP * 4 : PAN_STEP);
      else if (event.key === "+" || event.key === ";" || event.key === "=") zoomAt(1.25);
      else if (event.key === "-") zoomAt(1 / 1.25);
      else if (event.key === "0") resetView();
      else return;
      event.preventDefault();
    });
    element<HTMLSelectElement>("dh-unit").onchange = event => { unit = (event.target as HTMLSelectElement).value as typeof unit; render(); };
    // 関節名の開始番号は設定に保存する（J1〜J6 表記を次回起動時も維持）
    element<HTMLSelectElement>("dh-index").onchange = event => {
      const next: Config = structuredClone(state.config);
      next.jointIndexBase = Number((event.target as HTMLSelectElement).value) as 0 | 1;
      run(() => api.dhLabReplace(next), true);
    };
    element<HTMLSelectElement>("dh-view").onchange = event => { view = (event.target as HTMLSelectElement).value as typeof view; draw(); };
    element<HTMLSelectElement>("dh-actual-source").onchange = event => {
      actualSource = (event.target as HTMLSelectElement).value as typeof actualSource;
      actual = null; renderActual(); refreshActual();
    };
    element("dh-adopt-actual").onclick = () => {
      if (actualSource === "off") return;
      run(() => api.dhLabAdoptActual(), true);
    };
    element("dh-connect").onclick = () => run(() => state.connected ? api.dhLabDisconnect() : api.dhLabConnect());
    element("dh-arm").onclick = () => {
      if (state.mode !== "Armed" && state.output === "hardware"
        && !api.confirm("実機出力を Armed にします。以後、目標 q の変更（表・スライダー・3D シミュレーションからの反映）が実機のモーターへ送られ、ロボットが動きます。\n周囲の安全と非常停止の手段を確認しましたか？")) return;
      run(() => state.mode === "Armed" ? api.dhLabDisarm() : api.dhLabArm());
    };
    element<HTMLSelectElement>("dh-output").onchange = event => {
      const value = (event.target as HTMLSelectElement).value;
      run(() => api.dhLabOutput(value));
    };
    element("dh-send").onclick = () => run(() => api.dhLabSend());
    element("dh-estop").onclick = () => run(() => api.dhLabEstop());
    element("dh-clear-stop").onclick = () => run(() => api.dhLabClearStop());
    element("dh-import").onclick = () => run(() => api.dhLabImport(), true);
    element("dh-export").onclick = () => { void api.dhLabExport().then(file => { if (file) message(`保存: ${file}`); }).catch(error => message(String(error), true)); };
    element("dh-apply").onclick = () => run(() => api.dhLabReplace(JSON.parse(element<HTMLTextAreaElement>("dh-json").value), true), true);
    element("dh-save").onclick = () => run(() => api.dhLabSave(), true);
    element("dh-param-revert").onclick = () => {
      if (!baseline || !state.dirty) return;
      if (!api.confirm("最後に保存した設定に戻します。未保存の変更は破棄されます。よろしいですか？")) return;
      const base = baseline;
      run(() => api.dhLabReplace(base, true), true);
    };
    element("dh-axis-add").onclick = () => {
      const next: Config = structuredClone(state.config);
      if (next.axes.length >= MAX_AXES) return;
      const ids = new Set(next.axes.map(a => a.id));
      let n = next.axes.length + next.jointIndexBase;
      while (ids.has(`J${n}`)) n++;
      // 関節/モーター/校正設定は最後の軸を複製し、DH 値は 0 から入力してもらう
      const axis: Config["axes"][number] = structuredClone(next.axes[next.axes.length - 1]);
      axis.id = `J${n}`; axis.enabled = true;
      axis.dh = { dMm: 0, aMm: 0, alphaDeg: 0, thetaFixedDeg: 0 };
      axis.qDeg = Math.max(axis.joint.minDeg, Math.min(axis.joint.maxDeg, axis.joint.zeroDeg));
      next.axes.push(axis);
      run(() => api.dhLabReplace(next), true);
    };
    element("dh-axis-remove").onclick = () => {
      if (state.config.axes.length <= MIN_AXES) return;
      const last = state.config.axes.length - 1;
      if (!api.confirm(`${label(last)}（id: ${state.config.axes[last].id}）を削除します。よろしいですか？`)) return;
      const next: Config = structuredClone(state.config);
      next.axes.pop();
      run(() => api.dhLabReplace(next), true);
    };
    element("dh-param-rows").addEventListener("change", event => {
      const input = event.target as HTMLInputElement;
      const i = Number(input.dataset.axis), field = input.dataset.param as ParamField | undefined;
      const spec = PARAM_FIELDS.find(p => p.field === field);
      if (!spec || !Number.isInteger(i) || i < 0 || i >= state.config.axes.length) return;
      const value = Number(input.value);
      if (!Number.isFinite(value) || input.value.trim() === "") { message("有限数を入力してください", true); return; }
      const next: Config = structuredClone(state.config);
      setParam(next, i, spec.field, spec.length ? value : deg(value));
      run(() => api.dhLabReplace(next), true);
    });
    const rows = element("dh-rows");
    rows.addEventListener("change", event => {
      const input = event.target as HTMLInputElement | HTMLSelectElement;
      const i = Number(input.dataset.axis), source = input.dataset.source, field = input.dataset.field;
      if (!Number.isInteger(i) || i < 0 || i >= state.config.axes.length) return;
      if (source) {
        const value = Number(input.value);
        if (!Number.isFinite(value) || input.value.trim() === "") { message("有限数を入力してください", true); return; }
        run(() => api.dhLabEdit(i, source as import("../shared/dh-lab").EditSource, source === "control" ? value : deg(value)), true);
      } else if (field) {
        const next: Config = structuredClone(state.config), axis = next.axes[i];
        if (field === "enabled") axis.enabled = (input as HTMLInputElement).checked;
        else if (field === "direction") axis.motor.direction = Number(input.value) as -1 | 1;
        else if (field === "gearRatio") axis.motor.gearRatio = Number(input.value);
        else if (field === "minDeg") axis.joint.minDeg = deg(Number(input.value));
        else if (field === "maxDeg") axis.joint.maxDeg = deg(Number(input.value));
        run(() => api.dhLabReplace(next), true);
      }
    });
    rows.addEventListener("input", event => {
      const input = event.target as HTMLInputElement;
      if (input.type !== "range") return;
      const i = Number(input.dataset.axis), value = deg(Number(input.value));
      if (sliderTimer) clearTimeout(sliderTimer);
      sliderTimer = window.setTimeout(() => run(() => api.dhLabEdit(i, "q", value), true, true), 45);
    });
  }
}
