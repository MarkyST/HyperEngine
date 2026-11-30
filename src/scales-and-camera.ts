// Échelles Temps/Prix, projections exactes O(1), générateurs de graduations lisibles et caméra cinétique OpenMarket
// (zoom focalisé sous le curseur, pincement tactile à 2 doigts, inertie exponentielle tau = 220 ms).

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

// ── Échelle de Prix (normale, logarithmique, pourcentage, multi-échelles par panneau) ──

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
  /** Plage manuelle figée quand `autoScale === false` (en espace interne transformé). */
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
      // Convertit proprement la plage manuelle vers le nouveau mode d'échelle.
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

  /** Empreinte de la projection prix → pixel : tant qu'elle ne change pas, rien de ce qui en dépend n'a bougé. */
  projectionKey(): string {
    if (!this.hasValidRange) return '-';
    return `${this.uMin}:${this.uMax}:${this.paneHeight}:${this.opts.mode}:${this.opts.invertScale ? 1 : 0}:${this.basePrice}:${this.opts.scaleMargins.top}:${this.opts.scaleMargins.bottom}`;
  }

  /** Recalcule les bornes `[uMin, uMax]` sur la fenêtre visible (si `autoScale` est actif). */
  recompute(sources: readonly SeriesAutoscaleSource[]): void {
    if (!sources.length) {
      this.hasValidRange = false;
      return;
    }
    // Prix de référence pour le mode Pourcentage : première valeur visible de la première série active.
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

  /** Glissement vertical sur l'axe des prix : compresse ou dilate l'échelle autour du centre et passe en manuel. */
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

  /** Déplacement vertical libre quand l'échelle est déverrouillée (`autoScale === false`). */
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

  /** Génère des graduations lisibles espacées d'au moins ~36 px, formatées selon la série principale ou le mode %. */
  buildTicks(primary: SeriesAutoscaleSource | undefined, customFormatter?: (p: number) => string): PriceTick[] {
    if (!this.hasValidRange || this.paneHeight < 24) return [];
    // Petits panneaux (volume, CVD, oscillateurs) : graduations plus serrées, sinon il n'en restait qu'une.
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

    // Échelle logarithmique sur une grande amplitude : graduations 1 – 2 – 5 par décade, régulières à l'écran. Un pas
    // linéaire les entassait en haut et laissait le bas de l'axe vide. Sur une amplitude étroite, le pas linéaire
    // ci-dessous reste le plus lisible.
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
    // Petit panneau : un intervalle de plus, les graduations des bords étant écartées (8 px de marge).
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
  // Tolérance de 15 % : un pas idéal de 1,006 × 10ⁿ ne saute plus au double (un petit panneau n'avait qu'une graduation).
  const mult = frac <= 1.15 ? 1 : frac <= 2.3 ? 2 : frac <= 2.9 ? 2.5 : frac <= 5.75 ? 5 : 10;
  return Math.max(minMove, mult * pow);
}

// ── Échelle Temporelle & Caméra Inertielle OpenMarket ──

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
  /** Position de défilement en barres : `rightIndex - (timeline.length - 1)`. */
  private scrollPos: number;
  private pendingFit = false;
  private pendingRange: LogicalRange | null = null;
  private readonly rangeListeners = new Set<LogicalRangeChangeEventHandler>();
  private readonly sizeListeners = new Set<SizeChangeEventHandler>();
  private lastEmittedFrom = NaN;
  private lastEmittedTo = NaN;

  // Physique cinétique (inertie exponentielle de type OpenMarket Pro)
  private velocityPxPerMs = 0;
  private lastInertiaTs = 0;
  /** Glissement en cours vers une position (retour au direct), et zoom amorti en cours (molette). */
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
    // En direct (scrollPos proche du bord droit), `scrollPos` reste constant : la nouvelle bougie glisse dans la vue !
    // Si l'utilisateur inspecte le passé loin en arrière, on fige la fenêtre historique en décrémentant `scrollPos` de 1.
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
      // Glissement amorti vers la position demandée : l'œil suit le déplacement au lieu de subir un saut.
      this.glide = { from: this.scrollPos, to: position, start: -1 };
      this.onChanged(false);
      return;
    }
    this.scrollPos = position;
    this.clampEdges();
    this.onChanged(true);
  }

  /** Retour au direct, en glissant (immédiat si l'utilisateur a demandé moins d'animations, ou hors navigateur). */
  scrollToRealTime(): void {
    this.scrollToPosition(this.opts.rightOffset, true);
  }

  private canAnimate(): boolean {
    if (this.timeline.length === 0 || this.plotWidth <= 0) return false;
    if (typeof matchMedia !== 'function') return false;
    return !matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  /** Position visée : celle du glissement en cours s'il y en a un (des appuis répétés se cumulent), sinon l'actuelle. */
  scrollTarget(): number {
    return this.glide ? this.glide.to : this.scrollPos;
  }

  stopGlide(): void {
    this.glide = null;
    this.zoomGoal = null;
  }

  /** Vrai tant qu'un glissement (retour au direct) ou un zoom amorti est en cours : une image de plus est due. */
  hasActiveMotion(): boolean {
    return this.glide !== null || this.zoomGoal !== null;
  }

  /** Avance les animations d'un pas ; renvoie vrai s'il en reste. */
  stepMotion(nowMs: number): boolean {
    const g = this.glide;
    if (g) {
      if (g.start < 0) g.start = nowMs;
      const k = Math.min(1, (nowMs - g.start) / GLIDE_MS);
      // Sortie amortie (cubique) : départ vif, arrivée douce.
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
      // Rapprochement exponentiel (constante de 55 ms) vers l'espacement visé, le point sous le curseur restant fixe.
      let next = cur * (z.spacing / cur) ** (1 - Math.exp(-dt / ZOOM_TAU_MS));
      if (Math.abs(next / z.spacing - 1) < 0.004) next = z.spacing;
      const before = cur;
      this.applyZoom(z.anchorX, next / cur);
      if (next === z.spacing || this.opts.barSpacing === before) this.zoomGoal = null;
    }
    return this.hasActiveMotion();
  }

  /**
   * Zoom amorti (molette) : l'espacement visé se cumule d'un cran à l'autre et l'affichage le rejoint en quelques
   * images, autour du point sous le curseur. Sans animation possible, le zoom est appliqué tout de suite.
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

  /** Déplacement horizontal en pixels (positif = glissement vers la droite, remonte dans le passé). */
  panByPixels(dx: number): void {
    if (this.timeline.length === 0 || this.plotWidth <= 0 || dx === 0) return;
    this.scrollPos -= dx / this.opts.barSpacing;
    this.clampEdges();
    this.onChanged(true);
  }

  /** Zoom focalisé : l'indice logique sous `anchorX` reste rigoureusement immobile sous le pointeur ! */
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
    // Résout `rightEdge` pour que `logicalToCoordinate(focalLogical) === anchorX`.
    const nextRightEdge = focalLogical + (this.plotWidth - anchorX) / nextSpacing;
    const baseIndex = this.timeline.length - 1;
    this.scrollPos = nextRightEdge - 0.5 - baseIndex;
    this.clampEdges();
    this.onChanged(true);
  }

  /** Lance la décélération inertielle exponentielle après un lâcher de souris / doigt rapide. */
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

  /** Avance d'un pas d'inertie exponentielle (`tau = 220 ms`) ; renvoie vrai si le mouvement continue. */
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

  /** Rang déjà calculé des graduations, par instant (voir `buildTicks`) ; vidé quand ce dont il dépend change. */
  private readonly tickTypes = new Map<number, { prev: number; type: TickMarkType }>();
  private tickTypesKey = '';

  /** Construit les graduations temporelles sans chevauchement avec hiérarchie Année > Mois > Jour > Heure. */
  buildTicks(): TimeTick[] {
    const n = this.timeline.length;
    if (n === 0 || this.plotWidth < 40) return [];
    const r = this.getVisibleLogicalRange();
    if (!r) return [];
    // Graduations posées sur des instants ronds (16:00, 19:00, minuit, 1er du mois…), pas tous les N rangs : un pas
    // de temps « lisible » est choisi pour laisser ~86 px entre deux graduations, puis une graduation est posée à la
    // première bougie de chaque tranche de ce pas. Auparavant, les rangs étaient comptés depuis la première bougie
    // chargée : l'axe affichait 16:15, 19:15, 22:15 (audit visuel du 29/11/2026).
    const minPxGap = 86;
    const spacing = Math.max(0.05, this.opts.barSpacing);
    const barSec = Math.max(1, this.timeline.stepSec);
    const wantedSec = (minPxGap / spacing) * barSec;
    const step = pickTimeStep(wantedSec, barSec);
    const firstBar = Math.max(0, Math.floor(r.from) - 1);
    const lastBar = Math.min(n - 1, Math.ceil(r.to));
    const ticks: TimeTick[] = [];
    const loc = this.locale();
    // Décalage horaire local pris au milieu de la vue (un changement d'heure dans la vue décale d'une heure au plus).
    const times = this.timeline.times;
    const midT = times[Math.min(n - 1, Math.max(0, Math.round((r.from + r.to) / 2)))];
    // Bougies d'un jour ou plus : elles ouvrent à minuit UTC, les tranches et les ruptures se lisent en UTC.
    const utc = barSec >= DAY_SEC;
    const tzSec = utc ? 0 : -new Date(midT * 1000).getTimezoneOffset() * 60;

    // Calcul de clé sans allocation `Date` pour tous les pas en secondes/minutes/heures/jours/semaines, et saut
    // dichotomique direct vers la prochaine borne (`O(K log N)` au lieu de `O(N)` : 0 `new Date()` sur les bougies intermédiaires).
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
      // La première bougie de la vue n'ouvre une tranche que si elle tombe exactement sur sa borne.
      if (first && i > 0 && keyAt(i - 1) === key) {
        i = nextI;
        continue;
      }
      const x = this.logicalToCoordinate(i);
      if (x === null || x < 18 || x > this.plotWidth - 18) {
        i = nextI;
        continue;
      }
      // Rang de la graduation (année, mois, jour, heure) : gardé par instant. Les mêmes graduations reviennent
      // d'une image à l'autre pendant un défilement, et les lectures de date en heure locale sont lentes (profil du
      // 29/11/2026 : un quart du rendu pendant un changement d'unité).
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
        // Trop près de la précédente (trou de cotation, week-end) : la plus importante des deux reste.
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
      // Bord gauche `rightEdge - visibleBars >= -0.5` => `scrollPos >= visibleBars - 1 - baseIndex`.
      const minScroll = visibleBars - 1 - baseIndex;
      if (this.scrollPos < minScroll) this.scrollPos = minScroll;
    } else {
      // Garde au moins 2 bougies visibles à l'écran pour ne jamais se perdre dans l'infini vide.
      const minScroll = 2 - 1 - baseIndex;
      const maxScroll = visibleBars - 2;
      this.scrollPos = clamp(this.scrollPos, minScroll, maxScroll);
    }
  }
}

/** Durée du glissement de retour au direct, et constante de temps du zoom amorti. */
const GLIDE_MS = 260;
const ZOOM_TAU_MS = 55;

interface TimeStep {
  unit: 'sec' | 'month' | 'year';
  n: number;
}

const DAY_SEC = 86_400;
/** Pas « lisibles » de l'axe du temps, du plus fin au plus large, avec leur durée approximative en secondes. */
const TIME_STEPS: readonly (TimeStep & { sec: number })[] = [
  ...[1, 2, 5, 10, 15, 30].map(m => ({ unit: 'sec' as const, n: m * 60, sec: m * 60 })),
  ...[1, 2, 3, 4, 6, 12].map(h => ({ unit: 'sec' as const, n: h * 3600, sec: h * 3600 })),
  ...[1, 2, 7].map(d => ({ unit: 'sec' as const, n: d * DAY_SEC, sec: d * DAY_SEC })),
  ...[1, 2, 3, 6].map(m => ({ unit: 'month' as const, n: m, sec: m * 30.44 * DAY_SEC })),
  ...[1, 2, 5, 10, 20].map(y => ({ unit: 'year' as const, n: y, sec: y * 365.25 * DAY_SEC })),
];

/** Plus petit pas lisible d'au moins `wantedSec` secondes, et jamais plus fin qu'une bougie. */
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
 * Formateurs de date gardés par langue. `toLocaleTimeString` reconstruit un formateur à chaque appel : sur un axe de
 * 15 graduations redessiné à chaque image, cela prenait 41 % du temps de rendu au défilement (profil du 29/11/2026).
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
        // Langue inconnue du navigateur : celle du système.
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

/** Date et heure de la pastille du réticule (jour, mois, heure, minute), dans la langue donnée. */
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
