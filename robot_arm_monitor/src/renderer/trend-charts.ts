type TrendSnapshot = import("../shared/types").MonitorSnapshot;
type TrendAxis = import("../shared/types").AxisView;

type TrendMetric = "speed" | "deviationDeg" | "shaftDeg" | "vmV" | "boardTempC";
type ColumnKey = TrendMetric | "position" | "encCount" | "posDeg" | "exceeded" | "mcuTempC";
type PlotData = Array<Array<number | null>>;

interface PlotInstance {
  data: PlotData;
  setData(data: PlotData): void;
  setSize(size: { width: number; height: number }): void;
  destroy(): void;
}

interface PlotConstructor {
  new(options: Record<string, unknown>, data: PlotData, container: HTMLElement): PlotInstance;
}

interface TrendContainers {
  speed: HTMLElement;
  position: HTMLElement;
  angle: HTMLElement;
  power: HTMLElement;
  comparison: HTMLElement;
}

type Columns = Record<ColumnKey, Array<number | null>>;

const COLUMN_KEYS: ColumnKey[] = [
  "speed", "position", "encCount", "posDeg", "shaftDeg", "deviationDeg", "exceeded", "vmV", "boardTempC", "mcuTempC"
];

/** F-RAM-GRAPH：軸詳細の4チャート（速度・位置・出力軸角度・電源温度）と軸横断比較 */
namespace TrendCharts {
  export class Buffer {
    readonly times: number[] = [];
    readonly columns = new Map<number, Columns>();
    readonly labels = new Map<number, string>();
    private lastTimestamp = 0;
    threshold = 1;

    constructor(readonly maxDurationSeconds = 300) {}

    push(snapshot: TrendSnapshot): boolean {
      const timestamp = Number(snapshot.timestamp) / 1000;
      if (!Number.isFinite(timestamp) || timestamp <= this.lastTimestamp) return false;
      this.lastTimestamp = timestamp;
      this.times.push(timestamp);
      for (const columns of this.columns.values()) {
        for (const key of COLUMN_KEYS) columns[key].push(null);
      }
      for (const axis of snapshot.axes) {
        if (axis.link !== "connected" || axis.stale || !axis.telemetry) continue;
        const columns = this.ensure(axis.axisId);
        this.labels.set(axis.axisId, axis.label);
        setLast(columns, axis, this.threshold);
      }
      this.trim(timestamp - this.maxDurationSeconds - 2);
      return true;
    }

    axisWindow(seconds: number, axisId: number, keys: ColumnKey[]): PlotData {
      const start = this.windowStart(seconds);
      const columns = this.columns.get(axisId);
      return [this.times.slice(start), ...keys.map(key => columns ? columns[key].slice(start) : [])];
    }

    comparisonWindow(seconds: number, metric: TrendMetric, axisIds: number[]): PlotData {
      const start = this.windowStart(seconds);
      return [this.times.slice(start), ...axisIds.map(id => this.columns.get(id)?.[metric].slice(start) ?? [])];
    }

    axisIds(): number[] {
      return [...this.columns.keys()].sort((a, b) => a - b);
    }

    clear(): void {
      this.times.length = 0;
      this.columns.clear();
      this.labels.clear();
      this.lastTimestamp = 0;
    }

    private ensure(axisId: number): Columns {
      let columns = this.columns.get(axisId);
      if (!columns) {
        const length = this.times.length;
        columns = Object.fromEntries(COLUMN_KEYS.map(key => [key, Array.from({ length }, () => null)])) as Columns;
        this.columns.set(axisId, columns);
      }
      return columns;
    }

    private windowStart(seconds: number): number {
      if (!this.times.length) return 0;
      const cutoff = this.times[this.times.length - 1] - seconds;
      let start = 0;
      while (start < this.times.length && this.times[start] < cutoff) start++;
      return start;
    }

    private trim(cutoff: number): void {
      let count = 0;
      while (count < this.times.length && this.times[count] < cutoff) count++;
      if (!count) return;
      this.times.splice(0, count);
      for (const columns of this.columns.values()) {
        for (const key of COLUMN_KEYS) columns[key].splice(0, count);
      }
    }
  }

  export class Dashboard {
    readonly buffer = new Buffer();
    private readonly detailCharts: PlotInstance[];
    private comparisonChart?: PlotInstance;
    private comparisonSignature = "";
    private windowSeconds = 60;
    private axisId = 1;
    private metric: TrendMetric = "speed";
    private paused = false;
    private detailActive = false;
    private comparisonActive = false;
    private frameRequested = false;

    constructor(private readonly Plot: PlotConstructor, private readonly containers: TrendContainers) {
      this.detailCharts = this.createDetailCharts();
      this.recreateComparison();
      const observer = new ResizeObserver(() => this.resize());
      Object.values(containers).forEach(container => observer.observe(container));
    }

    add(snapshot: TrendSnapshot): void {
      if (!this.buffer.push(snapshot)) return;
      if (this.paused) return;
      if (this.detailActive || this.comparisonActive) this.scheduleRender();
    }

    setThreshold(value: number): void { this.buffer.threshold = value; }
    setAxis(axisId: number): void { this.axisId = axisId; if (!this.paused && this.detailActive) this.renderDetail(); }
    setMetric(metric: TrendMetric): void { this.metric = metric; this.recreateComparison(true); this.render(); }
    setWindow(seconds: number): void { this.windowSeconds = [10, 30, 60, 300].includes(seconds) ? seconds : 60; this.render(); }
    setPaused(paused: boolean): void { this.paused = paused; if (!paused) this.render(); }

    setActiveViews(detail: boolean, comparison: boolean): void {
      this.detailActive = detail;
      this.comparisonActive = comparison;
      requestAnimationFrame(() => { this.resize(); this.render(); });
    }

    clear(): void { this.buffer.clear(); this.recreateComparison(true); this.render(); }

    render(): void {
      if (this.detailActive) this.renderDetail();
      if (this.comparisonActive) this.renderComparison();
    }

    private renderDetail(): void {
      const w = this.windowSeconds, id = this.axisId;
      this.detailCharts[0].setData(this.buffer.axisWindow(w, id, ["speed"]));
      this.detailCharts[1].setData(this.buffer.axisWindow(w, id, ["position", "encCount"]));
      this.detailCharts[2].setData(this.buffer.axisWindow(w, id, ["posDeg", "shaftDeg", "deviationDeg", "exceeded"]));
      this.detailCharts[3].setData(this.buffer.axisWindow(w, id, ["vmV", "boardTempC", "mcuTempC"]));
    }

    private renderComparison(): void {
      if (this.buffer.axisIds().join(",") !== this.comparisonSignature) this.recreateComparison();
      this.comparisonChart?.setData(this.buffer.comparisonWindow(this.windowSeconds, this.metric, this.buffer.axisIds()));
    }

    private scheduleRender(): void {
      if (this.frameRequested) return;
      this.frameRequested = true;
      requestAnimationFrame(() => { this.frameRequested = false; this.render(); });
    }

    private createDetailCharts(): PlotInstance[] {
      const c = this.containers;
      return [
        new this.Plot(options(c.speed, [line("速度 [step/s]", palette[0])]), [[], []], c.speed),
        new this.Plot(options(c.position, [line("位置 [step]", palette[0]), line("エンコーダ [count]", palette[1], [7, 4])]), [[], [], []], c.position),
        new this.Plot(options(c.angle, [
          line("ステップ換算 [°]", palette[0]),
          line("センサ [°]", palette[1]),
          { ...line("差 [°]", palette[2]), scale: "dev" },
          { ...line("閾値超過", "#ff6262"), scale: "dev", width: 0, points: { show: true, size: 7, fill: "#ff6262" } }
        ], {
          scales: { x: { time: true }, y: { auto: true }, dev: { auto: true } },
          axes: [axisStyle(), { ...axisStyle(), label: "°" }, { ...axisStyle(), scale: "dev", side: 1, label: "差 °", grid: { show: false } }]
        }), [[], [], [], [], []], c.angle),
        new this.Plot(options(c.power, [
          { ...line("電源 [V]", palette[0]), scale: "v" },
          { ...line("基板温度 [°C]", palette[1]), scale: "t" },
          { ...line("MCU温度 [°C]", palette[3], [6, 4]), scale: "t" }
        ], {
          scales: { x: { time: true }, v: { auto: true }, t: { auto: true } },
          axes: [axisStyle(), { ...axisStyle(), scale: "v", label: "V" }, { ...axisStyle(), scale: "t", side: 1, label: "°C", grid: { show: false } }]
        }), [[], [], [], []], c.power)
      ];
    }

    private recreateComparison(force = false): void {
      const ids = this.buffer.axisIds();
      const signature = ids.join(",");
      if (!force && this.comparisonChart && signature === this.comparisonSignature) return;
      this.comparisonSignature = signature;
      this.comparisonChart?.destroy();
      this.containers.comparison.innerHTML = "";
      const unit = METRICS.find(m => m.value === this.metric)?.unit ?? "";
      this.comparisonChart = new this.Plot(
        { ...options(this.containers.comparison, ids.map((id, i) => line(this.buffer.labels.get(id) ?? `J${id}`, palette[i % palette.length]))), height: 320,
          axes: [axisStyle(), { ...axisStyle(), label: unit }] },
        Array.from({ length: ids.length + 1 }, () => []),
        this.containers.comparison
      );
    }

    private resize(): void {
      const c = this.containers;
      [c.speed, c.position, c.angle, c.power].forEach((container, i) =>
        this.detailCharts[i].setSize({ width: chartWidth(container), height: 200 }));
      this.comparisonChart?.setSize({ width: chartWidth(c.comparison), height: 320 });
    }
  }

  export const METRICS: ReadonlyArray<{ value: TrendMetric; label: string; unit: string }> = [
    { value: "speed", label: "速度", unit: "step/s" },
    { value: "deviationDeg", label: "角度差（ステップ換算−センサ）", unit: "°" },
    { value: "shaftDeg", label: "出力軸角度（センサ）", unit: "°" },
    { value: "vmV", label: "電源電圧", unit: "V" },
    { value: "boardTempC", label: "基板温度", unit: "°C" }
  ];
}

function setLast(columns: Columns, axis: TrendAxis, threshold: number): void {
  const t = axis.telemetry!;
  const set = (key: ColumnKey, value: number | null | undefined): void => {
    columns[key][columns[key].length - 1] = typeof value === "number" && Number.isFinite(value) ? value : null;
  };
  set("speed", t.speed);
  set("position", t.position);
  set("encCount", t.encCount);
  set("posDeg", t.posDeg);
  set("shaftDeg", t.sensor.shaftDeg);
  set("deviationDeg", t.deviationDeg);
  const still = (t.status & 1) === 0;
  set("exceeded", still && t.deviationDeg !== null && Math.abs(t.deviationDeg) > threshold ? t.deviationDeg : null);
  set("vmV", t.vmMv === null ? null : t.vmMv / 1000);
  set("boardTempC", t.boardTempC);
  set("mcuTempC", t.mcuTempC);
}

function line(label: string, stroke: string, dash: number[] = []): Record<string, unknown> {
  return { label, stroke, width: 1.5, dash, points: { show: false }, spanGaps: false };
}

function options(container: HTMLElement, series: Record<string, unknown>[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    width: chartWidth(container), height: 200,
    cursor: { drag: { x: true, y: false }, focus: { prox: 24 } },
    legend: { show: true },
    scales: { x: { time: true } },
    axes: [axisStyle(), axisStyle()],
    series: [{ label: "時刻" }, ...series],
    ...extra
  };
}

function axisStyle(): Record<string, unknown> {
  return { stroke: "#8ea0b2", grid: { stroke: "#273646", width: 1 }, ticks: { stroke: "#273646" }, size: 58 };
}

function chartWidth(container: HTMLElement): number {
  return Math.max(280, Math.floor(container.clientWidth || 600));
}

const palette = ["#52d1db", "#f0c674", "#d09cf1", "#ff879b", "#7ddc84", "#62a8ff", "#f39c5a", "#b8e36b"];

if (typeof module !== "undefined") module.exports = TrendCharts;
