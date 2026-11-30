// Audit guardrails (2026-11-29): round tick intervals, zoomed-out decimation, selective background repaint,
// and listener/memory cleanup on disposal.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ColumnarOhlcStore, ColumnarScalarStore, MasterTimeline } from './columnar-data';
import { type HyperChartImpl } from './hyper-chart';
import {
  CandlestickSeries,
  ColorType,
  createChart,
  HistogramSeries,
  HyperPriceScale,
  HyperTimeScale,
  LineSeries,
  PriceScaleMode,
  TickMarkType,
} from './index';
import { formatCrosshairStamp, pickTimeStep, type SeriesAutoscaleSource } from './scales-and-camera';
import { drawBarSeries, drawCandlestickSeries, drawHistogramSeries, drawLineOrAreaSeries } from './series-renderers';
import type { AreaSeriesOptions, BarSeriesOptions, CandlestickSeriesOptions, HistogramSeriesOptions, LineSeriesOptions } from './types';

interface Op {
  name: string;
  args: number[];
}

/** Mock 2D context that records every call (name and arguments). */
function recordingCtx(ops: Op[], canvas: unknown = {}): CanvasRenderingContext2D {
  const grad = { addColorStop: () => {} };
  return new Proxy(
    { canvas, measureText: (t: string) => ({ width: String(t).length * 7 }), createLinearGradient: () => grad } as Record<string, unknown>,
    {
      get(target, prop: string) {
        if (prop in target) return target[prop];
        return (...args: number[]) => void ops.push({ name: prop, args });
      },
      set(target, prop: string, val: unknown) {
        target[prop] = val;
        return true;
      },
    },
  ) as unknown as CanvasRenderingContext2D;
}

interface FakeEl {
  className: string;
  width: number;
  height: number;
  clientWidth: number;
  clientHeight: number;
  style: Record<string, string>;
  children: FakeEl[];
  parent: FakeEl | null;
  ops: Op[];
  attrs: Record<string, string>;
  listeners: { type: string; fn: (e: unknown) => void; signal?: AbortSignal }[];
  appendChild(c: FakeEl): FakeEl;
  remove(): void;
  setAttribute(k: string, v: string): void;
  getAttribute(k: string): string | null;
  addEventListener(type: string, fn: unknown, opts?: { signal?: AbortSignal }): void;
  removeEventListener(): void;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
  setPointerCapture(): void;
  getContext?(): CanvasRenderingContext2D;
}

function fakeDom(): { host: HTMLElement; all: FakeEl[] } {
  const all: FakeEl[] = [];
  const make = (tag: string, w = 0, h = 0): FakeEl => {
    const el: FakeEl = {
      className: '',
      width: w,
      height: h,
      clientWidth: w,
      clientHeight: h,
      style: {},
      children: [],
      parent: null,
      ops: [],
      attrs: {},
      listeners: [],
      appendChild(c) {
        c.parent = el;
        el.children.push(c);
        return c;
      },
      remove() {
        if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1);
        el.parent = null;
      },
      setAttribute(k, v) {
        el.attrs[k] = v;
      },
      getAttribute(k) {
        return el.attrs[k] ?? null;
      },
      addEventListener(type, fn, opts) {
        el.listeners.push({ type, fn: fn as (e: unknown) => void, signal: opts?.signal });
      },
      removeEventListener() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1200, height: 720 }),
      setPointerCapture() {},
    };
    if (tag === 'canvas') el.getContext = () => recordingCtx(el.ops, el);
    all.push(el);
    return el;
  };
  vi.stubGlobal('document', { createElement: (tag: string) => make(tag) });
  vi.stubGlobal('window', { devicePixelRatio: 1 });
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  return { host: make('div', 1200, 720) as unknown as HTMLElement, all };
}

afterEach(() => vi.unstubAllGlobals());

/** Time axis with `n` candles of `tfSec` seconds, starting at `t0`. */
function timeAxis(n: number, tfSec: number, t0: number, spacing: number, width = 1200) {
  const times = new Float64Array(n);
  for (let i = 0; i < n; i++) times[i] = t0 + i * tfSec;
  const timeline = new MasterTimeline();
  timeline.rebuildFrom([{ times, length: n }]);
  const seen: { t: number; type: TickMarkType }[] = [];
  const scale = new HyperTimeScale(
    timeline,
    { barSpacing: spacing, minBarSpacing: 0.05, rightOffset: 0, tickMarkFormatter: (t, type) => (seen.push({ t, type }), String(t)) },
    () => 'fr-FR',
    () => {},
  );
  scale.setPlotSize(width, 26, 700);
  scale.onTimelineReplaced(0);
  return { timeline, scale, times, seen };
}

const localOffset = (t: number) => -new Date(t * 1000).getTimezoneOffset() * 60;

describe('time axis: ticks on round timestamps', () => {
  it('picks a readable step, never finer than a single candle', () => {
    expect(pickTimeStep(9_675, 900)).toEqual(expect.objectContaining({ unit: 'sec', n: 10_800 }));
    expect(pickTimeStep(10, 900)).toEqual(expect.objectContaining({ unit: 'sec', n: 900 }));
    expect(pickTimeStep(40 * 86_400, 86_400)).toEqual(expect.objectContaining({ unit: 'month', n: 2 }));
    expect(pickTimeStep(500 * 86_400, 86_400)).toEqual(expect.objectContaining({ unit: 'year', n: 2 }));
  });

  it('15-min candles starting at an arbitrary quarter-hour: ticks align on local 3h multiples', () => {
    // First candle at xx:15: the old calculation counted indices from it and showed 16:15, 19:15, 22:15...
    const t0 = 1_764_000_000 - (1_764_000_000 % 3600) + 900;
    const { scale, seen } = timeAxis(2_000, 900, t0, 8);
    const ticks = scale.buildTicks();
    expect(ticks.length).toBeGreaterThanOrEqual(8);
    for (const tick of ticks)
      expect((tick.time + localOffset(tick.time)) % 10_800, `tick ${new Date(tick.time * 1000).toISOString()}`).toBe(0);
    // Regular spacing with no overlap.
    for (let i = 1; i < ticks.length; i++) expect(ticks[i].x - ticks[i - 1].x).toBeGreaterThan(60);
    // Crossing midnight is marked as a day change (bold, day number).
    expect(seen.some(s => s.type === TickMarkType.DayOfMonth)).toBe(true);
  });

  it('daily candles: one tick per month, evaluated in UTC', () => {
    const { scale } = timeAxis(900, 86_400, Date.UTC(2024, 0, 10) / 1000, 2.5);
    const ticks = scale.buildTicks();
    expect(ticks.length).toBeGreaterThanOrEqual(4);
    for (const tick of ticks) expect(new Date(tick.time * 1000).getUTCDate()).toBe(1);
  });

  it('trading gap: adjacent ticks do not overlap', () => {
    const { timeline, scale } = timeAxis(600, 3_600, 1_764_000_000 - (1_764_000_000 % 3600), 6);
    // Three days with no quotes in the middle of the series.
    for (let i = 300; i < 600; i++) timeline.times[i] += 3 * 86_400;
    const ticks = scale.buildTicks();
    for (let i = 1; i < ticks.length; i++) expect(ticks[i].x - ticks[i - 1].x).toBeGreaterThan(55);
  });
});

describe('time axis: cached tick mark types', () => {
  it('produces identical ticks with or without cache during scrolling and after option changes', () => {
    const t0 = 1_764_000_000 - 37 * 900;
    const { scale, timeline, times } = timeAxis(3000, 900, t0, 6);
    const fresh = () => {
      const s2 = new HyperTimeScale(
        timeline,
        { barSpacing: 6, minBarSpacing: 0.05, rightOffset: 0, tickMarkFormatter: (t, type) => `${t}:${type}` },
        () => 'fr-FR',
        () => {},
      );
      s2.setPlotSize(1200, 26, 700);
      s2.onTimelineReplaced(0);
      return s2;
    };
    scale.applyOptions({ tickMarkFormatter: (t, type) => `${t}:${type}` });
    for (const pos of [0, -3, -40, -41, -400, -3, 0]) {
      scale.scrollToPosition(pos, false);
      const cold = fresh();
      cold.scrollToPosition(pos, false);
      expect(scale.buildTicks()).toEqual(cold.buildTicks());
    }
    // Hours hidden: the mark type for the same timestamps changes, cache must not serve stale values.
    scale.applyOptions({ timeVisible: false });
    const types = scale.buildTicks().map(t => t.markType);
    expect(types.length).toBeGreaterThan(2);
    expect(types.every(t => t <= TickMarkType.DayOfMonth)).toBe(true);
    expect(times.length).toBe(3000);
  });
});

describe('time axis: default labels', () => {
  it('matches `toLocaleTimeString`, creating formatters once rather than every frame', () => {
    const n = 400;
    const t0 = 1_764_000_000;
    const times = new Float64Array(n);
    for (let i = 0; i < n; i++) times[i] = t0 + i * 900;
    const timeline = new MasterTimeline();
    timeline.rebuildFrom([{ times, length: n }]);
    const scale = new HyperTimeScale(
      timeline,
      { barSpacing: 8, minBarSpacing: 0.05, rightOffset: 0, timeVisible: true },
      () => 'de-AT',
      () => {},
    );
    scale.setPlotSize(1200, 26, 700);
    scale.onTimelineReplaced(0);
    const Native = Intl.DateTimeFormat;
    let built = 0;
    const spy = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (...args: ConstructorParameters<typeof Native>) {
      built++;
      return new Native(...args);
    } as unknown as typeof Native);
    const ticks = scale.buildTicks();
    const afterFirst = built;
    for (let k = 0; k < 50; k++) scale.buildTicks();
    spy.mockRestore();
    expect(built).toBe(afterFirst);
    expect(afterFirst).toBeLessThanOrEqual(4);
    const hours = ticks.filter(t => t.markType === TickMarkType.Time);
    expect(hours.length).toBeGreaterThan(3);
    for (const t of hours) {
      expect(t.label).toBe(new Date(t.time * 1000).toLocaleTimeString('de-AT', { hour: '2-digit', minute: '2-digit' }));
    }
    expect(formatCrosshairStamp(t0, 'de-AT')).toBe(
      new Date(t0 * 1000).toLocaleString('de-AT', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }),
    );
  });
});

/** Price scale fitted to [lo, hi] inside a pane of `height` pixels. */
function priceScale(lo: number, hi: number, height: number, mode = PriceScaleMode.Normal): HyperPriceScale {
  const sc = new HyperPriceScale('right', { mode, scaleMargins: { top: 0, bottom: 0 } }, () => {});
  sc.setPaneHeight(height);
  const src: SeriesAutoscaleSource = {
    visible: true,
    computeBaseAutoscale: () => ({ priceRange: { minValue: lo, maxValue: hi } }),
    firstVisibleValue: () => lo,
    minMove: () => 0.01,
    formatValue: v => String(v),
  };
  sc.recompute([src]);
  return sc;
}

describe('zoomed-out view: draw cost scales with viewport width, not point count', () => {
  const N = 8_000;
  const WIDTH = 1_200;

  function scalar(values: (i: number) => number, colors?: (i: number) => string) {
    const { timeline, scale, times } = timeAxis(N, 900, 1_764_000_000, 0.15, WIDTH);
    const store = new ColumnarScalarStore();
    store.setData(Array.from({ length: N }, (_, i) => ({ time: times[i], value: values(i), ...(colors ? { color: colors(i) } : {}) })));
    return { timeline, scale, store };
  }

  it('histogram: one bar per pixel column, preserving the tallest peak', () => {
    const peak = 4_321;
    const { timeline, scale, store } = scalar(
      i => (i === 5_000 ? 100_000 : 100 + (i % 37)),
      i => (i % 2 ? '#2FD6A8' : '#FF5C7A'),
    );
    void peak;
    const sc = priceScale(0, 100_000, 200);
    const ops: Op[] = [];
    drawHistogramSeries(
      recordingCtx(ops),
      store,
      { visible: true, color: '#888', base: 0 } as HistogramSeriesOptions,
      200,
      timeline,
      scale,
      sc,
    );
    const rects = ops.filter(o => o.name === 'rect');
    expect(rects.length).toBeLessThanOrEqual(WIDTH + 4);
    expect(rects.length).toBeGreaterThan(WIDTH / 2);
    // Only one bar per x-coordinate.
    expect(new Set(rects.map(r => r.args[0])).size).toBe(rects.length);
    // The 100,000 peak (1 bar out of 8,000) reaches the top of the pane.
    expect(Math.min(...rects.map(r => r.args[1]))).toBe(0);
    expect(Math.max(...rects.map(r => r.args[3]))).toBe(200);
  });

  it('line: per-column envelope preserving high and low spikes', () => {
    const { timeline, scale, store } = scalar(i => (i === 3_000 ? 1_000 : i === 3_001 ? 0 : 500 + 20 * Math.sin(i / 50)));
    const sc = priceScale(0, 1_000, 300);
    const ops: Op[] = [];
    const opts = {
      visible: true,
      color: '#4DA3FF',
      lineWidth: 2,
      lineStyle: 0,
      lineType: 0,
      lineVisible: true,
    } as unknown as LineSeriesOptions;
    drawLineOrAreaSeries(recordingCtx(ops), store, opts, false, 300, timeline, scale, sc);
    const pts = ops.filter(o => o.name === 'lineTo' || o.name === 'moveTo');
    expect(pts.length).toBeLessThanOrEqual(4 * (WIDTH + 4));
    expect(pts.length).toBeLessThan(N / 2);
    const ys = pts.map(p => p.args[1]);
    expect(Math.min(...ys)).toBeCloseTo(0, 6);
    expect(Math.max(...ys)).toBeCloseTo(300, 6);
    expect(ops.filter(o => o.name === 'stroke').length).toBe(1);
  });

  it('line with gap: breaks the stroke instead of bridging across missing points', () => {
    const { timeline, scale, store } = scalar(i => (i >= 2_000 && i < 4_000 ? NaN : 500));
    const sc = priceScale(0, 1_000, 300);
    const ops: Op[] = [];
    const opts = {
      visible: true,
      color: '#4DA3FF',
      lineWidth: 2,
      lineStyle: 0,
      lineType: 0,
      lineVisible: true,
    } as unknown as LineSeriesOptions;
    drawLineOrAreaSeries(recordingCtx(ops), store, opts, false, 300, timeline, scale, sc);
    expect(ops.filter(o => o.name === 'moveTo').length).toBe(2);
  });
});

describe('price scale', () => {
  it('logarithmic over a wide range: 1-2-5 ticks distributed across the full height', () => {
    const sc = priceScale(80, 120_000, 600, PriceScaleMode.Logarithmic);
    const ticks = sc.buildTicks(undefined, v => String(v));
    expect(ticks.length).toBeGreaterThanOrEqual(6);
    for (const t of ticks) expect(['1', '2', '5']).toContain(String(t.price).replace(/[0.]/g, '')[0]);
    // Present in both the lower half and upper half of the axis.
    expect(ticks.some(t => t.y > 400)).toBe(true);
    expect(ticks.some(t => t.y < 200)).toBe(true);
  });

  it('small pane: at least two ticks', () => {
    const sc = priceScale(0, 42_000, 96);
    expect(sc.buildTicks(undefined, v => String(v)).length).toBeGreaterThanOrEqual(2);
  });
});

describe('compositor: selective repaint and disposal', () => {
  function mount() {
    const { host, all } = fakeDom();
    const chart = createChart(host, { autoSize: false, width: 1200, height: 720 }) as unknown as HyperChartImpl;
    const candles = chart.addSeries(CandlestickSeries, {});
    const data = Array.from({ length: 300 }, (_, i) => ({
      time: 1_764_000_000 + i * 900,
      open: 100,
      high: 110,
      low: 90,
      close: 100 + (i % 7),
    }));
    candles.setData(data);
    const vol = chart.addSeries(HistogramSeries, {}, 1);
    vol.setData(data.map(d => ({ time: d.time, value: 5 })));
    const line = chart.addSeries(LineSeries, {});
    line.setData(data.map(d => ({ time: d.time, value: d.close })));
    chart.flushNow();
    const layer = (cls: string) => all.find(e => e.className === cls)!;
    const clears = (cls: string) => layer(cls).ops.filter(o => o.name === 'clearRect').length;
    return { chart, candles, data, all, layer, clears };
  }

  it('tick within current scale: background (grid, heatmap, profiles) is not repainted', () => {
    const { chart, candles, data, clears } = mount();
    const bg0 = clears('hc-layer-bg');
    const market0 = clears('hc-layer-market');
    const last = data[data.length - 1];
    candles.update({ ...last, close: last.close + 0.5 });
    chart.flushNow();
    expect(clears('hc-layer-bg')).toBe(bg0);
    expect(clears('hc-layer-market')).toBe(market0 + 1);
  });

  it('tick that rescales price axis, or new candle: background repaints', () => {
    const { chart, candles, data, clears } = mount();
    const last = data[data.length - 1];
    let bg = clears('hc-layer-bg');
    candles.update({ ...last, high: 500, close: 480 });
    chart.flushNow();
    expect(clears('hc-layer-bg')).toBe(bg + 1);
    bg = clears('hc-layer-bg');
    candles.update({ time: last.time + 900, open: 480, high: 490, low: 470, close: 485 });
    chart.flushNow();
    expect(clears('hc-layer-bg')).toBe(bg + 1);
  });

  it('without crosshair: overlay layer is neither cleared nor recomposited on each tick or scroll', () => {
    const { chart, candles, data, clears } = mount();
    const last = data[data.length - 1];
    candles.update({ ...last, close: last.close + 0.5 });
    chart.flushNow();
    const idle = clears('hc-layer-overlay');
    candles.update({ ...last, close: last.close + 1 });
    chart.timeScale().scrollToPosition(-5, false);
    chart.flushNow();
    expect(clears('hc-layer-overlay')).toBe(idle);
    // Crosshair appears: layer is repainted; disappears: cleared once, then left untouched.
    chart.setCrosshairPosition(100, last.time, candles);
    chart.flushNow();
    expect(clears('hc-layer-overlay')).toBe(idle + 1);
    chart.clearCrosshairPosition();
    chart.flushNow();
    expect(clears('hc-layer-overlay')).toBe(idle + 2);
    candles.update({ ...last, close: last.close + 2 });
    chart.flushNow();
    expect(clears('hc-layer-overlay')).toBe(idle + 2);
  });

  it('remove(): all listeners are detached and canvas layer memory is released', () => {
    const { chart, all } = mount();
    const root = all.find(e => e.className === 'hc-engine-root')!;
    expect(root.listeners.length).toBeGreaterThanOrEqual(7);
    for (const l of root.listeners) expect(l.signal?.aborted, l.type).toBe(false);
    chart.remove();
    for (const l of root.listeners) expect(l.signal?.aborted, l.type).toBe(true);
    for (const c of all.filter(e => e.className.startsWith('hc-layer-'))) expect(c.width + c.height).toBe(0);
  });

  it('keyboard: End returns to live, arrows pan, + zooms; Alt and Ctrl are left to the app', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true })); // reduced motion: immediate, verifiable effects
    const { chart, all } = mount();
    const root = all.find(e => e.className === 'hc-engine-root')!;
    const key = (k: string, mods: Record<string, boolean> = {}) => {
      let prevented = false;
      const e = {
        key: k,
        target: root,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        ...mods,
        preventDefault: () => (prevented = true),
      };
      root.listeners.filter(l => l.type === 'keydown').forEach(l => l.fn(e));
      return prevented;
    };
    const ts = chart.timeScale();
    const live = ts.scrollPosition();
    expect(key('ArrowLeft')).toBe(true);
    expect(ts.scrollPosition()).toBeLessThan(live);
    const away = ts.scrollPosition();
    expect(key('ArrowLeft', { altKey: true })).toBe(false);
    expect(ts.scrollPosition()).toBe(away);
    expect(key('End')).toBe(true);
    expect(ts.scrollPosition()).toBe(live);
    const spacing = ts.options().barSpacing;
    expect(key('+')).toBe(true);
    expect(ts.options().barSpacing).toBeGreaterThan(spacing);
    expect(key('a')).toBe(false);
  });

  it('pane header on hover: a series with no point at the hovered time keeps its last value', () => {
    const { chart, data } = mount();
    const sparse = chart.addSeries(LineSeries, { title: 'Spot' }, 1);
    sparse.setData([
      { time: data[10].time, value: 42 },
      { time: data[200].time, value: 77 },
    ]);
    const s = sparse as unknown as { valueAtOrBefore(t: number): number | null };
    expect(s.valueAtOrBefore(data[150].time)).toBe(42);
    expect(s.valueAtOrBefore(data[200].time)).toBe(77);
    expect(s.valueAtOrBefore(data[5].time)).toBeNull();
  });
});

describe('camera: smooth return to live and damped zoom', () => {
  it('scrollToRealTime glides to live without overshooting', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    const { scale } = timeAxis(2_000, 900, 1_764_000_000, 8);
    scale.scrollToPosition(-300, false);
    scale.scrollToRealTime();
    expect(scale.hasActiveMotion()).toBe(true);
    expect(scale.scrollPosition()).toBe(-300);
    scale.stepMotion(1_000);
    scale.stepMotion(1_100);
    const mid = scale.scrollPosition();
    expect(mid).toBeGreaterThan(-300);
    expect(mid).toBeLessThan(0);
    expect(scale.stepMotion(1_400)).toBe(false);
    expect(scale.scrollPosition()).toBe(0);
  });

  it('reduced motion requested by user: return to live is immediate', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const { scale } = timeAxis(2_000, 900, 1_764_000_000, 8);
    scale.scrollToPosition(-300, false);
    scale.scrollToRealTime();
    expect(scale.hasActiveMotion()).toBe(false);
    expect(scale.scrollPosition()).toBe(0);
  });

  it('damped zoom: two wheel ticks accumulate and the candle under the cursor stays anchored', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    const { scale } = timeAxis(2_000, 900, 1_764_000_000, 8);
    const anchorX = 400;
    const focal = scale.coordinateToLogical(anchorX)!;
    scale.zoomSmoothAt(anchorX, 1.25);
    scale.zoomSmoothAt(anchorX, 1.25);
    let t = 0;
    let guard = 0;
    while (scale.stepMotion((t += 16)) && guard++ < 200);
    expect(scale.options().barSpacing).toBeCloseTo(8 * 1.25 * 1.25, 6);
    expect(scale.coordinateToLogical(anchorX)!).toBeCloseTo(focal, 6);
    // A direct gesture (drag) interrupts the active animation.
    scale.zoomSmoothAt(anchorX, 2);
    scale.stopGlide();
    expect(scale.hasActiveMotion()).toBe(false);
  });
});

describe('counter-audit: binary-search jumps, zoomed-out Area/Bar, a11y & HUD', () => {
  it('buildTicks on 50,000 1-min candles runs in O(K log N) (< 15 ms) with no overlap', () => {
    const { scale } = timeAxis(50_000, 60, 1_764_000_000, 0.05, 1_440);
    const t0 = performance.now();
    const ticks = scale.buildTicks();
    const dt = performance.now() - t0;
    expect(dt).toBeLessThan(15);
    expect(ticks.length).toBeGreaterThanOrEqual(6);
    for (let i = 1; i < ticks.length; i++) {
      expect(ticks[i].x - ticks[i - 1].x).toBeGreaterThan(55);
    }
  });

  it('zoomed-out AreaSeries: polygon bounded by viewport width, high and low peaks preserved', () => {
    const N = 8_000;
    const WIDTH = 1_200;
    const { timeline, scale, times } = timeAxis(N, 900, 1_764_000_000, 0.15, WIDTH);
    const store = new ColumnarScalarStore();
    store.setData(
      Array.from({ length: N }, (_, i) => ({
        time: times[i],
        value: i === 2_500 ? 1_000 : i === 2_501 ? 0 : 500 + 15 * Math.cos(i / 40),
      })),
    );
    const sc = priceScale(0, 1_000, 300);
    const ops: Op[] = [];
    const opts = {
      visible: true,
      topColor: 'rgba(77, 163, 255, 0.35)',
      bottomColor: 'rgba(77, 163, 255, 0.02)',
      lineColor: '#4DA3FF',
      lineWidth: 2,
      lineStyle: 0,
      lineType: 0,
      lineVisible: false,
    } as unknown as AreaSeriesOptions;
    drawLineOrAreaSeries(recordingCtx(ops), store, opts, true, 300, timeline, scale, sc);
    const lineTos = ops.filter(o => o.name === 'lineTo');
    expect(lineTos.length).toBeLessThanOrEqual(4 * (WIDTH + 6));
    expect(lineTos.length).toBeLessThan(N / 2);
    const ys = lineTos.map(p => p.args[1]);
    expect(Math.min(...ys)).toBeCloseTo(0, 6);
    expect(ops.filter(o => o.name === 'fill').length).toBe(1);
  });

  it('zoomed-out BarSeries: single segment per pixel column, extremes preserved', () => {
    const N = 8_000;
    const WIDTH = 1_200;
    const { timeline, scale, times } = timeAxis(N, 900, 1_764_000_000, 0.15, WIDTH);
    const store = new ColumnarOhlcStore();
    store.setData(
      Array.from({ length: N }, (_, i) => ({
        time: times[i],
        open: 500,
        high: i === 4_000 ? 1_000 : 520,
        low: i === 4_001 ? 0 : 480,
        close: i % 2 === 0 ? 510 : 490,
      })),
    );
    const sc = priceScale(0, 1_000, 300);
    const ops: Op[] = [];
    drawBarSeries(
      recordingCtx(ops),
      store,
      { visible: true, upColor: '#2FD6A8', downColor: '#FF5C7A', openVisible: true, thinBars: false } as BarSeriesOptions,
      timeline,
      scale,
      sc,
    );
    const moveTos = ops.filter(o => o.name === 'moveTo');
    expect(moveTos.length).toBeLessThanOrEqual(WIDTH + 4);
    const allY = ops.filter(o => o.name === 'moveTo' || o.name === 'lineTo').map(o => o.args[1]);
    expect(Math.min(...allY)).toBeCloseTo(0, 6);
    expect(Math.max(...allY)).toBeCloseTo(300, 6);
  });

  it('dynamic EN/FR aria-label and background mask under crosshair time pill', () => {
    const { host, all } = fakeDom();
    const chart = createChart(host, {
      autoSize: false,
      width: 1200,
      height: 720,
      layout: { background: { type: ColorType.Solid, color: '#0B0F17' } },
      localization: { locale: 'en-US' },
    }) as unknown as HyperChartImpl;
    const root = all.find(e => e.className === 'hc-engine-root')!;
    expect(root.getAttribute('aria-label')).toBe('Chart');
    chart.applyOptions({ localization: { locale: 'fr-FR' } });
    expect(root.getAttribute('aria-label')).toBe('Graphique'); // i18n-ignore

    const candles = chart.addSeries(CandlestickSeries, {});
    const t0 = 1_764_000_000;
    candles.setData([
      { time: t0, open: 100, high: 110, low: 95, close: 105 },
      { time: t0 + 900, open: 105, high: 115, low: 100, close: 112 },
    ]);
    chart.flushNow();
    chart.setCrosshairPosition(105, t0 + 900, candles);
    chart.flushNow();
    const overlayOps = all.find(e => e.className === 'hc-layer-overlay')!.ops;
    // Two `fillRect` masks are painted (right price axis + bottom time axis) before the `roundRect` pills.
    expect(overlayOps.filter(o => o.name === 'fillRect').length).toBeGreaterThanOrEqual(2);
    chart.remove();
  });
});

describe('hollow candles when zoomed out (2026-11-29 re-verification)', () => {
  const N = 300;
  const hollow = (wickVisible: boolean): CandlestickSeriesOptions =>
    ({
      visible: true,
      upColor: 'transparent',
      downColor: '#FF5C7A',
      wickVisible,
      wickUpColor: '#2FD6A8',
      wickDownColor: '#FF5C7A',
      borderVisible: true,
      borderUpColor: '#2FD6A8',
      borderDownColor: '#FF5C7A',
    }) as CandlestickSeriesOptions;

  /** All candles are bullish: nothing else can be painted. */
  function draw(spacing: number, wickVisible: boolean): Op[] {
    const { timeline, scale, times } = timeAxis(N, 900, 1_764_000_000, spacing, 1_200);
    const store = new ColumnarOhlcStore();
    store.setData(Array.from({ length: N }, (_, i) => ({ time: times[i], open: 500, high: 620, low: 400, close: 560 })));
    const ops: Op[] = [];
    drawCandlestickSeries(recordingCtx(ops), store, hollow(wickVisible), timeline, scale, priceScale(0, 1_000, 300));
    return ops;
  }
  const painted = (ops: Op[]) => ops.filter(o => o.name === 'rect').length + ops.filter(o => o.name === 'lineTo').length;

  it('between decimation and 1.2 px per candle: bullish candles remain painted', () => {
    for (const spacing of [0.6, 0.8, 1.0, 1.15]) {
      const ops = draw(spacing, true);
      expect(painted(ops), `spacing ${spacing}`).toBeGreaterThan(N / 2);
      expect(ops.some(o => o.name === 'fill' || o.name === 'stroke')).toBe(true);
    }
  });

  it('wicks hidden, body too narrow for a border: bullish candles remain painted', () => {
    for (const spacing of [1.5, 2.5, 3.5]) {
      const ops = draw(spacing, false);
      expect(ops.filter(o => o.name === 'rect').length, `spacing ${spacing}`).toBeGreaterThan(N / 2);
      expect(ops.some(o => o.name === 'fill')).toBe(true);
    }
  });
});
