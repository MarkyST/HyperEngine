// Modèle du graphique : séries (données colonnaires, options, lignes de prix, primitives) et panneaux (échelles).
// Extrait de hyper-chart.ts (audit du 29/11/2026) : le compositeur ne garde que la mise en page, le rendu et les gestes.

import { Dirty } from './dirty';
import type { HyperChartImpl } from './hyper-chart';
import { binarySearchF64, ColumnarOhlcStore, ColumnarScalarStore, lowerBoundF64 } from './columnar-data';
import { HyperPriceScale, type SeriesAutoscaleSource } from './scales-and-camera';
import { visibleLocalSpan } from './series-renderers';
import {
  type AreaSeriesOptions,
  type AutoscaleInfo,
  type BarSeriesOptions,
  type BaselineData,
  type BaselineSeriesOptions,
  type CandlestickSeriesOptions,
  type HistogramSeriesOptions,
  type IPaneApi,
  type IPriceLine,
  type IPriceScaleApi,
  type ISeriesApi,
  type ISeriesPrimitive,
  type LineSeriesOptions,
  LineStyle,
  LineType,
  type OhlcData,
  type PriceFormat,
  type PriceLineOptions,
  type SeriesDataItemTypeMap,
  type SeriesMarker,
  type SeriesOptionsMap,
  type SeriesPartialOptionsMap,
  type SeriesType,
  type SingleValueData,
  type TextWatermarkOptions,
  type Time,
  type WhitespaceData,
} from './types';

export function contrastInk(bgColor: string): string {
  const m = /^#([0-9a-f]{6})$/i.exec(bgColor.trim());
  if (m) {
    const n = parseInt(m[1], 16);
    const r = (n >> 16) & 255;
    const g = (n >> 8) & 255;
    const b = n & 255;
    return 0.299 * r + 0.587 * g + 0.114 * b > 152 ? '#0b1018' : '#f4f7fb';
  }
  const rgba = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(bgColor.trim());
  if (rgba) {
    const r = Number(rgba[1]);
    const g = Number(rgba[2]);
    const b = Number(rgba[3]);
    return 0.299 * r + 0.587 * g + 0.114 * b > 152 ? '#0b1018' : '#f4f7fb';
  }
  return '#f4f7fb';
}

export function formatByPriceFormat(pf: PriceFormat, value: number): string {
  if (!Number.isFinite(value)) return '';
  if (pf.type === 'custom') return pf.formatter(value);
  if (pf.type === 'volume') {
    const abs = Math.abs(value);
    if (abs >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
    if (abs >= 1e6) return `${(value / 1e6).toFixed(2)}M`;
    if (abs >= 1e3) return `${(value / 1e3).toFixed(1)}K`;
    return value.toFixed(pf.precision ?? 0);
  }
  const prec = pf.precision ?? (pf.minMove && pf.minMove < 1 ? Math.max(0, Math.round(-Math.log10(pf.minMove))) : 2);
  if (pf.type === 'percent') return `${value.toFixed(prec)}%`;
  return value.toFixed(Math.min(12, Math.max(0, prec)));
}

export function defaultSeriesOptions<T extends SeriesType>(type: T): SeriesOptionsMap[T] {
  const common = {
    title: '',
    visible: true,
    priceScaleId: 'right',
    priceFormat: { type: 'price' as const, precision: 2, minMove: 0.01 },
    lastValueVisible: true,
    priceLineVisible: true,
    priceLineWidth: 1 as const,
    priceLineColor: '',
    priceLineStyle: LineStyle.Dotted,
  };
  switch (type) {
    case 'Candlestick':
      return {
        ...common,
        upColor: '#2FD6A8',
        downColor: '#FF5C7A',
        wickVisible: true,
        wickUpColor: '#2FD6A8',
        wickDownColor: '#FF5C7A',
        borderVisible: true,
        borderUpColor: '#2FD6A8',
        borderDownColor: '#FF5C7A',
      } as SeriesOptionsMap[T];
    case 'Bar':
      return {
        ...common,
        upColor: '#2FD6A8',
        downColor: '#FF5C7A',
        thinBars: true,
        openVisible: true,
      } as SeriesOptionsMap[T];
    case 'Line':
      return {
        ...common,
        color: '#4DA3FF',
        lineStyle: LineStyle.Solid,
        lineWidth: 2,
        lineType: LineType.Simple,
        lineVisible: true,
        pointMarkersVisible: false,
        crosshairMarkerVisible: true,
        crosshairMarkerRadius: 4,
        crosshairMarkerBorderColor: '#141A28',
        crosshairMarkerBackgroundColor: '',
      } as SeriesOptionsMap[T];
    case 'Area':
      return {
        ...common,
        topColor: 'rgba(77, 163, 255, 0.28)',
        bottomColor: 'rgba(77, 163, 255, 0.02)',
        lineColor: '#4DA3FF',
        lineStyle: LineStyle.Solid,
        lineWidth: 2,
        lineType: LineType.Simple,
        lineVisible: true,
        crosshairMarkerVisible: true,
        crosshairMarkerRadius: 4,
        crosshairMarkerBorderColor: '#141A28',
        crosshairMarkerBackgroundColor: '',
      } as SeriesOptionsMap[T];
    case 'Histogram':
      return {
        ...common,
        color: '#2FD6A8',
        base: 0,
      } as SeriesOptionsMap[T];
    case 'Baseline':
      return {
        ...common,
        baseValue: { type: 'price', price: 0 },
        topFillColor1: 'rgba(47, 214, 168, 0.28)',
        topFillColor2: 'rgba(47, 214, 168, 0.02)',
        topLineColor: '#2FD6A8',
        bottomFillColor1: 'rgba(255, 92, 122, 0.02)',
        bottomFillColor2: 'rgba(255, 92, 122, 0.28)',
        bottomLineColor: '#FF5C7A',
        lineWidth: 2,
        lineStyle: LineStyle.Solid,
        lineType: LineType.Simple,
        crosshairMarkerVisible: true,
        crosshairMarkerRadius: 4,
        crosshairMarkerBorderColor: '#141A28',
      } as SeriesOptionsMap[T];
  }
}

export class HyperPriceLine implements IPriceLine {
  private opts: PriceLineOptions;
  constructor(
    initial: Partial<PriceLineOptions> & { price: number },
    private readonly onChanged: () => void,
  ) {
    this.opts = {
      price: initial.price,
      color: initial.color ?? '#8a9296',
      lineWidth: initial.lineWidth ?? 1,
      lineStyle: initial.lineStyle ?? LineStyle.Solid,
      lineVisible: initial.lineVisible ?? true,
      axisLabelVisible: initial.axisLabelVisible ?? true,
      title: initial.title ?? '',
      axisLabelColor: initial.axisLabelColor,
      axisLabelTextColor: initial.axisLabelTextColor,
    };
  }
  applyOptions(patch: Partial<PriceLineOptions>): void {
    Object.assign(this.opts, patch);
    this.onChanged();
  }
  options(): Readonly<PriceLineOptions> {
    return this.opts;
  }
}

export class InternalSeries<T extends SeriesType = SeriesType> implements ISeriesApi<T>, SeriesAutoscaleSource {
  readonly ohlc = new ColumnarOhlcStore();
  readonly scalar = new ColumnarScalarStore();
  opts: SeriesOptionsMap[T];
  readonly priceLines: HyperPriceLine[] = [];
  readonly primitives: ISeriesPrimitive<Time>[] = [];
  markers: SeriesMarker<Time>[] = [];

  constructor(
    readonly type: T,
    public pane: InternalPane,
    private readonly host: HyperChartImpl,
    initial?: SeriesPartialOptionsMap[T],
  ) {
    this.opts = defaultSeriesOptions(type);
    if (initial) this.mergeOptions(initial);
  }

  get visible(): boolean {
    return this.opts.visible;
  }

  get autoscaleInfoProvider() {
    return this.opts.autoscaleInfoProvider;
  }

  seriesType(): T {
    return this.type;
  }

  dataSource(): { times: Float64Array; length: number } {
    return this.isOhlc() ? this.ohlc : this.scalar;
  }

  isOhlc(): boolean {
    return this.type === 'Candlestick' || this.type === 'Bar';
  }

  setData(data: SeriesDataItemTypeMap[T][]): void {
    if (this.isOhlc()) {
      this.ohlc.setData(data as (OhlcData | WhitespaceData)[]);
    } else {
      this.scalar.setData(data as (SingleValueData | BaselineData)[]);
    }
    this.host.onSeriesDataReplaced();
  }

  update(bar: SeriesDataItemTypeMap[T], _historicalUpdate?: boolean): void {
    if (this.isOhlc()) {
      const res = this.ohlc.update(bar as OhlcData | WhitespaceData);
      this.host.onSeriesPointUpdated(bar.time, res === 'append');
    } else {
      const res = this.scalar.update(bar as SingleValueData | BaselineData);
      this.host.onSeriesPointUpdated(bar.time, res === 'append');
    }
  }

  priceToCoordinate(price: number): number | null {
    return this.scale().priceToCoordinate(price);
  }

  coordinateToPrice(coordinate: number): number | null {
    return this.scale().coordinateToPrice(coordinate);
  }

  priceScale(): IPriceScaleApi {
    return this.scale();
  }

  scale(): HyperPriceScale {
    return this.pane.getOrCreateScale(this.opts.priceScaleId);
  }

  applyOptions(options: SeriesPartialOptionsMap[T]): void {
    const prevScaleId = this.opts.priceScaleId;
    this.mergeOptions(options);
    if (this.opts.priceScaleId !== prevScaleId) {
      this.pane.getOrCreateScale(this.opts.priceScaleId);
    }
    this.host.markDirty(Dirty.Layout | Dirty.Bg | Dirty.Market | Dirty.Objects | Dirty.Overlay);
  }

  options(): Readonly<SeriesOptionsMap[T]> {
    return this.opts;
  }

  createPriceLine(options: Partial<PriceLineOptions> & { price: number }): IPriceLine {
    const pl = new HyperPriceLine(options, () => this.host.markDirty(Dirty.Objects));
    this.priceLines.push(pl);
    this.host.markDirty(Dirty.Objects);
    return pl;
  }

  removePriceLine(line: IPriceLine): void {
    const idx = this.priceLines.indexOf(line as HyperPriceLine);
    if (idx >= 0) {
      this.priceLines.splice(idx, 1);
      this.host.markDirty(Dirty.Objects);
    }
  }

  attachPrimitive(primitive: ISeriesPrimitive<Time>): void {
    if (this.primitives.includes(primitive)) return;
    this.primitives.push(primitive);
    primitive.attached?.({
      chart: this.host,
      series: this as unknown as ISeriesApi<SeriesType>,
      requestUpdate: () => this.host.onPrimitiveRequestUpdate(primitive),
    });
    this.host.markDirty(Dirty.Bg | Dirty.Objects);
  }

  detachPrimitive(primitive: ISeriesPrimitive<Time>): void {
    const idx = this.primitives.indexOf(primitive);
    if (idx >= 0) {
      this.primitives.splice(idx, 1);
      primitive.detached?.();
      this.host.markDirty(Dirty.Bg | Dirty.Objects);
    }
  }

  dispose(): void {
    for (const p of [...this.primitives]) {
      p.detached?.();
    }
    this.primitives.length = 0;
    this.priceLines.length = 0;
    this.markers.length = 0;
  }

  getPane(): IPaneApi {
    return this.pane;
  }

  // ── Implémentation SeriesAutoscaleSource ──

  computeBaseAutoscale(): AutoscaleInfo | null {
    const r = this.host.timeScaleImpl.getVisibleLogicalRange();
    if (!r) return null;
    if (this.isOhlc()) {
      const span = visibleLocalSpan(this.ohlc.times, this.ohlc.length, this.host.timeline, r.from, r.to);
      if (!span) return null;
      const mm = this.ohlc.minMaxInLocalRange(span[0], span[1]);
      return mm ? { priceRange: { minValue: mm[0], maxValue: mm[1] } } : null;
    }
    const span = visibleLocalSpan(this.scalar.times, this.scalar.length, this.host.timeline, r.from, r.to);
    if (!span) return null;
    const mm = this.scalar.minMaxInLocalRange(span[0], span[1]);
    if (!mm) return null;
    let [lo, hi] = mm;
    if (this.type === 'Histogram') {
      const base = (this.opts as HistogramSeriesOptions).base;
      if (base < lo) lo = base;
      if (base > hi) hi = base;
    } else if (this.type === 'Baseline') {
      const base = (this.opts as BaselineSeriesOptions).baseValue.price;
      if (base < lo) lo = base;
      if (base > hi) hi = base;
    }
    return { priceRange: { minValue: lo, maxValue: hi } };
  }

  firstVisibleValue(): number | null {
    const r = this.host.timeScaleImpl.getVisibleLogicalRange();
    if (!r) return null;
    if (this.isOhlc()) {
      const span = visibleLocalSpan(this.ohlc.times, this.ohlc.length, this.host.timeline, r.from, r.to);
      if (!span) return null;
      for (let i = span[0]; i <= span[1]; i++) {
        const c = this.ohlc.closes[i];
        if (Number.isFinite(c)) return c;
      }
      return null;
    }
    const span = visibleLocalSpan(this.scalar.times, this.scalar.length, this.host.timeline, r.from, r.to);
    if (!span) return null;
    for (let i = span[0]; i <= span[1]; i++) {
      const v = this.scalar.values[i];
      if (Number.isFinite(v)) return v;
    }
    return null;
  }

  minMove(): number {
    return this.opts.priceFormat.minMove ?? 0.01;
  }

  formatValue(v: number): string {
    const locFmt = this.host.options().localization.priceFormatter;
    if (locFmt && this.opts.priceFormat.type !== 'custom') return locFmt(v);
    return formatByPriceFormat(this.opts.priceFormat, v);
  }

  lastValueBadge(): { price: number; color: string; label: string } | null {
    if (!this.opts.visible) return null;
    if (this.isOhlc()) {
      const last = this.ohlc.lastValid();
      if (!last) return null;
      const o = this.opts as CandlestickSeriesOptions | BarSeriesOptions;
      const isUp = last.close >= last.open;
      const c = this.opts.priceLineColor || (isUp ? o.upColor : o.downColor);
      if (!c || c === 'transparent' || c === 'rgba(0, 0, 0, 0)') {
        const fallback = 'wickUpColor' in o ? (isUp ? o.wickUpColor : o.wickDownColor) : '';
        if (!fallback || fallback === 'transparent' || fallback === 'rgba(0, 0, 0, 0)') return null;
        return { price: last.close, color: fallback, label: this.formatValue(last.close) };
      }
      return { price: last.close, color: c, label: this.formatValue(last.close) };
    }
    const last = this.scalar.lastValid();
    if (!last) return null;
    let color = this.opts.priceLineColor || last.color || '';
    if (!color) {
      if (this.type === 'Area') color = (this.opts as AreaSeriesOptions).lineColor;
      else if (this.type === 'Baseline') {
        const bo = this.opts as BaselineSeriesOptions;
        color = last.value >= bo.baseValue.price ? bo.topLineColor : bo.bottomLineColor;
      } else {
        color = (this.opts as LineSeriesOptions | HistogramSeriesOptions).color;
      }
    }
    if (!color || color === 'transparent' || color === 'rgba(0, 0, 0, 0)') return null;
    return { price: last.value, color, label: this.formatValue(last.value) };
  }

  valueAtTime(time: number): { price: number; raw: unknown } | null {
    if (this.isOhlc()) {
      const idx = binarySearchF64(this.ohlc.times, this.ohlc.length, time);
      if (idx < 0 || !Number.isFinite(this.ohlc.closes[idx])) return null;
      return {
        price: this.ohlc.closes[idx],
        raw: {
          time,
          open: this.ohlc.opens[idx],
          high: this.ohlc.highs[idx],
          low: this.ohlc.lows[idx],
          close: this.ohlc.closes[idx],
        },
      };
    }
    const idx = binarySearchF64(this.scalar.times, this.scalar.length, time);
    if (idx < 0 || !Number.isFinite(this.scalar.values[idx])) return null;
    const val = this.scalar.values[idx];
    return { price: val, raw: { time, value: val } };
  }

  /**
   * Dernière valeur connue à `time` ou avant (en-têtes de panneaux au survol) : une série sans point exactement à
   * l'instant survolé (pas de cotation, grille de temps plus large) garde sa valeur précédente au lieu de disparaître
   * de l'en-tête, ce qui décalait les valeurs suivantes d'un cran.
   */
  valueAtOrBefore(time: number): number | null {
    const ohlc = this.isOhlc();
    const times = ohlc ? this.ohlc.times : this.scalar.times;
    const values = ohlc ? this.ohlc.closes : this.scalar.values;
    const n = ohlc ? this.ohlc.length : this.scalar.length;
    let i = lowerBoundF64(times, n, time);
    if (i >= n || times[i] > time) i--;
    // Remonte au plus quelques points vides (trous volontaires d'une courbe) sans parcourir toute la série.
    for (let k = 0; i >= 0 && k < 64; i--, k++) {
      const v = values[i];
      if (Number.isFinite(v)) return v;
    }
    return null;
  }

  private mergeOptions(patch: SeriesPartialOptionsMap[T]): void {
    const target = this.opts as unknown as Record<string, unknown>;
    const src = patch as unknown as Record<string, unknown>;
    for (const k of Object.keys(src)) {
      const v = src[k];
      if (v === undefined) continue;
      if (k === 'priceFormat' && typeof v === 'object' && v !== null) {
        target.priceFormat = { ...(this.opts.priceFormat as object), ...(v as object) };
      } else if (k === 'baseValue' && typeof v === 'object' && v !== null) {
        target.baseValue = { ...(v as object) };
      } else {
        target[k] = v;
      }
    }
  }
}

export class InternalPane implements IPaneApi {
  readonly series: InternalSeries<SeriesType>[] = [];
  readonly scales = new Map<string, HyperPriceScale>();
  readonly watermarks: TextWatermarkOptions[] = [];
  top = 0;
  height = 0;
  private stretch = 1;

  constructor(
    public index: number,
    private readonly host: HyperChartImpl,
  ) {
    this.stretch = index === 0 ? 4 : 1;
    this.getOrCreateScale('right');
    this.getOrCreateScale('left');
  }

  paneIndex(): number {
    return this.index;
  }

  getHeight(): number {
    return this.height;
  }

  setHeight(height: number): void {
    if (this.height > 0 && height > 0) {
      this.stretch = Math.max(0.2, (this.stretch * height) / this.height);
      this.host.markDirty(Dirty.Layout | Dirty.Bg | Dirty.Market | Dirty.Objects | Dirty.Overlay);
    }
  }

  getStretchFactor(): number {
    return this.stretch;
  }

  setStretchFactor(stretchFactor: number): void {
    this.stretch = Math.max(0.1, stretchFactor);
    this.host.markDirty(Dirty.Layout | Dirty.Bg | Dirty.Market | Dirty.Objects | Dirty.Overlay);
  }

  getSeries(): ISeriesApi<SeriesType>[] {
    return [...this.series];
  }

  priceScale(priceScaleId: string): IPriceScaleApi {
    return this.getOrCreateScale(priceScaleId);
  }

  getOrCreateScale(id: string): HyperPriceScale {
    let sc = this.scales.get(id);
    if (!sc) {
      const defaults =
        id === 'right'
          ? this.host.options().rightPriceScale
          : id === 'left'
            ? { ...this.host.options().leftPriceScale, visible: this.host.options().leftPriceScale.visible }
            : { visible: false, scaleMargins: { top: 0.1, bottom: 0.08 } };
      sc = new HyperPriceScale(id, defaults, () =>
        this.host.markDirty(Dirty.Layout | Dirty.Bg | Dirty.Market | Dirty.Objects | Dirty.Overlay),
      );
      this.scales.set(id, sc);
    }
    return sc;
  }

  recomputeScales(): void {
    for (const [id, sc] of this.scales) {
      sc.setPaneHeight(this.height);
      const attached = this.series.filter(s => s.opts.priceScaleId === id);
      sc.recompute(attached);
    }
  }
}
