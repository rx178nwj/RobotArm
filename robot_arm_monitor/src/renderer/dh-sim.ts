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
  type Matrix = import("../shared/dh-lab").Matrix;
  type RateResult = import("../shared/dh-lab").ResolvedRateResult;
  type Api = Window["robotArmApi"];
  interface Waypoint { name: string; q: number[] }

  let T: Three;
  let api: Api;
  let state: State;
  let actual: ActualPose | null = null;
  /** "sensor" = 0 位置設定済みの関節角度（センサ）で実機姿勢を描く */
  let actualSource: "sensor" | "off" = "sensor";
  /** シミュレーション上のロボットの関節角 [deg]（目標へ速度制限つきで追従） */
  let simQ: number[] = [];
  let follow: "trajectory" | "instant" | "jacobian" = "trajectory";
  let speedDegS = 60;
  let floorZ = 0;
  // ウェイポイント再生（画面内のみ。Lab・Mock・実機へは送らない）
  let waypoints: Waypoint[] = [];
  let playIndex = -1;
  let playDwellUntil = 0;
  /** 実機待ち（sim が実機より先行して進めない）の開始時刻と理由 */
  let holdSince = 0;
  let holdReason = "";
  /** 実機待ちがこの時間続いたら再生を止めて理由を表示する [ms] */
  const HW_HOLD_TIMEOUT_MS = 3000;
  const WP_KEY = "dh-sim-waypoints";
  // ヤコビ行列による手先目標追従（画面内のみ。Lab・Mock・実機へは送らない）
  const ik = {
    source: "manual" as "manual" | "lab",
    /** 手動目標（XYZ [mm]・RPY [deg] ZYX）。null なら最初に現在の手先で初期化 */
    target: null as { xyz: number[]; rpy: number[] } | null,
    orientation: true, gain: 3, maxLinearMmS: 150, maxAngularDegS: 90, dampingMm: 10,
    result: null as RateResult | null,
    converged: false, stalled: false,
    /** 停滞判定: これまでの最小誤差（mm 換算）と、それを更新した時刻 */
    bestError: Infinity, improvedAt: 0
  };
  const resetIkProgress = (): void => { ik.converged = ik.stalled = false; ik.bestError = Infinity; ik.improvedAt = 0; };
  const IK_POS_TOL_MM = 0.5, IK_ORI_TOL_DEG = 0.2;
  // sim の q を Lab の目標へ連続反映（Lab が Armed なら Mock / 実機へ出力される）
  const STREAM_PERIOD_MS = 100;
  const stream = { on: false, busy: false, lastAt: 0, last: [] as number[], hot: false };
  /** 実機へ連続反映中の速度制限つき補間の上限 [deg/s]（遅れて 20° の追従誤差上限に当たらないよう抑える） */
  const HW_STREAM_MAX_DEG_S = 30;
  /** 実機へ連続反映中、sim が実機の関節角度より先行してよい上限 [deg]（実機の追従誤差上限 20° に対する余裕） */
  const HW_STREAM_MAX_LEAD_DEG = 8;
  /** 連続反映が使える追従: 速度制限つき補間（ウェイポイント再生中のみ送る）／ヤコビ行列・手動目標 */
  function streamUsable(): boolean { return follow === "trajectory" || (follow === "jacobian" && ik.source === "manual"); }
  function hardwareStreaming(): boolean { return stream.on && state.mode === "Armed" && state.output === "hardware"; }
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
  /** ヤコビ制御の手先目標マーカー（座標軸 + 球。matrix は目標姿勢 × 半径スケール） */
  let targetMarker: Group;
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
    targetMarker = new T.Group();
    targetMarker.matrixAutoUpdate = false;
    targetMarker.visible = false;
    {
      const geometry = new T.BufferGeometry();
      geometry.setAttribute("position", new T.Float32BufferAttribute([0, 0, 0, 4, 0, 0, 0, 0, 0, 0, 4, 0, 0, 0, 0, 0, 0, 4], 3));
      geometry.setAttribute("color", new T.Float32BufferAttribute([1, 0.45, 0.5, 1, 0.45, 0.5, 0.4, 0.9, 0.6, 0.4, 0.9, 0.6, 0.4, 0.7, 1, 0.4, 0.7, 1], 3));
      const axes = new T.LineSegments(geometry, new T.LineBasicMaterial({ vertexColors: true, depthTest: false, transparent: true }));
      axes.renderOrder = 12;
      const ball = new T.Mesh(new T.SphereGeometry(0.8, 20, 14), new T.MeshBasicMaterial({ color: 0xffd479, transparent: true, opacity: 0.85, depthTest: false }));
      ball.renderOrder = 12;
      const ring = new T.Mesh(new T.TorusGeometry(1.6, 0.12, 8, 40), new T.MeshBasicMaterial({ color: 0xffd479, transparent: true, opacity: 0.6, depthTest: false }));
      ring.renderOrder = 12;
      targetMarker.add(axes, ball, ring);
    }
    scene.add(targetMarker);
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

  /** ヤコビ制御の手先目標（4×4）。ウェイポイント再生中はその q の手先姿勢 */
  function ikTargetMatrix(): Matrix {
    const n = state.config.axes.length;
    if (playIndex >= 0 && waypoints[playIndex]) return window.dhLab.pose(state.config, false, currentTarget()).matrices[n];
    if (ik.source === "lab" || !ik.target) return state.commanded.matrices[n];
    return window.dhLab.matrixFromXyzRpy(ik.target.xyz, ik.target.rpy);
  }
  function setIkTarget(xyz: number[], rpy: number[]): void {
    ik.target = { xyz: [...xyz], rpy: [...rpy] };
    resetIkProgress();
    renderIkInputs();
  }
  function setIkTargetFromEe(): void {
    const m = window.dhLab.pose(state.config, false, simQ).matrices[state.config.axes.length];
    setIkTarget([m[3], m[7], m[11]], window.dhLab.rpyFromMatrix(m));
  }
  /** 目標入力欄: 手動なら ik.target、Lab 目標なら Lab の手先姿勢を表示（編集不可） */
  function renderIkInputs(): void {
    if (!state) return;
    const m = ikTargetMatrix();
    const values = ik.source === "manual" && ik.target && playIndex < 0 ? [...ik.target.xyz, ...ik.target.rpy] : [m[3], m[7], m[11], ...window.dhLab.rpyFromMatrix(m)];
    document.querySelectorAll<HTMLInputElement>("[data-ik-field]").forEach(input => {
      const i = Number(input.dataset.ikField);
      input.disabled = ik.source !== "manual";
      if (document.activeElement !== input) input.value = fmt(values[i], i < 3 ? 1 : 2);
    });
    document.querySelectorAll<HTMLButtonElement>("[data-ik-jog], #sim-ik-from-ee").forEach(b => { b.disabled = ik.source !== "manual"; });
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
  /** 再生を中断し、止まった理由（どのウェイポイントへ向かう途中か + 原因）を表示する */
  function stopPlayback(reason: string): void {
    const at = playIndex >= 0 ? `${playIndex + 1}/${waypoints.length}（${waypoints[playIndex]?.name ?? ""}）` : "";
    playIndex = -1; playDwellUntil = 0; holdSince = 0;
    renderWaypoints();
    message(`再生を停止しました${at ? ` [${at}]` : ""}: ${reason}`, true);
  }
  function saveWaypoints(): void { localStorage.setItem(WP_KEY, JSON.stringify(waypoints)); }
  function loadWaypoints(): void {
    try {
      const raw = JSON.parse(localStorage.getItem(WP_KEY) ?? "[]");
      if (Array.isArray(raw)) waypoints = raw.filter(w => w && typeof w.name === "string" && Array.isArray(w.q) && w.q.every((v: unknown) => typeof v === "number" && Number.isFinite(v)));
    } catch { waypoints = []; }
  }
  function apply(next: State): void {
    const wasArmed = state?.mode === "Armed";
    const axisCountChanged = !state || state.config.axes.length !== next.config.axes.length;
    const labelChanged = !state || state.config.jointIndexBase !== next.config.jointIndexBase;
    state = next;
    if (axisCountChanged) { simQ = labQ(); clearTrail(); }
    if (follow === "instant" && playIndex < 0) simQ = labQ();
    rebuildEnvironment();
    renderJoints(axisCountChanged || labelChanged);
    if (show.workspace) sampleWorkspace();
    if (ik.source === "lab") { resetIkProgress(); }
    renderIkInputs();
    const target = state.output === "hardware" ? "実機" : "Mock";
    const lab = element("sim-lab-state");
    lab.textContent = `Lab: ${state.mode} · ${target} ${state.connected ? "接続中" : "未接続"}${state.estopped ? " · STOP" : ""}${state.dirty ? " · 未保存" : ""}`;
    lab.className = state.estopped ? "state sim-bad" : state.mode === "Armed" ? (state.output === "hardware" ? "state sim-live" : "state sim-warn") : "state";
    if (stream.on && wasArmed && state.mode !== "Armed") {
      setStream(false);
      const why = `Lab が出力を止めました（Preview に戻りました）: ${state.log[0] ?? "理由不明"}`;
      if (playIndex >= 0) stopPlayback(why);
      else message(`連続反映を停止しました。${why}`, true);
    }
    renderStream();
  }
  let actualBusy = false;
  function pollActual(): void {
    if (actualSource === "off" || actualBusy || document.hidden || !state) return;
    actualBusy = true;
    const source = actualSource;
    void api.dhLabActual().then(result => { if (source === actualSource) actual = result; })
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
  const orientationScale = (): number => Math.max(50, reach(state.config) * 0.2);
  const singularThreshold = (): number => Math.max(1, reach(state.config) * 0.05);
  /**
   * ヤコビ行列（Resolved-Rate 制御・減衰最小二乗法）で simQ を手先目標へ近づける。
   * 大きな dt は 20 ms 以下に分割して積分する。
   */
  function stepJacobian(target: Matrix, dt: number, now: number): void {
    let left = dt;
    while (left > 1e-6) {
      const h = Math.min(0.02, left);
      left -= h;
      const result = window.dhLab.resolvedRateStep(state.config, simQ, target, {
        dt: h, gain: ik.gain, maxLinearMmS: ik.maxLinearMmS, maxAngularDegS: ik.maxAngularDegS, maxJointDegS: speedDegS,
        orientation: ik.orientation, orientationScaleMm: orientationScale(), dampingMm: ik.dampingMm, singularThresholdMm: singularThreshold()
      });
      ik.result = result;
      ik.converged = result.positionErrorMm < IK_POS_TOL_MM && (!ik.orientation || result.orientationErrorDeg < IK_ORI_TOL_DEG);
      if (ik.converged) break;
      simQ = result.qDeg;
    }
    // 停滞判定: 未到達のまま手先誤差（位置 + L·姿勢）が 1 s 以上改善しない（到達不能・特異点・可動範囲端）
    if (ik.converged || !ik.result) { ik.stalled = false; ik.bestError = Infinity; ik.improvedAt = now; return; }
    const error = ik.result.positionErrorMm + (ik.orientation ? ik.result.orientationErrorDeg * window.dhLab.DEG * orientationScale() : 0);
    if (error < ik.bestError - Math.max(0.05, ik.bestError * 0.005)) { ik.bestError = error; ik.improvedAt = now; ik.stalled = false; }
    else if (!ik.improvedAt) ik.improvedAt = now;
    else if (now - ik.improvedAt > 1000) ik.stalled = true;
  }
  function step(dt: number, now: number): void {
    const target = currentTarget();
    if (simQ.length !== target.length) simQ = [...target];
    const instant = follow === "instant" && playIndex < 0;
    const jacobian = follow === "jacobian";
    let remaining = 0;
    let ikTarget: Matrix | null = null;
    if (jacobian) {
      ikTarget = ikTargetMatrix();
      stepJacobian(ikTarget, dt, now);
    } else if (instant) simQ = [...target];
    else {
      const diff = target.map((t, i) => t - simQ[i]);
      const maxDiff = Math.max(0, ...diff.map(Math.abs));
      const speed = hardwareStreaming() ? Math.min(speedDegS, HW_STREAM_MAX_DEG_S) : speedDegS;
      // 実機が追従できる範囲に抑える: sim が実機の関節角度より HW_STREAM_MAX_LEAD_DEG 以上先行したら、実機が追いつくまで進めない
      const lagging = hardwareStreaming() && actual
        ? actual.axes.map((a, i) => ({ i, sim: simQ[i], hw: a.qDeg })).filter(x => x.hw !== null && x.sim !== undefined && Math.abs(x.sim - x.hw!) > HW_STREAM_MAX_LEAD_DEG)
        : [];
      const stepDeg = lagging.length ? 0 : speed * dt;
      if (lagging.length) {
        holdReason = `実機が追従していません: ${lagging.map(x => `${label(x.i)} sim ${fmt(x.sim, 1)}° / 実機 ${fmt(x.hw!, 1)}°（差 ${fmt(Math.abs(x.sim - x.hw!), 1)}° > ${HW_STREAM_MAX_LEAD_DEG}°）`).join(" · ")}`;
        if (!holdSince) holdSince = now;
        else if (playIndex >= 0 && now - holdSince > HW_HOLD_TIMEOUT_MS) stopPlayback(`${waypoints[playIndex]?.name ?? ""} へ移動中に ${fmt(HW_HOLD_TIMEOUT_MS / 1000, 0)} s 以上${holdReason}`);
      } else { holdSince = 0; holdReason = ""; }
      if (maxDiff <= stepDeg) simQ = [...target];
      else simQ = simQ.map((q, i) => q + diff[i] * stepDeg / maxDiff);
      remaining = Math.max(0, maxDiff - stepDeg) / speed;
    }
    const reached = jacobian ? ik.converged || ik.stalled : remaining === 0;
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
    pushStream(now);
    const radius = linkRadius();
    const simPose = window.dhLab.pose(state.config, false, simQ);
    const hits = floorHits(simPose);
    const warn = state.config.axes.map((axis, i) => hits[i] ?? (Math.abs(simQ[i] - axis.joint.minDeg) < 1e-6 || Math.abs(simQ[i] - axis.joint.maxDeg) < 1e-6 ? "limit" as const : null));
    simModel.update(simPose, radius, { frames: show.frames, labels: show.labels, warn });
    const lab = labQ();
    const differs = simQ.some((q, i) => Math.abs(q - (playIndex >= 0 ? target[i] : lab[i])) > 0.01) || playIndex >= 0;
    // ヤコビ制御の手動目標は q を持たないので、姿勢ゴーストは出さず目標マーカーで示す
    targetModel.visible = show.target && differs && !(jacobian && ik.source === "manual" && playIndex < 0);
    if (targetModel.group.visible) targetModel.update(playIndex >= 0 ? window.dhLab.pose(state.config, false, target) : state.commanded, radius, { frames: false, labels: false });
    actualModel.visible = show.actual && actualSource !== "off" && !!actual && actual.axes.some(a => a.qDeg !== null);
    if (actualModel.group.visible && actual) actualModel.update(actual.pose, radius, { frames: false, labels: false });
    fixedModel.visible = show.fixed;
    if (show.fixed) fixedModel.update(state.fixed, radius, { frames: false, labels: false });
    targetMarker.visible = jacobian && show.target && !!ikTarget;
    if (ikTarget && targetMarker.visible) {
      targetMarker.matrix.set(...(ikTarget as [number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number]));
      targetMarker.matrix.multiply(new T.Matrix4().makeScale(radius, radius, radius));
      targetMarker.matrixWorldNeedsUpdate = true;
    }
    trail.visible = show.trail;
    if (show.trail) pushTrail(simPose.end);
    // 状態表示（10 Hz）
    if (now - lastInfo < 100) return;
    lastInfo = now;
    const motion = element("sim-motion-state");
    const r = ik.result;
    const progress = jacobian
      ? (ik.stalled ? "停滞（到達不能・特異点・可動範囲）" : r ? `ヤコビ追従中 · ${fmt(r.positionErrorMm, 1)} mm${ik.orientation ? ` / ${fmt(r.orientationErrorDeg, 1)}°` : ""}` : "ヤコビ追従中")
      : `移動中 · 残り ${fmt(remaining, 1)} s`;
    motion.textContent = playIndex >= 0 ? `再生中 ${playIndex + 1}/${waypoints.length}${reached ? " · 待機" : ` · ${jacobian ? progress : holdSince ? `実機待ち · ${holdReason}` : `残り ${fmt(remaining, 1)} s`}`}` : (jacobian ? ik.converged : reached) ? "目標到達" : progress;
    motion.title = holdReason;
    motion.className = holdSince ? "state sim-bad" : (jacobian ? ik.converged : reached) && playIndex < 0 ? "state sim-ok" : jacobian && ik.stalled ? "state sim-bad" : "state sim-warn";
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
    if (jacobian && r && ikTarget) {
      const near = r.sigmaMin < singularThreshold();
      const t = [ikTarget[3], ikTarget[7], ikTarget[11]];
      lines.push(
        `手先目標            XYZ: ${t.map(v => fmt(v, 1)).join(", ")} mm`,
        `                     RPY: ${window.dhLab.rpyFromMatrix(ikTarget).map(v => fmt(v, 1)).join(", ")} deg`,
        `ヤコビ制御 誤差: 位置 ${fmt(r.positionErrorMm, 2)} mm · 姿勢 ${fmt(r.orientationErrorDeg, 2)} deg${ik.orientation ? "" : "（姿勢は制御対象外）"}`,
        `σ_min: ${fmt(r.sigmaMin, 1)} mm/rad · λ: ${fmt(r.dampingMm, 1)} mm${near ? " · 特異点近傍" : ""}`,
        `q̇ : ${r.qDotDegS.map(v => fmt(v, 1)).join(", ")} deg/s`
      );
      const lim = r.limited.map((l, i) => l ? label(i) : "").filter(Boolean);
      if (lim.length) lines.push(`可動範囲端で停止: ${lim.join(", ")}`);
      const ikState = element("sim-ik-state");
      ikState.textContent = ik.converged ? "到達" : ik.stalled ? "停滞" : near ? "特異点近傍" : "追従中";
      ikState.className = ik.converged ? "state sim-ok" : ik.stalled ? "state sim-bad" : "state sim-warn";
    } else if (!jacobian) {
      const ikState = element("sim-ik-state");
      ikState.textContent = "無効"; ikState.className = "state";
    }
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
  function renderStream(): void {
    const badge = element("sim-stream-state");
    const usable = streamUsable();
    element<HTMLInputElement>("sim-stream").checked = stream.on;
    element<HTMLInputElement>("sim-stream").disabled = !usable && !stream.on;
    if (!stream.on) { badge.textContent = "反映: 停止"; badge.className = "state"; return; }
    const out = state.mode === "Armed" ? (state.output === "hardware" ? "実機へ出力中" : "Mock へ出力中") : "Lab のみ（Preview）";
    badge.textContent = `反映: ${out}`;
    badge.className = state.mode === "Armed" && state.output === "hardware" ? "state sim-live" : "state sim-warn";
  }
  function setStream(on: boolean): void {
    stream.on = on; stream.busy = false; stream.lastAt = 0; stream.hot = false;
    if (on) {
      // 開始時は sim を Lab の目標 q（= 実機に合わせた姿勢）に合わせ、目標も現在の手先にする（いきなり動かない）
      simQ = labQ();
      stream.last = [...simQ];
      setIkTargetFromEe();
    }
    renderStream();
  }
  /** sim の q が変わっていれば STREAM_PERIOD_MS ごとに Lab へ送る（応答待ちの間は送らない） */
  function pushStream(now: number): void {
    if (!stream.on || stream.busy || now - stream.lastAt < STREAM_PERIOD_MS) return;
    if (!streamUsable()) { setStream(false); message("速度制限つき補間・ヤコビ行列（手動目標）以外に切り替えたため連続反映を停止しました"); return; }
    // 速度制限つき補間: Lab の目標を上書きしないよう、ウェイポイント再生中（と再生後の最終値の送り切り）だけ送る
    if (follow === "trajectory") {
      if (playIndex >= 0) stream.hot = true;
      else if (!stream.hot) return;
    }
    if (stream.last.length === simQ.length && simQ.every((q, i) => Math.abs(q - stream.last[i]) < 1e-3)) { if (playIndex < 0) stream.hot = false; return; }
    const q = simQ.map(v => Math.round(v * 1000) / 1000);
    stream.busy = true; stream.lastAt = now; stream.last = q;
    void api.dhLabStream(q).then(next => apply(next))
      .catch(error => {
        setStream(false);
        const why = `Lab への送信に失敗しました: ${error instanceof Error ? error.message : String(error)}`;
        if (playIndex >= 0) stopPlayback(why); else message(`連続反映を停止しました。${why}`, true);
      })
      .finally(() => { stream.busy = false; });
  }
  function bindIk(): void {
    element<HTMLInputElement>("sim-stream").onchange = event => {
      const input = event.target as HTMLInputElement;
      if (!input.checked) { setStream(false); return; }
      if (!streamUsable()) { input.checked = false; message("連続反映は追従「速度制限つき補間」（ウェイポイント再生中）、または「ヤコビ行列」・目標「手動」のときだけ使えます", true); return; }
      if (state.mode === "Armed" && state.output === "hardware"
        && !api.confirm("実機出力が Armed です。シミュレーションの動きが実機のモーターへ送られ、ロボットが動きます。開始しますか？")) { input.checked = false; return; }
      setStream(true);
      message("");
    };
    element("sim-estop").onclick = () => {
      setStream(false);
      playIndex = -1; playDwellUntil = 0; renderWaypoints();
      void api.dhLabEstop().then(next => { apply(next); message("Emergency Stop を送りました（停止解除はメイン画面の DH Robot Lab で）", true); })
        .catch(error => message(error instanceof Error ? error.message : String(error), true));
    };
    element<HTMLSelectElement>("sim-ik-source").onchange = event => {
      ik.source = (event.target as HTMLSelectElement).value as typeof ik.source;
      if (ik.source === "manual" && !ik.target) setIkTargetFromEe();
      resetIkProgress();
      renderIkInputs();
      renderStream();
    };
    document.querySelectorAll<HTMLInputElement>("[data-ik-field]").forEach(input => {
      input.onchange = () => {
        const value = Number(input.value);
        if (input.value.trim() === "" || !Number.isFinite(value)) { message("手先目標は有限数を入力してください", true); renderIkInputs(); return; }
        if (!ik.target) setIkTargetFromEe();
        const i = Number(input.dataset.ikField);
        const xyz = [...ik.target!.xyz], rpy = [...ik.target!.rpy];
        if (i < 3) xyz[i] = value; else rpy[i - 3] = value;
        setIkTarget(xyz, rpy);
      };
    });
    document.querySelectorAll<HTMLButtonElement>("[data-ik-jog]").forEach(button => {
      button.onclick = event => {
        if (!ik.target) setIkTargetFromEe();
        const [axis, sign] = button.dataset.ikJog!.split(":").map(Number);
        const step = Number(element<HTMLInputElement>("sim-ik-jog-step").value) || 10;
        const xyz = [...ik.target!.xyz], rpy = [...ik.target!.rpy];
        const amount = sign * step * ((event as MouseEvent).shiftKey ? 5 : 1);
        if (axis < 3) xyz[axis] += amount; else rpy[axis - 3] += amount;
        setIkTarget(xyz, rpy);
      };
    });
    element("sim-ik-from-ee").onclick = setIkTargetFromEe;
    const numberInput = (id: string, apply: (v: number) => void, min: number, max: number, what: string): void => {
      element<HTMLInputElement>(id).onchange = event => {
        const value = Number((event.target as HTMLInputElement).value);
        if (Number.isFinite(value) && value >= min && value <= max) { apply(value); resetIkProgress(); }
        else message(`${what}は ${min}〜${max} で入力してください`, true);
      };
    };
    numberInput("sim-ik-gain", v => { ik.gain = v; }, 0.1, 50, "ゲイン");
    numberInput("sim-ik-linear", v => { ik.maxLinearMmS = v; }, 1, 5000, "最大並進速度");
    numberInput("sim-ik-angular", v => { ik.maxAngularDegS = v; }, 1, 720, "最大角速度");
    numberInput("sim-ik-damping", v => { ik.dampingMm = v; }, 0, 1000, "減衰 λmax");
    element<HTMLInputElement>("sim-ik-orient").onchange = event => {
      ik.orientation = (event.target as HTMLInputElement).checked;
      resetIkProgress();
    };
    element("sim-ik-apply-lab").onclick = () => {
      const next: Config = structuredClone(state.config);
      next.axes.forEach((axis, i) => { if (typeof simQ[i] === "number") axis.qDeg = Math.max(axis.joint.minDeg, Math.min(axis.joint.maxDeg, Math.round(simQ[i] * 1000) / 1000)); });
      void api.dhLabReplace(next).then(result => { apply(result); message("シミュレーションの q を Lab の目標 q に適用しました（Preview）"); })
        .catch(error => message(error instanceof Error ? error.message : String(error), true));
    };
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
    element<HTMLSelectElement>("sim-follow").onchange = event => {
      follow = (event.target as HTMLSelectElement).value as typeof follow;
      if (follow === "jacobian" && !ik.target) setIkTargetFromEe();
      resetIkProgress(); ik.result = null;
      renderIkInputs();
      renderStream();
    };
    bindIk();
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
      // Lab が Armed なら、再生を実機（Mock）へ連続反映する。最初の点が遠い場合は低速で移動する
      if (state.mode === "Armed" && !stream.on) {
        if (!streamUsable()) { message("Lab が Armed です。再生を出力するには、追従を「速度制限つき補間」にしてください", true); return; }
        const hardware = state.output === "hardware";
        const first = waypoints[0].q;
        const far = Math.max(0, ...state.config.axes.map((_a, i) => Math.abs((first[i] ?? simQ[i]) - labQ()[i])));
        if (hardware && !api.confirm(`実機出力が Armed です。再生するとウェイポイントの動きが実機のモーターへ送られ、ロボットが動きます。\n最初の点 P1 まで最大 ${fmt(far, 1)}° を最大 ${fmt(Math.min(speedDegS, HW_STREAM_MAX_DEG_S), 0)} deg/s で移動します。開始しますか？`)) return;
        setStream(true);
      }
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
