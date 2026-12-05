// DH 3D シミュレーション画面（sim.html）。DH Robot Lab の設定・目標 q と連動し、three.js で描画する。
// 順運動学は shared/dh-lab.ts（window.dhLab）をそのまま使い、メイン画面の 3D 姿勢・変換行列と同じ値を描く。
interface Window { dhLab: typeof import("../shared/dh-lab") }

namespace DhSim {
  type Three = typeof import("three");
  type OrbitCtor = typeof import("three/examples/jsm/controls/OrbitControls.js").OrbitControls;
  type Vector3 = import("three").Vector3;
  type Group = import("three").Group;
  type Mesh = import("three").Mesh;
  type Sprite = import("three").Sprite;
  type LineSegments = import("three").LineSegments;
  type Material = import("three").MeshStandardMaterial;
  type State = import("../main/dh-lab-service").LabState;
  type Config = import("../shared/dh-lab").LabConfig;
  type Pose = import("../shared/dh-lab").Pose;
  type ActualPose = import("../shared/dh-lab").ActualPose;
  type Api = Window["robotArmApi"];
  interface Waypoint { name: string; q: number[] }

  let T: Three;
  let api: Api;
  let state: State;
  let actual: ActualPose | null = null;
  let actualSource: "step" | "sensor" | "off" = "step";
  /** シミュレーション上のロボットの関節角 [deg]（目標へ速度制限つきで追従） */
  let simQ: number[] = [];
  let follow: "trajectory" | "instant" = "trajectory";
  let speedDegS = 60;
  let floorZ = 0;
  // ウェイポイント再生（画面内のみ。Lab・Mock・実機へは送らない）
  let waypoints: Waypoint[] = [];
  let playIndex = -1;
  let playDwellUntil = 0;
  const WP_KEY = "dh-sim-waypoints";
  const show = { target: true, actual: true, fixed: false, frames: true, labels: true, trail: true, workspace: false, floor: true };

  const element = <E extends HTMLElement>(id: string): E => document.getElementById(id) as E;
  const fmt = (n: number, places = 1): string => Number.isFinite(n) ? n.toFixed(places) : "—";
  const label = (i: number): string => `J${i + (state?.config.jointIndexBase ?? 0)}`;
  const labQ = (): number[] => state.axes.map(a => a.qDeg);
  const message = (text: string, error = false): void => {
    const node = element("sim-message"); node.textContent = text; node.className = error ? "message error" : "message";
  };

  // ---------------------------------------------------------------- ロボットモデル
  const LINK_COLORS = [0x5f86b8, 0x6f9bc9, 0x5f86b8, 0x6f9bc9, 0x5f86b8, 0x6f9bc9];
  interface ModelStyle { color?: number; opacity: number; ghost: boolean }
  /**
   * Standard DH の幾何から生成するロボット。
   * 関節 i は座標系 {i} の z 軸まわりに回る（筐体円柱）。リンク i は O_i →（z_i 方向に d）→ P_i →（x_{i+1} 方向に a）→ O_{i+1}。
   */
  class RobotModel {
    readonly group: Group;
    private readonly materials: Material[] = [];
    private readonly warnMaterial: Material;
    private readonly limitMaterial: Material;
    private links: Mesh[] = [];
    private joints: Mesh[] = [];
    private frames: LineSegments[] = [];
    private labels: Sprite[] = [];
    private labelTexts: string[] = [];
    private base!: Mesh;
    private tool!: Group;
    private readonly unitCylinder = new T.CylinderGeometry(1, 1, 1, 28);
    private readonly axisY = new T.Vector3(0, 1, 0);
    constructor(private readonly style: ModelStyle) {
      this.group = new T.Group();
      const make = (color: number): Material => {
        const m = new T.MeshStandardMaterial({ color, metalness: 0.35, roughness: 0.45, transparent: style.ghost, opacity: style.opacity, depthWrite: !style.ghost });
        return m;
      };
      for (const color of style.color === undefined ? LINK_COLORS : [style.color]) this.materials.push(make(color));
      this.warnMaterial = make(0xff4d6a); this.warnMaterial.emissive = new T.Color(0x551020);
      this.limitMaterial = make(0xffc46b);
      const baseMat = make(style.color ?? 0x2c3d55);
      this.base = new T.Mesh(this.unitCylinder, baseMat);
      this.base.castShadow = !style.ghost; this.base.receiveShadow = true;
      this.group.add(this.base);
      this.tool = new T.Group();
      this.tool.matrixAutoUpdate = false;
      this.group.add(this.tool);
    }
    private material(i: number): Material { return this.materials[i % this.materials.length]; }
    private cylinder(i: number): Mesh {
      const mesh = new T.Mesh(this.unitCylinder, this.material(i));
      mesh.castShadow = !this.style.ghost; mesh.receiveShadow = !this.style.ghost;
      this.group.add(mesh);
      return mesh;
    }
    /** 軸数が変わったときだけメッシュを作り直す */
    private ensure(axisCount: number): void {
      if (this.joints.length === axisCount && this.tool.children.length) return;
      for (const obj of [...this.links, ...this.joints, ...this.frames, ...this.labels]) this.group.remove(obj);
      this.labels.forEach(s => { (s.material as import("three").SpriteMaterial).map?.dispose(); s.material.dispose(); });
      this.links = []; this.joints = []; this.frames = []; this.labels = []; this.labelTexts = [];
      for (let i = 0; i < axisCount; i++) {
        this.links.push(this.cylinder(i), this.cylinder(i));
        this.joints.push(this.cylinder(i + 1));
      }
      for (let i = 0; i <= axisCount; i++) {
        const geometry = new T.BufferGeometry();
        geometry.setAttribute("position", new T.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1], 3));
        geometry.setAttribute("color", new T.Float32BufferAttribute([0.97, 0.48, 0.53, 0.97, 0.48, 0.53, 0.41, 0.84, 0.63, 0.41, 0.84, 0.63, 0.4, 0.67, 1, 0.4, 0.67, 1], 3));
        const lines = new T.LineSegments(geometry, new T.LineBasicMaterial({ vertexColors: true, depthTest: false, transparent: true, opacity: this.style.ghost ? 0.5 : 1 }));
        lines.renderOrder = 10; lines.matrixAutoUpdate = false;
        this.frames.push(lines); this.group.add(lines);
        const sprite = new T.Sprite(new T.SpriteMaterial({ depthTest: false, transparent: true }));
        sprite.renderOrder = 11;
        this.labels.push(sprite); this.labelTexts.push(""); this.group.add(sprite);
      }
      this.tool.clear();
      const flange = new T.Mesh(this.unitCylinder, this.material(axisCount + 1));
      flange.rotation.x = Math.PI / 2;
      const fingerGeometry = new T.BoxGeometry(1, 1, 1);
      const fingers = [-1, 1].map(side => {
        const finger = new T.Mesh(fingerGeometry, this.material(axisCount));
        finger.userData.side = side;
        finger.castShadow = !this.style.ghost;
        return finger;
      });
      flange.castShadow = !this.style.ghost;
      this.tool.add(flange, ...fingers);
      this.tool.userData.radius = -1;
    }
    private segment(mesh: Mesh, a: Vector3, b: Vector3, radius: number): void {
      const dir = new T.Vector3().subVectors(b, a);
      const length = dir.length();
      mesh.visible = length > 1e-6;
      if (!mesh.visible) return;
      mesh.position.copy(a).addScaledVector(dir, 0.5);
      mesh.quaternion.setFromUnitVectors(this.axisY, dir.divideScalar(length));
      mesh.scale.set(radius, length, radius);
    }
    private setLabel(i: number, text: string, radius: number): void {
      const sprite = this.labels[i];
      if (this.labelTexts[i] !== text) {
        const canvas = document.createElement("canvas");
        canvas.width = 128; canvas.height = 48;
        const ctx = canvas.getContext("2d")!;
        ctx.font = "600 30px Segoe UI"; ctx.textBaseline = "middle"; ctx.textAlign = "center";
        ctx.lineWidth = 6; ctx.strokeStyle = "rgba(6,12,20,.85)"; ctx.strokeText(text, 64, 24);
        ctx.fillStyle = this.style.ghost ? "#cfe9ff" : "#e8edf5"; ctx.fillText(text, 64, 24);
        const material = sprite.material as import("three").SpriteMaterial;
        material.map?.dispose();
        material.map = new T.CanvasTexture(canvas); material.map.colorSpace = T.SRGBColorSpace;
        material.needsUpdate = true;
        this.labelTexts[i] = text;
      }
      sprite.scale.set(radius * 4.2, radius * 1.6, 1);
    }
    /**
     * @param warn 各関節の警告（"limit" = 可動範囲端、"floor" = 床干渉）
     */
    update(pose: Pose, radius: number, options: { frames: boolean; labels: boolean; warn?: Array<"limit" | "floor" | null> }): void {
      const n = pose.matrices.length - 1;
      this.ensure(n);
      const v = (p: number[]): Vector3 => new T.Vector3(p[0], p[1], p[2]);
      // 台座: 床（floorZ、ただし 0 以下）から基準座標原点の少し上まで
      const top = radius * 0.25, bottom = Math.min(floorZ, 0);
      this.base.position.set(0, 0, (top + bottom) / 2);
      this.base.rotation.x = Math.PI / 2;
      this.base.scale.set(radius * 2.1, top - bottom, radius * 2.1);
      for (let i = 0; i < n; i++) {
        const m = pose.matrices[i];
        const origin = v(pose.positions[i]);
        const z = new T.Vector3(m[2], m[6], m[10]);
        const mid = origin.clone().addScaledVector(z, state.config.axes[i]?.dh.dMm ?? 0);
        const next = v(pose.positions[i + 1]);
        const warn = options.warn?.[i] ?? null;
        const mat = warn === "floor" ? this.warnMaterial : warn === "limit" ? this.limitMaterial : null;
        this.segment(this.links[2 * i], origin, mid, radius * 0.62);
        this.segment(this.links[2 * i + 1], mid, next, radius * 0.62);
        this.links[2 * i].material = this.links[2 * i + 1].material = mat ?? this.material(i);
        // 関節筐体: z_i 軸に沿った円柱
        const housing = this.joints[i];
        this.segment(housing, origin.clone().addScaledVector(z, -radius * 1.1), origin.clone().addScaledVector(z, radius * 1.1), radius);
        housing.material = mat ?? this.material(i + 3);
      }
      // 座標系・ラベル
      for (let i = 0; i <= n; i++) {
        const frame = this.frames[i];
        frame.visible = options.frames;
        frame.matrix.set(...(pose.matrices[i] as [number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number]));
        frame.matrix.multiply(new T.Matrix4().makeScale(radius * 3, radius * 3, radius * 3));
        frame.matrixWorldNeedsUpdate = true;
        const sprite = this.labels[i];
        sprite.visible = options.labels;
        if (options.labels) {
          this.setLabel(i, i === 0 ? "Base" : label(i - 1), radius);
          sprite.position.copy(v(pose.positions[i])).add(new T.Vector3(radius * 1.6, 0, radius * 2.2));
        }
      }
      // ツール（フランジと 2 本指）は最終リンクの延長方向に向ける。
      // 最終リンクが a（x_n 方向）で伸びていれば ±x_n、a=0 なら d の向きの ±z_n（どちらも 0 なら +z_n）。
      const end = pose.matrices[n];
      this.tool.matrix.set(...(end as [number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number]));
      const last = state.config.axes[n - 1]?.dh;
      const approach = last && Math.abs(last.aMm) > 1e-6
        ? new T.Vector3(Math.sign(last.aMm), 0, 0)
        : new T.Vector3(0, 0, last && last.dMm < -1e-6 ? -1 : 1);
      // ツールのローカル +z を approach（最終座標系での向き）へ回す
      this.tool.matrix.multiply(new T.Matrix4().makeRotationFromQuaternion(new T.Quaternion().setFromUnitVectors(new T.Vector3(0, 0, 1), approach)));
      this.tool.matrixWorldNeedsUpdate = true;
      if (this.tool.userData.radius !== radius) {
        const [flange, ...fingers] = this.tool.children as Mesh[];
        flange.scale.set(radius * 1.1, radius * 0.5, radius * 1.1);
        flange.position.set(0, 0, radius * 0.25);
        for (const finger of fingers) {
          finger.scale.set(radius * 0.35, radius * 0.6, radius * 2.2);
          finger.position.set(finger.userData.side * radius * 0.6, 0, radius * 1.6);
        }
        this.tool.userData.radius = radius;
      }
    }
    set visible(value: boolean) { this.group.visible = value; }
  }

  // ---------------------------------------------------------------- シーン
  let renderer: import("three").WebGLRenderer;
  let scene: import("three").Scene;
  let camera: import("three").PerspectiveCamera;
  let controls: InstanceType<OrbitCtor>;
  let simModel: RobotModel, targetModel: RobotModel, actualModel: RobotModel, fixedModel: RobotModel;
  let floorGroup: Group;
  let sun: import("three").DirectionalLight;
  let trail: import("three").Line;
  let trailCount = 0;
  const TRAIL_MAX = 4000;
  let workspace: import("three").Points | null = null;
  let workspaceSignature = "";
  let sceneReach = 0;

  /** ロボットの最大到達距離の目安（DH の |d| + |a| の総和） */
  const reach = (config: Config): number => Math.max(150, config.axes.reduce((sum, a) => sum + Math.abs(a.dh.dMm) + Math.abs(a.dh.aMm), 0));
  const linkRadius = (): number => Math.max(5, Math.min(30, reach(state.config) * 0.03));

  function buildScene(viewport: HTMLElement, Orbit: OrbitCtor): void {
    renderer = new T.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    renderer.setPixelRatio(window.devicePixelRatio);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = T.PCFSoftShadowMap;
    viewport.appendChild(renderer.domElement);
    scene = new T.Scene();
    scene.background = new T.Color(0x0b1422);
    camera = new T.PerspectiveCamera(45, 1, 1, 50000);
    camera.up.set(0, 0, 1);
    controls = new Orbit(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.12;
    controls.screenSpacePanning = true;
    controls.keys = { LEFT: "ArrowLeft", UP: "ArrowUp", RIGHT: "ArrowRight", BOTTOM: "ArrowDown" };
    controls.listenToKeyEvents(viewport);
    scene.add(new T.HemisphereLight(0xcfe3ff, 0x1a2230, 1.1));
    sun = new T.DirectionalLight(0xffffff, 2.2);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    scene.add(sun, sun.target);
    floorGroup = new T.Group();
    scene.add(floorGroup);
    simModel = new RobotModel({ opacity: 1, ghost: false });
    targetModel = new RobotModel({ color: 0x61d8da, opacity: 0.28, ghost: true });
    actualModel = new RobotModel({ color: 0xe49cff, opacity: 0.32, ghost: true });
    fixedModel = new RobotModel({ color: 0x8090a8, opacity: 0.18, ghost: true });
    scene.add(fixedModel.group, actualModel.group, targetModel.group, simModel.group);
    const trailGeometry = new T.BufferGeometry();
    trailGeometry.setAttribute("position", new T.BufferAttribute(new Float32Array(TRAIL_MAX * 3), 3));
    trailGeometry.setDrawRange(0, 0);
    trail = new T.Line(trailGeometry, new T.LineBasicMaterial({ color: 0xffd479 }));
    trail.frustumCulled = false;
    scene.add(trail);
    const resize = (): void => {
      const w = Math.max(1, viewport.clientWidth), h = Math.max(1, viewport.clientHeight);
      renderer.setSize(w, h, false);
      camera.aspect = w / h; camera.updateProjectionMatrix();
    };
    new ResizeObserver(resize).observe(viewport);
    resize();
  }

  /** 到達距離に合わせて床・グリッド・影の範囲を作り直す（軸構成や d/a が変わったとき） */
  function rebuildEnvironment(): void {
    const r = reach(state.config);
    if (Math.abs(r - sceneReach) < 1e-6 && floorGroup.userData.floorZ === floorZ) return;
    const first = sceneReach === 0;
    sceneReach = r;
    floorGroup.userData.floorZ = floorZ;
    floorGroup.clear();
    const size = Math.ceil(r * 3 / 100) * 100;
    const grid = new T.GridHelper(size, Math.round(size / 50), 0x3a5272, 0x1d2b3f);
    grid.rotation.x = Math.PI / 2;
    grid.position.z = floorZ + 0.2;
    const plane = new T.Mesh(new T.PlaneGeometry(size * 2, size * 2), new T.ShadowMaterial({ opacity: 0.35 }));
    plane.position.z = floorZ;
    plane.receiveShadow = true;
    const world = new T.AxesHelper(r * 0.3);
    world.position.z = floorZ + 0.5;
    (world.material as import("three").Material).depthTest = false;
    world.renderOrder = 5;
    floorGroup.add(plane, grid, world);
    floorGroup.visible = show.floor;
    sun.position.set(r * 1.2, -r * 0.8, r * 2.5);
    sun.target.position.set(0, 0, 0);
    const cam = sun.shadow.camera;
    cam.left = cam.bottom = -r * 1.6; cam.right = cam.top = r * 1.6; cam.near = 1; cam.far = r * 6;
    cam.updateProjectionMatrix();
    if (first) setCamera("iso");
  }

  function setCamera(view: string): void {
    const r = sceneReach || reach(state.config);
    const target = new T.Vector3(0, 0, r * 0.3);
    const positions: Record<string, [number, number, number]> = {
      iso: [r * 1.5, -r * 1.7, r * 1.2],
      front: [0, -r * 2.6, r * 0.35],
      side: [r * 2.6, 0, r * 0.35],
      top: [0, -r * 0.01, r * 2.8]
    };
    const p = positions[view] ?? positions.iso;
    camera.position.set(p[0], p[1], p[2]);
    controls.target.copy(target);
    controls.update();
  }

  // ---------------------------------------------------------------- 作業領域・軌跡
  function sampleWorkspace(force = false): void {
    if (!show.workspace) { if (workspace) workspace.visible = false; return; }
    const count = Math.max(200, Math.min(20000, Math.round(Number(element<HTMLInputElement>("sim-workspace-count").value) || 4000)));
    const signature = JSON.stringify([count, state.config.axes.map(a => [a.dh, a.joint.minDeg, a.joint.maxDeg])]);
    if (!force && workspace && signature === workspaceSignature) { workspace.visible = true; return; }
    workspaceSignature = signature;
    const positions = new Float32Array(count * 3), colors = new Float32Array(count * 3);
    let zMin = Infinity, zMax = -Infinity;
    const q: number[] = [];
    for (let s = 0; s < count; s++) {
      state.config.axes.forEach((axis, i) => { q[i] = axis.joint.minDeg + Math.random() * (axis.joint.maxDeg - axis.joint.minDeg); });
      const end = window.dhLab.pose(state.config, false, q).end;
      positions.set(end, s * 3);
      zMin = Math.min(zMin, end[2]); zMax = Math.max(zMax, end[2]);
    }
    const color = new T.Color();
    for (let s = 0; s < count; s++) {
      const t = zMax > zMin ? (positions[s * 3 + 2] - zMin) / (zMax - zMin) : 0.5;
      color.setHSL(0.62 - t * 0.5, 0.75, 0.6);
      colors.set([color.r, color.g, color.b], s * 3);
    }
    if (workspace) { scene.remove(workspace); workspace.geometry.dispose(); }
    const geometry = new T.BufferGeometry();
    geometry.setAttribute("position", new T.BufferAttribute(positions, 3));
    geometry.setAttribute("color", new T.BufferAttribute(colors, 3));
    workspace = new T.Points(geometry, new T.PointsMaterial({ size: 3, sizeAttenuation: false, vertexColors: true, transparent: true, opacity: 0.55, depthWrite: false }));
    scene.add(workspace);
  }
  function pushTrail(p: number[]): void {
    const attr = trail.geometry.getAttribute("position") as import("three").BufferAttribute;
    if (trailCount) {
      const i = (trailCount - 1) * 3, a = attr.array as Float32Array;
      if (Math.hypot(a[i] - p[0], a[i + 1] - p[1], a[i + 2] - p[2]) < 0.5) return;
    }
    if (trailCount >= TRAIL_MAX) {
      (attr.array as Float32Array).copyWithin(0, 3);
      trailCount = TRAIL_MAX - 1;
    }
    attr.setXYZ(trailCount++, p[0], p[1], p[2]);
    attr.needsUpdate = true;
    trail.geometry.setDrawRange(0, trailCount);
  }
  function clearTrail(): void { trailCount = 0; trail.geometry.setDrawRange(0, 0); }

  // ---------------------------------------------------------------- 状態・判定
  /** 床（floorZ）より下に入った関節を返す（リンク中心線の端点で判定。直線なので端点で十分） */
  function floorHits(pose: Pose): Array<"floor" | null> {
    return state.config.axes.map((axis, i) => {
      const m = pose.matrices[i];
      const p = pose.positions[i], next = pose.positions[i + 1];
      const mid = [p[0] + m[2] * axis.dh.dMm, p[1] + m[6] * axis.dh.dMm, p[2] + m[10] * axis.dh.dMm];
      const points = i === 0 ? [mid, next] : [p, mid, next];
      return points.some(pt => pt[2] < floorZ - 1e-6) ? "floor" : null;
    });
  }
  function rpy(m: number[]): number[] {
    const deg = 180 / Math.PI;
    return [Math.atan2(m[9], m[10]) * deg, Math.atan2(-m[8], Math.hypot(m[9], m[10])) * deg, Math.atan2(m[4], m[0]) * deg];
  }
  function currentTarget(): number[] {
    if (playIndex >= 0 && waypoints[playIndex]) return state.config.axes.map((_a, i) => waypoints[playIndex].q[i] ?? state.axes[i].qDeg);
    return labQ();
  }

  // ---------------------------------------------------------------- UI
  let sliderTimer: number | undefined;
  function renderJoints(rebuild: boolean): void {
    const host = element("sim-joints");
    if (rebuild || host.children.length !== state.config.axes.length) {
      host.innerHTML = state.config.axes.map((axis, i) => `<div class="sim-joint" data-row="${i}">
        <b title="${axis.id}">${label(i)}</b>
        <input type="range" data-axis="${i}" min="${axis.joint.minDeg}" max="${axis.joint.maxDeg}" step="0.1" value="${state.axes[i].qDeg}">
        <input type="number" data-axis="${i}" min="${axis.joint.minDeg}" max="${axis.joint.maxDeg}" step="0.1" value="${fmt(state.axes[i].qDeg, 2)}">
        <small>${fmt(axis.joint.minDeg, 0)} … ${fmt(axis.joint.maxDeg, 0)} deg</small>
      </div>`).join("");
    }
    state.config.axes.forEach((axis, i) => {
      const row = host.children[i] as HTMLElement;
      const range = row.querySelector<HTMLInputElement>('input[type="range"]')!;
      const number = row.querySelector<HTMLInputElement>('input[type="number"]')!;
      range.min = number.min = String(axis.joint.minDeg); range.max = number.max = String(axis.joint.maxDeg);
      if (document.activeElement !== range) range.value = String(state.axes[i].qDeg);
      if (document.activeElement !== number) number.value = fmt(state.axes[i].qDeg, 2);
      row.classList.toggle("limit", state.axes[i].atLimit);
    });
  }
  function renderWaypoints(): void {
    const list = element("sim-wp-list");
    list.innerHTML = waypoints.length ? waypoints.map((wp, i) => `<li class="${i === playIndex ? "active" : ""}"><span title="${wp.q.map(v => fmt(v, 1)).join(", ")}">${i + 1}. ${wp.name} · ${wp.q.map(v => fmt(v, 0)).join(", ")}</span><button class="small" data-wp-goto="${i}" title="この q を Lab の目標に適用（Preview に戻ります）">Lab へ</button><button class="small" data-wp-del="${i}" title="削除">×</button></li>`).join("") : `<li class="empty">記録なし</li>`;
    element<HTMLButtonElement>("sim-wp-play").disabled = !waypoints.length || playIndex >= 0;
    element<HTMLButtonElement>("sim-wp-stop").disabled = playIndex < 0;
  }
  function saveWaypoints(): void { localStorage.setItem(WP_KEY, JSON.stringify(waypoints)); }
  function loadWaypoints(): void {
    try {
      const raw = JSON.parse(localStorage.getItem(WP_KEY) ?? "[]");
      if (Array.isArray(raw)) waypoints = raw.filter(w => w && typeof w.name === "string" && Array.isArray(w.q) && w.q.every((v: unknown) => typeof v === "number" && Number.isFinite(v)));
    } catch { waypoints = []; }
  }
  function apply(next: State): void {
    const axisCountChanged = !state || state.config.axes.length !== next.config.axes.length;
    const labelChanged = !state || state.config.jointIndexBase !== next.config.jointIndexBase;
    state = next;
    if (axisCountChanged) { simQ = labQ(); clearTrail(); }
    if (follow === "instant" && playIndex < 0) simQ = labQ();
    rebuildEnvironment();
    renderJoints(axisCountChanged || labelChanged);
    if (show.workspace) sampleWorkspace();
    const lab = element("sim-lab-state");
    lab.textContent = `Lab: ${state.mode} · ${state.connected ? "Mock 接続中" : "Mock 未接続"}${state.estopped ? " · STOP" : ""}${state.dirty ? " · 未保存" : ""}`;
    lab.className = state.estopped ? "state sim-bad" : state.mode === "Armed" ? "state sim-warn" : "state";
  }
  let actualBusy = false;
  function pollActual(): void {
    if (actualSource === "off" || actualBusy || document.hidden || !state) return;
    actualBusy = true;
    const source = actualSource;
    void api.dhLabActual(source).then(result => { if (source === actualSource) actual = result; })
      .catch(() => { actual = null; })
      .finally(() => { actualBusy = false; });
  }

  // ---------------------------------------------------------------- メインループ
  let lastTime = performance.now();
  let lastInfo = 0;
  function frame(now: number): void {
    const dt = Math.min(0.1, (now - lastTime) / 1000);
    lastTime = now;
    if (state) step(dt, now);
    controls.update();
    renderer.render(scene, camera);
    requestAnimationFrame(frame);
  }
  function step(dt: number, now: number): void {
    const target = currentTarget();
    if (simQ.length !== target.length) simQ = [...target];
    const instant = follow === "instant" && playIndex < 0;
    let remaining = 0;
    if (instant) simQ = [...target];
    else {
      const diff = target.map((t, i) => t - simQ[i]);
      const maxDiff = Math.max(0, ...diff.map(Math.abs));
      const stepDeg = speedDegS * dt;
      if (maxDiff <= stepDeg) simQ = [...target];
      else simQ = simQ.map((q, i) => q + diff[i] * stepDeg / maxDiff);
      remaining = Math.max(0, maxDiff - stepDeg) / speedDegS;
    }
    const reached = remaining === 0;
    // ウェイポイント再生: 到達 → 待機 → 次へ
    if (playIndex >= 0 && reached) {
      if (!playDwellUntil) playDwellUntil = now + Math.max(0, Number(element<HTMLInputElement>("sim-wp-dwell").value) || 0);
      else if (now >= playDwellUntil) {
        playDwellUntil = 0;
        if (playIndex + 1 < waypoints.length) playIndex++;
        else if (element<HTMLInputElement>("sim-wp-loop").checked && waypoints.length) playIndex = 0;
        else playIndex = -1;
        renderWaypoints();
      }
    }
    const radius = linkRadius();
    const simPose = window.dhLab.pose(state.config, false, simQ);
    const hits = floorHits(simPose);
    const warn = state.config.axes.map((axis, i) => hits[i] ?? (Math.abs(simQ[i] - axis.joint.minDeg) < 1e-6 || Math.abs(simQ[i] - axis.joint.maxDeg) < 1e-6 ? "limit" as const : null));
    simModel.update(simPose, radius, { frames: show.frames, labels: show.labels, warn });
    const lab = labQ();
    const differs = simQ.some((q, i) => Math.abs(q - (playIndex >= 0 ? target[i] : lab[i])) > 0.01) || playIndex >= 0;
    targetModel.visible = show.target && differs;
    if (targetModel.group.visible) targetModel.update(playIndex >= 0 ? window.dhLab.pose(state.config, false, target) : state.commanded, radius, { frames: false, labels: false });
    actualModel.visible = show.actual && actualSource !== "off" && !!actual && actual.axes.some(a => a.qDeg !== null);
    if (actualModel.group.visible && actual) actualModel.update(actual.pose, radius, { frames: false, labels: false });
    fixedModel.visible = show.fixed;
    if (show.fixed) fixedModel.update(state.fixed, radius, { frames: false, labels: false });
    trail.visible = show.trail;
    if (show.trail) pushTrail(simPose.end);
    // 状態表示（10 Hz）
    if (now - lastInfo < 100) return;
    lastInfo = now;
    const motion = element("sim-motion-state");
    motion.textContent = playIndex >= 0 ? `再生中 ${playIndex + 1}/${waypoints.length}${reached ? " · 待機" : ` · 残り ${fmt(remaining, 1)} s`}` : reached ? "目標到達" : `移動中 · 残り ${fmt(remaining, 1)} s`;
    motion.className = reached && playIndex < 0 ? "state sim-ok" : "state sim-warn";
    const floorCount = hits.filter(Boolean).length;
    const floorBadge = element("sim-floor-state");
    floorBadge.textContent = floorCount ? `床干渉: ${hits.map((h, i) => h ? label(i) : "").filter(Boolean).join(", ")}` : "床干渉: なし";
    floorBadge.className = floorCount ? "state sim-bad" : "state sim-ok";
    const end = simPose.end, endM = simPose.matrices[simPose.matrices.length - 1];
    const lines = [
      `シミュレーション EE  XYZ: ${end.map(v => fmt(v, 1)).join(", ")} mm`,
      `                     RPY: ${rpy(endM).map(v => fmt(v, 1)).join(", ")} deg (ZYX)`,
      `Lab 目標 EE          XYZ: ${state.commanded.end.map(v => fmt(v, 1)).join(", ")} mm`,
      `sim q : ${simQ.map(v => fmt(v, 1)).join(", ")} deg`
    ];
    if (actualSource !== "off") {
      if (actual && actual.axes.some(a => a.qDeg !== null)) {
        const e = actual.pose.end, d = Math.hypot(e[0] - state.commanded.end[0], e[1] - state.commanded.end[1], e[2] - state.commanded.end[2]);
        lines.push(`実機 EE              XYZ: ${e.map(v => fmt(v, 1)).join(", ")} mm${actual.complete ? "" : "（一部目標 q）"}`, `目標−実機 EE 距離: ${fmt(d, 2)} mm`, `実機 q: ${actual.axes.map(a => a.qDeg === null ? "—" : fmt(a.qDeg, 1)).join(", ")} deg`);
      } else lines.push("実機: 角度なし（未接続・未割当）");
    }
    lines.push(`到達距離の目安: ${fmt(reach(state.config), 0)} mm · 軸数 ${state.config.axes.length}`);
    element("sim-info").textContent = lines.join("\n");
  }

  // ---------------------------------------------------------------- 起動
  export async function start(three: Three, Orbit: OrbitCtor): Promise<void> {
    T = three;
    api = window.robotArmApi;
    buildScene(element("sim-viewport"), Orbit);
    loadWaypoints();
    apply(await api.dhLabState());
    simQ = labQ();
    // メイン画面の DH Robot Lab での変更を受け取る
    api.onDhLabChanged(next => apply(next));
    renderWaypoints();
    bind();
    window.setInterval(pollActual, 250);
    pollActual();
    requestAnimationFrame(frame);
    (window as unknown as { dhSimReady: boolean }).dhSimReady = true;
  }
  function bind(): void {
    document.querySelectorAll<HTMLButtonElement>("[data-camera]").forEach(button => { button.onclick = () => setCamera(button.dataset.camera!); });
    document.querySelectorAll<HTMLInputElement>("[data-toggle]").forEach(input => {
      input.checked = show[input.dataset.toggle as keyof typeof show];
      input.onchange = () => {
        const key = input.dataset.toggle as keyof typeof show;
        show[key] = input.checked;
        if (key === "floor") floorGroup.visible = input.checked;
        if (key === "workspace") sampleWorkspace();
        if (key === "trail" && !input.checked) clearTrail();
      };
    });
    element<HTMLSelectElement>("sim-follow").onchange = event => { follow = (event.target as HTMLSelectElement).value as typeof follow; };
    element<HTMLInputElement>("sim-speed").onchange = event => {
      const value = Number((event.target as HTMLInputElement).value);
      if (Number.isFinite(value) && value > 0) speedDegS = Math.min(720, value); else message("関節速度は正の数を入力してください", true);
    };
    element<HTMLInputElement>("sim-floor").onchange = event => {
      const value = Number((event.target as HTMLInputElement).value);
      if (Number.isFinite(value)) { floorZ = value; rebuildEnvironment(); } else message("床の高さは有限数を入力してください", true);
    };
    element("sim-trail-clear").onclick = clearTrail;
    element("sim-workspace-sample").onclick = () => {
      if (!show.workspace) { show.workspace = true; document.querySelector<HTMLInputElement>('[data-toggle="workspace"]')!.checked = true; }
      sampleWorkspace(true);
    };
    element<HTMLSelectElement>("sim-actual-source").onchange = event => {
      actualSource = (event.target as HTMLSelectElement).value as typeof actualSource; actual = null; pollActual();
    };
    // 関節スライダー → Lab の q を変更（他ウィンドウへは main が配信する）
    const joints = element("sim-joints");
    const edit = (i: number, value: number): void => {
      if (!Number.isInteger(i) || i < 0 || i >= state.config.axes.length || !Number.isFinite(value)) return;
      void api.dhLabEdit(i, "q", value).then(apply).catch(error => message(error instanceof Error ? error.message : String(error), true));
    };
    joints.addEventListener("input", event => {
      const input = event.target as HTMLInputElement;
      if (input.type !== "range") return;
      if (sliderTimer) clearTimeout(sliderTimer);
      sliderTimer = window.setTimeout(() => edit(Number(input.dataset.axis), Number(input.value)), 30);
    });
    joints.addEventListener("change", event => {
      const input = event.target as HTMLInputElement;
      if (input.type === "number" && input.value.trim() === "") { message("有限数を入力してください", true); return; }
      edit(Number(input.dataset.axis), Number(input.value));
    });
    element("sim-wp-add").onclick = () => {
      waypoints.push({ name: `P${waypoints.length + 1}`, q: labQ() });
      saveWaypoints(); renderWaypoints();
    };
    element("sim-wp-play").onclick = () => {
      if (!waypoints.length) return;
      playIndex = 0; playDwellUntil = 0; renderWaypoints();
    };
    element("sim-wp-stop").onclick = () => { playIndex = -1; playDwellUntil = 0; renderWaypoints(); };
    element("sim-wp-list").addEventListener("click", event => {
      const button = (event.target as HTMLElement).closest("button");
      if (!button) return;
      if (button.dataset.wpDel !== undefined) {
        if (playIndex >= 0) { message("再生中は削除できません", true); return; }
        waypoints.splice(Number(button.dataset.wpDel), 1);
        waypoints.forEach((w, i) => { if (/^P\d+$/.test(w.name)) w.name = `P${i + 1}`; });
        saveWaypoints(); renderWaypoints();
      } else if (button.dataset.wpGoto !== undefined) {
        const wp = waypoints[Number(button.dataset.wpGoto)];
        if (!wp) return;
        const next: Config = structuredClone(state.config);
        next.axes.forEach((axis, i) => { if (typeof wp.q[i] === "number") axis.qDeg = Math.max(axis.joint.minDeg, Math.min(axis.joint.maxDeg, wp.q[i])); });
        void api.dhLabReplace(next).then(result => { apply(result); message(`${wp.name} を Lab の目標 q に適用しました（Preview）`); })
          .catch(error => message(error instanceof Error ? error.message : String(error), true));
      }
    });
  }
}
