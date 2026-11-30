import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AreaSeries,
  BaselineSeries,
  CandlestickSeries,
  ColumnarOhlcStore,
  ColumnarScalarStore,
  createChart,
  createSeriesMarkers,
  createTextWatermark,
  HistogramSeries,
  HyperPriceScale,
  HyperTimeScale,
  LineSeries,
  LineStyle,
  LineType,
  MasterTimeline,
  PriceScaleMode,
} from './index';

interface FakeNode {
  tagName: string;
  className: string;
  width: number;
  height: number;
  clientWidth: number;
  clientHeight: number;
  style: Record<string, string>;
  children: FakeNode[];
  parent: FakeNode | null;
  appendChild(child: FakeNode): FakeNode;
  remove(): void;
  addEventListener(): void;
  removeEventListener(): void;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
  getContext?(kind: string): unknown;
}

function installFakeDom(drawOps: string[]): HTMLElement {
  const makeNode = (tag: string, w = 0, h = 0): FakeNode => {
    const node: FakeNode = {
      tagName: tag.toUpperCase(),
      className: '',
      width: w,
      height: h,
      clientWidth: w,
      clientHeight: h,
      style: {},
      children: [],
      parent: null,
      appendChild(child: FakeNode) {
        child.parent = node;
        node.children.push(child);
        return child;
      },
      remove() {
        if (!node.parent) return;
        const i = node.parent.children.indexOf(node);
        if (i >= 0) node.parent.children.splice(i, 1);
        node.parent = null;
      },
      addEventListener() {},
      removeEventListener() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: node.clientWidth || 1200, height: node.clientHeight || 720 }),
    };
    if (tag === 'canvas') {
      node.getContext = () => {
        const grad = { addColorStop: () => {} };
        return new Proxy(
          {
            canvas: node,
            measureText: (txt: string) => ({ width: String(txt).length * 7 }),
            createLinearGradient: () => grad,
          },
          {
            get(target, prop: string) {
              if (prop in target) return target[prop as keyof typeof target];
              return (..._args: unknown[]) => {
                drawOps.push(prop);
              };
            },
            set(target, prop: string, val: unknown) {
              (target as Record<string, unknown>)[prop] = val;
              return true;
            },
          },
        );
      };
    }
    return node;
  };

  let rafSeq = 1;
  vi.stubGlobal('document', {
    createElement: (tag: string) => makeNode(tag),
  });
  vi.stubGlobal('window', {
    devicePixelRatio: 2,
  });
  vi.stubGlobal('requestAnimationFrame', (_cb: FrameRequestCallback) => rafSeq++);
  vi.stubGlobal('cancelAnimationFrame', () => {});

  return makeNode('div', 1200, 720) as unknown as HTMLElement;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('HyperEngine — ColumnarOhlcStore & M4 LOD pyramid (50,000 candles)', () => {
  it('preserves exact extreme min/max wicks across 50,000 candles and updates buckets in O(1)', () => {
    const store = new ColumnarOhlcStore();
    const N = 50_000;
    const rows = new Array(N);
    let px = 90_000;
    let globalLow = Infinity;
    let globalHigh = -Infinity;
    for (let i = 0; i < N; i++) {
      const delta = Math.sin(i * 0.13) * 80 + Math.cos(i * 0.03) * 40;
      const o = px;
      const c = o + delta;
      // Inject an isolated flash crash and extreme spike to verify no LOD level smooths them out.
      const h = i === 17_777 ? 148_500 : Math.max(o, c) + 25;
      const l = i === 33_333 ? 41_200 : Math.min(o, c) - 25;
      if (h > globalHigh) globalHigh = h;
      if (l < globalLow) globalLow = l;
      rows[i] = { time: 1_700_000_000 + i * 60, open: o, high: h, low: l, close: c };
      px = c;
    }
    store.setData(rows);
    expect(store.length).toBe(N);

    const lod256 = store.chooseLod(0.002);
    expect(lod256?.stride).toBe(256);
    expect(lod256?.highs[Math.floor(17_777 / 256)]).toBe(148_500);
    expect(lod256?.lows[Math.floor(33_333 / 256)]).toBe(41_200);
    expect(store.minMaxInLocalRange(0, N - 1)).toEqual([globalLow, globalHigh]);

    // Live O(1) update: a new high on the last candle propagates immediately to all LOD levels.
    const lastT = 1_700_000_000 + (N - 1) * 60;
    store.update({ time: lastT, open: px, high: 199_999, low: px - 10, close: 199_500 });
    expect(store.minMaxInLocalRange(0, N - 1)).toEqual([globalLow, 199_999]);

    const action = store.update({ time: lastT + 60, open: 199_500, high: 201_000, low: 199_000, close: 200_800 });
    expect(action).toBe('append');
    expect(store.length).toBe(N + 1);
    expect(store.lastValid()?.close).toBe(200_800);
  });

  it('handles scalar series with whitespace gaps and mid-series insertion', () => {
    const scalar = new ColumnarScalarStore();
    scalar.setData([{ time: 100, value: 10 }, { time: 200 }, { time: 300, value: 30, color: '#ff0000' }]);
    expect(scalar.length).toBe(3);
    expect(Number.isNaN(scalar.values[1])).toBe(true);
    expect(scalar.minMaxInLocalRange(0, 2)).toEqual([10, 30]);

    scalar.update({ time: 250, value: 55 });
    expect(scalar.length).toBe(4);
    expect(scalar.minMaxInLocalRange(0, 3)).toEqual([10, 55]);
  });
});

describe('HyperEngine — Time/Price Scales & Kinetic Camera', () => {
  it('guarantees exact logical <-> coordinate reversibility and focal point invariance on zoom', () => {
    const tl = new MasterTimeline();
    const times = new Float64Array(1000);
    for (let i = 0; i < 1000; i++) times[i] = 1_700_000_000 + i * 300;
    tl.rebuildFrom([{ times, length: 1000 }]);

    const ts = new HyperTimeScale(
      tl,
      { barSpacing: 8, rightOffset: 6, minBarSpacing: 0.25 },
      () => 'fr-FR',
      () => {},
    );
    ts.setPlotSize(1000, 26, 600);

    for (const l of [-12.4, 0, 345.75, 999, 1008.2]) {
      const x = ts.logicalToCoordinate(l)!;
      expect(ts.coordinateToLogical(x)!).toBeCloseTo(l, 9);
    }

    const anchorX = 320;
    const beforeLogical = ts.coordinateToLogical(anchorX)!;
    ts.zoomAtCoordinate(anchorX, 1.65);
    expect(ts.coordinateToLogical(anchorX)!).toBeCloseTo(beforeLogical, 8);
    ts.zoomAtCoordinate(anchorX, 0.42);
    expect(ts.coordinateToLogical(anchorX)!).toBeCloseTo(beforeLogical, 8);

    const pos0 = ts.scrollPosition();
    ts.startInertia(1.5, 1000);
    expect(ts.hasActiveInertia()).toBe(true);
    expect(ts.stepInertia(1016)).toBe(true);
    expect(ts.scrollPosition()).toBeLessThan(pos0);
  });

  it('projects and inverts prices accurately in Normal, Logarithmic, and Percentage modes', () => {
    const src = {
      visible: true,
      computeBaseAutoscale: () => ({ priceRange: { minValue: 50_000, maxValue: 100_000 } }),
      firstVisibleValue: () => 60_000,
      minMove: () => 0.5,
      formatValue: (v: number) => v.toFixed(1),
    };
    const scale = new HyperPriceScale('right', { scaleMargins: { top: 0.1, bottom: 0.1 } }, () => {});
    scale.setPaneHeight(500);

    for (const mode of [PriceScaleMode.Normal, PriceScaleMode.Logarithmic, PriceScaleMode.Percentage]) {
      scale.applyOptions({ mode, autoScale: true });
      scale.recompute([src]);
      for (const p of [42_000, 50_000, 73_456.78, 100_000, 125_000]) {
        const y = scale.priceToCoordinate(p)!;
        expect(scale.coordinateToPrice(y)!).toBeCloseTo(p, 5);
      }
    }

    scale.zoomByAxisDrag(40);
    expect(scale.options().autoScale).toBe(false);
    scale.applyOptions({ autoScale: true });
    expect(scale.options().autoScale).toBe(true);
  });
});

describe('HyperEngine — 4-layer compositor, multi-pane, primitives & screenshot', () => {
  it('mounts 4 Canvas layers without innerHTML, handles multiple panes, primitives, and takeScreenshot()', () => {
    const drawOps: string[] = [];
    const host = installFakeDom(drawOps);

    const chart = createChart(host, { autoSize: false, width: 1200, height: 720 });
    const rootChildren = (host as unknown as FakeNode).children[0]?.children ?? [];
    const canvases = rootChildren.filter(c => c.tagName === 'CANVAS');
    expect(canvases.length).toBe(4);
    const badge = rootChildren.find(c => c.tagName === 'A') as unknown as { href?: string; textContent?: string } | undefined;
    expect(badge?.href).toBe('https://hyperchart.trade');
    expect(badge?.textContent).toBe('hyperchart.trade');
    expect(chart.timeScale().width()).toBeGreaterThan(1000);

    const candles = chart.addSeries(CandlestickSeries, { borderVisible: false });
    candles.setData([
      { time: 1000, open: 100, high: 112, low: 96, close: 108 },
      { time: 1060, open: 108, high: 115, low: 104, close: 111 },
      { time: 1120, open: 111, high: 114, low: 101, close: 103 },
    ]);
    const wm = createTextWatermark(chart.panes()[0], {
      lines: [{ text: 'BTC', color: 'rgba(255,255,255,0.1)', fontSize: 48 }],
    });
    const pl = candles.createPriceLine({
      price: 105,
      color: '#ff9900',
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: true,
      title: 'TP',
    });

    const vol = chart.addSeries(HistogramSeries, { color: '#2FD6A8' }, 1);
    vol.setData([
      { time: 1000, value: 420 },
      { time: 1060, value: 610 },
      { time: 1120, value: 380 },
    ]);
    const ma = chart.addSeries(LineSeries, { color: '#3FB8F0', lineType: LineType.WithSteps }, 1);
    ma.setData([
      { time: 1060, value: 515 },
      { time: 1120, value: 495 },
    ]);
    createSeriesMarkers(ma, [{ time: 1120, position: 'aboveBar', shape: 'arrowDown', color: '#ffffff' }]);

    const area = chart.addSeries(AreaSeries, { lineColor: '#4DA3FF' }, 2);
    area.setData([
      { time: 1000, value: 1 },
      { time: 1060, value: 2 },
      { time: 1120, value: 1.5 },
    ]);
    const base = chart.addSeries(BaselineSeries, { baseValue: { type: 'price', price: 0 } }, 2);
    base.setData([
      { time: 1000, value: -0.01 },
      { time: 1060, value: 0.02 },
      { time: 1120, value: 0.015 },
    ]);

    let primDraws = 0;
    const prim = {
      paneViews: () => [
        {
          zOrder: () => 'top' as const,
          renderer: () => ({
            draw: (t: { useMediaCoordinateSpace: (fn: (s: { mediaSize: { width: number; height: number } }) => void) => void }) =>
              t.useMediaCoordinateSpace(({ mediaSize }) => {
                if (mediaSize.width > 0 && mediaSize.height > 0) primDraws++;
              }),
          }),
        },
      ],
    };
    candles.attachPrimitive(prim);
    chart.setCrosshairPosition(108, 1060, candles);

    const snap = chart.takeScreenshot(true, true);
    expect(snap.width).toBe(2400);
    expect(snap.height).toBe(1440);
    expect(primDraws).toBeGreaterThan(0);
    expect(drawOps).toContain('drawImage');
    expect(chart.panes().length).toBe(3);

    candles.removePriceLine(pl);
    candles.detachPrimitive(prim);
    wm.detach();
    chart.removeSeries(area);
    chart.removeSeries(base);
    chart.removePane(2);
    expect(chart.panes().length).toBe(2);

    chart.remove();
    expect((host as unknown as FakeNode).children.length).toBe(0);
  });
});
