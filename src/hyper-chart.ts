// Compositeur principal HyperEngine à 4 calques Canvas 2D HiDPI découplés :
//  • Calque 0 (bg)      : Fond (uni / dégradé), grille Prix/Temps, primitives de fond (Heatmap, Profils, Rubans d'études)
//  • Calque 1 (market)  : Filigrane, bougies/barres/lignes/aires/histogrammes/baselines batchés, séparateurs de panneaux
//  • Calque 2 (objects) : Lignes de prix (alertes, ordres HL, repères), primitives hautes (tracés), axes Prix & Temps
//  • Calque 3 (overlay) : Réticule (Normal / Magnet / Hidden), pastilles d'axes du curseur, marqueurs de survol (< 0,4 ms)

import { createDefaultChartOptions } from './default-options';
import { Dirty } from './dirty';
import { createHeadlessCtx2D } from './headless-ctx';
import { paintSubPaneHeader } from './pane-header';
import { contrastInk, InternalPane, InternalSeries } from './series-model';
import { lowerBoundF64, MasterTimeline } from './columnar-data';
import { formatCrosshairStamp, HyperPriceScale, HyperTimeScale } from './scales-and-camera';
import {
  applyLineDash,
  drawBarSeries,
  drawBaselineSeries,
  drawCandlestickSeries,
  drawHistogramSeries,
  drawLineOrAreaSeries,
  drawSeriesMarkers,
  drawTextWatermark,
} from './series-renderers';
import {
  type AreaSeriesOptions,
  type BarSeriesOptions,
  type BaselineSeriesOptions,
  type CandlestickSeriesOptions,
  type ChartOptions,
  ColorType,
  CrosshairMode,
  type DeepPartial,
  type HistogramSeriesOptions,
  type IChartApi,
  type IPaneApi,
  type IPriceScaleApi,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type ISeriesPrimitive,
  type ITextWatermarkPluginApi,
  type ITimeScaleApi,
  type LineSeriesOptions,
  type MouseEventHandler,
  type MouseEventParams,
  type PrimitiveDrawTarget,
  type SeriesDefinition,
  type SeriesMarker,
  type SeriesPartialOptionsMap,
  type SeriesType,
  type TextWatermarkOptions,
  type Time,
} from './types';

export { InternalPane, InternalSeries } from './series-model';

const SEPARATOR_HIT_PX = 7;
const TIME_AXIS_HEIGHT = 26;
const MIN_PANE_HEIGHT = 36;

function effectiveDpr(): number {
  if (typeof window === 'undefined') return 1;
  const raw = window.devicePixelRatio || 1;
  const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  return Math.min(raw, coarse ? 2 : 2.5);
}

export class HyperChartImpl implements IChartApi {
  readonly rootEl: HTMLDivElement;
  private readonly bgCanvas: HTMLCanvasElement;
  private readonly marketCanvas: HTMLCanvasElement;
  private readonly objectsCanvas: HTMLCanvasElement;
  private readonly overlayCanvas: HTMLCanvasElement;
  private readonly bgCtx: CanvasRenderingContext2D;
  private readonly marketCtx: CanvasRenderingContext2D;
  private readonly objectsCtx: CanvasRenderingContext2D;
  private readonly overlayCtx: CanvasRenderingContext2D;
  /** Vrai tant que le calque du réticule porte un dessin à effacer (voir `paintOverlayLayer`). */
  private overlayInk = true;

  readonly timeline = new MasterTimeline();
  readonly timeScaleImpl: HyperTimeScale;
  readonly paneList: InternalPane[] = [];

  private opts: ChartOptions;
  private widthPx = 0;
  private heightPx = 0;
  private leftAxisW = 0;
  private rightAxisW = 68;
  private plotW = 0;
  private dpr = 1;

  private dirty: number = Dirty.All;
  private rafId = 0;
  private disposed = false;
  private readonly listeners = new AbortController();
  /** Empreinte de ce dont dépend le calque de fond (projections temps et prix, dimensions) au dernier rendu. */
  private lastBgKey = '';
  private resizeObs: ResizeObserver | null = null;

  // État du pointeur, réticule et séparateurs
  private readonly crosshairListeners = new Set<MouseEventHandler>();
  private readonly clickListeners = new Set<MouseEventHandler>();
  private crosshairState: {
    visible: boolean;
    x: number;
    y: number;
    paneIndex: number;
    time?: Time;
    logical?: number;
    forced: boolean;
  } = { visible: false, x: 0, y: 0, paneIndex: 0, forced: false };
  private hoveredSeparator = -1;
  private activeGesture:
    | null
    | {
        kind: 'pan';
        pointerId: number;
        startX: number;
        startY: number;
        lastX: number;
        lastY: number;
        lastTs: number;
        vx: number;
        started: boolean;
        paneIdx: number;
      }
    | { kind: 'price-axis'; pointerId: number; lastY: number; scale: HyperPriceScale }
    | { kind: 'time-axis'; pointerId: number; lastX: number }
    | { kind: 'separator'; pointerId: number; sepIdx: number; lastY: number } = null;
  private readonly activeTouches = new Map<number, { x: number; y: number }>();
  private lastPinchDist = 0;

  constructor(
    private readonly container: HTMLElement,
    initial?: DeepPartial<ChartOptions>,
  ) {
    this.opts = createDefaultChartOptions(initial);
    this.timeScaleImpl = new HyperTimeScale(
      this.timeline,
      this.opts.timeScale,
      () => this.opts.localization.locale,
      rangeChanged => {
        this.markDirty(Dirty.Bg | Dirty.Market | Dirty.Objects | Dirty.Overlay);
        if (rangeChanged) this.timeScaleImpl.emitRangeIfChanged();
      },
    );

    // Création du conteneur DOM et des 4 calques <canvas> sans aucun innerHTML (respect strict Trusted Types).
    this.rootEl = document.createElement('div');
    this.rootEl.className = 'hc-engine-root';
    const rs = this.rootEl.style;
    rs.position = 'relative';
    rs.width = '100%';
    rs.height = '100%';
    rs.overflow = 'hidden';
    rs.userSelect = 'none';
    rs.touchAction = 'none';
    // Atteignable au clavier (Tab) et annoncé aux lecteurs d'écran ; voir l'écouteur `keydown` de `bindInteractions`.
    this.rootEl.tabIndex = 0;
    this.rootEl.setAttribute?.('role', 'application');
    this.syncAriaLabel();
    this.rootEl.setAttribute?.('aria-keyshortcuts', 'ArrowLeft ArrowRight ArrowUp ArrowDown Home End');

    const makeCanvas = (cls: string, zIndex: number): [HTMLCanvasElement, CanvasRenderingContext2D] => {
      const c = document.createElement('canvas');
      c.className = cls;
      const cs = c.style;
      cs.position = 'absolute';
      cs.left = '0';
      cs.top = '0';
      cs.width = '100%';
      cs.height = '100%';
      cs.display = 'block';
      cs.pointerEvents = 'none';
      cs.zIndex = String(zIndex);
      this.rootEl.appendChild(c);
      const ctx = c.getContext('2d') ?? createHeadlessCtx2D(c);
      return [c, ctx];
    };

    [this.bgCanvas, this.bgCtx] = makeCanvas('hc-layer-bg', 1);
    [this.marketCanvas, this.marketCtx] = makeCanvas('hc-layer-market', 2);
    [this.objectsCanvas, this.objectsCtx] = makeCanvas('hc-layer-objects', 3);
    [this.overlayCanvas, this.overlayCtx] = makeCanvas('hc-layer-overlay', 4);
    this.container.appendChild(this.rootEl);

    this.paneList.push(new InternalPane(0, this));

    // Mesure initiale synchrone pour que `width()` et `panes()[0].getHeight()` soient valides immédiatement.
    const initW = initial?.width || this.container.clientWidth || 0;
    const initH = initial?.height || this.container.clientHeight || 0;
    if (initW > 0 && initH > 0) {
      this.updateDimensions(initW, initH, false);
    }

    if (this.opts.autoSize && typeof ResizeObserver !== 'undefined') {
      this.resizeObs = new ResizeObserver(entries => {
        if (this.disposed) return;
        const entry = entries[0];
        const w = Math.floor(entry?.contentRect.width ?? this.container.clientWidth);
        const h = Math.floor(entry?.contentRect.height ?? this.container.clientHeight);
        if (w > 0 && h > 0 && (w !== this.widthPx || h !== this.heightPx)) {
          this.updateDimensions(w, h, true);
        }
      });
      this.resizeObs.observe(this.container);
    }

    this.bindInteractions();
    this.scheduleFrame();
  }

  chartElement(): HTMLDivElement {
    return this.rootEl;
  }

  remove(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this.resizeObs?.disconnect();
    this.resizeObs = null;
    for (const p of this.paneList) {
      for (const s of p.series) s.dispose();
      p.series.length = 0;
    }
    this.listeners.abort();
    this.crosshairListeners.clear();
    this.clickListeners.clear();
    // Mémoire des calques rendue tout de suite (Safari iOS ne libère un canvas qu'au ramasse-miettes, et plafonne
    // la mémoire totale des canvas d'une page).
    for (const c of [this.bgCanvas, this.marketCanvas, this.objectsCanvas, this.overlayCanvas]) {
      c.width = 0;
      c.height = 0;
    }
    this.rootEl.remove();
  }

  resize(width: number, height: number, forceRepaint?: boolean): void {
    this.updateDimensions(Math.max(0, Math.floor(width)), Math.max(0, Math.floor(height)), true);
    if (forceRepaint) this.flushNow();
  }

  addSeries<T extends SeriesType>(definition: SeriesDefinition<T>, options?: SeriesPartialOptionsMap[T], paneIndex = 0): ISeriesApi<T> {
    while (this.paneList.length <= paneIndex) {
      this.paneList.push(new InternalPane(this.paneList.length, this));
    }
    const pane = this.paneList[paneIndex];
    const series = new InternalSeries(definition.type, pane, this, options);
    pane.series.push(series as unknown as InternalSeries<SeriesType>);
    pane.getOrCreateScale(series.opts.priceScaleId);
    this.markDirty(Dirty.All);
    return series;
  }

  removeSeries(seriesApi: ISeriesApi<SeriesType>): void {
    const target = seriesApi as InternalSeries<SeriesType>;
    for (const pane of this.paneList) {
      const idx = pane.series.indexOf(target);
      if (idx >= 0) {
        pane.series.splice(idx, 1);
        target.dispose();
        break;
      }
    }
    this.rebuildTimelineAndNotify();
    this.markDirty(Dirty.All);
  }

  subscribeCrosshairMove(handler: MouseEventHandler): void {
    this.crosshairListeners.add(handler);
  }

  unsubscribeCrosshairMove(handler: MouseEventHandler): void {
    this.crosshairListeners.delete(handler);
  }

  subscribeClick(handler: MouseEventHandler): void {
    this.clickListeners.add(handler);
  }

  unsubscribeClick(handler: MouseEventHandler): void {
    this.clickListeners.delete(handler);
  }

  priceScale(priceScaleId: string, paneIndex = 0): IPriceScaleApi {
    const pane = this.paneList[paneIndex] ?? this.paneList[0];
    return pane.getOrCreateScale(priceScaleId);
  }

  timeScale(): ITimeScaleApi {
    return this.timeScaleImpl;
  }

  panes(): IPaneApi[] {
    return [...this.paneList];
  }

  removePane(index: number): void {
    if (index <= 0 || index >= this.paneList.length) return;
    const [removed] = this.paneList.splice(index, 1);
    for (const s of removed.series) s.dispose();
    this.paneList.forEach((p, i) => {
      p.index = i;
    });
    this.computeLayout();
    this.markDirty(Dirty.All);
  }

  setCrosshairPosition(price: number, horizontalPosition: Time, seriesApi: ISeriesApi<SeriesType>): void {
    const s = seriesApi as InternalSeries<SeriesType>;
    const x = this.timeScaleImpl.timeToCoordinate(horizontalPosition);
    const yLocal = s.priceToCoordinate(price);
    if (x === null || yLocal === null) return;
    const yGlobal = s.pane.top + yLocal;
    this.crosshairState = {
      visible: true,
      x,
      y: yGlobal,
      paneIndex: s.pane.index,
      time: horizontalPosition,
      logical: this.timeline.logicalOfTime(horizontalPosition),
      forced: true,
    };
    this.markDirty(Dirty.Overlay);
  }

  clearCrosshairPosition(): void {
    if (!this.crosshairState.visible) return;
    this.crosshairState = { visible: false, x: 0, y: 0, paneIndex: 0, forced: false };
    this.markDirty(Dirty.Overlay);
  }

  applyOptions(patch: DeepPartial<ChartOptions>): void {
    if (patch.autoSize !== undefined) this.opts.autoSize = patch.autoSize;
    if (patch.layout) {
      if (patch.layout.background) {
        this.opts.layout.background = { ...(patch.layout.background as ChartOptions['layout']['background']) };
      }
      if (patch.layout.textColor !== undefined) this.opts.layout.textColor = patch.layout.textColor;
      if (patch.layout.fontSize !== undefined) this.opts.layout.fontSize = patch.layout.fontSize;
      if (patch.layout.fontFamily !== undefined) this.opts.layout.fontFamily = patch.layout.fontFamily;
      if (patch.layout.panes) Object.assign(this.opts.layout.panes, patch.layout.panes);
    }
    if (patch.grid) {
      if (patch.grid.vertLines) Object.assign(this.opts.grid.vertLines, patch.grid.vertLines);
      if (patch.grid.horzLines) Object.assign(this.opts.grid.horzLines, patch.grid.horzLines);
    }
    if (patch.crosshair) {
      if (patch.crosshair.mode !== undefined) this.opts.crosshair.mode = patch.crosshair.mode;
      if (patch.crosshair.vertLine) Object.assign(this.opts.crosshair.vertLine, patch.crosshair.vertLine);
      if (patch.crosshair.horzLine) Object.assign(this.opts.crosshair.horzLine, patch.crosshair.horzLine);
    }
    if (patch.rightPriceScale) {
      Object.assign(this.opts.rightPriceScale, patch.rightPriceScale);
      for (const p of this.paneList) p.scales.get('right')?.applyOptions(patch.rightPriceScale);
    }
    if (patch.leftPriceScale) {
      Object.assign(this.opts.leftPriceScale, patch.leftPriceScale);
      for (const p of this.paneList) p.scales.get('left')?.applyOptions(patch.leftPriceScale);
    }
    if (patch.timeScale) {
      Object.assign(this.opts.timeScale, patch.timeScale);
      this.timeScaleImpl.applyOptions(patch.timeScale);
    }
    if (patch.localization) {
      Object.assign(this.opts.localization, patch.localization);
      this.syncAriaLabel();
    }
    if (patch.handleScroll !== undefined) {
      this.opts.handleScroll =
        typeof patch.handleScroll === 'boolean'
          ? patch.handleScroll
          : { ...(typeof this.opts.handleScroll === 'object' ? this.opts.handleScroll : {}), ...patch.handleScroll };
    }
    if (patch.handleScale !== undefined) {
      this.opts.handleScale =
        typeof patch.handleScale === 'boolean'
          ? patch.handleScale
          : { ...(typeof this.opts.handleScale === 'object' ? this.opts.handleScale : {}), ...patch.handleScale };
    }
    this.markDirty(Dirty.All);
  }

  options(): Readonly<ChartOptions> {
    return this.opts;
  }

  takeScreenshot(_addTopLayer = true, includeCrosshair = false): HTMLCanvasElement {
    this.flushNow();
    const out = document.createElement('canvas');
    out.width = Math.max(1, this.bgCanvas.width);
    out.height = Math.max(1, this.bgCanvas.height);
    const ctx = out.getContext('2d');
    if (!ctx) return out;
    // Assure un fond opaque propre sur la capture si le fond est configuré.
    const bg = this.opts.layout.background;
    if (bg.type === ColorType.Solid && bg.color && bg.color !== 'transparent') {
      ctx.fillStyle = bg.color;
      ctx.fillRect(0, 0, out.width, out.height);
    }
    ctx.drawImage(this.bgCanvas, 0, 0);
    ctx.drawImage(this.marketCanvas, 0, 0);
    ctx.drawImage(this.objectsCanvas, 0, 0);
    if (includeCrosshair) ctx.drawImage(this.overlayCanvas, 0, 0);
    return out;
  }

  // ── Notifications internes de données et primitives ──

  onSeriesDataReplaced(): void {
    this.rebuildTimelineAndNotify();
    this.markDirty(Dirty.All);
  }

  onSeriesPointUpdated(time: number, wasAppended: boolean): void {
    if (wasAppended) {
      const grew = this.timeline.appendIfNewer(time);
      if (grew) {
        this.timeScaleImpl.onNewBarAppended();
        this.timeScaleImpl.emitRangeIfChanged();
      } else if (this.timeline.indexOfTime(time) < 0) {
        this.rebuildTimelineAndNotify();
      }
    }
    // Le calque de fond (grille, heatmap, profils) n'est pas marqué : `renderFrame` le redessine seulement si la
    // projection a bougé (nouvelle bougie, échelle des prix recadrée). Les primitives de fond qui suivent le dernier
    // prix se redessinent à leur propre demande (`requestUpdate`, au plus tard au battement de la seconde).
    this.markDirty(Dirty.Market | Dirty.Objects | Dirty.Overlay);
  }

  onPrimitiveRequestUpdate(primitive: ISeriesPrimitive<Time>): void {
    let hasBottom = false;
    let hasTopOrAxis = false;
    for (const v of primitive.paneViews?.() ?? []) {
      const z = v.zOrder?.() ?? 'normal';
      if (z === 'bottom') hasBottom = true;
      else hasTopOrAxis = true;
    }
    if ((primitive.priceAxisPaneViews?.().length ?? 0) > 0) hasTopOrAxis = true;
    this.markDirty((hasBottom ? Dirty.Bg : 0) | (hasTopOrAxis ? Dirty.Objects : 0));
  }

  markDirty(flags: number): void {
    this.dirty |= flags;
    this.scheduleFrame();
  }

  flushNow(): void {
    if (this.disposed) return;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this.renderFrame(typeof performance !== 'undefined' ? performance.now() : Date.now());
  }

  private rebuildTimelineAndNotify(): void {
    const prevLen = this.timeline.length;
    const sources: { times: Float64Array; length: number }[] = [];
    for (const p of this.paneList) {
      for (const s of p.series) {
        const ds = s.dataSource();
        if (ds.length > 0) sources.push(ds);
      }
    }
    this.timeline.rebuildFrom(sources);
    this.timeScaleImpl.onTimelineReplaced(prevLen);
    this.timeScaleImpl.emitRangeIfChanged();
  }

  private scheduleFrame(): void {
    if (this.disposed || this.rafId) return;
    this.rafId = requestAnimationFrame(ts => {
      this.rafId = 0;
      this.renderFrame(ts);
    });
  }

  private updateDimensions(w: number, h: number, schedule: boolean): void {
    this.widthPx = w;
    this.heightPx = h;
    this.dpr = effectiveDpr();
    const bw = Math.max(1, Math.round(w * this.dpr));
    const bh = Math.max(1, Math.round(h * this.dpr));
    for (const c of [this.bgCanvas, this.marketCanvas, this.objectsCanvas, this.overlayCanvas]) {
      if (c.width !== bw || c.height !== bh) {
        c.width = bw;
        c.height = bh;
      }
    }
    this.computeLayout();
    this.dirty |= Dirty.All;
    if (schedule) this.scheduleFrame();
  }

  private computeLayout(): void {
    if (this.widthPx <= 0 || this.heightPx <= 0) return;
    const timeH = this.opts.timeScale.visible ? TIME_AXIS_HEIGHT : 0;
    const availH = Math.max(1, this.heightPx - timeH);

    // Répartition verticale des panneaux proportionnelle à leur `stretchFactor`.
    let sumStretch = 0;
    for (const p of this.paneList) sumStretch += p.getStretchFactor();
    let yCursor = 0;
    for (let i = 0; i < this.paneList.length; i++) {
      const p = this.paneList[i];
      const h =
        i === this.paneList.length - 1
          ? Math.max(1, availH - yCursor)
          : Math.max(MIN_PANE_HEIGHT, Math.round((availH * p.getStretchFactor()) / Math.max(0.1, sumStretch)));
      p.top = yCursor;
      p.height = h;
      yCursor += h;
    }
    // Si MIN_PANE_HEIGHT a poussé le total au-delà d'`availH`, ajuste le panneau 0 en douceur.
    if (yCursor > availH && this.paneList.length > 1) {
      const excess = yCursor - availH;
      this.paneList[0].height = Math.max(MIN_PANE_HEIGHT, this.paneList[0].height - excess);
      let top = 0;
      for (const p of this.paneList) {
        p.top = top;
        top += p.height;
      }
    }

    // Largeur des axes gauche et droit mesurée sur toutes les étiquettes actives des panneaux.
    let leftW = 0;
    let rightW = 0;
    const minRightFloor = this.widthPx > 0 && this.widthPx < 480 ? 58 : 64;
    this.objectsCtx.font = `600 ${this.opts.layout.fontSize}px ${this.opts.layout.fontFamily}`;
    for (const p of this.paneList) {
      const lScale = p.scales.get('left');
      if (lScale && lScale.options().visible) {
        leftW = Math.max(leftW, lScale.options().minimumWidth);
      }
      const rScale = p.scales.get('right');
      if (rScale && rScale.options().visible) {
        const needed = this.measurePaneRightAxisWidth(p, minRightFloor);
        rScale.setMeasuredWidth(needed);
        rightW = Math.max(rightW, needed);
      }
    }
    this.leftAxisW = leftW;
    this.rightAxisW = rightW;
    this.plotW = Math.max(0, this.widthPx - leftW - rightW);
    this.timeScaleImpl.setPlotSize(this.plotW, timeH, this.heightPx);
    for (const p of this.paneList) p.recomputeScales();
  }

  private measurePaneRightAxisWidth(p: InternalPane, minFloor: number): number {
    let maxW = Math.max(minFloor, p.scales.get('right')?.options().minimumWidth ?? minFloor);
    if (this.widthPx > 0 && this.widthPx < 480) maxW = Math.min(maxW, 58);
    for (const s of p.series) {
      if (!s.visible || s.opts.priceScaleId !== 'right') continue;
      const badge = s.lastValueBadge();
      if (badge) {
        maxW = Math.max(maxW, Math.ceil(this.objectsCtx.measureText(badge.label).width) + 16);
      }
    }
    return maxW;
  }

  // ── Boucle de rendu rAF unique à invalidation sélective par calque ──

  private renderFrame(nowMs: number): void {
    if (this.disposed) return;

    // Pas cinétique d'inertie au pan.
    if (this.timeScaleImpl.hasActiveInertia()) {
      if (this.timeScaleImpl.stepInertia(nowMs)) {
        this.scheduleFrame();
      }
    }
    // Glissement de retour au direct et zoom amorti : un pas par image, tant qu'il en reste.
    if (this.timeScaleImpl.hasActiveMotion() && this.timeScaleImpl.stepMotion(nowMs)) this.scheduleFrame();

    if (this.widthPx <= 0 || this.heightPx <= 0 || this.dirty === Dirty.None) return;

    let flags = this.dirty;
    this.dirty = Dirty.None;

    if (flags & Dirty.Layout) {
      this.computeLayout();
    } else if (flags & (Dirty.Bg | Dirty.Market | Dirty.Objects)) {
      for (const p of this.paneList) p.recomputeScales();
      // Ajuste dynamiquement la largeur de l'axe droit si l'ordre de grandeur du prix a changé (ex. BTC -> PEPE).
      const prevRight = this.rightAxisW;
      let nextRight = 0;
      const minRightFloor = this.widthPx > 0 && this.widthPx < 480 ? 58 : 64;
      this.objectsCtx.font = `600 ${this.opts.layout.fontSize}px ${this.opts.layout.fontFamily}`;
      for (const p of this.paneList) {
        const rs = p.scales.get('right');
        if (rs && rs.options().visible) {
          const needed = this.measurePaneRightAxisWidth(p, minRightFloor);
          rs.setMeasuredWidth(needed);
          nextRight = Math.max(nextRight, needed);
        }
      }
      if (Math.abs(nextRight - prevRight) >= 4) {
        this.computeLayout();
      }
    }

    // Fond : redessiné sur demande explicite, ou dès que ce dont il dépend a changé (défilement, zoom, nouvelle
    // bougie, échelle des prix recadrée par un tick, dimensions).
    const bgKey = this.bgProjectionKey();
    if (bgKey !== this.lastBgKey) flags |= Dirty.Bg;
    if (flags & Dirty.Bg) this.lastBgKey = bgKey;

    const timeTicks = flags & (Dirty.Bg | Dirty.Objects) ? this.timeScaleImpl.buildTicks() : [];

    if (flags & Dirty.Bg) this.paintBgLayer(timeTicks);
    if (flags & Dirty.Market) this.paintMarketLayer();
    if (flags & Dirty.Objects) this.paintObjectsLayer(timeTicks);
    if (flags & Dirty.Overlay) this.paintOverlayLayer();
  }

  private syncAriaLabel(): void {
    const isFr = this.opts.localization.locale.toLowerCase().startsWith('fr');
    const label = isFr ? 'Graphique' : 'Chart'; // i18n-ignore
    this.rootEl.setAttribute?.('aria-label', label);
  }

  /** Géométrie et options dont l'en-tête des sous-panneaux a besoin (`pane-header.ts`). */
  private headerEnv(): { leftAxisW: number; plotW: number; opts: ChartOptions } {
    return { leftAxisW: this.leftAxisW, plotW: this.plotW, opts: this.opts };
  }

  private bgProjectionKey(): string {
    const ts = this.timeScaleImpl;
    let key = `${this.widthPx}x${this.heightPx}:${this.plotW}:${this.leftAxisW}:${this.timeline.length}:${ts.scrollPosition()}:${ts.options().barSpacing}`;
    for (const p of this.paneList) {
      key += `|${p.top}:${p.height}`;
      for (const sc of p.scales.values()) key += `;${sc.projectionKey()}`;
    }
    return key;
  }

  private resetCtx(ctx: CanvasRenderingContext2D): void {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    ctx.scale(this.dpr, this.dpr);
  }

  private makeDrawTarget(ctx: CanvasRenderingContext2D, originX: number, originY: number, w: number, h: number): PrimitiveDrawTarget {
    const dpr = this.dpr;
    return {
      useMediaCoordinateSpace<T>(fn: (s: { context: CanvasRenderingContext2D; mediaSize: { width: number; height: number } }) => T): T {
        ctx.save();
        ctx.beginPath();
        ctx.rect(originX, originY, w, h);
        ctx.clip();
        ctx.translate(originX, originY);
        try {
          return fn({ context: ctx, mediaSize: { width: w, height: h } });
        } finally {
          ctx.restore();
        }
      },
      useBitmapCoordinateSpace<T>(
        fn: (s: {
          context: CanvasRenderingContext2D;
          mediaSize: { width: number; height: number };
          bitmapSize: { width: number; height: number };
          horizontalPixelRatio: number;
          verticalPixelRatio: number;
        }) => T,
      ): T {
        ctx.save();
        ctx.beginPath();
        ctx.rect(originX, originY, w, h);
        ctx.clip();
        ctx.setTransform(1, 0, 0, 1, Math.round(originX * dpr), Math.round(originY * dpr));
        try {
          return fn({
            context: ctx,
            mediaSize: { width: w, height: h },
            bitmapSize: { width: Math.round(w * dpr), height: Math.round(h * dpr) },
            horizontalPixelRatio: dpr,
            verticalPixelRatio: dpr,
          });
        } finally {
          ctx.restore();
        }
      },
    };
  }

  // ── Calque 0 : Fond, Grille & Primitives Basses (Heatmap, Profils, Rubans d'études) ──

  private paintBgLayer(timeTicks: ReturnType<HyperTimeScale['buildTicks']>): void {
    const ctx = this.bgCtx;
    this.resetCtx(ctx);

    const bg = this.opts.layout.background;
    if (bg.type === ColorType.VerticalGradient) {
      const g = ctx.createLinearGradient(0, 0, 0, this.heightPx);
      g.addColorStop(0, bg.topColor);
      g.addColorStop(1, bg.bottomColor);
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, this.widthPx, this.heightPx);
    } else if (bg.color && bg.color !== 'transparent' && bg.color !== 'rgba(0, 0, 0, 0)') {
      ctx.fillStyle = bg.color;
      ctx.fillRect(0, 0, this.widthPx, this.heightPx);
    }

    if (this.plotW <= 0) return;

    // Lignes de grille verticales et horizontales.
    const vGrid = this.opts.grid.vertLines;
    const hGrid = this.opts.grid.horzLines;
    const totalPanesH = this.paneList.reduce((acc, p) => acc + p.height, 0);

    if (vGrid.visible && timeTicks.length > 0 && vGrid.color !== 'transparent') {
      ctx.save();
      ctx.strokeStyle = vGrid.color;
      ctx.lineWidth = 1;
      applyLineDash(ctx, vGrid.style);
      ctx.beginPath();
      for (const tick of timeTicks) {
        const px = Math.round(this.leftAxisW + tick.x) + 0.5;
        ctx.moveTo(px, 0);
        ctx.lineTo(px, totalPanesH);
      }
      ctx.stroke();
      ctx.restore();
    }

    if (hGrid.visible && hGrid.color !== 'transparent') {
      ctx.save();
      ctx.strokeStyle = hGrid.color;
      ctx.lineWidth = 1;
      applyLineDash(ctx, hGrid.style);
      ctx.beginPath();
      for (const pane of this.paneList) {
        const rScale = pane.scales.get('right');
        if (!rScale || !rScale.hasRange()) continue;
        const primary = pane.series.find(s => s.visible && s.opts.priceScaleId === 'right');
        const ticks = rScale.buildTicks(primary, this.opts.localization.priceFormatter);
        for (const t of ticks) {
          const py = Math.round(pane.top + t.y) + 0.5;
          ctx.moveTo(this.leftAxisW, py);
          ctx.lineTo(this.leftAxisW + this.plotW, py);
        }
      }
      ctx.stroke();
      ctx.restore();
    }

    // Primitives `bottom` (Heatmap L2, Profils VPVR/Séance, Liquidations, Rubans de bandes Bollinger/Ichimoku).
    for (const pane of this.paneList) {
      if (pane.height <= 0) continue;
      const target = this.makeDrawTarget(ctx, this.leftAxisW, pane.top, this.plotW, pane.height);
      for (const s of pane.series) {
        if (!s.visible) continue;
        for (const prim of s.primitives) {
          prim.updateAllViews?.();
          for (const view of prim.paneViews?.() ?? []) {
            if ((view.zOrder?.() ?? 'normal') === 'bottom') {
              view.renderer()?.draw(target);
            }
          }
        }
      }
    }
  }

  // ── Calque 1 : Filigrane, Séries de Marché & Sous-Panneaux ──

  private paintMarketLayer(): void {
    const ctx = this.marketCtx;
    this.resetCtx(ctx);
    if (this.plotW <= 0) return;

    for (const pane of this.paneList) {
      if (pane.height <= 0) continue;
      ctx.save();
      ctx.beginPath();
      ctx.rect(this.leftAxisW, pane.top, this.plotW, pane.height);
      ctx.clip();
      ctx.translate(this.leftAxisW, pane.top);

      for (const wm of pane.watermarks) {
        drawTextWatermark(ctx, wm, this.plotW, pane.height);
      }

      for (const s of pane.series) {
        if (!s.visible) continue;
        const sc = s.scale();
        switch (s.type) {
          case 'Candlestick':
            drawCandlestickSeries(ctx, s.ohlc, s.opts as CandlestickSeriesOptions, this.timeline, this.timeScaleImpl, sc);
            break;
          case 'Bar':
            drawBarSeries(ctx, s.ohlc, s.opts as BarSeriesOptions, this.timeline, this.timeScaleImpl, sc);
            break;
          case 'Line':
            drawLineOrAreaSeries(ctx, s.scalar, s.opts as LineSeriesOptions, false, pane.height, this.timeline, this.timeScaleImpl, sc);
            break;
          case 'Area':
            drawLineOrAreaSeries(ctx, s.scalar, s.opts as AreaSeriesOptions, true, pane.height, this.timeline, this.timeScaleImpl, sc);
            break;
          case 'Histogram':
            drawHistogramSeries(ctx, s.scalar, s.opts as HistogramSeriesOptions, pane.height, this.timeline, this.timeScaleImpl, sc);
            break;
          case 'Baseline':
            drawBaselineSeries(ctx, s.scalar, s.opts as BaselineSeriesOptions, this.timeline, this.timeScaleImpl, sc);
            break;
        }
        if (s.markers.length) {
          drawSeriesMarkers(ctx, s.markers, pane.height, this.timeline, this.timeScaleImpl);
        }
      }
      ctx.restore();
    }

    // Séparateurs horizontaux entre panneaux (avec ligne lisible + poignée centrale au survol / glissement).
    for (let i = 1; i < this.paneList.length; i++) {
      const y = Math.round(this.paneList[i].top) + 0.5;
      const active = this.hoveredSeparator === i || (this.activeGesture?.kind === 'separator' && this.activeGesture.sepIdx === i);
      if (active) {
        ctx.fillStyle = this.opts.layout.panes.separatorHoverColor;
        ctx.fillRect(0, y - 3, this.widthPx, 6);
      }
      ctx.strokeStyle = this.opts.layout.panes.separatorColor;
      ctx.lineWidth = 1;
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(this.widthPx, y);
      ctx.stroke();
      // Léger rehaut supplémentaire pour distinguer clairement la frontière entre panneaux même sur fond sombre proche.
      ctx.strokeStyle = 'rgba(138, 155, 184, 0.16)';
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(this.widthPx, y);
      ctx.stroke();
      if (this.opts.layout.panes.enableResize && this.plotW > 80) {
        const gripW = active ? 36 : 24;
        const gx = this.leftAxisW + (this.plotW - gripW) * 0.5;
        ctx.fillStyle = active ? 'rgba(63, 184, 240, 0.85)' : 'rgba(138, 155, 184, 0.28)';
        ctx.beginPath();
        ctx.roundRect(gx, y - 1.5, gripW, 3, 1.5);
        ctx.fill();
      }
    }
  }

  // ── Calque 2 : Lignes de prix, Tracés/Primitives hautes, Axes Prix & Temps et Compte à rebours ──

  private paintObjectsLayer(timeTicks: ReturnType<HyperTimeScale['buildTicks']>): void {
    const ctx = this.objectsCtx;
    this.resetCtx(ctx);
    const font = `${this.opts.layout.fontSize}px ${this.opts.layout.fontFamily}`;
    const boldFont = `600 ${this.opts.layout.fontSize}px ${this.opts.layout.fontFamily}`;

    // 1) Lignes de prix horizontales dans chaque panneau + Primitives `normal`/`top` (tracés, niveaux HTF, blocs, HUD).
    if (this.plotW > 0) {
      for (const pane of this.paneList) {
        if (pane.height <= 0) continue;
        ctx.save();
        ctx.beginPath();
        ctx.rect(this.leftAxisW, pane.top, this.plotW, pane.height);
        ctx.clip();
        ctx.translate(this.leftAxisW, pane.top);

        for (const s of pane.series) {
          if (!s.visible) continue;
          const sc = s.scale();
          // Ligne pointillée du dernier cours (`priceLineVisible`).
          if (s.opts.priceLineVisible) {
            const badge = s.lastValueBadge();
            const y = badge ? sc.priceToCoordinate(badge.price) : null;
            if (badge && y !== null && y >= 0 && y <= pane.height) {
              ctx.strokeStyle = badge.color;
              ctx.lineWidth = s.opts.priceLineWidth;
              applyLineDash(ctx, s.opts.priceLineStyle);
              ctx.beginPath();
              ctx.moveTo(0, Math.round(y) + 0.5);
              ctx.lineTo(this.plotW, Math.round(y) + 0.5);
              ctx.stroke();
              ctx.setLineDash([]);
            }
          }
          // Lignes personnalisées (`createPriceLine` : alertes, ordres Hyperliquid, seuils RSI, limites serveur).
          for (const pl of s.priceLines) {
            const po = pl.options();
            if (po.lineVisible === false) continue;
            const y = sc.priceToCoordinate(po.price);
            if (y === null || y < -1 || y > pane.height + 1) continue;
            const py = Math.round(y) + 0.5;
            ctx.strokeStyle = po.color;
            ctx.lineWidth = po.lineWidth;
            applyLineDash(ctx, po.lineStyle);
            ctx.beginPath();
            ctx.moveTo(0, py);
            ctx.lineTo(this.plotW, py);
            ctx.stroke();
            ctx.setLineDash([]);
            if (po.title) {
              ctx.font = `500 11px ${this.opts.layout.fontFamily}`;
              const tw = ctx.measureText(po.title).width + 10;
              const pillX = Math.max(6, this.plotW - tw - 6);
              const pillY = Math.max(2, Math.min(pane.height - 18, py - 9));
              ctx.fillStyle = po.axisLabelColor ?? po.color;
              ctx.beginPath();
              ctx.roundRect(pillX, pillY, tw, 17, 3);
              ctx.fill();
              ctx.fillStyle = po.axisLabelTextColor ?? contrastInk(po.axisLabelColor ?? po.color);
              ctx.textAlign = 'left';
              ctx.textBaseline = 'middle';
              ctx.fillText(po.title, pillX + 5, pillY + 8.5);
            }
          }
        }
        ctx.restore();

        // En-tête discret OpenMarket Pro en haut à gauche des sous-panneaux (Volume, RSI, MACD, CVD, OI, Funding).
        if (pane.index > 0 && pane.height >= 40) {
          paintSubPaneHeader(ctx, pane, undefined, this.headerEnv());
        }

        // Primitives `normal` et `top` (`overlay(cv).over` : tracés statiques + interactifs + HUD).
        const target = this.makeDrawTarget(ctx, this.leftAxisW, pane.top, this.plotW, pane.height);
        for (const s of pane.series) {
          if (!s.visible) continue;
          for (const prim of s.primitives) {
            for (const view of prim.paneViews?.() ?? []) {
              if ((view.zOrder?.() ?? 'normal') !== 'bottom') {
                view.renderer()?.draw(target);
              }
            }
          }
        }
      }
    }

    // 2) Bandeau de l'axe des prix à droite (solveur anti-collision : zéro chevauchement de pastilles ni de graduations).
    if (this.rightAxisW > 0) {
      const axisX = this.leftAxisW + this.plotW;
      for (const pane of this.paneList) {
        const rScale = pane.scales.get('right');
        if (!rScale || !rScale.options().visible || pane.height <= 0) continue;

        const hasAxisCountdown =
          pane.index === 0 && pane.series.some(s => s.visible && s.primitives.some(pr => (pr.priceAxisPaneViews?.().length ?? 0) > 0));

        // Collecte les pastilles actives (séries `lastValueVisible` + `createPriceLine` explicites avec couleur/titre).
        interface AxisPill {
          rawY: number;
          boxTop: number;
          boxH: number;
          bg: string;
          fg: string;
          label: string;
          bold: boolean;
          hasSubCountdown: boolean;
          priority: number;
        }
        const pills: AxisPill[] = [];
        const subtleRefTicks: { y: number; label: string }[] = [];

        // Pastilles `lastValueVisible` (priorité maximale à la première série active du panneau).
        let primaryAssigned = false;
        for (let i = 0; i < pane.series.length; i++) {
          const s = pane.series[i];
          if (!s.visible || !s.opts.lastValueVisible || s.opts.priceScaleId !== 'right') continue;
          const badge = s.lastValueBadge();
          if (!badge) continue;
          const y = rScale.priceToCoordinate(badge.price);
          if (y === null || y < -10 || y > pane.height + 10) continue;
          const attachCountdown = !primaryAssigned && hasAxisCountdown;
          primaryAssigned = true;
          const totalH = attachCountdown ? 34 : 18;
          const clampedTop = Math.round(Math.max(1, Math.min(pane.height - totalH - 1, y - 9)));
          pills.push({
            rawY: y,
            boxTop: clampedTop,
            boxH: 18,
            bg: badge.color,
            fg: contrastInk(badge.color),
            label: badge.label,
            bold: true,
            hasSubCountdown: attachCountdown,
            priority: pills.length === 0 ? 100 : 80 - i,
          });
        }

        // Lignes `createPriceLine` : pastille pleine pour les ordres/alertes/limites nommées, graduation sobre pour les repères (ex. RSI 70/30).
        for (const s of pane.series) {
          if (!s.visible || s.opts.priceScaleId !== 'right') continue;
          for (const pl of s.priceLines) {
            const po = pl.options();
            if (!po.axisLabelVisible) continue;
            const y = rScale.priceToCoordinate(po.price);
            if (y === null || y < 2 || y > pane.height - 2) continue;
            if (!po.axisLabelColor && !po.title) {
              subtleRefTicks.push({ y, label: s.formatValue(po.price) });
            } else {
              const bgCol = po.axisLabelColor ?? po.color;
              pills.push({
                rawY: y,
                boxTop: Math.round(Math.max(1, Math.min(pane.height - 19, y - 9))),
                boxH: 18,
                bg: bgCol,
                fg: po.axisLabelTextColor ?? contrastInk(bgCol),
                label: s.formatValue(po.price),
                bold: false,
                hasSubCountdown: false,
                priority: 50,
              });
            }
          }
        }

        // Solveur vertical anti-chevauchement : écarte proprement deux pastilles voisines (ex. MACD + Signal) sans dépasser le panneau.
        pills.sort((a, b) => a.boxTop - b.boxTop);
        for (let pass = 0; pass < 3; pass++) {
          for (let i = 1; i < pills.length; i++) {
            const prev = pills[i - 1];
            const cur = pills[i];
            const prevBottom = prev.boxTop + (prev.hasSubCountdown ? 34 : prev.boxH) + 1;
            if (cur.boxTop < prevBottom) {
              if (prev.priority >= cur.priority) {
                cur.boxTop = Math.min(pane.height - cur.boxH - 1, prevBottom);
              } else {
                prev.boxTop = Math.max(1, cur.boxTop - (prev.hasSubCountdown ? 34 : prev.boxH) - 1);
              }
            }
          }
          for (let i = pills.length - 2; i >= 0; i--) {
            const prev = pills[i];
            const next = pills[i + 1];
            const prevH = prev.hasSubCountdown ? 34 : prev.boxH;
            if (prev.boxTop + prevH + 1 > next.boxTop) {
              prev.boxTop = Math.max(1, next.boxTop - prevH - 1);
            }
          }
        }

        // Intervalles Y occupés par les pastilles (pour masquer toute graduation grise sous-jacente qui serait coupée).
        const occupied: [number, number][] = pills.map(p => [p.boxTop - 7, p.boxTop + (p.hasSubCountdown ? 34 : p.boxH) + 7]);
        const isFreeY = (y: number) => !occupied.some(([lo, hi]) => y >= lo && y <= hi);

        ctx.save();
        ctx.beginPath();
        ctx.rect(axisX, pane.top, this.rightAxisW, pane.height);
        ctx.clip();

        if (rScale.options().borderVisible) {
          ctx.strokeStyle = rScale.options().borderColor;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(axisX + 0.5, pane.top);
          ctx.lineTo(axisX + 0.5, pane.top + pane.height);
          ctx.stroke();
        }

        // Graduations de la grille filtrées contre les collisions.
        const primary = pane.series.find(s => s.visible && s.opts.priceScaleId === 'right');
        const ticks = rScale.buildTicks(primary, this.opts.localization.priceFormatter);
        ctx.font = font;
        ctx.fillStyle = rScale.options().textColor ?? this.opts.layout.textColor;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        for (const t of ticks) {
          if (!isFreeY(t.y)) continue;
          if (subtleRefTicks.some(r => Math.abs(r.y - t.y) < 11)) continue;
          ctx.fillText(t.label, axisX + 6, pane.top + t.y);
        }

        // Repères d'oscillateurs sobres (ex. 70 / 30 sur le RSI, 0 sur le MACD) sans bloc gris massif.
        for (const ref of subtleRefTicks) {
          if (!isFreeY(ref.y)) continue;
          ctx.fillText(ref.label, axisX + 6, pane.top + ref.y);
        }

        // Dessin des pastilles résolues (les moins prioritaires d'abord).
        const drawOrder = [...pills].sort((a, b) => a.priority - b.priority);
        for (const p of drawOrder) {
          const topGlobal = pane.top + p.boxTop;
          ctx.fillStyle = p.bg;
          ctx.beginPath();
          const radii: number | [number, number, number, number] = p.hasSubCountdown ? [3, 3, 0, 0] : 3;
          ctx.roundRect(axisX + 2, topGlobal, Math.max(10, this.rightAxisW - 4), p.boxH, radii);
          ctx.fill();
          ctx.fillStyle = p.fg;
          ctx.font = p.bold ? boldFont : `500 11px ${this.opts.layout.fontFamily}`;
          ctx.fillText(p.label, axisX + 6, topGlobal + p.boxH * 0.5);
        }
        ctx.restore();

        // Primitives d'axe des prix (`overlay(cv).axis` -> `drawCountdown` soudé sous la pastille du prix).
        const axisTarget = this.makeDrawTarget(ctx, axisX, pane.top, this.rightAxisW, pane.height);
        for (const s of pane.series) {
          if (!s.visible) continue;
          for (const prim of s.primitives) {
            for (const view of prim.priceAxisPaneViews?.() ?? []) {
              view.renderer()?.draw(axisTarget);
            }
          }
        }
      }
    }

    // 3) Bandeau de l'axe temporel en bas.
    if (this.opts.timeScale.visible && this.plotW > 0) {
      const timeTop = this.heightPx - TIME_AXIS_HEIGHT;
      ctx.save();
      ctx.beginPath();
      ctx.rect(this.leftAxisW, timeTop, this.plotW, TIME_AXIS_HEIGHT);
      ctx.clip();

      if (this.opts.timeScale.borderVisible) {
        ctx.strokeStyle = this.opts.timeScale.borderColor;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, timeTop + 0.5);
        ctx.lineTo(this.widthPx, timeTop + 0.5);
        ctx.stroke();
      }

      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = this.opts.layout.textColor;
      for (const tick of timeTicks) {
        ctx.font = tick.major ? boldFont : font;
        ctx.fillText(tick.label, this.leftAxisW + tick.x, timeTop + TIME_AXIS_HEIGHT * 0.5);
      }
      ctx.restore();
    }
  }

  // ── Calque 3 : Réticule interactif, marqueurs de survol & étiquettes curseur (< 0,4 ms) ──

  private paintOverlayLayer(): void {
    const ctx = this.overlayCtx;
    const ch = this.crosshairState;
    if (!ch.visible || this.opts.crosshair.mode === CrosshairMode.Hidden || this.plotW <= 0) {
      // Réticule absent (défilement au doigt, flux en direct sans survol) : le calque est effacé une fois, puis
      // laissé tel quel. L'effacer à chaque image obligeait la carte graphique à recomposer un plein écran vide.
      if (this.overlayInk) {
        this.resetCtx(ctx);
        this.overlayInk = false;
      }
      return;
    }
    this.resetCtx(ctx);
    this.overlayInk = true;

    const totalPanesH = this.paneList.reduce((acc, p) => acc + p.height, 0);
    const vx = Math.round(this.leftAxisW + ch.x) + 0.5;
    const vOpts = this.opts.crosshair.vertLine;
    const hOpts = this.opts.crosshair.horzLine;

    // Ligne verticale du réticule à travers tous les panneaux.
    if (vOpts.visible && vx >= this.leftAxisW && vx <= this.leftAxisW + this.plotW) {
      ctx.save();
      ctx.strokeStyle = vOpts.color;
      ctx.lineWidth = vOpts.width;
      applyLineDash(ctx, vOpts.style);
      ctx.beginPath();
      ctx.moveTo(vx, 0);
      ctx.lineTo(vx, totalPanesH);
      ctx.stroke();
      ctx.restore();
    }

    const activePane = this.paneList[ch.paneIndex];
    // Ligne horizontale dans le panneau survolé.
    if (hOpts.visible && activePane && ch.y >= activePane.top && ch.y <= activePane.top + activePane.height) {
      const hy = Math.round(ch.y) + 0.5;
      ctx.save();
      ctx.strokeStyle = hOpts.color;
      ctx.lineWidth = hOpts.width;
      applyLineDash(ctx, hOpts.style);
      ctx.beginPath();
      ctx.moveTo(this.leftAxisW, hy);
      ctx.lineTo(this.leftAxisW + this.plotW, hy);
      ctx.stroke();
      ctx.restore();
    }

    // Marqueurs circulaires sur les séries scalaires à l'instant survolé.
    if (ch.time !== undefined) {
      const mx = this.timeScaleImpl.timeToCoordinate(ch.time);
      if (mx !== null && mx >= 0 && mx <= this.plotW) {
        for (const pane of this.paneList) {
          for (const s of pane.series) {
            if (!s.visible || s.isOhlc() || s.type === 'Histogram') continue;
            const so = s.opts as LineSeriesOptions | AreaSeriesOptions | BaselineSeriesOptions;
            if (!so.crosshairMarkerVisible) continue;
            const hit = s.valueAtTime(ch.time);
            if (!hit) continue;
            const my = s.priceToCoordinate(hit.price);
            if (my === null || my < 0 || my > pane.height) continue;
            const fillCol =
              'lineColor' in so
                ? so.lineColor
                : 'topLineColor' in so
                  ? hit.price >= so.baseValue.price
                    ? so.topLineColor
                    : so.bottomLineColor
                  : so.color;
            if (!fillCol || fillCol === 'transparent' || fillCol === 'rgba(0, 0, 0, 0)') continue;
            ctx.beginPath();
            ctx.arc(this.leftAxisW + mx, pane.top + my, so.crosshairMarkerRadius, 0, Math.PI * 2);
            ctx.fillStyle = fillCol;
            ctx.fill();
            ctx.lineWidth = 1.5;
            ctx.strokeStyle = so.crosshairMarkerBorderColor || '#141A28';
            ctx.stroke();
          }
        }
      }
    }

    // Au survol, met à jour en temps réel (< 0,05 ms sur Calque 3) les valeurs d'en-tête des sous-panneaux.
    if (ch.time !== undefined) {
      for (const pane of this.paneList) {
        if (pane.index > 0 && pane.height >= 40) {
          paintSubPaneHeader(ctx, pane, ch.time, this.headerEnv());
        }
      }
    }

    const labelFont = `500 ${this.opts.layout.fontSize}px ${this.opts.layout.fontFamily}`;

    // Pastille de prix sur l'axe de droite du panneau survolé.
    if (hOpts.visible && hOpts.labelVisible && activePane && this.rightAxisW > 0) {
      const rScale = activePane.scales.get('right');
      const localY = ch.y - activePane.top;
      const pVal = rScale?.coordinateToPrice(localY) ?? null;
      if (rScale && rScale.options().visible && pVal !== null && localY >= 0 && localY <= activePane.height) {
        const primary = activePane.series.find(s => s.visible && s.opts.priceScaleId === 'right');
        const txt = this.opts.localization.priceFormatter
          ? this.opts.localization.priceFormatter(pVal)
          : primary
            ? primary.formatValue(pVal)
            : pVal.toFixed(2);
        const axisX = this.leftAxisW + this.plotW;
        const top = Math.round(Math.max(activePane.top, Math.min(activePane.top + activePane.height - 19, ch.y - 9.5)));
        const chartBg = this.opts.layout.background;
        if (chartBg.type === ColorType.Solid && chartBg.color && chartBg.color !== 'transparent') {
          ctx.fillStyle = chartBg.color;
          ctx.fillRect(axisX, Math.max(activePane.top, top - 3), this.rightAxisW, 25);
        }
        const bgCol = hOpts.labelBackgroundColor || '#2a3245';
        ctx.fillStyle = bgCol;
        ctx.beginPath();
        ctx.roundRect(axisX + 2, top, Math.max(10, this.rightAxisW - 4), 19, 3);
        ctx.fill();
        ctx.fillStyle = contrastInk(bgCol);
        ctx.font = labelFont;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(txt, axisX + 6, top + 9.5);
      }
    }

    // Pastille de date/heure sur l'axe du temps.
    if (vOpts.visible && vOpts.labelVisible && this.opts.timeScale.visible && ch.time !== undefined) {
      const tFmt = this.opts.localization.timeFormatter;
      const txt = tFmt ? tFmt(ch.time) : formatCrosshairStamp(ch.time, this.opts.localization.locale);
      ctx.font = labelFont;
      const pw = Math.ceil(ctx.measureText(txt).width) + 14;
      const px = Math.max(this.leftAxisW, Math.min(this.leftAxisW + this.plotW - pw, this.leftAxisW + ch.x - pw * 0.5));
      const timeTop = this.heightPx - TIME_AXIS_HEIGHT;
      const chartBg = this.opts.layout.background;
      if (chartBg.type === ColorType.Solid && chartBg.color && chartBg.color !== 'transparent') {
        const maskX = Math.max(this.leftAxisW, px - 6);
        const maskW = Math.min(this.leftAxisW + this.plotW - maskX, pw + 12);
        ctx.fillStyle = chartBg.color;
        ctx.fillRect(maskX, timeTop + 1, maskW, TIME_AXIS_HEIGHT - 2);
      }
      const bgCol = vOpts.labelBackgroundColor || '#2a3245';
      ctx.fillStyle = bgCol;
      ctx.beginPath();
      ctx.roundRect(px, timeTop + 2, pw, TIME_AXIS_HEIGHT - 4, 3);
      ctx.fill();
      ctx.fillStyle = contrastInk(bgCol);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(txt, px + pw * 0.5, timeTop + TIME_AXIS_HEIGHT * 0.5);
    }
  }

  // ── Gestion complète des gestes Souris, Molette, Pinch 2 doigts & Axes ──

  private bindInteractions(): void {
    const el = this.rootEl;
    // Tous les écouteurs portent le même signal : `remove()` les retire d'un seul geste (aucun ne survit au graphique).
    const signal = this.listeners.signal;
    const on = <K extends keyof HTMLElementEventMap>(
      type: K,
      fn: (e: HTMLElementEventMap[K]) => void,
      opts?: AddEventListenerOptions,
    ): void => el.addEventListener(type, fn, { ...opts, signal });

    const coordsOf = (e: MouseEvent | PointerEvent | WheelEvent) => {
      const rect = el.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    };

    const separatorAtY = (y: number): number => {
      if (!this.opts.layout.panes.enableResize) return -1;
      for (let i = 1; i < this.paneList.length; i++) {
        if (Math.abs(y - this.paneList[i].top) <= SEPARATOR_HIT_PX) return i;
      }
      return -1;
    };

    const paneAtY = (y: number): InternalPane | null => {
      for (const p of this.paneList) {
        if (y >= p.top && y <= p.top + p.height) return p;
      }
      return null;
    };

    // Zoom molette / trackpad ancré sous le pointeur.
    on(
      'wheel',
      e => {
        const allowWheelScale =
          typeof this.opts.handleScale === 'boolean' ? this.opts.handleScale : (this.opts.handleScale.mouseWheel ?? true);
        const allowWheelScroll =
          typeof this.opts.handleScroll === 'boolean' ? this.opts.handleScroll : (this.opts.handleScroll.mouseWheel ?? false);
        if (!allowWheelScale && !allowWheelScroll) return;
        if (this.timeline.length === 0) return;
        e.preventDefault();
        const { x, y } = coordsOf(e);
        const plotX = x - this.leftAxisW;

        // Molette sur l'axe des prix : zoom vertical de l'échelle.
        if (x > this.leftAxisW + this.plotW && allowWheelScale) {
          const p = paneAtY(y);
          const sc = p?.scales.get('right');
          if (sc) sc.zoomByAxisDrag(e.deltaY * 0.4);
          return;
        }
        if (plotX < 0 || plotX > this.plotW) return;

        // Défilement horizontal trackpad (`deltaX`) vs zoom molette (`deltaY`).
        if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && Math.abs(e.deltaX) > 1) {
          this.timeScaleImpl.panByPixels(-e.deltaX);
          return;
        }
        if (allowWheelScale && e.deltaY !== 0) {
          const modeFactor = e.deltaMode === 1 ? 28 : e.deltaMode === 2 ? 120 : 1;
          const dy = e.deltaY * modeFactor;
          const factor = Math.exp(-dy * 0.0018);
          // Molette à crans (souris) : zoom amorti. Pavé tactile et pincement (`ctrlKey`, petits pas continus) :
          // appliqué tel quel, le geste est déjà progressif.
          if (e.ctrlKey || Math.abs(dy) < 40) this.timeScaleImpl.zoomAtCoordinate(plotX, factor);
          else this.timeScaleImpl.zoomSmoothAt(plotX, factor);
        } else if (allowWheelScroll && e.deltaY !== 0) {
          this.timeScaleImpl.panByPixels(-e.deltaY);
        }
      },
      { passive: false },
    );

    // Clavier, quand le graphique a le focus (Tab ou clic) : ← → défilent (Maj : plus vite), + − ou ↑ ↓ zooment
    // autour du bord droit, Début remonte au début de l'historique chargé, Fin revient au direct. Sans touche de
    // modification : Alt, Ctrl et Cmd restent aux raccourcis de l'application.
    on('keydown', e => {
      if (e.target !== el || e.altKey || e.ctrlKey || e.metaKey || this.timeline.length === 0) return;
      const ts = this.timeScaleImpl;
      const bars = Math.max(1, Math.round((e.shiftKey ? 0.5 : 0.1) * (this.plotW / ts.options().barSpacing)));
      switch (e.key) {
        case 'ArrowLeft':
          ts.scrollToPosition(ts.scrollTarget() - bars, true);
          break;
        case 'ArrowRight':
          ts.scrollToPosition(ts.scrollTarget() + bars, true);
          break;
        case 'ArrowUp':
        case '+':
        case '=':
          ts.zoomSmoothAt(this.plotW, 1.25);
          break;
        case 'ArrowDown':
        case '-':
          ts.zoomSmoothAt(this.plotW, 0.8);
          break;
        case 'Home':
          ts.scrollToPosition(this.plotW / ts.options().barSpacing - this.timeline.length, true);
          break;
        case 'End':
          ts.scrollToRealTime();
          break;
        default:
          return;
      }
      e.preventDefault();
    });

    // Double-clic sur l'axe des prix ou l'axe du temps : retour immédiat à l'auto-scale / fit.
    on('dblclick', e => {
      const { x, y } = coordsOf(e);
      const resetCfg =
        typeof this.opts.handleScale === 'boolean' ? this.opts.handleScale : (this.opts.handleScale.axisDoubleClickReset ?? true);
      const allowPriceReset = typeof resetCfg === 'boolean' ? resetCfg : (resetCfg.price ?? true);
      const allowTimeReset = typeof resetCfg === 'boolean' ? resetCfg : (resetCfg.time ?? true);

      if (allowPriceReset && x > this.leftAxisW + this.plotW) {
        const p = paneAtY(y);
        const sc = p?.scales.get('right');
        if (sc) sc.applyOptions({ autoScale: true });
      } else if (allowTimeReset && this.opts.timeScale.visible && y > this.heightPx - TIME_AXIS_HEIGHT) {
        this.timeScaleImpl.scrollToRealTime();
      }
    });

    on('pointerdown', e => {
      if (e.pointerType === 'touch') {
        const pt = coordsOf(e);
        this.activeTouches.set(e.pointerId, pt);
        if (this.activeTouches.size === 2) {
          const pts = [...this.activeTouches.values()];
          this.lastPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
          this.activeGesture = null;
          this.timeScaleImpl.stopInertia();
          return;
        }
      }
      if (e.button !== 0 && e.pointerType === 'mouse') return;

      this.timeScaleImpl.stopInertia();
      this.timeScaleImpl.stopGlide();
      const { x, y } = coordsOf(e);

      // 1) Séparateur inter-panneaux.
      const sep = separatorAtY(y);
      if (sep > 0 && x <= this.widthPx) {
        e.preventDefault();
        el.setPointerCapture(e.pointerId);
        this.activeGesture = { kind: 'separator', pointerId: e.pointerId, sepIdx: sep, lastY: y };
        return;
      }

      // 2) Glissement vertical sur l'axe des prix à droite.
      const axisDragCfg =
        typeof this.opts.handleScale === 'boolean' ? this.opts.handleScale : (this.opts.handleScale.axisPressedMouseMove ?? true);
      const allowPriceAxis = typeof axisDragCfg === 'boolean' ? axisDragCfg : (axisDragCfg.price ?? true);
      const allowTimeAxis = typeof axisDragCfg === 'boolean' ? axisDragCfg : (axisDragCfg.time ?? true);

      if (x > this.leftAxisW + this.plotW) {
        if (!allowPriceAxis) return;
        const p = paneAtY(y);
        const sc = p?.scales.get('right');
        if (sc) {
          e.preventDefault();
          el.setPointerCapture(e.pointerId);
          this.activeGesture = { kind: 'price-axis', pointerId: e.pointerId, lastY: y, scale: sc };
        }
        return;
      }

      // 3) Glissement horizontal sur l'axe du temps en bas.
      if (this.opts.timeScale.visible && y > this.heightPx - TIME_AXIS_HEIGHT) {
        if (!allowTimeAxis) return;
        e.preventDefault();
        el.setPointerCapture(e.pointerId);
        this.activeGesture = { kind: 'time-axis', pointerId: e.pointerId, lastX: x };
        return;
      }

      // 4) Pan inertiel dans la zone de tracé (capture différée au-delà de 3 px pour laisser passer les clics simples).
      const allowPan =
        typeof this.opts.handleScroll === 'boolean'
          ? this.opts.handleScroll
          : e.pointerType === 'touch'
            ? (this.opts.handleScroll.horzTouchDrag ?? true)
            : (this.opts.handleScroll.pressedMouseMove ?? true);
      if (!allowPan) return;
      const pane = paneAtY(y);
      this.activeGesture = {
        kind: 'pan',
        pointerId: e.pointerId,
        startX: x,
        startY: y,
        lastX: x,
        lastY: y,
        lastTs: performance.now(),
        vx: 0,
        started: false,
        paneIdx: pane?.index ?? 0,
      };
    });

    on('pointermove', e => {
      const { x, y } = coordsOf(e);

      // Pinch à deux doigts sur écran tactile.
      if (e.pointerType === 'touch' && this.activeTouches.has(e.pointerId)) {
        this.activeTouches.set(e.pointerId, { x, y });
        if (this.activeTouches.size === 2) {
          const allowPinch = typeof this.opts.handleScale === 'boolean' ? this.opts.handleScale : (this.opts.handleScale.pinch ?? true);
          if (allowPinch) {
            const pts = [...this.activeTouches.values()];
            const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
            if (this.lastPinchDist > 8 && dist > 8) {
              const midX = (pts[0].x + pts[1].x) * 0.5 - this.leftAxisW;
              this.timeScaleImpl.zoomAtCoordinate(Math.max(0, Math.min(this.plotW, midX)), dist / this.lastPinchDist);
            }
            this.lastPinchDist = dist;
          }
          return;
        }
      }

      const g = this.activeGesture;
      if (g && g.pointerId === e.pointerId) {
        if (g.kind === 'separator') {
          const dy = y - g.lastY;
          g.lastY = y;
          this.resizeSeparatorBy(g.sepIdx, dy);
          return;
        }
        if (g.kind === 'price-axis') {
          const dy = y - g.lastY;
          g.lastY = y;
          g.scale.zoomByAxisDrag(dy);
          return;
        }
        if (g.kind === 'time-axis') {
          const dx = x - g.lastX;
          g.lastX = x;
          this.timeScaleImpl.zoomAtCoordinate(this.plotW, Math.exp(-dx * 0.005));
          return;
        }
        if (g.kind === 'pan') {
          if (!g.started && Math.hypot(x - g.startX, y - g.startY) > 3) {
            g.started = true;
            try {
              el.setPointerCapture(e.pointerId);
            } catch {
              // Ignoré dans les environnements synthétiques sans pointerId actif.
            }
          }
          if (g.started) {
            const now = performance.now();
            const dt = Math.max(1, now - g.lastTs);
            const dx = x - g.lastX;
            const dy = y - g.lastY;
            const instVx = dx / dt;
            g.vx = g.vx * 0.35 + instVx * 0.65;
            g.lastX = x;
            g.lastY = y;
            g.lastTs = now;
            this.timeScaleImpl.panByPixels(dx);
            const pane = this.paneList[g.paneIdx];
            const sc = pane?.scales.get('right');
            const allowVertTouch =
              e.pointerType !== 'touch' ||
              (typeof this.opts.handleScroll === 'boolean' ? this.opts.handleScroll : (this.opts.handleScroll.vertTouchDrag ?? true));
            if (sc && !sc.options().autoScale && allowVertTouch && dy !== 0) {
              sc.panByPixels(dy);
            }
            this.updateCrosshairFromPointer(x, y);
            return;
          }
        }
      }

      // Survol libre : curseur de redimensionnement inter-panneaux ou d'axes, et mise à jour du réticule.
      const sep = x <= this.widthPx ? separatorAtY(y) : -1;
      if (sep !== this.hoveredSeparator) {
        this.hoveredSeparator = sep;
        this.markDirty(Dirty.Market);
      }
      if (sep > 0) {
        el.style.cursor = 'row-resize';
      } else if (x > this.leftAxisW + this.plotW && y < this.heightPx - (this.opts.timeScale.visible ? TIME_AXIS_HEIGHT : 0)) {
        el.style.cursor = 'ns-resize';
      } else if (
        this.opts.timeScale.visible &&
        y >= this.heightPx - TIME_AXIS_HEIGHT &&
        x >= this.leftAxisW &&
        x <= this.leftAxisW + this.plotW
      ) {
        el.style.cursor = 'ew-resize';
      } else if (el.style.cursor === 'row-resize' || el.style.cursor === 'ns-resize' || el.style.cursor === 'ew-resize') {
        el.style.cursor = '';
      }

      this.updateCrosshairFromPointer(x, y);
    });

    const endGesture = (e: PointerEvent) => {
      if (e.pointerType === 'touch') {
        this.activeTouches.delete(e.pointerId);
        if (this.activeTouches.size < 2) this.lastPinchDist = 0;
      }
      const g = this.activeGesture;
      if (!g || g.pointerId !== e.pointerId) return;
      this.activeGesture = null;
      if (g.kind === 'pan') {
        const now = performance.now();
        if (g.started && now - g.lastTs < 70 && Math.abs(g.vx) > 0.12) {
          this.timeScaleImpl.startInertia(g.vx, now);
          this.scheduleFrame();
        } else if (!g.started && e.type === 'pointerup' && this.clickListeners.size > 0) {
          const { x, y } = coordsOf(e);
          const params = this.buildMouseParams(x, y);
          if (params) for (const fn of [...this.clickListeners]) fn(params);
        }
      }
    };

    on('pointerup', endGesture);
    on('pointercancel', endGesture);
    on('pointerleave', () => {
      if (this.hoveredSeparator !== -1) {
        this.hoveredSeparator = -1;
        this.markDirty(Dirty.Market);
      }
      if (this.crosshairState.visible) {
        this.crosshairState = { visible: false, x: 0, y: 0, paneIndex: 0, forced: false };
        this.markDirty(Dirty.Overlay);
        const empty: MouseEventParams = { seriesData: new Map() };
        for (const fn of [...this.crosshairListeners]) fn(empty);
      }
    });
  }

  private resizeSeparatorBy(sepIdx: number, dy: number): void {
    const above = this.paneList[sepIdx - 1];
    const below = this.paneList[sepIdx];
    if (!above || !below || dy === 0) return;
    const clamped = Math.max(-(above.height - MIN_PANE_HEIGHT), Math.min(below.height - MIN_PANE_HEIGHT, dy));
    if (clamped === 0) return;
    const sumH = above.height + below.height;
    const sumS = above.getStretchFactor() + below.getStretchFactor();
    const nextAboveH = above.height + clamped;
    const nextBelowH = below.height - clamped;
    above.setStretchFactor((sumS * nextAboveH) / sumH);
    below.setStretchFactor((sumS * nextBelowH) / sumH);
    this.markDirty(Dirty.Layout | Dirty.Bg | Dirty.Market | Dirty.Objects | Dirty.Overlay);
  }

  private updateCrosshairFromPointer(x: number, y: number): void {
    const plotX = x - this.leftAxisW;
    const totalPanesH = this.paneList.reduce((acc, p) => acc + p.height, 0);
    if (plotX < 0 || plotX > this.plotW || y < 0 || y > totalPanesH) {
      if (this.crosshairState.visible) {
        this.crosshairState = { visible: false, x: 0, y: 0, paneIndex: 0, forced: false };
        this.markDirty(Dirty.Overlay);
        const empty: MouseEventParams = { seriesData: new Map() };
        for (const fn of [...this.crosshairListeners]) fn(empty);
      }
      return;
    }

    let pane = this.paneList[0];
    for (const p of this.paneList) {
      if (y >= p.top && y <= p.top + p.height) {
        pane = p;
        break;
      }
    }

    const logicalRaw = this.timeScaleImpl.coordinateToLogical(plotX);
    const snappedLogical = logicalRaw !== null ? Math.round(logicalRaw) : undefined;
    const time =
      snappedLogical !== undefined && snappedLogical >= 0 && snappedLogical < this.timeline.length
        ? this.timeline.times[snappedLogical]
        : snappedLogical !== undefined
          ? (this.timeline.timeAtLogical(snappedLogical) ?? undefined)
          : undefined;
    const snappedPlotX = snappedLogical !== undefined ? (this.timeScaleImpl.logicalToCoordinate(snappedLogical) ?? plotX) : plotX;

    let finalY = y;
    if (this.opts.crosshair.mode === CrosshairMode.Magnet && time !== undefined && pane.series.length > 0) {
      const primary = pane.series.find(s => s.visible);
      const hit = primary?.valueAtTime(time);
      const py = hit && primary ? primary.priceToCoordinate(hit.price) : null;
      if (py !== null) finalY = pane.top + py;
    }

    this.crosshairState = {
      visible: true,
      x: snappedPlotX,
      y: finalY,
      paneIndex: pane.index,
      time,
      logical: snappedLogical,
      forced: false,
    };
    this.markDirty(Dirty.Overlay);

    if (this.crosshairListeners.size > 0) {
      const params = this.buildMouseParams(x, y, pane, time, snappedLogical);
      if (params) {
        for (const fn of [...this.crosshairListeners]) fn(params);
      }
    }
  }

  private buildMouseParams(
    x: number,
    y: number,
    paneOverride?: InternalPane,
    timeOverride?: number,
    logicalOverride?: number,
  ): MouseEventParams | null {
    const plotX = x - this.leftAxisW;
    if (plotX < 0 || plotX > this.plotW) return null;
    let pane = paneOverride;
    if (!pane) {
      for (const p of this.paneList) {
        if (y >= p.top && y <= p.top + p.height) {
          pane = p;
          break;
        }
      }
    }
    if (!pane) return null;
    const logical =
      logicalOverride ??
      (this.timeScaleImpl.coordinateToLogical(plotX) !== null ? Math.round(this.timeScaleImpl.coordinateToLogical(plotX)!) : undefined);
    const time =
      timeOverride ?? (logical !== undefined && logical >= 0 && logical < this.timeline.length ? this.timeline.times[logical] : undefined);
    const seriesData = new Map<ISeriesApi<SeriesType>, unknown>();
    if (time !== undefined) {
      for (const p of this.paneList) {
        for (const s of p.series) {
          const hit = s.valueAtTime(time);
          if (hit) seriesData.set(s, hit.raw);
        }
      }
    }
    return {
      time,
      logical,
      point: { x: plotX, y: y - pane.top },
      paneIndex: pane.index,
      seriesData,
    };
  }
}

export function createChart(container: HTMLElement, options?: DeepPartial<ChartOptions>): IChartApi {
  return new HyperChartImpl(container, options);
}

export function createTextWatermark<T = Time>(pane: IPaneApi, initialOptions: TextWatermarkOptions): ITextWatermarkPluginApi<T> {
  const internalPane = pane as InternalPane;
  const host = (internalPane as unknown as { host: HyperChartImpl }).host;
  const state: TextWatermarkOptions = {
    visible: initialOptions.visible ?? true,
    horzAlign: initialOptions.horzAlign ?? 'center',
    vertAlign: initialOptions.vertAlign ?? 'center',
    lines: initialOptions.lines.map(l => ({ ...l })),
  };
  internalPane.watermarks.push(state);
  host.markDirty(Dirty.Market);
  return {
    applyOptions(patch: DeepPartial<TextWatermarkOptions>): void {
      if (patch.visible !== undefined) state.visible = patch.visible;
      if (patch.horzAlign !== undefined) state.horzAlign = patch.horzAlign;
      if (patch.vertAlign !== undefined) state.vertAlign = patch.vertAlign;
      if (patch.lines) {
        state.lines = patch.lines
          .filter((l): l is NonNullable<typeof l> => !!l)
          .map(l => ({
            text: l.text ?? '',
            color: l.color ?? '#8a9296',
            fontSize: l.fontSize ?? 24,
            fontStyle: l.fontStyle,
            fontFamily: l.fontFamily,
          }));
      }
      host.markDirty(Dirty.Market);
    },
    detach(): void {
      const idx = internalPane.watermarks.indexOf(state);
      if (idx >= 0) {
        internalPane.watermarks.splice(idx, 1);
        host.markDirty(Dirty.Market);
      }
    },
  };
}

export function createSeriesMarkers<T = Time>(series: ISeriesApi<SeriesType>, markers: SeriesMarker<T>[] = []): ISeriesMarkersPluginApi<T> {
  const internal = series as InternalSeries<SeriesType>;
  const host = (internal as unknown as { host: HyperChartImpl }).host;
  internal.markers = (markers as unknown as SeriesMarker<Time>[]).slice();
  host.markDirty(Dirty.Market);
  return {
    setMarkers(next: SeriesMarker<T>[]): void {
      internal.markers = (next as unknown as SeriesMarker<Time>[]).slice();
      host.markDirty(Dirty.Market);
    },
    markers(): readonly SeriesMarker<T>[] {
      return internal.markers as unknown as readonly SeriesMarker<T>[];
    },
    detach(): void {
      internal.markers = [];
      host.markDirty(Dirty.Market);
    },
  };
}

// Réexporte aussi lowerBoundF64 si utile pour des extensions futures.
export { lowerBoundF64 };
