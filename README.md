# HyperEngine

**High-performance, zero-dependency Canvas 2D financial charting engine in TypeScript — built as a drop-in replacement for TradingView `lightweight-charts`.**

Zero runtime dependencies · Drop-in compatible API · 4 decoupled HiDPI Canvas 2D layers · Columnar `Float64Array` storage · M4 LOD pyramid · Kinetic 120+ FPS camera.

---

## Why HyperEngine?

`HyperEngine` was built to **replace TradingView `lightweight-charts`** in demanding trading and market-analysis applications (order-book heatmaps, tens of thousands of historical candles, high-frequency WebSocket feeds, multi-pane indicators, and custom drawing primitives), while preserving a **familiar, drop-in compatible TypeScript API** (`createChart`, `addSeries`, `CandlestickSeries`, `LineSeries`, `AreaSeries`, `BarSeries`, `HistogramSeries`, `BaselineSeries`, `createSeriesMarkers`, `createTextWatermark`, `ISeriesPrimitive`, etc.).

Where TradingView `lightweight-charts` hits bottlenecks when loading large histories, ingesting intensive real-time tick streams, or rendering deeply zoomed-out views (over 14,000 Canvas draw calls per frame), HyperEngine uses a data-oriented columnar memory layout and a decoupled multi-layer rendering pipeline engineered from the ground up for sustained high-frame-rate responsiveness.

---

## Speed Benchmarks: HyperEngine vs TradingView `lightweight-charts` v5

Reproducible benchmarks executed on the exact same environment (`Node v24.19.0`, `win32 x64`, identical instrumented DOM + Canvas 2D context for both engines, `lightweight-charts@5.3.0`).

| Scenario | HyperEngine | TradingView LWC v5 | HyperEngine Advantage |
| --- | ---: | ---: | --- |
| **Bulk load `setData` (10,000 candles)** | **1.17 ms** | 21.29 ms | **18.2× faster** |
| **Bulk load `setData` (50,000 candles)** | **3.61 ms** | 65.94 ms | **18.3× faster** |
| **Bulk load `setData` (100,000 candles)** | **5.58 ms** | 115.79 ms | **20.8× faster** |
| **Real-time streaming (10,000 `update` ticks)** | **43.69 ms** | 1,863.05 ms | **42.6× faster** |
| **Zoomed-out render — 50,000 candles (ms / frame)** | **0.67 ms** *(2,560 ops · 35 draws)* | 4.28 ms *(14,797 ops · 14,512 draws)* | **6.4× faster · 414× fewer draw calls** |
| **Crosshair move on 10,000 candles (ms / frame)** | **0.011 ms** *(25 ops · 8 draws)* | 0.403 ms *(62 ops · 6 draws)* | **35.4× faster** |
| **Bundle size (minified / gzip)** | **91.8 KB / 25.7 KB** | 185.5 KB / 59.5 KB | **56.8% smaller (gzip)** |

> **Reproduce these benchmarks locally:**
> ```bash
> npm install
> npm run bench
> ```
> The full benchmark harness is available in [`benchmarks/compare-tradingview.mjs`](./benchmarks/compare-tradingview.mjs). Headless timings measure JavaScript CPU + Canvas 2D command preparation; in a real browser with GPU rasterization, the **414× reduction in Canvas draw calls** on zoomed-out views widens the frame-rate advantage even further.

---

## How HyperEngine Works

### 1. 4-Layer Decoupled HiDPI Canvas 2D Compositor (`hyper-chart.ts`, `dirty.ts`)

Instead of repainting the entire chart scene on every pointer movement or state update, HyperEngine splits rendering into **4 stacked HiDPI canvases** driven by a dirty-flag bitmask (`Dirty`):

| Layer | Contents | Repainted only when… |
| --- | --- | --- |
| **Layer 0 (`bg`)** | Background (solid / gradient), price & time grid, background primitives (heatmaps, volume profiles, study ribbons) | Resize, theme change, pan/zoom, or grid option update |
| **Layer 1 (`market`)** | Watermark, batched candlesticks/bars/lines/areas/histograms/baselines, pane separators | Data change, live tick update, or pan/zoom |
| **Layer 2 (`objects`)** | Price lines (alerts, orders, markers), foreground primitives (drawings), price & time axes | Object, scale, or data update |
| **Layer 3 (`overlay`)** | Crosshair (`Normal` / `Magnet` / `Hidden`), axis cursor pills, hover markers | Pointer movement (**< 0.02 ms**, zero candle repaint) |

### 2. Columnar `Float64Array` Storage (`columnar-data.ts`)

OHLC series (`ColumnarOhlcStore`) and scalar series (`ColumnarScalarStore`) are stored in contiguous typed arrays (`Float64Array` for `time`, `open`, `high`, `low`, `close`, `value`) rather than arrays of heap-allocated JavaScript objects:

- **Zero Garbage Collector pressure** when loading 100,000+ candles.
- **Cache-friendly sequential scans** for rendering and visible-range autoscaling.
- **`O(log N)` binary search** (`lowerBoundF64`, `binarySearchF64`) over the unified `MasterTimeline`.

### 3. M4 LOD Pyramid & Vector Batching (`columnar-data.ts`, `series-renderers.ts`)

When zoomed out so that multiple candles fall within a single horizontal pixel, drawing every candle individually wastes thousands of draw calls for an identical visual result. HyperEngine automatically maintains a **multi-resolution M4 LOD pyramid (`LOD_STRIDES`)** that decimates candles while preserving **exact** open, high, low, and close extrema for every bucket:

- **Color-batched rendering**: all bullish wicks, bullish bodies, bearish wicks, and bearish bodies are merged into minimal `beginPath()` + `fill()` / `stroke()` passes.
- **Result**: ~**35 draw calls** to render 50,000 candles vs ~**14,500 draw calls** on TradingView `lightweight-charts`.

### 4. Exact `O(1)` Scales & Kinetic Camera (`scales-and-camera.ts`)

- Exact `O(1)` time ↔ pixel and price ↔ pixel coordinate transforms.
- Price scale modes: `Normal`, `Logarithmic`, `Percentage`, `IndexedTo100`.
- Anti-collision solver for price-axis label pills.
- Kinetic camera: cursor-anchored wheel zoom, 2-finger pinch-to-zoom, and exponential drag inertia (`τ = 220 ms`).
- Native **multi-pane** support (`IPaneApi`) with compact per-pane headers (`pane-header.ts`).

---

## Installation

### Directly from GitHub (ready to install & build)

```bash
npm install github:mkytbf-sketch/HyperEngine
```

Or clone and build locally:

```bash
git clone https://github.com/mkytbf-sketch/HyperEngine.git
cd HyperEngine
npm install
npm run build
```

The build outputs:
- `dist/index.js` (ESM + sourcemap)
- `dist/index.min.js` (Minified ESM — 91.8 KB, 25.7 KB gzip)
- `dist/index.cjs` (CommonJS + sourcemap)
- `dist/*.d.ts` (Full TypeScript declarations)

---

## Quick Start (Drop-In TradingView-Compatible API)

```ts
import {
  createChart,
  CandlestickSeries,
  HistogramSeries,
  LineSeries,
  ColorType,
  CrosshairMode,
} from '@hyperchart/hyper-engine';

const container = document.getElementById('chart')!;

const chart = createChart(container, {
  width: 1280,
  height: 720,
  layout: {
    background: { type: ColorType.Solid, color: '#0b0e14' },
    textColor: '#d1d4dc',
  },
  crosshair: {
    mode: CrosshairMode.Normal,
  },
});

// Primary candlestick series
const candles = chart.addSeries(CandlestickSeries, {
  upColor: '#26a69a',
  downColor: '#ef5350',
  borderVisible: false,
  wickUpColor: '#26a69a',
  wickDownColor: '#ef5350',
});

candles.setData([
  { time: 1700000000, open: 50000, high: 50420, low: 49850, close: 50310 },
  { time: 1700000060, open: 50310, high: 50600, low: 50200, close: 50540 },
  { time: 1700000120, open: 50540, high: 50590, low: 50100, close: 50180 },
]);

// Real-time WebSocket tick update
candles.update({
  time: 1700000120,
  open: 50540,
  high: 50650,
  low: 50100,
  close: 50610,
});

// Secondary sub-pane (e.g. volume or oscillator)
const volume = chart.addSeries(HistogramSeries, { color: '#26a69a88' }, 1);
volume.setData([
  { time: 1700000000, value: 142.5 },
  { time: 1700000060, value: 218.0 },
  { time: 1700000120, value: 185.3 },
]);

// Moving average overlay
const sma = chart.addSeries(LineSeries, { color: '#2962ff', lineWidth: 2 });
sma.setData([
  { time: 1700000000, value: 50200 },
  { time: 1700000060, value: 50350 },
  { time: 1700000120, value: 50310 },
]);

chart.timeScale().fitContent();
```

---

## Available Scripts

```bash
npm run check   # Strict TypeScript type checking (tsc --noEmit)
npm test        # Vitest unit test suite (31 tests)
npm run build   # Build ESM + minified ESM + CJS + .d.ts declarations
npm run bench   # Reproducible benchmark: HyperEngine vs TradingView lightweight-charts v5
```

---

## Source Architecture

```text
src/
├── index.ts              # Public package entry point
├── types.ts              # Public TypeScript contracts (IChartApi, ISeriesApi, options, primitives…)
├── columnar-data.ts      # Float64Array columnar stores, MasterTimeline & M4 LOD pyramid
├── scales-and-camera.ts  # O(1) time/price scales, tick generation & kinetic camera
├── series-model.ts       # Series, pane, price-line & primitive data models
├── series-renderers.ts   # Batched Canvas 2D renderers (Candlestick, Bar, Line, Area, Histogram, Baseline)
├── hyper-chart.ts        # 4-layer HiDPI compositor & pointer/keyboard/touch interaction controller
├── pane-header.ts        # Compact sub-pane headers
├── default-options.ts    # Default chart options & deep merge helper
├── dirty.ts              # Layer-selective dirty-flag bitmask
├── headless-ctx.ts       # Minimal Canvas 2D fallback context for headless/jsdom tests
├── engine.test.ts        # Core engine unit tests
└── engine-audit.test.ts  # Regression tests (LOD, axes, crosshair, memory cleanup, hollow candles)
```

---

## License & Attribution

Licensed under the **Apache License 2.0** — see [`LICENSE`](./LICENSE) and [`NOTICE`](./NOTICE).

**Mandatory Attribution (`hyperchart.trade`):**
- Under Section 4(d) of the Apache License 2.0 and the [`NOTICE`](./NOTICE) file, any application, website, or derivative work using HyperEngine must credit **HyperChart** with a visible link to **[https://hyperchart.trade](https://hyperchart.trade)**.
- **Automatic in-chart attribution:** Every chart created with `createChart()` automatically renders a lightweight, clickable **`hyperchart.trade`** badge in the bottom-left corner (`layout.attributionLogo: true` by default), satisfying the attribution requirement out of the box.
