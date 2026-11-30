// Benchmark reproductible : HyperEngine vs TradingView lightweight-charts (v5)
// Exécution : npm run bench
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { gzipSync } from 'node:zlib';
import { JSDOM } from 'jsdom';

// --- Environnement DOM + Canvas 2D mock identique pour les deux moteurs ---
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  pretendToBeVisual: true,
});

const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;
globalThis.location = window.location;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.HTMLElement = window.HTMLElement;
globalThis.HTMLCanvasElement = window.HTMLCanvasElement;
globalThis.Element = window.Element;
globalThis.Node = window.Node;
globalThis.Event = window.Event;
globalThis.MouseEvent = window.MouseEvent;
globalThis.PointerEvent = window.MouseEvent;
globalThis.WheelEvent = window.WheelEvent;
globalThis.AbortController = window.AbortController;
globalThis.AbortSignal = window.AbortSignal;
globalThis.DOMRect = class DOMRect {
  constructor(x = 0, y = 0, width = 1280, height = 720) {
    this.x = x;
    this.y = y;
    this.width = width;
    this.height = height;
    this.top = y;
    this.left = x;
    this.right = x + width;
    this.bottom = y + height;
  }
};
globalThis.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};
globalThis.matchMedia = () => ({
  matches: false,
  media: '',
  onchange: null,
  addListener() {},
  removeListener() {},
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() {
    return false;
  },
});
Object.defineProperty(window, 'matchMedia', { value: globalThis.matchMedia, configurable: true });
Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true });

// File de rAF contrôlée manuellement pour forcer les frames synchrones de façon équitable.
let rafId = 0;
const rafQueue = new Map();
globalThis.requestAnimationFrame = cb => {
  const id = ++rafId;
  rafQueue.set(id, cb);
  return id;
};
globalThis.cancelAnimationFrame = id => {
  rafQueue.delete(id);
};
window.requestAnimationFrame = globalThis.requestAnimationFrame;
window.cancelAnimationFrame = globalThis.cancelAnimationFrame;

function flushFrames(maxPasses = 4) {
  let passes = 0;
  while (rafQueue.size > 0 && passes < maxPasses) {
    const batch = [...rafQueue.values()];
    rafQueue.clear();
    const now = performance.now();
    for (const cb of batch) cb(now);
    passes++;
  }
}

// Compteur global d'appels Canvas 2D partagé entre les deux moteurs
let canvasOps = 0;
let canvasDrawCalls = 0;

function resetCanvasCounters() {
  canvasOps = 0;
  canvasDrawCalls = 0;
}

const DRAW_METHODS = new Set([
  'fill',
  'stroke',
  'fillRect',
  'strokeRect',
  'fillText',
  'strokeText',
  'drawImage',
]);

function makeCountingCtx2D(canvas) {
  const grad = { addColorStop() {} };
  const target = {
    canvas,
    save() { canvasOps++; },
    restore() { canvasOps++; },
    scale() { canvasOps++; },
    translate() { canvasOps++; },
    setTransform() { canvasOps++; },
    resetTransform() { canvasOps++; },
    clearRect() { canvasOps++; },
    beginPath() { canvasOps++; },
    closePath() { canvasOps++; },
    moveTo() { canvasOps++; },
    lineTo() { canvasOps++; },
    rect() { canvasOps++; },
    roundRect() { canvasOps++; },
    arc() { canvasOps++; },
    clip() { canvasOps++; },
    setLineDash() { canvasOps++; },
    fill() { canvasOps++; canvasDrawCalls++; },
    stroke() { canvasOps++; canvasDrawCalls++; },
    fillRect() { canvasOps++; canvasDrawCalls++; },
    strokeRect() { canvasOps++; canvasDrawCalls++; },
    fillText() { canvasOps++; canvasDrawCalls++; },
    strokeText() { canvasOps++; canvasDrawCalls++; },
    drawImage() { canvasOps++; canvasDrawCalls++; },
    measureText(txt) {
      return {
        width: String(txt).length * 7,
        actualBoundingBoxAscent: 9,
        actualBoundingBoxDescent: 2,
      };
    },
    createLinearGradient() { return grad; },
    createRadialGradient() { return grad; },
  };
  return new Proxy(target, {
    get(obj, prop) {
      if (prop in obj) return obj[prop];
      return (..._args) => {
        canvasOps++;
        if (DRAW_METHODS.has(String(prop))) canvasDrawCalls++;
      };
    },
    set(obj, prop, val) {
      obj[prop] = val;
      return true;
    },
  });
}

HTMLCanvasElement.prototype.getContext = function getContext(type) {
  if (type !== '2d') return null;
  if (!this.__benchCtx) this.__benchCtx = makeCountingCtx2D(this);
  return this.__benchCtx;
};

function makeContainer(width = 1280, height = 720) {
  const el = document.createElement('div');
  Object.defineProperty(el, 'clientWidth', { value: width, configurable: true });
  Object.defineProperty(el, 'clientHeight', { value: height, configurable: true });
  el.getBoundingClientRect = () => new DOMRect(0, 0, width, height);
  document.body.appendChild(el);
  return el;
}

// Générateur déterministe de bougies OHLC
function generateOhlc(count, startTs = 1_700_000_000, stepSec = 60) {
  const out = new Array(count);
  let price = 50_000;
  let seed = 42;
  for (let i = 0; i < count; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const r1 = (seed / 0xffffffff) - 0.5;
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const r2 = seed / 0xffffffff;
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const r3 = seed / 0xffffffff;
    const open = price;
    const close = Math.max(100, open + r1 * 120);
    const high = Math.max(open, close) + r2 * 60;
    const low = Math.max(50, Math.min(open, close) - r3 * 60);
    out[i] = { time: startTs + i * stepSec, open, high, low, close };
    price = close;
  }
  return out;
}

// Imports dynamiques après initialisation JSDOM
const hyper = await import('../dist/index.js');
const lwc = await import('lightweight-charts');

const engines = [
  {
    name: 'HyperEngine',
    createChart: (el, opts) => hyper.createChart(el, opts),
    CandlestickSeries: hyper.CandlestickSeries,
  },
  {
    name: 'TradingView LWC v5',
    createChart: (el, opts) => lwc.createChart(el, opts),
    CandlestickSeries: lwc.CandlestickSeries,
  },
];

function benchSetData(engine, candles, runs = 5) {
  const times = [];
  for (let r = 0; r < runs; r++) {
    const el = makeContainer(1280, 720);
    const chart = engine.createChart(el, { width: 1280, height: 720 });
    const series = chart.addSeries(engine.CandlestickSeries, {});
    flushFrames();
    const t0 = performance.now();
    series.setData(candles);
    flushFrames();
    const dt = performance.now() - t0;
    times.push(dt);
    chart.remove();
    el.remove();
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)];
}

function benchStreamingUpdates(engine, baseCandles, updateCount = 10_000) {
  const el = makeContainer(1280, 720);
  const chart = engine.createChart(el, { width: 1280, height: 720 });
  const series = chart.addSeries(engine.CandlestickSeries, {});
  series.setData(baseCandles);
  flushFrames();

  const last = baseCandles[baseCandles.length - 1];
  const updates = new Array(updateCount);
  let curTime = last.time;
  let curPrice = last.close;
  for (let i = 0; i < updateCount; i++) {
    // 4 ticks sur la même bougie, puis 1 nouvelle bougie
    if (i % 5 === 4) curTime += 60;
    curPrice += ((i % 7) - 3) * 2.5;
    updates[i] = {
      time: curTime,
      open: last.open,
      high: Math.max(last.open, curPrice) + 5,
      low: Math.min(last.open, curPrice) - 5,
      close: curPrice,
    };
  }

  const t0 = performance.now();
  for (let i = 0; i < updateCount; i++) {
    series.update(updates[i]);
    if ((i & 63) === 63) flushFrames();
  }
  flushFrames();
  const dt = performance.now() - t0;

  chart.remove();
  el.remove();
  return dt;
}

function benchZoomedOutRender(engine, candles, frames = 30) {
  const el = makeContainer(1280, 720);
  const chart = engine.createChart(el, { width: 1280, height: 720 });
  const series = chart.addSeries(engine.CandlestickSeries, {});
  series.setData(candles);
  chart.timeScale().fitContent();
  flushFrames();

  resetCanvasCounters();
  const t0 = performance.now();
  for (let i = 0; i < frames; i++) {
    // Léger pan sur toute la plage dézoomée pour forcer un repaint complet
    const shift = i * 50;
    chart.timeScale().setVisibleLogicalRange({
      from: shift,
      to: candles.length - 1 - (frames - i) * 50,
    });
    flushFrames();
  }
  const dt = performance.now() - t0;
  const avgMs = dt / frames;
  const avgOps = Math.round(canvasOps / frames);
  const avgDrawCalls = Math.round(canvasDrawCalls / frames);

  chart.remove();
  el.remove();
  return { avgMs, avgOps, avgDrawCalls };
}

function benchCrosshairMove(engine, candles, moves = 200) {
  const el = makeContainer(1280, 720);
  const chart = engine.createChart(el, { width: 1280, height: 720 });
  const series = chart.addSeries(engine.CandlestickSeries, {});
  series.setData(candles);
  flushFrames();

  const startIdx = Math.max(0, candles.length - moves - 10);
  // Warmup
  const warm = candles[startIdx];
  chart.setCrosshairPosition(warm.close, warm.time, series);
  flushFrames();

  resetCanvasCounters();
  const t0 = performance.now();
  for (let i = 0; i < moves; i++) {
    const c = candles[startIdx + i];
    chart.setCrosshairPosition(c.close, c.time, series);
    flushFrames();
  }
  const dt = performance.now() - t0;
  const avgMs = dt / moves;
  const avgOps = Math.round(canvasOps / moves);
  const avgDrawCalls = Math.round(canvasDrawCalls / moves);

  chart.remove();
  el.remove();
  return { avgMs, avgOps, avgDrawCalls };
}

// --- Exécution des benchmarks ---
console.log('=== HyperEngine vs TradingView lightweight-charts v5 ===');
console.log(`Node ${process.version} | Platform: ${process.platform} ${process.arch}\n`);

const data10k = generateOhlc(10_000);
const data50k = generateOhlc(50_000);
const data100k = generateOhlc(100_000);

// Warmup JIT
for (const eng of engines) {
  benchSetData(eng, generateOhlc(1_000), 2);
}

const results = {};

for (const eng of engines) {
  const set10k = benchSetData(eng, data10k, 5);
  const set50k = benchSetData(eng, data50k, 5);
  const set100k = benchSetData(eng, data100k, 3);
  const stream10k = benchStreamingUpdates(eng, data10k, 10_000);
  const zoom50k = benchZoomedOutRender(eng, data50k, 30);
  const crosshair = benchCrosshairMove(eng, data10k, 200);
  results[eng.name] = { set10k, set50k, set100k, stream10k, zoom50k, crosshair };
}

// Tailles de bundle
const hyperMin = readFileSync(new URL('../dist/index.min.js', import.meta.url));
const hyperGz = gzipSync(hyperMin);
const lwcPath = new URL('../node_modules/lightweight-charts/dist/lightweight-charts.production.mjs', import.meta.url);
const lwcMin = readFileSync(lwcPath);
const lwcGz = gzipSync(lwcMin);

const fmt = n => `${n.toFixed(2)} ms`;
const ratio = (a, b) => (b / a >= 1 ? `${(b / a).toFixed(2)}x plus rapide` : `${(a / b).toFixed(2)}x plus lent`);

const h = results['HyperEngine'];
const t = results['TradingView LWC v5'];

console.table([
  {
    Scénario: 'Chargement setData (10 000 bougies)',
    HyperEngine: fmt(h.set10k),
    'TradingView LWC v5': fmt(t.set10k),
    Comparatif: ratio(h.set10k, t.set10k),
  },
  {
    Scénario: 'Chargement setData (50 000 bougies)',
    HyperEngine: fmt(h.set50k),
    'TradingView LWC v5': fmt(t.set50k),
    Comparatif: ratio(h.set50k, t.set50k),
  },
  {
    Scénario: 'Chargement setData (100 000 bougies)',
    HyperEngine: fmt(h.set100k),
    'TradingView LWC v5': fmt(t.set100k),
    Comparatif: ratio(h.set100k, t.set100k),
  },
  {
    Scénario: 'Streaming temps réel (10 000 ticks update)',
    HyperEngine: fmt(h.stream10k),
    'TradingView LWC v5': fmt(t.stream10k),
    Comparatif: ratio(h.stream10k, t.stream10k),
  },
  {
    Scénario: 'Rendu dézoomé 50 000 bougies (ms/frame)',
    HyperEngine: `${h.zoom50k.avgMs.toFixed(2)} ms (${h.zoom50k.avgOps} ops, ${h.zoom50k.avgDrawCalls} draws)`,
    'TradingView LWC v5': `${t.zoom50k.avgMs.toFixed(2)} ms (${t.zoom50k.avgOps} ops, ${t.zoom50k.avgDrawCalls} draws)`,
    Comparatif: ratio(h.zoom50k.avgMs, t.zoom50k.avgMs),
  },
  {
    Scénario: 'Mouvement réticule sur 10k bougies (ms/frame)',
    HyperEngine: `${h.crosshair.avgMs.toFixed(3)} ms (${h.crosshair.avgOps} ops, ${h.crosshair.avgDrawCalls} draws)`,
    'TradingView LWC v5': `${t.crosshair.avgMs.toFixed(3)} ms (${t.crosshair.avgOps} ops, ${t.crosshair.avgDrawCalls} draws)`,
    Comparatif: ratio(h.crosshair.avgMs, t.crosshair.avgMs),
  },
  {
    Scénario: 'Taille du bundle (minifié / gzip)',
    HyperEngine: `${(hyperMin.length / 1024).toFixed(1)} KB / ${(hyperGz.length / 1024).toFixed(1)} KB`,
    'TradingView LWC v5': `${(lwcMin.length / 1024).toFixed(1)} KB / ${(lwcGz.length / 1024).toFixed(1)} KB`,
    Comparatif: `${((1 - hyperGz.length / lwcGz.length) * 100).toFixed(1)}% plus léger (gzip)`,
  },
]);
