// Time/Price scales, exact O(1) projections, readable tick generators, and OpenMarket kinetic camera
// (cursor-anchored zoom, 2-finger pinch zoom, exponential inertia tau = 220 ms).

import { lowerBoundF64, type MasterTimeline } from './columnar-data';
import {
  type AutoscaleInfo,
  type DeepPartial,
  type IPriceScaleApi,
  type ITimeScaleApi,
  type Logical,
  type LogicalRange,
  type LogicalRangeChangeEventHandler,
  PriceScaleMode,
  type PriceScaleOptions,
  type SizeChangeEventHandler,
  TickMarkType,
  type Time,
  type TimeScaleOptions,
} from './types';

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

const LOG_FLOOR = 1e-9;
function toLog10(p: number): number {
  return p > LOG_FLOOR ? Math.log10(p) : Math.log10(LOG_FLOOR) - (LOG_FLOOR - p);
}
function fromLog10(u: number): number {
  const minU = Math.log10(LOG_FLOOR);
  return u >= minU ? 10 ** u : LOG_FLOOR - (minU - u);
}

// ── Price Scale (normal, logarithmic, percentage, multi-scale per pane) ──

export interface SeriesAutoscaleSource {
  visible: boolean;
  computeBaseAutoscale(): AutoscaleInfo | null;
  autoscaleInfoProvider?: (base: () => AutoscaleInfo | null) => AutoscaleInfo | null;
  firstVisibleValue(): number | null;
  minMove(): number;
  formatValue(v: number): string;
}

export interface PriceTick {
  price: number;
  y: number;
  label: string;
}

export class HyperPriceScale implements IPriceScaleApi {
  private opts: PriceScaleOptions;
  private paneHeight = 0;
  private axisWidth = 68;
  private uMin = 0;
  private uMax = 1;
  private basePrice = 1;
  private hasValidRange = false;
  /** Locked manual range when `autoScale === false` (in transformed internal space). */
  private manualMin = 0;
  private manualMax = 1;
  private hasManual = false;

  constructor(
    readonly id: string,
    initial: DeepPartial<PriceScaleOptions> | undefined,
    private readonly onChanged: () => void,
  ) {
    this.opts = {
      autoScale: initial?.autoScale ?? true,
      mode: initial?.mode ?? PriceScaleMode.Normal,
      invertScale: initial?.invertScale ?? false,
      alignLabels: initial?.alignLabels ?? true,
      scaleMargins: {
        top: initial?.scaleMargins?.top ?? 0.1,
        bottom: initial?.scaleMargins?.bottom ?? 0.06,
      },
      borderVisible: initial?.borderVisible ?? false,
      borderColor: initial?.borderColor ?? '#262b2e',
      textColor: initial?.textColor,
      visible: initial?.visible ?? id === 'right',
      minimumWidth: initial?.minimumWidth ?? 64,
    };
  }

  applyOptions(patch: DeepPartial<PriceScaleOptions>): void {
    const prevMode = this.opts.mode;
    const prevAuto = this.opts.autoScale;
    if (patch.autoScale !== undefined) this.opts.autoScale = patch.autoScale;
    if (patch.mode !== undefined) this.opts.mode = patch.mode;
    if (patch.invertScale !== undefined) this.opts.invertScale = patch.invertScale;
    if (patch.alignLabels !== undefined) this.opts.alignLabels = patch.alignLabels;
    if (patch.scaleMargins) {
      if (patch.scaleMargins.top !== undefined) this.opts.scaleMargins.top = clamp(patch.scaleMargins.top, 0, 0.48);
      if (patch.scaleMargins.bottom !== undefined) this.opts.scaleMargins.bottom = clamp(patch.scaleMargins.bottom, 0, 0.48);
    }
    if (patch.borderVisible !== undefined) this.opts.borderVisible = patch.borderVisible;
    if (patch.borderColor !== undefined) this.opts.borderColor = patch.borderColor;
    if (patch.textColor !== undefined) this.opts.textColor = patch.textColor;
    if (patch.visible !== undefined) this.opts.visible = patch.visible;
    if (patch.minimumWidth !== undefined) this.opts.minimumWidth = patch.minimumWidth;
    if (this.opts.mode !== prevMode && !this.opts.autoScale && this.hasValidRange) {
      // Cleanly convert the manual range to the new scale mode.
      const pLo = this.fromInternalWithMode(this.manualMin, prevMode);
      const pHi = this.fromInternalWithMode(this.manualMax, prevMode);
      this.manualMin = Math.min(this.toInternal(pLo), this.toInternal(pHi));
      this.manualMax = Math.max(this.toInternal(pLo), this.toInternal(pHi));
    }
    if (this.opts.autoScale && !prevAuto) this.hasManual = false;
    this.onChanged();
  }

  options(): Readonly<PriceScaleOptions> {
    return this.opts;
  }

  width(): number {
    return this.opts.visible ? this.axisWidth : 0;
  }

  setMeasuredWidth(w: number): void {
    this.axisWidth = this.opts.visible ? Math.max(this.opts.minimumWidth, Math.ceil(w)) : 0;
  }

  setPaneHeight(h: number): void {
    this.paneHeight = Math.max(0, h);
  }

  hasRange(): boolean {
    return this.hasValidRange && this.paneHeight > 0;
  }

  /** Fingerprint of the price -> pixel projection: as long as it is unchanged, dependent caches remain valid. */
  projectionKey(): string {
    if (!this.hasValidRange) return '-';
    return `${this.uMin}:${this.uMax}:${this.paneHeight}:${this.opts.mode}:${this.opts.invertScale ? 1 : 0}:${this.basePrice}:${this.opts.scaleMargins.top}:${this.opts.scaleMargins.bottom}`;
  }

  /** Recomputes `[uMin, uMax]` bounds over the visible window (when `autoScale` is active). */
  recompute(sources: readonly SeriesAutoscaleSource[]): void {
    if (!sources.length) {
      this.hasValidRange = false;
      return;
    }
    // Reference price for Percentage mode: first visible value of the first active series.
    for (const s of sources) {
      if (!s.visible) continue;
      const first = s.firstVisibleValue();
      if (first !== null && Number.isFinite(first) && first !== 0) {
        this.basePrice = first;
        break;
      }
    }

    if (!this.opts.autoScale && this.hasManual) {
      this.uMin = this.manualMin;
      this.uMax = this.manualMax;
      this.hasValidRange = true;
      return;
    }

    let minP = Infinity;
    let maxP = -Infinity;
    for (const s of sources) {
      if (!s.visible) continue;
      const baseFn = () => s.computeBaseAutoscale();
      const info = s.autoscaleInfoProvider ? s.autoscaleInfoProvider(baseFn) : baseFn();
      const pr = info?.priceRange;
      if (!pr || !Number.isFinite(pr.minValue) || !Number.isFinite(pr.maxValue)) continue;
      if (pr.minValue < minP) minP = pr.minValue;
      if (pr.maxValue > maxP) maxP = pr.maxValue;
    }
    if (minP > maxP || !Number.isFinite(minP) || !Number.isFinite(maxP)) {
      this.hasValidRange = false;
      return;
    }
    let u0 = this.toInternal(minP);
    let u1 = this.toInternal(maxP);
    if (u0 > u1) {
      const tmp = u0;
      u0 = u1;
      u1 = tmp;
    }
    if (u1 - u0 < 1e-9) {
      const pad = Math.max(1e-6, Math.abs(u0) * 0.01 || 0.5);
      u0 -= pad;
      u1 += pad;
    }
    this.uMin = u0;
    this.uMax = u1;
    this.manualMin = u0;
    this.manualMax = u1;
    this.hasValidRange = true;
  }

  /** Vertical drag on the price axis: compresses or expands the scale around its center and switches to manual mode. */
  zoomByAxisDrag(deltaY: number): void {
    if (!this.hasValidRange || this.paneHeight <= 10) return;
    const factor = Math.exp(deltaY * 0.0045);
    const mid = (this.uMin + this.uMax) * 0.5;
    const half = clamp((this.uMax - this.uMin) * 0.5 * factor, 1e-8, 1e15);
    this.manualMin = mid - half;
    this.manualMax = mid + half;
    this.uMin = this.manualMin;
    this.uMax = this.manualMax;
    this.hasManual = true;
    this.opts.autoScale = false;
    this.onChanged();
  }

  /** Free vertical pan when the scale is unlocked (`autoScale === false`). */
  panByPixels(deltaY: number): void {
    if (!this.hasValidRange || this.opts.autoScale) return;
    const innerH = this.innerHeight();
    if (innerH <= 1) return;
    const du = ((this.opts.invertScale ? -deltaY : deltaY) / innerH) * (this.uMax - this.uMin);
    this.manualMin = this.uMin + du;
    this.manualMax = this.uMax + du;
    this.uMin = this.manualMin;
    this.uMax = this.manualMax;
    this.hasManual = true;
    this.onChanged();
  }

  priceToCoordinate(price: number): number | null {
    if (!this.hasValidRange || this.paneHeight <= 0 || !Number.isFinite(price)) return null;
    const u = this.toInternal(price);
    const span = this.uMax - this.uMin;
    if (span <= 0) return null;
    const innerTop = this.paneHeight * this.opts.scaleMargins.top;
    const innerH = this.innerHeight();
    const t = (u - this.uMin) / span;
    return this.opts.invertScale ? innerTop + t * innerH : innerTop + (1 - t) * innerH;
  }

  coordinateToPrice(y: number): number | null {
    if (!this.hasValidRange || this.paneHeight <= 0 || !Number.isFinite(y)) return null;
    const innerTop = this.paneHeight * this.opts.scaleMargins.top;
    const innerH = this.innerHeight();
    if (innerH <= 0) return null;
    const t = this.opts.invertScale ? (y - innerTop) / innerH : 1 - (y - innerTop) / innerH;
    const u = this.uMin + t * (this.uMax - this.uMin);
    return this.fromInternal(u);
  }

  /** Generates readable ticks spaced at least ~36 px apart, formatted via the primary series or percentage mode. */
  buildTicks(primary: SeriesAutoscaleSource | undefined, customFormatter?: (p: number) => string): PriceTick[] {
    if (!this.hasValidRange || this.paneHeight < 24) return [];
    // Small panes (volume, CVD, oscillators): tighter tick spacing so more than one tick remains visible.
    const maxTicks = clamp(Math.floor(this.paneHeight / (this.paneHeight < 150 ? 26 : 38)), 2, 14);
    const pTop = this.coordinateToPrice(4);
    const pBot = this.coordinateToPrice(this.paneHeight - 4);
    if (pTop === null || pBot === null) return [];
    const lo = Math.min(pTop, pBot);
    const hi = Math.max(pTop, pBot);
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return [];

    const fmt = (v: number): string => {
      if (this.opts.mode === PriceScaleMode.Percentage) {
        const pct = this.toInternal(v);
        const sign = pct > 0 ? '+' : '';
        return `${sign}${pct.toFixed(Math.abs(pct) < 1 ? 2 : 1)}%`;
      }
      if (customFormatter) return customFormatter(v);
      return primary ? primary.formatValue(v) : v.toFixed(2);
    };

    const ticks: PriceTick[] = [];
    if (this.opts.mode === PriceScaleMode.Percentage) {
      const pctLo = this.toInternal(lo);
      const pctHi = this.toInternal(hi);
      const step = niceStep(pctHi - pctLo, maxTicks, 0.01);
      const first = Math.ceil(pctLo / step) * step;
      for (let pct = first; pct <= pctHi + step * 1e-6; pct += step) {
        const clean = Math.abs(pct) < 1e-10 ? 0 : pct;
        const price = this.fromInternal(clean);
        const y = this.priceToCoordinate(price);
        if (y !== null && y >= 8 && y <= this.paneHeight - 8) {
          ticks.push({ price, y, label: fmt(price) });
        }
      }
      return ticks;
    }

    // Logarithmic scale over a wide span: 1 - 2 - 5 ticks per decade, evenly spaced on screen. A linear step
    // crowded them at the top and left the bottom of the axis empty. On a narrow span, the linear step
    // below remains more readable.
    if (this.opts.mode === PriceScaleMode.Logarithmic && lo > 0 && hi / lo >= 3) {
      let lastY = Infinity;
      for (let exp = Math.floor(Math.log10(lo)); exp <= Math.ceil(Math.log10(hi)); exp++) {
        for (const m of [1, 2, 5]) {
          const v = Number((m * 10 ** exp).toPrecision(12));
          if (v < lo || v > hi) continue;
          const y = this.priceToCoordinate(v);
          if (y === null || y < 8 || y > this.paneHeight - 8 || Math.abs(lastY - y) < 22) continue;
          ticks.push({ price: v, y, label: fmt(v) });
          lastY = y;
        }
      }
      if (ticks.length >= 3) return ticks;
      ticks.length = 0;
    }

    const minMove = primary?.minMove() ?? 0.01;
    // Small pane: add one extra interval since edge ticks are clipped by the 8 px margin.
    const step = niceStep(hi - lo, this.paneHeight < 150 ? maxTicks + 1 : maxTicks, minMove);
    const first = Math.ceil(lo / step) * step;
    let guard = 0;
    for (let v = first; v <= hi + step * 1e-6 && guard < 32; v += step, guard++) {
      const clean = Math.abs(v) < step * 1e-9 ? 0 : Number(v.toPrecision(12));
      const y = this.priceToCoordinate(clean);
      if (y !== null && y >= 8 && y <= this.paneHeight - 8) {
        ticks.push({ price: clean, y, label: fmt(clean) });
      }
    }
    return ticks;
  }

  private innerHeight(): number {
    return Math.max(1, this.paneHeight * (1 - this.opts.scaleMargins.top - this.opts.scaleMargins.bottom));
  }

  private toInternal(p: number): number {
    if (this.opts.mode === PriceScaleMode.Logarithmic) return toLog10(p);
    if (this.opts.mode === PriceScaleMode.Percentage) {
      const denom = Math.abs(this.basePrice) || 1;
      return ((p - this.basePrice) / denom) * 100;
    }
    return p;
  }

  private fromInternal(u: number): number {
    return this.fromInternalWithMode(u, this.opts.mode);
  }

  private fromInternalWithMode(u: number, mode: PriceScaleMode): number {
    if (mode === PriceScaleMode.Logarithmic) return fromLog10(u);
    if (mode === PriceScaleMode.Percentage) {
      const denom = Math.abs(this.basePrice) || 1;
      return this.basePrice + (u / 100) * denom;
    }
    return u;
  }
}

function niceStep(span: number, targetCount: number, minMove: number): number {
  const raw = Math.max(minMove, span / Math.max(1, targetCount));
  const exp = Math.floor(Math.log10(raw));
  const pow = 10 ** exp;
  const frac = raw / pow;
  // 15% tolerance: an ideal step of 1.006 * 10^n no longer jumps to double (a small pane ended up with only one tick).
  const mult = frac <= 1.15 ? 1 : frac <= 2.3 ? 2 : frac <= 2.9 ? 2.5 : frac <= 5.75 ? 5 : 10;
  return Math.max(minMove, mult * pow);
}

// ── Time Scale & OpenMarket Inertial Camera ──

export interface TimeTick {
  index: number;
  time: number;
  x: number;
  markType: TickMarkType;
  major: boolean;
  label: string;
}

export class HyperTimeScale implements ITimeScaleApi {
  private opts: TimeScaleOptions;
  private plotWidth = 0;
  private plotHeight = 26;
  /** Scroll position in bars: `rightIndex - (timeline.length - 1)`. */
  private scrollPos: number;
  private pendingFit = false;
  private pendingRange: LogicalRange | null = null;
  private readonly rangeListeners = new Set<LogicalRangeChangeEventHandler>();
  private readonly sizeListeners = new Set<SizeChangeEventHandler>();
  private lastEmittedFrom = NaN;
  private lastEmittedTo = NaN;

  // Kinetic physics (OpenMarket Pro-style exponential inertia)
  private velocityPxPerMs = 0;
  private lastInertiaTs = 0;
  /** Active glide toward a target position (return to real-time), and damped zoom in progress (wheel). */
  private glide: { from: number; to: number; start: number } | null = null;
  private zoomGoal: { anchorX: number; spacing: number; last: number } | null = null;

  constructor(
    private readonly timeline: MasterTimeline,
    initial: DeepPartial<TimeScaleOptions> | undefined,
    private readonly locale: () => string,
    private readonly onChanged: (rangeChanged: boolean) => void,
  ) {
    this.opts = {
      rightOffset: initial?.rightOffset ?? 6,
      barSpacing: initial?.barSpacing ?? 8,
      minBarSpacing: initial?.minBarSpacing ?? 0.25,
      maxBarSpacing: initial?.maxBarSpacing ?? 120,
      fixLeftEdge: initial?.fixLeftEdge ?? false,
      fixRightEdge: initial?.fixRightEdge ?? false,
      lockVisibleTimeRangeOnResize: initial?.lockVisibleTimeRangeOnResize ?? false,
      rightBarStaysOnScroll: initial?.rightBarStaysOnScroll ?? false,
      borderVisible: initial?.borderVisible ?? false,
      borderColor: initial?.borderColor ?? '#262b2e',
      visible: initial?.visible ?? true,
      timeVisible: initial?.timeVisible ?? true,
      secondsVisible: initial?.secondsVisible ?? false,
      shiftVisibleRangeOnNewBar: initial?.shiftVisibleRangeOnNewBar ?? true,
      tickMarkFormatter: initial?.tickMarkFormatter,
    };
    this.scrollPos = this.opts.rightOffset;
  }

  setPlotSize(width: number, axisHeight: number, totalHeight: number): void {
    const prevW = this.plotWidth;
    this.plotWidth = Math.max(0, width);
    this.plotHeight = this.opts.visible ? axisHeight : 0;
    if (this.plotWidth > 0) {
      if (this.pendingRange) {
        const r = this.pendingRange;
        this.pendingRange = null;
        this.applyRangeInternal(r);
      } else if (this.pendingFit) {
        this.pendingFit = false;
        this.applyFitInternal();
      } else if (prevW > 0 && prevW !== this.plotWidth && this.opts.lockVisibleTimeRangeOnResize) {
        this.opts.barSpacing = clamp((this.opts.barSpacing * this.plotWidth) / prevW, this.opts.minBarSpacing, this.opts.maxBarSpacing);
      }
      this.clampEdges();
    }
    if (prevW !== this.plotWidth) {
      for (const fn of [...this.sizeListeners]) fn(this.plotWidth, totalHeight);
    }
  }

  onTimelineReplaced(prevLen: number): void {
    if (this.timeline.length === 0) {
      this.stopInertia();
      return;
    }
    if (this.pendingRange && this.plotWidth > 0) {
      const r = this.pendingRange;
      this.pendingRange = null;
      this.applyRangeInternal(r);
      return;
    }
    if (this.pendingFit && this.plotWidth > 0) {
      this.pendingFit = false;
      this.applyFitInternal();
      return;
    }
    if (prevLen === 0) {
      this.scrollPos = this.opts.rightOffset;
    }
    this.clampEdges();
  }

  onNewBarAppended(): void {
    // In live mode (scrollPos near the right edge), `scrollPos` stays constant so the new candle slides into view.
    // When inspecting historical data further back, keep the historical window fixed by decrementing `scrollPos` by 1.
    if (!this.opts.shiftVisibleRangeOnNewBar || this.scrollPos < -4) {
      this.scrollPos -= 1;
    }
    this.clampEdges();
  }

  scrollPosition(): number {
    return this.scrollPos;
  }

  scrollToPosition(position: number, animated: boolean): void {
    this.stopInertia();
    this.stopGlide();
    if (animated && this.canAnimate() && Math.abs(position - this.scrollPos) > 0.5) {
      // Damped glide to the target position so the eye tracks the motion instead of seeing a sudden jump.
      this.glide = { from: this.scrollPos, to: position, start: -1 };
      this.onChanged(false);
      return;
    }
    this.scrollPos = position;
    this.clampEdges();
    this.onChanged(true);
  }

  /** Smoothly glides back to real-time (immediate if reduced motion is preferred or outside a browser). */
  scrollToRealTime(): void {
    this.scrollToPosition(this.opts.rightOffset, true);
  }

  private canAnimate(): boolean {
    if (this.timeline.length === 0 || this.plotWidth <= 0) return false;
    if (typeof matchMedia !== 'function') return false;
    return !matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  /** Target position: the active glide destination if any (repeated presses accumulate), otherwise current position. */
  scrollTarget(): number {
    return this.glide ? this.glide.to : this.scrollPos;
  }

  stopGlide(): void {
    this.glide = null;
    this.zoomGoal = null;
  }

  /** True while a glide (return to real-time) or damped zoom is active and another frame is needed. */
  hasActiveMotion(): boolean {
    return this.glide !== null || this.zoomGoal !== null;
  }

  /** Advances active animations by one step; returns true if more frames are needed. */
  stepMotion(nowMs: number): boolean {
    const g = this.glide;
    if (g) {
      if (g.start < 0) g.start = nowMs;
      const k = Math.min(1, (nowMs - g.start) / GLIDE_MS);
      // Cubic ease-out: crisp start, gentle arrival.
      const eased = 1 - (1 - k) ** 3;
      this.scrollPos = g.from + (g.to - g.from) * eased;
      this.clampEdges();
      if (k >= 1) this.glide = null;
      this.onChanged(true);
    }
    const z = this.zoomGoal;
    if (z) {
      const dt = z.last < 0 ? 16 : clamp(nowMs - z.last, 1, 50);
      z.last = nowMs;
      const cur = this.opts.barSpacing;
      // Exponential approach (55 ms time constant) toward target spacing while keeping the point under the cursor fixed.
      let next = cur * (z.spacing / cur) ** (1 - Math.exp(-dt / ZOOM_TAU_MS));
      if (Math.abs(next / z.spacing - 1) < 0.004) next = z.spacing;
      const before = cur;
      this.applyZoom(z.anchorX, next / cur);
      if (next === z.spacing || this.opts.barSpacing === before) this.zoomGoal = null;
    }
    return this.hasActiveMotion();
  }

  /**
   * Damped zoom (mouse wheel): target spacing accumulates across ticks and the view converges over a few
   * frames around the cursor position. Falls back to immediate zoom when animations are unavailable.
   */
  zoomSmoothAt(anchorX: number, scaleFactor: number): void {
    if (this.timeline.length === 0 || this.plotWidth <= 0) return;
    if (!this.canAnimate()) return this.zoomAtCoordinate(anchorX, scaleFactor);
    this.stopInertia();
    this.glide = null;
    const base = this.zoomGoal?.spacing ?? this.opts.barSpacing;
    const spacing = clamp(base * scaleFactor, this.opts.minBarSpacing, this.opts.maxBarSpacing);
    this.zoomGoal = { anchorX, spacing, last: -1 };
    this.onChanged(false);
  }

  getVisibleLogicalRange(): LogicalRange | null {
    if (this.timeline.length === 0 || this.plotWidth <= 0) return this.pendingRange ? { ...this.pendingRange } : null;
    const rightEdge = this.rightEdgeLogical();
    const span = this.plotWidth / this.opts.barSpacing;
    return { from: rightEdge - span, to: rightEdge };
  }

  setVisibleLogicalRange(range: LogicalRange): void {
    this.stopInertia();
    this.stopGlide();
    if (!Number.isFinite(range.from) || !Number.isFinite(range.to)) return;
    if (this.plotWidth <= 0 || this.timeline.length === 0) {
      this.pendingRange = { from: range.from, to: range.to };
      this.pendingFit = false;
      return;
    }
    this.pendingRange = null;
    this.pendingFit = false;
    this.applyRangeInternal(range);
    this.onChanged(true);
  }

  fitContent(): void {
    this.stopInertia();
    this.stopGlide();
    this.pendingRange = null;
    if (this.plotWidth <= 0 || this.timeline.length === 0) {
      this.pendingFit = true;
      return;
    }
    this.pendingFit = false;
    this.applyFitInternal();
    this.onChanged(true);
  }

  logicalToCoordinate(logical: Logical): number | null {
    if (this.timeline.length === 0 || this.plotWidth <= 0 || !Number.isFinite(logical)) return null;
    return this.plotWidth - (this.rightEdgeLogical() - logical) * this.opts.barSpacing;
  }

  coordinateToLogical(x: number): Logical | null {
    if (this.timeline.length === 0 || this.plotWidth <= 0 || !Number.isFinite(x)) return null;
    return this.rightEdgeLogical() - (this.plotWidth - x) / this.opts.barSpacing;
  }

  timeToCoordinate(time: Time): number | null {
    if (this.timeline.length === 0) return null;
    return this.logicalToCoordinate(this.timeline.logicalOfTime(time));
  }

  coordinateToTime(x: number): Time | null {
    const l = this.coordinateToLogical(x);
    return l === null ? null : this.timeline.timeAtLogical(l);
  }

  width(): number {
    return this.plotWidth;
  }

  height(): number {
    return this.opts.visible ? this.plotHeight : 0;
  }

  subscribeVisibleLogicalRangeChange(handler: LogicalRangeChangeEventHandler): void {
    this.rangeListeners.add(handler);
  }

  unsubscribeVisibleLogicalRangeChange(handler: LogicalRangeChangeEventHandler): void {
    this.rangeListeners.delete(handler);
  }

  subscribeSizeChange(handler: SizeChangeEventHandler): void {
    this.sizeListeners.add(handler);
  }

  unsubscribeSizeChange(handler: SizeChangeEventHandler): void {
    this.sizeListeners.delete(handler);
  }

  applyOptions(patch: DeepPartial<TimeScaleOptions>): void {
    let rangeChanged = false;
    if (patch.rightOffset !== undefined) {
      this.opts.rightOffset = patch.rightOffset;
      this.scrollPos = patch.rightOffset;
      rangeChanged = true;
    }
    if (patch.barSpacing !== undefined) {
      this.opts.barSpacing = clamp(patch.barSpacing, this.opts.minBarSpacing, this.opts.maxBarSpacing);
      rangeChanged = true;
    }
    if (patch.minBarSpacing !== undefined) {
      this.opts.minBarSpacing = Math.max(0.05, patch.minBarSpacing);
      this.opts.barSpacing = clamp(this.opts.barSpacing, this.opts.minBarSpacing, this.opts.maxBarSpacing);
    }
    if (patch.maxBarSpacing !== undefined) {
      this.opts.maxBarSpacing = Math.max(this.opts.minBarSpacing, patch.maxBarSpacing);
      this.opts.barSpacing = clamp(this.opts.barSpacing, this.opts.minBarSpacing, this.opts.maxBarSpacing);
    }
    if (patch.fixLeftEdge !== undefined) this.opts.fixLeftEdge = patch.fixLeftEdge;
    if (patch.fixRightEdge !== undefined) this.opts.fixRightEdge = patch.fixRightEdge;
    if (patch.lockVisibleTimeRangeOnResize !== undefined) this.opts.lockVisibleTimeRangeOnResize = patch.lockVisibleTimeRangeOnResize;
    if (patch.rightBarStaysOnScroll !== undefined) this.opts.rightBarStaysOnScroll = patch.rightBarStaysOnScroll;
    if (patch.borderVisible !== undefined) this.opts.borderVisible = patch.borderVisible;
    if (patch.borderColor !== undefined) this.opts.borderColor = patch.borderColor;
    if (patch.visible !== undefined) this.opts.visible = patch.visible;
    if (patch.timeVisible !== undefined) this.opts.timeVisible = patch.timeVisible;
    if (patch.secondsVisible !== undefined) this.opts.secondsVisible = patch.secondsVisible;
    if (patch.shiftVisibleRangeOnNewBar !== undefined) this.opts.shiftVisibleRangeOnNewBar = patch.shiftVisibleRangeOnNewBar;
    if (patch.tickMarkFormatter !== undefined) this.opts.tickMarkFormatter = patch.tickMarkFormatter;
    this.clampEdges();
    this.onChanged(rangeChanged);
  }

  options(): Readonly<TimeScaleOptions> {
    return this.opts;
  }

  /** Horizontal pan in pixels (positive = drag right, moving back into the past). */
  panByPixels(dx: number): void {
    if (this.timeline.length === 0 || this.plotWidth <= 0 || dx === 0) return;
    this.scrollPos -= dx / this.opts.barSpacing;
    this.clampEdges();
    this.onChanged(true);
  }

  /** Anchored zoom: the logical index under `anchorX` stays strictly fixed under the pointer. */
  zoomAtCoordinate(anchorX: number, scaleFactor: number): void {
    if (this.timeline.length === 0 || this.plotWidth <= 0) return;
    this.stopInertia();
    this.stopGlide();
    this.applyZoom(anchorX, scaleFactor);
  }

  private applyZoom(anchorX: number, scaleFactor: number): void {
    const focalLogical = this.rightBarStays(anchorX);
    const nextSpacing = clamp(this.opts.barSpacing * scaleFactor, this.opts.minBarSpacing, this.opts.maxBarSpacing);
    if (nextSpacing === this.opts.barSpacing) return;
    this.opts.barSpacing = nextSpacing;
    // Solve for `rightEdge` so that `logicalToCoordinate(focalLogical) === anchorX`.
    const nextRightEdge = focalLogical + (this.plotWidth - anchorX) / nextSpacing;
    const baseIndex = this.timeline.length - 1;
    this.scrollPos = nextRightEdge - 0.5 - baseIndex;
    this.clampEdges();
    this.onChanged(true);
  }

  /** Starts exponential inertial deceleration after a fast mouse or touch release. */
  startInertia(velocityPxPerMs: number, nowMs: number): void {
    if (Math.abs(velocityPxPerMs) < 0.08) {
      this.stopInertia();
      return;
    }
    this.velocityPxPerMs = clamp(velocityPxPerMs, -4.5, 4.5);
    this.lastInertiaTs = nowMs;
  }

  stopInertia(): void {
    this.velocityPxPerMs = 0;
  }

  hasActiveInertia(): boolean {
    return Math.abs(this.velocityPxPerMs) >= 0.02;
  }

  /** Advances exponential inertia (`tau = 220 ms`) by one step; returns true if motion continues. */
  stepInertia(nowMs: number): boolean {
    if (!this.hasActiveInertia()) {
      this.velocityPxPerMs = 0;
      return false;
    }
    const dt = clamp(nowMs - this.lastInertiaTs, 0, 50);
    this.lastInertiaTs = nowMs;
    if (dt <= 0) return true;
    const tau = 220;
    const decay = Math.exp(-dt / tau);
    const avgV = this.velocityPxPerMs * ((1 + decay) * 0.5);
    const dx = avgV * dt;
    this.velocityPxPerMs *= decay;
    const before = this.scrollPos;
    this.panByPixels(dx);
    if (Math.abs(this.scrollPos - before) < 1e-6 || !this.hasActiveInertia()) {
      this.velocityPxPerMs = 0;
      return false;
    }
    return true;
  }

  emitRangeIfChanged(): void {
    const r = this.getVisibleLogicalRange();
    if (!r) return;
    if (Math.abs(r.from - this.lastEmittedFrom) < 1e-6 && Math.abs(r.to - this.lastEmittedTo) < 1e-6) return;
    this.lastEmittedFrom = r.from;
    this.lastEmittedTo = r.to;
    const copy = { from: r.from, to: r.to };
    for (const fn of [...this.rangeListeners]) fn(copy);
  }

  /** Cached tick classification by timestamp (see `buildTicks`); cleared when its dependencies change. */
  private readonly tickTypes = new Map<number, { prev: number; type: TickMarkType }>();
  private tickTypesKey = '';

  /** Builds non-overlapping time ticks following the Year > Month > Day > Time hierarchy. */
  buildTicks(): TimeTick[] {
    const n = this.timeline.length;
    if (n === 0 || this.plotWidth < 40) return [];
    const r = this.getVisibleLogicalRange();
    if (!r) return [];
    // Place ticks on round timestamps (16:00, 19:00, midnight, 1st of month...), not every N bars: pick a
    // human-readable time step leaving ~86 px between ticks, then place a tick on the first candle of each
    // bucket. Counting bars from the first loaded candle previously yielded labels like 16:15, 19:15, 22:15
    // (visual audit 2026-11-29).
    const minPxGap = 86;
    const spacing = Math.max(0.05, this.opts.barSpacing);
    const barSec = Math.max(1, this.timeline.stepSec);
    const wantedSec = (minPxGap / spacing) * barSec;
    const step = pickTimeStep(wantedSec, barSec);
    const firstBar = Math.max(0, Math.floor(r.from) - 1);
    const lastBar = Math.min(n - 1, Math.ceil(r.to));
    const ticks: TimeTick[] = [];
    const loc = this.locale();
    // Local timezone offset sampled at the middle of the viewport (a DST transition inside the view shifts by at most 1h).
    const times = this.timeline.times;
    const midT = times[Math.min(n - 1, Math.max(0, Math.round((r.from + r.to) / 2)))];
    // Daily or higher candles open at midnight UTC, so buckets and boundaries are evaluated in UTC.
    const utc = barSec >= DAY_SEC;
    const tzSec = utc ? 0 : -new Date(midT * 1000).getTimezoneOffset() * 60;

    // Allocation-free bucket keys (no `Date`) for second/minute/hour/day/week steps, plus direct binary search
    // jump to the next boundary (`O(K log N)` instead of `O(N)`: zero `new Date()` on intermediate candles).
    const secKeyOf = (t: number): number => {
      if (step.n >= DAY_SEC) {
        const day = Math.floor((t + tzSec) / DAY_SEC);
        return step.n >= DAY_SEC * 7 ? Math.floor((day + 3) / 7) : Math.floor(day / (step.n / DAY_SEC));
      }
      return Math.floor((t + tzSec) / step.n);
    };
    const calKeyOf = (d: Date): number => {
      const year = utc ? d.getUTCFullYear() : d.getFullYear();
      if (step.unit === 'month') return Math.floor((year * 12 + (utc ? d.getUTCMonth() : d.getMonth())) / step.n);
      return Math.floor(year / step.n);
    };
    const keyAt = (idx: number, cachedDate?: Date): number => {
      const t = times[idx];
      if (step.unit === 'sec') return secKeyOf(t);
      return calKeyOf(cachedDate ?? new Date(t * 1000));
    };
    const nextBoundaryIndex = (curIdx: number, curKey: number): number => {
      let minNextT: number;
      if (step.unit === 'sec') {
        minNextT =
          step.n >= DAY_SEC * 7
            ? ((curKey + 1) * 7 - 3) * DAY_SEC - tzSec
            : step.n >= DAY_SEC
              ? (curKey + 1) * (step.n / DAY_SEC) * DAY_SEC - tzSec
              : (curKey + 1) * step.n - tzSec;
      } else if (step.unit === 'month') {
        const mTotal = (curKey + 1) * step.n;
        const y = Math.floor(mTotal / 12);
        const m = mTotal % 12;
        minNextT = utc ? Date.UTC(y, m, 1) / 1000 : new Date(y, m, 1).getTime() / 1000 - 3600;
      } else {
        const y = (curKey + 1) * step.n;
        minNextT = utc ? Date.UTC(y, 0, 1) / 1000 : new Date(y, 0, 1).getTime() / 1000 - 3600;
      }
      const jumped = lowerBoundF64(times, lastBar + 1, minNextT);
      return jumped > curIdx ? jumped : curIdx + 1;
    };

    const typesKey = `${utc}|${this.opts.timeVisible}|${this.opts.secondsVisible}|${tzSec}`;
    if (typesKey !== this.tickTypesKey || this.tickTypes.size > 2000) {
      this.tickTypes.clear();
      this.tickTypesKey = typesKey;
    }

    let prevKey = NaN;
    for (let i = firstBar; i <= lastBar;) {
      const t = times[i];
      const d = step.unit === 'sec' ? undefined : new Date(t * 1000);
      const key = keyAt(i, d);
      if (key === prevKey) {
        i++;
        continue;
      }
      const first = Number.isNaN(prevKey);
      prevKey = key;
      const nextI = nextBoundaryIndex(i, key);
      // The first candle in the viewport only starts a bucket if it lands right on its boundary.
      if (first && i > 0 && keyAt(i - 1) === key) {
        i = nextI;
        continue;
      }
      const x = this.logicalToCoordinate(i);
      if (x === null || x < 18 || x > this.plotWidth - 18) {
        i = nextI;
        continue;
      }
      // Tick rank (year, month, day, time) cached per timestamp: the same ticks recur frame-to-frame
      // while panning, and local-time Date reads are expensive (2026-11-29 profile: ~25% of render time
      // during timeframe switches).
      const prevT = i > 0 ? times[i - 1] : -1;
      const known = this.tickTypes.get(t);
      let tickDate = d;
      let markType: TickMarkType;
      if (known && known.prev === prevT) {
        markType = known.type;
      } else {
        tickDate ??= new Date(t * 1000);
        markType = classifyTick(tickDate, i > 0 ? new Date(prevT * 1000) : null, this.opts.timeVisible, this.opts.secondsVisible, utc);
        this.tickTypes.set(t, { prev: prevT, type: markType });
      }
      const major = markType <= TickMarkType.DayOfMonth;
      const prev = ticks[ticks.length - 1];
      if (prev && x - prev.x < minPxGap * 0.7) {
        // Too close to the previous tick (market gap, weekend): keep whichever has higher rank.
        if (markType >= prev.markType) {
          i = nextI;
          continue;
        }
        ticks.pop();
      }
      const label = this.opts.tickMarkFormatter
        ? this.opts.tickMarkFormatter(t, markType, loc)
        : defaultFormatTick(tickDate ?? new Date(t * 1000), markType, loc);
      ticks.push({ index: i, time: t, x, markType, major, label });
      i = nextI;
    }
    return ticks;
  }

  private rightEdgeLogical(): number {
    const baseIndex = Math.max(0, this.timeline.length - 1);
    return baseIndex + this.scrollPos + 0.5;
  }

  private rightBarStays(anchorX: number): number {
    if (this.opts.rightBarStaysOnScroll) return this.rightEdgeLogical();
    return this.coordinateToLogical(anchorX) ?? this.rightEdgeLogical();
  }

  private applyRangeInternal(range: LogicalRange): void {
    const span = Math.max(0.5, range.to - range.from);
    this.opts.barSpacing = clamp(this.plotWidth / span, this.opts.minBarSpacing, this.opts.maxBarSpacing);
    const baseIndex = Math.max(0, this.timeline.length - 1);
    this.scrollPos = range.to - 0.5 - baseIndex;
    this.clampEdges();
  }

  private applyFitInternal(): void {
    const n = this.timeline.length;
    if (n <= 0 || this.plotWidth <= 0) return;
    const rightPad = this.opts.fixRightEdge ? 0 : Math.max(0, this.opts.rightOffset);
    const span = Math.max(1, n + rightPad);
    this.opts.barSpacing = clamp(this.plotWidth / span, this.opts.minBarSpacing, this.opts.maxBarSpacing);
    this.scrollPos = rightPad;
    this.clampEdges();
  }

  private clampEdges(): void {
    const n = this.timeline.length;
    if (n === 0 || this.plotWidth <= 0) return;
    const baseIndex = n - 1;
    const visibleBars = this.plotWidth / this.opts.barSpacing;
    if (this.opts.fixLeftEdge && this.opts.fixRightEdge && visibleBars >= n) {
      this.opts.barSpacing = clamp(this.plotWidth / Math.max(1, n), this.opts.minBarSpacing, this.opts.maxBarSpacing);
      this.scrollPos = 0;
      return;
    }
    if (this.opts.fixRightEdge && this.scrollPos > 0) {
      this.scrollPos = 0;
    }
    if (this.opts.fixLeftEdge) {
      // Left edge `rightEdge - visibleBars >= -0.5` => `scrollPos >= visibleBars - 1 - baseIndex`.
      const minScroll = visibleBars - 1 - baseIndex;
      if (this.scrollPos < minScroll) this.scrollPos = minScroll;
    } else {
      // Keep at least 2 candles visible on screen so the user can never pan into empty infinity.
      const minScroll = 2 - 1 - baseIndex;
      const maxScroll = visibleBars - 2;
      this.scrollPos = clamp(this.scrollPos, minScroll, maxScroll);
    }
  }
}

/** Duration of the return-to-real-time glide, and time constant for damped zoom. */
const GLIDE_MS = 260;
const ZOOM_TAU_MS = 55;

interface TimeStep {
  unit: 'sec' | 'month' | 'year';
  n: number;
}

const DAY_SEC = 86_400;
/** Human-readable time-axis steps from finest to coarsest, with their approximate duration in seconds. */
const TIME_STEPS: readonly (TimeStep & { sec: number })[] = [
  ...[1, 2, 5, 10, 15, 30].map(m => ({ unit: 'sec' as const, n: m * 60, sec: m * 60 })),
  ...[1, 2, 3, 4, 6, 12].map(h => ({ unit: 'sec' as const, n: h * 3600, sec: h * 3600 })),
  ...[1, 2, 7].map(d => ({ unit: 'sec' as const, n: d * DAY_SEC, sec: d * DAY_SEC })),
  ...[1, 2, 3, 6].map(m => ({ unit: 'month' as const, n: m, sec: m * 30.44 * DAY_SEC })),
  ...[1, 2, 5, 10, 20].map(y => ({ unit: 'year' as const, n: y, sec: y * 365.25 * DAY_SEC })),
];

/** Smallest readable step of at least `wantedSec` seconds, never finer than one candle. */
export function pickTimeStep(wantedSec: number, barSec: number): TimeStep {
  const floor = Math.max(wantedSec, barSec);
  for (const s of TIME_STEPS) if (s.sec >= floor) return s;
  return TIME_STEPS[TIME_STEPS.length - 1];
}

function classifyTick(d: Date, prev: Date | null, timeVisible: boolean, secondsVisible: boolean, utc = false): TickMarkType {
  if (!prev) {
    if (d.getUTCMonth() === 0 && d.getUTCDate() === 1 && d.getUTCHours() === 0) return TickMarkType.Year;
    if (d.getUTCDate() === 1 && d.getUTCHours() === 0) return TickMarkType.Month;
    if (!timeVisible || (d.getUTCHours() === 0 && d.getUTCMinutes() === 0)) return TickMarkType.DayOfMonth;
    return secondsVisible && d.getUTCSeconds() !== 0 ? TickMarkType.TimeWithSeconds : TickMarkType.Time;
  }
  if (utc) {
    if (d.getUTCFullYear() !== prev.getUTCFullYear()) return TickMarkType.Year;
    if (d.getUTCMonth() !== prev.getUTCMonth()) return TickMarkType.Month;
    return TickMarkType.DayOfMonth;
  }
  if (d.getFullYear() !== prev.getFullYear()) return TickMarkType.Year;
  if (d.getMonth() !== prev.getMonth()) return TickMarkType.Month;
  if (d.getDate() !== prev.getDate()) return TickMarkType.DayOfMonth;
  if (!timeVisible) return TickMarkType.DayOfMonth;
  return secondsVisible && d.getSeconds() !== 0 ? TickMarkType.TimeWithSeconds : TickMarkType.Time;
}

/**
 * Date formatters cached per locale. `toLocaleTimeString` rebuilds a formatter on every call: across
 * 15 axis ticks redrawn every frame, that took 41% of pan render time (2026-11-29 profile).
 */
interface TickFormatters {
  month: Intl.DateTimeFormat;
  time: Intl.DateTimeFormat;
  seconds: Intl.DateTimeFormat;
  stamp: Intl.DateTimeFormat;
}
const tickFormatters = new Map<string, TickFormatters>();

function formattersFor(locale: string): TickFormatters {
  let f = tickFormatters.get(locale);
  if (!f) {
    const make = (o: Intl.DateTimeFormatOptions): Intl.DateTimeFormat => {
      try {
        return new Intl.DateTimeFormat(locale, o);
      } catch {
        // Unknown browser locale: fall back to the system default.
        return new Intl.DateTimeFormat(undefined, o);
      }
    };
    f = {
      month: make({ month: 'short' }),
      time: make({ hour: '2-digit', minute: '2-digit' }),
      seconds: make({ hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      stamp: make({ day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }),
    };
    if (tickFormatters.size >= 8) tickFormatters.clear();
    tickFormatters.set(locale, f);
  }
  return f;
}

/** Date and time for the crosshair badge (day, month, hour, minute) in the given locale. */
export function formatCrosshairStamp(timeSec: number, locale: string): string {
  return formattersFor(locale).stamp.format(timeSec * 1000);
}

function defaultFormatTick(d: Date, type: TickMarkType, locale: string): string {
  if (type === TickMarkType.Year) return String(d.getFullYear());
  if (type === TickMarkType.DayOfMonth) return String(d.getDate());
  const f = formattersFor(locale);
  if (type === TickMarkType.Month) return f.month.format(d);
  return (type === TickMarkType.TimeWithSeconds ? f.seconds : f.time).format(d);
}
