// Contrats publics et structures typées du moteur graphique propriétaire HyperEngine (zéro dépendance externe).
// Conçu pour offrir une ergonomie 100 % compatible avec ChartView, les mini-graphiques et le tableau de bord serveur.

export type UTCTimestamp = number;
export type Time = number;
export type Logical = number;

export interface LogicalRange {
  from: number;
  to: number;
}

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends (...args: never[]) => unknown
    ? T[K]
    : T[K] extends readonly unknown[]
      ? T[K]
      : T[K] extends object
        ? DeepPartial<T[K]>
        : T[K];
};

export enum ColorType {
  Solid = 'solid',
  VerticalGradient = 'gradient',
}

export enum LineStyle {
  Solid = 0,
  Dotted = 1,
  Dashed = 2,
  LargeDashed = 3,
  SparseDotted = 4,
}

export enum LineType {
  Simple = 0,
  WithSteps = 1,
}

export enum CrosshairMode {
  Normal = 0,
  Magnet = 1,
  Hidden = 2,
}

export enum PriceScaleMode {
  Normal = 0,
  Logarithmic = 1,
  Percentage = 2,
}

export enum TickMarkType {
  Year = 0,
  Month = 1,
  DayOfMonth = 2,
  Time = 3,
  TimeWithSeconds = 4,
}

export type SeriesType = 'Candlestick' | 'Bar' | 'Line' | 'Area' | 'Histogram' | 'Baseline';

export interface SeriesDefinition<T extends SeriesType> {
  readonly type: T;
}

export const CandlestickSeries: SeriesDefinition<'Candlestick'> = { type: 'Candlestick' };
export const BarSeries: SeriesDefinition<'Bar'> = { type: 'Bar' };
export const LineSeries: SeriesDefinition<'Line'> = { type: 'Line' };
export const AreaSeries: SeriesDefinition<'Area'> = { type: 'Area' };
export const HistogramSeries: SeriesDefinition<'Histogram'> = { type: 'Histogram' };
export const BaselineSeries: SeriesDefinition<'Baseline'> = { type: 'Baseline' };

// ── Formats de prix et autoscale ──

export type PriceFormat =
  | {
      type: 'price' | 'volume' | 'percent';
      precision?: number;
      minMove?: number;
    }
  | {
      type: 'custom';
      formatter: (price: number) => string;
      minMove?: number;
    };

export interface AutoscaleInfo {
  priceRange: {
    minValue: number;
    maxValue: number;
  };
  margins?: {
    above: number;
    below: number;
  };
}

export type AutoscaleInfoProvider = (baseImplementation: () => AutoscaleInfo | null) => AutoscaleInfo | null;

// ── Données des séries ──

export interface WhitespaceData {
  time: Time;
}

export interface OhlcData {
  time: Time;
  open: number;
  high: number;
  low: number;
  close: number;
  color?: string;
  borderColor?: string;
  wickColor?: string;
}

export interface SingleValueData {
  time: Time;
  value?: number;
  color?: string;
}

export interface BaselineData {
  time: Time;
  value?: number;
  topLineColor?: string;
  topFillColor1?: string;
  topFillColor2?: string;
  bottomLineColor?: string;
  bottomFillColor1?: string;
  bottomFillColor2?: string;
}

export interface SeriesDataItemTypeMap {
  Candlestick: OhlcData | WhitespaceData;
  Bar: OhlcData | WhitespaceData;
  Line: SingleValueData;
  Area: SingleValueData;
  Histogram: SingleValueData;
  Baseline: BaselineData;
}

// ── Options des séries ──

export interface SeriesOptionsCommon {
  title: string;
  visible: boolean;
  priceScaleId: string;
  priceFormat: PriceFormat;
  lastValueVisible: boolean;
  priceLineVisible: boolean;
  priceLineWidth: 1 | 2 | 3 | 4;
  priceLineColor: string;
  priceLineStyle: LineStyle;
  autoscaleInfoProvider?: AutoscaleInfoProvider;
}

export interface CandlestickSeriesOptions extends SeriesOptionsCommon {
  upColor: string;
  downColor: string;
  wickVisible: boolean;
  wickUpColor: string;
  wickDownColor: string;
  borderVisible: boolean;
  borderUpColor: string;
  borderDownColor: string;
}

export interface BarSeriesOptions extends SeriesOptionsCommon {
  upColor: string;
  downColor: string;
  thinBars: boolean;
  openVisible: boolean;
}

export interface LineSeriesOptions extends SeriesOptionsCommon {
  color: string;
  lineStyle: LineStyle;
  lineWidth: 1 | 2 | 3 | 4;
  lineType: LineType;
  lineVisible: boolean;
  pointMarkersVisible: boolean;
  pointMarkersRadius?: number;
  crosshairMarkerVisible: boolean;
  crosshairMarkerRadius: number;
  crosshairMarkerBorderColor: string;
  crosshairMarkerBackgroundColor: string;
}

export interface AreaSeriesOptions extends SeriesOptionsCommon {
  topColor: string;
  bottomColor: string;
  lineColor: string;
  lineStyle: LineStyle;
  lineWidth: 1 | 2 | 3 | 4;
  lineType: LineType;
  lineVisible: boolean;
  crosshairMarkerVisible: boolean;
  crosshairMarkerRadius: number;
  crosshairMarkerBorderColor: string;
  crosshairMarkerBackgroundColor: string;
}

export interface HistogramSeriesOptions extends SeriesOptionsCommon {
  color: string;
  base: number;
}

export interface BaselineSeriesOptions extends SeriesOptionsCommon {
  baseValue: { type: 'price'; price: number };
  topFillColor1: string;
  topFillColor2: string;
  topLineColor: string;
  bottomFillColor1: string;
  bottomFillColor2: string;
  bottomLineColor: string;
  lineWidth: 1 | 2 | 3 | 4;
  lineStyle: LineStyle;
  lineType: LineType;
  crosshairMarkerVisible: boolean;
  crosshairMarkerRadius: number;
  crosshairMarkerBorderColor: string;
}

export interface SeriesOptionsMap {
  Candlestick: CandlestickSeriesOptions;
  Bar: BarSeriesOptions;
  Line: LineSeriesOptions;
  Area: AreaSeriesOptions;
  Histogram: HistogramSeriesOptions;
  Baseline: BaselineSeriesOptions;
}

export type SeriesPartialOptionsMap = {
  [K in SeriesType]: DeepPartial<SeriesOptionsMap[K]>;
};

// ── Lignes de prix horizontales & marqueurs ──

export interface PriceLineOptions {
  price: number;
  color: string;
  lineWidth: 1 | 2 | 3 | 4;
  lineStyle: LineStyle;
  lineVisible?: boolean;
  axisLabelVisible: boolean;
  title: string;
  axisLabelColor?: string;
  axisLabelTextColor?: string;
}

export interface IPriceLine {
  applyOptions(options: Partial<PriceLineOptions>): void;
  options(): Readonly<PriceLineOptions>;
}

export interface SeriesMarker<T = Time> {
  time: T;
  position: 'aboveBar' | 'belowBar' | 'inBar';
  shape: 'circle' | 'square' | 'arrowUp' | 'arrowDown';
  color: string;
  text?: string;
  size?: number;
}

export interface ISeriesMarkersPluginApi<T = Time> {
  setMarkers(markers: SeriesMarker<T>[]): void;
  markers(): readonly SeriesMarker<T>[];
  detach(): void;
}

// ── Primitives de rendu personnalisées (Heatmap, Profils, Tracés, Rubans, Compte à rebours) ──

export interface MediaCoordinatesRenderingScope {
  context: CanvasRenderingContext2D;
  mediaSize: { width: number; height: number };
}

export interface BitmapCoordinatesRenderingScope {
  context: CanvasRenderingContext2D;
  mediaSize: { width: number; height: number };
  bitmapSize: { width: number; height: number };
  horizontalPixelRatio: number;
  verticalPixelRatio: number;
}

export interface PrimitiveDrawTarget {
  useMediaCoordinateSpace<T>(f: (scope: MediaCoordinatesRenderingScope) => T): T;
  useBitmapCoordinateSpace<T>(f: (scope: BitmapCoordinatesRenderingScope) => T): T;
}

export interface IPrimitivePaneRenderer {
  draw(target: PrimitiveDrawTarget): void;
  drawBackground?(target: PrimitiveDrawTarget): void;
}

export type PrimitivePaneViewZOrder = 'bottom' | 'normal' | 'top';

export interface IPrimitivePaneView {
  zOrder?(): PrimitivePaneViewZOrder;
  renderer(): IPrimitivePaneRenderer | null;
}

export interface SeriesAttachedParameter<T = Time> {
  chart: IChartApi;
  series: ISeriesApi<SeriesType>;
  requestUpdate: () => void;
  _timeBrand?: T;
}

export interface ISeriesPrimitive<T = Time> {
  attached?(param: SeriesAttachedParameter<T>): void;
  detached?(): void;
  updateAllViews?(): void;
  paneViews?(): readonly IPrimitivePaneView[];
  priceAxisPaneViews?(): readonly IPrimitivePaneView[];
  timeAxisPaneViews?(): readonly IPrimitivePaneView[];
}

// ── Filigrane texte (Watermark) ──

export interface WatermarkLine {
  text: string;
  color: string;
  fontSize: number;
  fontStyle?: string;
  fontFamily?: string;
}

export interface TextWatermarkOptions {
  visible?: boolean;
  horzAlign?: 'left' | 'center' | 'right';
  vertAlign?: 'top' | 'center' | 'bottom';
  lines: WatermarkLine[];
}

export interface ITextWatermarkPluginApi<T = Time> {
  applyOptions(options: DeepPartial<TextWatermarkOptions>): void;
  detach(): void;
  _timeBrand?: T;
}

// ── Échelles, Panneaux et Graphique ──

export interface PriceScaleMargins {
  top: number;
  bottom: number;
}

export interface PriceScaleOptions {
  autoScale: boolean;
  mode: PriceScaleMode;
  invertScale: boolean;
  alignLabels: boolean;
  scaleMargins: PriceScaleMargins;
  borderVisible: boolean;
  borderColor: string;
  textColor?: string;
  visible: boolean;
  minimumWidth: number;
}

export interface IPriceScaleApi {
  applyOptions(options: DeepPartial<PriceScaleOptions>): void;
  options(): Readonly<PriceScaleOptions>;
  width(): number;
}

export type TickMarkFormatter = (time: Time, tickMarkType: TickMarkType, locale: string) => string;

export interface TimeScaleOptions {
  rightOffset: number;
  barSpacing: number;
  minBarSpacing: number;
  maxBarSpacing: number;
  fixLeftEdge: boolean;
  fixRightEdge: boolean;
  lockVisibleTimeRangeOnResize: boolean;
  rightBarStaysOnScroll: boolean;
  borderVisible: boolean;
  borderColor: string;
  visible: boolean;
  timeVisible: boolean;
  secondsVisible: boolean;
  shiftVisibleRangeOnNewBar: boolean;
  tickMarkFormatter?: TickMarkFormatter;
}

export type LogicalRangeChangeEventHandler = (logicalRange: LogicalRange | null) => void;
export type SizeChangeEventHandler = (width: number, height: number) => void;

export interface ITimeScaleApi {
  scrollPosition(): number;
  scrollToPosition(position: number, animated: boolean): void;
  scrollToRealTime(): void;
  getVisibleLogicalRange(): LogicalRange | null;
  setVisibleLogicalRange(range: LogicalRange): void;
  fitContent(): void;
  logicalToCoordinate(logical: Logical): number | null;
  coordinateToLogical(x: number): Logical | null;
  timeToCoordinate(time: Time): number | null;
  coordinateToTime(x: number): Time | null;
  width(): number;
  height(): number;
  subscribeVisibleLogicalRangeChange(handler: LogicalRangeChangeEventHandler): void;
  unsubscribeVisibleLogicalRangeChange(handler: LogicalRangeChangeEventHandler): void;
  subscribeSizeChange(handler: SizeChangeEventHandler): void;
  unsubscribeSizeChange(handler: SizeChangeEventHandler): void;
  applyOptions(options: DeepPartial<TimeScaleOptions>): void;
  options(): Readonly<TimeScaleOptions>;
}

export interface IPaneApi {
  paneIndex(): number;
  getHeight(): number;
  setHeight(height: number): void;
  getStretchFactor(): number;
  setStretchFactor(stretchFactor: number): void;
  getSeries(): ISeriesApi<SeriesType>[];
  priceScale(priceScaleId: string): IPriceScaleApi;
}

export interface ISeriesApi<T extends SeriesType = SeriesType> {
  seriesType(): T;
  setData(data: SeriesDataItemTypeMap[T][]): void;
  update(bar: SeriesDataItemTypeMap[T], historicalUpdate?: boolean): void;
  priceToCoordinate(price: number): number | null;
  coordinateToPrice(coordinate: number): number | null;
  priceScale(): IPriceScaleApi;
  applyOptions(options: SeriesPartialOptionsMap[T]): void;
  options(): Readonly<SeriesOptionsMap[T]>;
  createPriceLine(options: Partial<PriceLineOptions> & { price: number }): IPriceLine;
  removePriceLine(line: IPriceLine): void;
  attachPrimitive(primitive: ISeriesPrimitive<Time>): void;
  detachPrimitive(primitive: ISeriesPrimitive<Time>): void;
  getPane(): IPaneApi;
}

export type BackgroundOptions =
  { type: ColorType.Solid; color: string } | { type: ColorType.VerticalGradient; topColor: string; bottomColor: string };

export interface GridLineOptions {
  color: string;
  style: LineStyle;
  visible: boolean;
}

export interface CrosshairLineOptions {
  color: string;
  width: 1 | 2 | 3 | 4;
  style: LineStyle;
  visible: boolean;
  labelVisible: boolean;
  labelBackgroundColor: string;
}

export interface ChartOptions {
  width: number;
  height: number;
  autoSize: boolean;
  layout: {
    background: BackgroundOptions;
    textColor: string;
    fontSize: number;
    fontFamily: string;
    attributionLogo: boolean;
    panes: {
      separatorColor: string;
      separatorHoverColor: string;
      enableResize: boolean;
    };
  };
  grid: {
    vertLines: GridLineOptions;
    horzLines: GridLineOptions;
  };
  crosshair: {
    mode: CrosshairMode;
    vertLine: CrosshairLineOptions;
    horzLine: CrosshairLineOptions;
  };
  rightPriceScale: PriceScaleOptions;
  leftPriceScale: PriceScaleOptions;
  timeScale: TimeScaleOptions;
  localization: {
    locale: string;
    priceFormatter?: (price: number) => string;
    timeFormatter?: (time: Time) => string;
  };
  handleScroll:
    | boolean
    | {
        mouseWheel?: boolean;
        pressedMouseMove?: boolean;
        horzTouchDrag?: boolean;
        vertTouchDrag?: boolean;
      };
  handleScale:
    | boolean
    | {
        axisPressedMouseMove?: boolean | { time?: boolean; price?: boolean };
        axisDoubleClickReset?: boolean | { time?: boolean; price?: boolean };
        mouseWheel?: boolean;
        pinch?: boolean;
      };
}

export interface MouseEventParams {
  time?: Time;
  logical?: Logical;
  point?: { x: number; y: number };
  paneIndex?: number;
  hoveredSeries?: ISeriesApi<SeriesType>;
  seriesData: Map<ISeriesApi<SeriesType>, unknown>;
}

export type MouseEventHandler = (param: MouseEventParams) => void;

export interface IChartApi {
  remove(): void;
  resize(width: number, height: number, forceRepaint?: boolean): void;
  addSeries<T extends SeriesType>(definition: SeriesDefinition<T>, options?: SeriesPartialOptionsMap[T], paneIndex?: number): ISeriesApi<T>;
  removeSeries(seriesApi: ISeriesApi<SeriesType>): void;
  subscribeCrosshairMove(handler: MouseEventHandler): void;
  unsubscribeCrosshairMove(handler: MouseEventHandler): void;
  subscribeClick(handler: MouseEventHandler): void;
  unsubscribeClick(handler: MouseEventHandler): void;
  priceScale(priceScaleId: string, paneIndex?: number): IPriceScaleApi;
  timeScale(): ITimeScaleApi;
  applyOptions(options: DeepPartial<ChartOptions>): void;
  options(): Readonly<ChartOptions>;
  takeScreenshot(addTopLayer?: boolean, includeCrosshair?: boolean): HTMLCanvasElement;
  panes(): IPaneApi[];
  removePane(index: number): void;
  setCrosshairPosition(price: number, horizontalPosition: Time, seriesApi: ISeriesApi<SeriesType>): void;
  clearCrosshairPosition(): void;
  chartElement(): HTMLDivElement;
}
