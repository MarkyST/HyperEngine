// Rendu vectoriel Canvas 2D batché haute performance de toutes les familles de séries de HyperEngine :
// Candlestick (pleines & creuses + LOD M4), Bar (OHLC), Line (Simple, WithSteps, points, couleurs par segment),
// Area (dégradé vertical), Histogram (volume, strates empilées, MACD) et Baseline (taux de financement dynamique).

import { binarySearchF64, type ColumnarOhlcStore, type ColumnarScalarStore, lowerBoundF64, type MasterTimeline } from './columnar-data';
import type { HyperPriceScale, HyperTimeScale } from './scales-and-camera';
import {
  type AreaSeriesOptions,
  type BarSeriesOptions,
  type BaselineSeriesOptions,
  type CandlestickSeriesOptions,
  type HistogramSeriesOptions,
  type LineSeriesOptions,
  LineStyle,
  LineType,
  type SeriesMarker,
  type TextWatermarkOptions,
} from './types';

export function applyLineDash(ctx: CanvasRenderingContext2D, style: LineStyle): void {
  switch (style) {
    case LineStyle.Dotted:
      ctx.setLineDash([2, 3]);
      break;
    case LineStyle.Dashed:
      ctx.setLineDash([6, 4]);
      break;
    case LineStyle.LargeDashed:
      ctx.setLineDash([10, 6]);
      break;
    case LineStyle.SparseDotted:
      ctx.setLineDash([2, 7]);
      break;
    case LineStyle.Solid:
    default:
      ctx.setLineDash([]);
      break;
  }
}

function isTransparent(color: string | undefined): boolean {
  if (!color) return true;
  return color === 'transparent' || color === 'rgba(0, 0, 0, 0)' || color === 'rgba(0,0,0,0)';
}

/** Convertit un timestamp de série en abscisse X rapide (O(1) si aligné sur la timeline maîtresse, sinon O(log N)). */
function resolveX(
  time: number,
  localIndex: number,
  offsetInMaster: number,
  timeline: MasterTimeline,
  timeScale: HyperTimeScale,
): number | null {
  const masterIdx =
    offsetInMaster >= 0 && offsetInMaster + localIndex < timeline.length && timeline.times[offsetInMaster + localIndex] === time
      ? offsetInMaster + localIndex
      : timeline.logicalOfTime(time);
  return timeScale.logicalToCoordinate(masterIdx);
}

/** Détermine le décalage direct en O(1) lorsque `store.times` est une tranche contiguë de `timeline.times`. */
export function detectMasterOffset(storeTimes: Float64Array, storeLen: number, timeline: MasterTimeline): number {
  if (storeLen === 0 || timeline.length === 0) return -1;
  if (storeLen === timeline.length && storeTimes[0] === timeline.times[0] && storeTimes[storeLen - 1] === timeline.times[storeLen - 1]) {
    return 0;
  }
  const idx = binarySearchF64(timeline.times, timeline.length, storeTimes[0]);
  if (idx >= 0 && idx + storeLen <= timeline.length && storeTimes[storeLen - 1] === timeline.times[idx + storeLen - 1]) {
    return idx;
  }
  return -1;
}

/** Bornes locales `[i0, i1]` visibles pour la plage logique `[from, to]` de la timeline maîtresse. */
export function visibleLocalSpan(
  storeTimes: Float64Array,
  storeLen: number,
  timeline: MasterTimeline,
  fromLogical: number,
  toLogical: number,
): [number, number] | null {
  if (storeLen === 0 || timeline.length === 0) return null;
  const offset = detectMasterOffset(storeTimes, storeLen, timeline);
  if (offset >= 0) {
    const i0 = Math.max(0, Math.floor(fromLogical) - 2 - offset);
    const i1 = Math.min(storeLen - 1, Math.ceil(toLogical) + 2 - offset);
    return i0 <= i1 ? [i0, i1] : null;
  }
  const tMin = timeline.timeAtLogical(Math.floor(fromLogical) - 2);
  const tMax = timeline.timeAtLogical(Math.ceil(toLogical) + 2);
  if (tMin === null || tMax === null) return [0, storeLen - 1];
  const i0 = Math.max(0, lowerBoundF64(storeTimes, storeLen, tMin) - 1);
  const i1 = Math.min(storeLen - 1, lowerBoundF64(storeTimes, storeLen, tMax) + 1);
  return i0 <= i1 ? [i0, i1] : null;
}

// ── 1. Candlesticks (pleines, creuses & LOD M4) ──

export function drawCandlestickSeries(
  ctx: CanvasRenderingContext2D,
  store: ColumnarOhlcStore,
  opts: CandlestickSeriesOptions,
  timeline: MasterTimeline,
  timeScale: HyperTimeScale,
  priceScale: HyperPriceScale,
): void {
  if (!opts.visible || store.length === 0 || !priceScale.hasRange()) return;
  if (
    isTransparent(opts.upColor) &&
    isTransparent(opts.downColor) &&
    (!opts.wickVisible || (isTransparent(opts.wickUpColor) && isTransparent(opts.wickDownColor))) &&
    !opts.borderVisible
  ) {
    return;
  }
  const range = timeScale.getVisibleLogicalRange();
  if (!range) return;
  const span = visibleLocalSpan(store.times, store.length, timeline, range.from, range.to);
  if (!span) return;
  const [i0, i1] = span;
  const spacing = timeScale.options().barSpacing;
  const offset = detectMasterOffset(store.times, store.length, timeline);

  // Mode dézoomé M4 LOD : agrégation min/max exacte par colonne pixel (50 000+ bougies < 1 ms).
  const lod = store.chooseLod(spacing);
  if (lod && !store.colors) {
    const b0 = Math.max(0, Math.floor(i0 / lod.stride));
    const b1 = Math.min(lod.length - 1, Math.floor(i1 / lod.stride));
    const colW = Math.max(1, Math.round(spacing * lod.stride));
    // Bougies creuses à mèche transparente : la couleur du contour, sinon elles disparaissaient en vue dézoomée.
    const upStroke = [opts.wickUpColor, opts.upColor, opts.borderUpColor].find(c => !isTransparent(c)) ?? opts.upColor;
    if (!isTransparent(upStroke)) {
      ctx.beginPath();
      ctx.strokeStyle = upStroke;
      ctx.lineWidth = colW;
      for (let b = b0; b <= b1; b++) {
        const o = lod.opens[b];
        if (!Number.isFinite(o) || lod.closes[b] < o) continue;
        const midIdx = (lod.startIdx[b] + lod.endIdx[b]) * 0.5;
        const x = timeScale.logicalToCoordinate(offset >= 0 ? offset + midIdx : timeline.logicalOfTime(store.times[lod.startIdx[b]]));
        const yH = priceScale.priceToCoordinate(lod.highs[b]);
        const yL = priceScale.priceToCoordinate(lod.lows[b]);
        if (x === null || yH === null || yL === null) continue;
        const px = Math.round(x) + 0.5;
        ctx.moveTo(px, yH);
        ctx.lineTo(px, Math.max(yH + 1, yL));
      }
      ctx.stroke();
    }

    const downStroke = !isTransparent(opts.wickDownColor) ? opts.wickDownColor : opts.downColor;
    if (!isTransparent(downStroke)) {
      ctx.beginPath();
      ctx.strokeStyle = downStroke;
      ctx.lineWidth = colW;
      for (let b = b0; b <= b1; b++) {
        const o = lod.opens[b];
        if (!Number.isFinite(o) || lod.closes[b] >= o) continue;
        const midIdx = (lod.startIdx[b] + lod.endIdx[b]) * 0.5;
        const x = timeScale.logicalToCoordinate(offset >= 0 ? offset + midIdx : timeline.logicalOfTime(store.times[lod.startIdx[b]]));
        const yH = priceScale.priceToCoordinate(lod.highs[b]);
        const yL = priceScale.priceToCoordinate(lod.lows[b]);
        if (x === null || yH === null || yL === null) continue;
        const px = Math.round(x) + 0.5;
        ctx.moveTo(px, yH);
        ctx.lineTo(px, Math.max(yH + 1, yL));
      }
      ctx.stroke();
    }
    return;
  }

  const bodyW = Math.max(1, Math.floor(spacing * 0.78));
  const halfW = (bodyW - 1) * 0.5;
  const hollowUp = isTransparent(opts.upColor) && opts.borderVisible;

  // 1) Mèches batchées en 2 appels GPU/Canvas (haussier puis baissier), coupées autour des bougies creuses.
  if (opts.wickVisible && spacing >= 1.2) {
    for (const upPass of [true, false]) {
      const wickColor = upPass ? opts.wickUpColor : opts.wickDownColor;
      if (isTransparent(wickColor)) continue;
      ctx.beginPath();
      ctx.strokeStyle = wickColor;
      ctx.lineWidth = 1;
      ctx.setLineDash([]);
      for (let i = i0; i <= i1; i++) {
        const o = store.opens[i];
        if (!Number.isFinite(o)) continue;
        const c = store.closes[i];
        const isUp = c >= o;
        if (isUp !== upPass || store.wickColors?.[i]) continue;
        const x = resolveX(store.times[i], i, offset, timeline, timeScale);
        const yH = priceScale.priceToCoordinate(store.highs[i]);
        const yL = priceScale.priceToCoordinate(store.lows[i]);
        if (x === null || yH === null || yL === null) continue;
        const px = Math.round(x) + 0.5;
        if (upPass && hollowUp && bodyW >= 3) {
          const yO = priceScale.priceToCoordinate(o)!;
          const yC = priceScale.priceToCoordinate(c)!;
          const top = Math.min(yO, yC);
          const bot = Math.max(yO, yC);
          if (yH < top) {
            ctx.moveTo(px, yH);
            ctx.lineTo(px, top);
          }
          if (yL > bot) {
            ctx.moveTo(px, bot);
            ctx.lineTo(px, yL);
          }
        } else {
          ctx.moveTo(px, yH);
          ctx.lineTo(px, yL);
        }
      }
      ctx.stroke();
    }
  }

  // 2) Corps pleins batchés en 2 appels `fill()` (haussier puis baissier).
  for (const upPass of [true, false]) {
    let fillColor = upPass ? opts.upColor : opts.downColor;
    const borderColor = upPass ? opts.borderUpColor : opts.borderDownColor;
    let hasFill = !isTransparent(fillColor);
    const hasBorder = opts.borderVisible && !isTransparent(borderColor) && bodyW >= 3;
    // Bougie creuse (corps transparent) trop étroite pour un contour : peinte pleine, de la couleur de son contour ou
    // à défaut de sa mèche. Sans cela elle n'était plus dessinée du tout en vue dézoomée (ni corps, ni contour, et
    // pas de mèche sous 1,2 px par bougie ou quand les mèches sont masquées).
    if (!hasFill && bodyW < 3) {
      const wickColor = upPass ? opts.wickUpColor : opts.wickDownColor;
      const solid = opts.borderVisible && !isTransparent(borderColor) ? borderColor : wickColor;
      if (!isTransparent(solid)) {
        fillColor = solid;
        hasFill = true;
      }
    }
    if (!hasFill && !hasBorder) continue;

    ctx.beginPath();
    for (let i = i0; i <= i1; i++) {
      const o = store.opens[i];
      if (!Number.isFinite(o)) continue;
      const c = store.closes[i];
      const isUp = c >= o;
      if (isUp !== upPass || store.colors?.[i]) continue;
      const x = resolveX(store.times[i], i, offset, timeline, timeScale);
      if (x === null) continue;
      if (spacing < 1.2) {
        const yH = priceScale.priceToCoordinate(store.highs[i]);
        const yL = priceScale.priceToCoordinate(store.lows[i]);
        if (yH !== null && yL !== null) ctx.rect(Math.round(x), yH, 1, Math.max(1, yL - yH));
        continue;
      }
      const yO = priceScale.priceToCoordinate(o);
      const yC = priceScale.priceToCoordinate(c);
      if (yO === null || yC === null) continue;
      const top = Math.round(Math.min(yO, yC));
      const h = Math.max(1, Math.round(Math.max(yO, yC)) - top);
      const left = Math.round(x - halfW);
      if (hasBorder && !hasFill) ctx.rect(left + 0.5, top + 0.5, Math.max(1, bodyW - 1), Math.max(1, h - 1));
      else ctx.rect(left, top, bodyW, h);
    }
    if (hasFill) {
      ctx.fillStyle = fillColor;
      ctx.fill();
    }
    if (hasBorder) {
      ctx.strokeStyle = borderColor;
      ctx.lineWidth = 1;
      ctx.setLineDash([]);
      ctx.stroke();
    }
  }

  // 3) Bougies à couleur individuelle éventuelle.
  if (store.colors) {
    for (let i = i0; i <= i1; i++) {
      const custom = store.colors[i];
      if (!custom || isTransparent(custom)) continue;
      const o = store.opens[i];
      if (!Number.isFinite(o)) continue;
      const x = resolveX(store.times[i], i, offset, timeline, timeScale);
      const yO = priceScale.priceToCoordinate(o);
      const yC = priceScale.priceToCoordinate(store.closes[i]);
      if (x === null || yO === null || yC === null) continue;
      const top = Math.round(Math.min(yO, yC));
      const h = Math.max(1, Math.round(Math.max(yO, yC)) - top);
      ctx.fillStyle = custom;
      ctx.fillRect(Math.round(x - halfW), top, bodyW, h);
    }
  }
}

// ── 2. BarSeries (OHLC en bâtons américains) ──

export function drawBarSeries(
  ctx: CanvasRenderingContext2D,
  store: ColumnarOhlcStore,
  opts: BarSeriesOptions,
  timeline: MasterTimeline,
  timeScale: HyperTimeScale,
  priceScale: HyperPriceScale,
): void {
  if (!opts.visible || store.length === 0 || !priceScale.hasRange()) return;
  const range = timeScale.getVisibleLogicalRange();
  if (!range) return;
  const span = visibleLocalSpan(store.times, store.length, timeline, range.from, range.to);
  if (!span) return;
  const [i0, i1] = span;
  const spacing = timeScale.options().barSpacing;
  const tickW = Math.max(1, Math.min(6, Math.floor(spacing * 0.36)));
  const offset = detectMasterOffset(store.times, store.length, timeline);

  ctx.lineWidth = opts.thinBars ? 1 : spacing >= 6 ? 1.5 : 1;
  ctx.setLineDash([]);

  // Vue dézoomée (< 1 px par bougie) : une seule barre verticale min/max par colonne pixel, orientée selon l'ouverture
  // et la clôture de la colonne (et accélérée par les pyramides M4 lorsque disponibles).
  if (spacing < 1) {
    const lod = store.chooseLod(spacing);
    if (lod && spacing * lod.stride >= 1) {
      const b0 = Math.max(0, Math.floor(i0 / lod.stride));
      const b1 = Math.min(lod.length - 1, Math.floor(i1 / lod.stride));
      const colW = Math.max(1, Math.round(spacing * lod.stride));
      ctx.lineWidth = colW;
      for (const upPass of [true, false]) {
        const color = upPass ? opts.upColor : opts.downColor;
        if (isTransparent(color)) continue;
        ctx.beginPath();
        ctx.strokeStyle = color;
        for (let b = b0; b <= b1; b++) {
          const o = lod.opens[b];
          if (!Number.isFinite(o) || lod.closes[b] >= o !== upPass) continue;
          const midIdx = (lod.startIdx[b] + lod.endIdx[b]) * 0.5;
          const x = timeScale.logicalToCoordinate(offset >= 0 ? offset + midIdx : timeline.logicalOfTime(store.times[lod.startIdx[b]]));
          const yH = priceScale.priceToCoordinate(lod.highs[b]);
          const yL = priceScale.priceToCoordinate(lod.lows[b]);
          if (x === null || yH === null || yL === null) continue;
          const px = Math.round(x) + 0.5;
          ctx.moveTo(px, yH);
          ctx.lineTo(px, Math.max(yH + 1, yL));
        }
        ctx.stroke();
      }
      return;
    }

    const colsX: number[] = [];
    const colsTop: number[] = [];
    const colsBot: number[] = [];
    const colsUp: boolean[] = [];
    let curPx = NaN;
    let openFirst = 0;
    let closeLast = 0;
    let topMin = 0;
    let botMax = 0;
    const flushCol = () => {
      if (Number.isNaN(curPx)) return;
      colsX.push(curPx + 0.5);
      colsTop.push(topMin);
      colsBot.push(Math.max(topMin + 1, botMax));
      colsUp.push(closeLast >= openFirst);
      curPx = NaN;
    };
    for (let i = i0; i <= i1; i++) {
      const o = store.opens[i];
      if (!Number.isFinite(o)) continue;
      const x = resolveX(store.times[i], i, offset, timeline, timeScale);
      const yH = x === null ? null : priceScale.priceToCoordinate(store.highs[i]);
      const yL = x === null ? null : priceScale.priceToCoordinate(store.lows[i]);
      if (x === null || yH === null || yL === null) continue;
      const px = Math.round(x);
      const loY = Math.min(yH, yL);
      const hiY = Math.max(yH, yL);
      if (px !== curPx) {
        flushCol();
        curPx = px;
        openFirst = o;
        closeLast = store.closes[i];
        topMin = loY;
        botMax = hiY;
      } else {
        if (loY < topMin) topMin = loY;
        if (hiY > botMax) botMax = hiY;
        closeLast = store.closes[i];
      }
    }
    flushCol();
    for (const upPass of [true, false]) {
      const color = upPass ? opts.upColor : opts.downColor;
      if (isTransparent(color)) continue;
      ctx.beginPath();
      ctx.strokeStyle = color;
      for (let k = 0; k < colsX.length; k++) {
        if (colsUp[k] !== upPass) continue;
        ctx.moveTo(colsX[k], colsTop[k]);
        ctx.lineTo(colsX[k], colsBot[k]);
      }
      ctx.stroke();
    }
    return;
  }

  for (const upPass of [true, false]) {
    const color = upPass ? opts.upColor : opts.downColor;
    if (isTransparent(color)) continue;
    ctx.beginPath();
    ctx.strokeStyle = color;
    for (let i = i0; i <= i1; i++) {
      const o = store.opens[i];
      if (!Number.isFinite(o)) continue;
      const c = store.closes[i];
      if (c >= o !== upPass) continue;
      const x = resolveX(store.times[i], i, offset, timeline, timeScale);
      const yH = priceScale.priceToCoordinate(store.highs[i]);
      const yL = priceScale.priceToCoordinate(store.lows[i]);
      const yO = priceScale.priceToCoordinate(o);
      const yC = priceScale.priceToCoordinate(c);
      if (x === null || yH === null || yL === null || yO === null || yC === null) continue;
      const px = Math.round(x) + 0.5;
      ctx.moveTo(px, yH);
      ctx.lineTo(px, yL);
      if (spacing >= 3) {
        if (opts.openVisible) {
          ctx.moveTo(px - tickW, yO);
          ctx.lineTo(px, yO);
        }
        ctx.moveTo(px, yC);
        ctx.lineTo(px + tickW, yC);
      }
    }
    ctx.stroke();
  }
}

// ── 3. LineSeries & AreaSeries (Simple, WithSteps, points isolés, couleurs par segment, LOD scalaire) ──

export function drawLineOrAreaSeries(
  ctx: CanvasRenderingContext2D,
  store: ColumnarScalarStore,
  opts: LineSeriesOptions | AreaSeriesOptions,
  isArea: boolean,
  paneHeight: number,
  timeline: MasterTimeline,
  timeScale: HyperTimeScale,
  priceScale: HyperPriceScale,
): void {
  if (!opts.visible || store.length === 0 || !priceScale.hasRange()) return;
  const lineColor = 'lineColor' in opts ? opts.lineColor : opts.color;
  const pointMarkers = 'pointMarkersVisible' in opts && opts.pointMarkersVisible;
  const lineVisible = opts.lineVisible !== false;
  if (!isArea && !lineVisible && !pointMarkers) return;

  const range = timeScale.getVisibleLogicalRange();
  if (!range) return;
  const span = visibleLocalSpan(store.times, store.length, timeline, range.from, range.to);
  if (!span) return;
  const [i0, i1] = span;
  const offset = detectMasterOffset(store.times, store.length, timeline);
  const steps = opts.lineType === LineType.WithSteps;

  // Points isolés (ex. Parabolic SAR, repères ponctuels).
  if (pointMarkers) {
    const r = ('pointMarkersRadius' in opts ? opts.pointMarkersRadius : undefined) ?? 1.5;
    let currentFill = '';
    for (let i = i0; i <= i1; i++) {
      const v = store.values[i];
      if (!Number.isFinite(v)) continue;
      const c = store.colors?.[i] ?? lineColor;
      if (isTransparent(c)) continue;
      const x = resolveX(store.times[i], i, offset, timeline, timeScale);
      const y = priceScale.priceToCoordinate(v);
      if (x === null || y === null) continue;
      if (c !== currentFill) {
        currentFill = c;
        ctx.fillStyle = c;
      }
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    }
    if (!lineVisible && !isArea) return;
  }

  // Enveloppe M4 rapide pour les courbes simples très denses (> 2 500 points visibles).
  const spacing = timeScale.options().barSpacing;
  const lod = !isArea && !steps && !store.colors ? store.chooseLod(spacing) : null;
  if (lod && lineVisible && !isTransparent(lineColor)) {
    const b0 = Math.max(0, Math.floor(i0 / lod.stride));
    const b1 = Math.min(lod.length - 1, Math.floor(i1 / lod.stride));
    ctx.beginPath();
    ctx.strokeStyle = lineColor;
    ctx.lineWidth = opts.lineWidth;
    applyLineDash(ctx, opts.lineStyle);
    let penDown = false;
    for (let b = b0; b <= b1; b++) {
      const f = lod.firsts[b];
      if (!Number.isFinite(f)) {
        penDown = false;
        continue;
      }
      const x = resolveX(store.times[lod.startIdx[b]], lod.startIdx[b], offset, timeline, timeScale);
      const yf = priceScale.priceToCoordinate(f);
      const yMin = priceScale.priceToCoordinate(lod.mins[b]);
      const yMax = priceScale.priceToCoordinate(lod.maxs[b]);
      const yl = priceScale.priceToCoordinate(lod.lasts[b]);
      if (x === null || yf === null || yMin === null || yMax === null || yl === null) continue;
      if (!penDown) {
        ctx.moveTo(x, yf);
        penDown = true;
      } else {
        ctx.lineTo(x, yf);
      }
      ctx.lineTo(x, yMin);
      ctx.lineTo(x, yMax);
      ctx.lineTo(x, yl);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    return;
  }

  // Remplissage Area par séquences continues (coupe proprement sur les points `{ time }` sans valeur).
  if (isArea) {
    const areaOpts = opts as AreaSeriesOptions;
    if (!isTransparent(areaOpts.topColor) || !isTransparent(areaOpts.bottomColor)) {
      let gradFill: string | CanvasGradient = areaOpts.topColor;
      if (areaOpts.topColor !== areaOpts.bottomColor) {
        const g = ctx.createLinearGradient(0, 0, 0, Math.max(1, paneHeight));
        g.addColorStop(0, areaOpts.topColor);
        g.addColorStop(1, areaOpts.bottomColor);
        gradFill = g;
      }
      ctx.fillStyle = gradFill;
      let run: [number, number][] = [];
      let colPx = NaN;
      let colFirst = 0;
      let colMin = 0;
      let colMax = 0;
      let colLast = 0;
      let colOpen = false;
      const decimateArea = !steps && spacing < 0.75;
      const flushAreaCol = () => {
        if (!colOpen) return;
        run.push([colPx, colFirst]);
        if (colMin !== colFirst) run.push([colPx, colMin]);
        if (colMax !== colMin) run.push([colPx, colMax]);
        if (colLast !== colMax) run.push([colPx, colLast]);
        colOpen = false;
        colPx = NaN;
      };
      const flushArea = () => {
        flushAreaCol();
        if (run.length >= 2) {
          ctx.beginPath();
          ctx.moveTo(run[0][0], paneHeight);
          ctx.lineTo(run[0][0], run[0][1]);
          for (let k = 1; k < run.length; k++) {
            if (steps) ctx.lineTo(run[k][0], run[k - 1][1]);
            ctx.lineTo(run[k][0], run[k][1]);
          }
          ctx.lineTo(run[run.length - 1][0], paneHeight);
          ctx.closePath();
          ctx.fill();
        }
        run = [];
      };
      for (let i = i0; i <= i1; i++) {
        const v = store.values[i];
        if (!Number.isFinite(v)) {
          flushArea();
          continue;
        }
        const x = resolveX(store.times[i], i, offset, timeline, timeScale);
        const y = x === null ? null : priceScale.priceToCoordinate(v);
        if (x === null || y === null) {
          flushArea();
          continue;
        }
        if (decimateArea) {
          const px = Math.round(x);
          if (!colOpen || px !== colPx) {
            flushAreaCol();
            colPx = px;
            colFirst = colMin = colMax = colLast = y;
            colOpen = true;
          } else {
            if (y < colMin) colMin = y;
            if (y > colMax) colMax = y;
            colLast = y;
          }
        } else {
          run.push([x, y]);
        }
      }
      flushArea();
    }
  }

  if (!lineVisible) return;

  ctx.lineWidth = opts.lineWidth;
  applyLineDash(ctx, opts.lineStyle);
  ctx.lineJoin = 'round';

  // Cas fréquent sans couleurs par point : un seul chemin continu !
  if (!store.colors) {
    if (isTransparent(lineColor)) {
      ctx.setLineDash([]);
      return;
    }
    ctx.beginPath();
    ctx.strokeStyle = lineColor;
    // Vue dézoomée (plus de deux points par pixel) : enveloppe par colonne de pixels, calculée à la volée — premier,
    // plus bas, plus haut et dernier point de la colonne. Aucun pic n'est écrêté, et le tracé ne dépend plus du
    // nombre de points mais de la largeur de l'écran. Les pyramides (`chooseLod`) prennent le relais au-delà.
    if (!steps && spacing < 0.5) {
      let col = NaN;
      let yFirst = 0;
      let yMin = 0;
      let yMax = 0;
      let yLast = 0;
      let open = false;
      let pen = false;
      const flush = () => {
        if (!open) return;
        if (pen) ctx.lineTo(col, yFirst);
        else ctx.moveTo(col, yFirst);
        pen = true;
        if (yMin !== yFirst) ctx.lineTo(col, yMin);
        if (yMax !== yMin) ctx.lineTo(col, yMax);
        if (yLast !== yMax) ctx.lineTo(col, yLast);
        open = false;
      };
      for (let i = i0; i <= i1; i++) {
        const v = store.values[i];
        const x = Number.isFinite(v) ? resolveX(store.times[i], i, offset, timeline, timeScale) : null;
        const y = x === null ? null : priceScale.priceToCoordinate(v);
        if (x === null || y === null) {
          // Trou dans la série : le trait s'interrompt.
          flush();
          pen = false;
          continue;
        }
        const px = Math.round(x);
        if (!open || px !== col) {
          flush();
          col = px;
          yFirst = yMin = yMax = yLast = y;
          open = true;
        } else {
          if (y < yMin) yMin = y;
          if (y > yMax) yMax = y;
          yLast = y;
        }
      }
      flush();
      ctx.stroke();
      ctx.setLineDash([]);
      return;
    }
    let prevX = 0;
    let prevY = 0;
    let hasPrev = false;
    for (let i = i0; i <= i1; i++) {
      const v = store.values[i];
      if (!Number.isFinite(v)) {
        hasPrev = false;
        continue;
      }
      const x = resolveX(store.times[i], i, offset, timeline, timeScale);
      const y = x === null ? null : priceScale.priceToCoordinate(v);
      if (x === null || y === null) {
        hasPrev = false;
        continue;
      }
      if (!hasPrev) {
        ctx.moveTo(x, y);
        hasPrev = true;
      } else {
        if (steps) ctx.lineTo(x, prevY);
        ctx.lineTo(x, y);
      }
      prevX = x;
      prevY = y;
      void prevX;
    }
    ctx.stroke();
    ctx.setLineDash([]);
    return;
  }

  // Courbe à segments colorés (ex. VWAP avec saut `'transparent'` entre séances, Supertrend, Hull MA).
  let currentColor = '';
  let pathOpen = false;
  let prevY = 0;
  let hasPrev = false;
  const flushStroke = () => {
    if (pathOpen) {
      ctx.stroke();
      pathOpen = false;
    }
  };
  for (let i = i0; i <= i1; i++) {
    const v = store.values[i];
    if (!Number.isFinite(v)) {
      flushStroke();
      hasPrev = false;
      continue;
    }
    const x = resolveX(store.times[i], i, offset, timeline, timeScale);
    const y = x === null ? null : priceScale.priceToCoordinate(v);
    if (x === null || y === null) {
      flushStroke();
      hasPrev = false;
      continue;
    }
    if (hasPrev) {
      const segColor = store.colors[i - 1] ?? lineColor;
      if (isTransparent(segColor)) {
        flushStroke();
      } else {
        if (segColor !== currentColor || !pathOpen) {
          flushStroke();
          currentColor = segColor;
          ctx.strokeStyle = currentColor;
          ctx.beginPath();
          ctx.moveTo(resolveX(store.times[i - 1], i - 1, offset, timeline, timeScale) ?? x, prevY);
          pathOpen = true;
        }
        if (steps) ctx.lineTo(x, prevY);
        ctx.lineTo(x, y);
      }
    }
    prevY = y;
    hasPrev = true;
  }
  flushStroke();
  ctx.setLineDash([]);
}

// ── 4. HistogramSeries (Volume, Piles par marché, MACD) ──

export function drawHistogramSeries(
  ctx: CanvasRenderingContext2D,
  store: ColumnarScalarStore,
  opts: HistogramSeriesOptions,
  paneHeight: number,
  timeline: MasterTimeline,
  timeScale: HyperTimeScale,
  priceScale: HyperPriceScale,
): void {
  if (!opts.visible || store.length === 0 || !priceScale.hasRange()) return;
  const range = timeScale.getVisibleLogicalRange();
  if (!range) return;
  const span = visibleLocalSpan(store.times, store.length, timeline, range.from, range.to);
  if (!span) return;
  const [i0, i1] = span;
  const offset = detectMasterOffset(store.times, store.length, timeline);
  const spacing = timeScale.options().barSpacing;
  const barW = Math.max(1, spacing >= 4 ? Math.floor(spacing * 0.78) : Math.ceil(spacing));
  const halfW = (barW - 1) * 0.5;
  const yBaseRaw = priceScale.priceToCoordinate(opts.base);
  const yBase = yBaseRaw === null ? paneHeight : Math.min(paneHeight, Math.max(0, yBaseRaw));

  // Regroupe les barres par couleur dans une petite Map pour minimiser les changements d'état Canvas (`fill()`).
  const byColor = new Map<string, number[]>();

  // Vue dézoomée (moins d'un pixel par barre) : une seule barre par colonne de pixels, la plus éloignée de la base
  // (audit du 29/11/2026 : 6 000 barres empilées sur 1 600 pixels coûtaient à elles seules ~40 ms par image).
  // Le sommet affiché reste exact : c'est la barre la plus haute de la colonne, avec sa couleur.
  if (spacing < 1) {
    let col = NaN;
    let bestDev = -1;
    let bestY = 0;
    let bestColor = '';
    const flush = () => {
      if (bestDev < 0) return;
      let bucket = byColor.get(bestColor);
      if (!bucket) byColor.set(bestColor, (bucket = []));
      const top = Math.min(bestY, yBase);
      bucket.push(col, Math.round(top), 1, Math.max(1, Math.round(Math.abs(yBase - bestY))));
      bestDev = -1;
    };
    for (let i = i0; i <= i1; i++) {
      const v = store.values[i];
      if (!Number.isFinite(v)) continue;
      const c = store.colors?.[i] ?? opts.color;
      if (isTransparent(c)) continue;
      const x = resolveX(store.times[i], i, offset, timeline, timeScale);
      if (x === null) continue;
      const px = Math.round(x);
      if (px !== col) {
        flush();
        col = px;
      }
      const dev = Math.abs(v - opts.base);
      if (dev > bestDev) {
        const y = priceScale.priceToCoordinate(v);
        if (y === null) continue;
        bestDev = dev;
        bestY = y;
        bestColor = c;
      }
    }
    flush();
    for (const [color, rects] of byColor) {
      ctx.beginPath();
      ctx.fillStyle = color;
      for (let k = 0; k < rects.length; k += 4) ctx.rect(rects[k], rects[k + 1], rects[k + 2], rects[k + 3]);
      ctx.fill();
    }
    return;
  }

  for (let i = i0; i <= i1; i++) {
    const v = store.values[i];
    if (!Number.isFinite(v)) continue;
    const c = store.colors?.[i] ?? opts.color;
    if (isTransparent(c)) continue;
    const x = resolveX(store.times[i], i, offset, timeline, timeScale);
    const y = x === null ? null : priceScale.priceToCoordinate(v);
    if (x === null || y === null) continue;
    let bucket = byColor.get(c);
    if (!bucket) {
      bucket = [];
      byColor.set(c, bucket);
    }
    const top = Math.min(y, yBase);
    const h = Math.max(1, Math.abs(yBase - y));
    bucket.push(Math.round(x - halfW), Math.round(top), barW, Math.round(h));
  }

  for (const [color, rects] of byColor) {
    ctx.beginPath();
    ctx.fillStyle = color;
    for (let k = 0; k < rects.length; k += 4) {
      ctx.rect(rects[k], rects[k + 1], rects[k + 2], rects[k + 3]);
    }
    ctx.fill();
  }
}

// ── 5. BaselineSeries (Funding en escalier / linéaire autour d'une valeur pivot) ──

export function drawBaselineSeries(
  ctx: CanvasRenderingContext2D,
  store: ColumnarScalarStore,
  opts: BaselineSeriesOptions,
  timeline: MasterTimeline,
  timeScale: HyperTimeScale,
  priceScale: HyperPriceScale,
): void {
  if (!opts.visible || store.length === 0 || !priceScale.hasRange()) return;
  const range = timeScale.getVisibleLogicalRange();
  if (!range) return;
  const span = visibleLocalSpan(store.times, store.length, timeline, range.from, range.to);
  if (!span) return;
  const [i0, i1] = span;
  const offset = detectMasterOffset(store.times, store.length, timeline);
  const yBase = priceScale.priceToCoordinate(opts.baseValue.price);
  if (yBase === null) return;
  const steps = opts.lineType === LineType.WithSteps;

  ctx.lineWidth = opts.lineWidth;
  applyLineDash(ctx, opts.lineStyle);

  let prevX: number | null = null;
  let prevY: number | null = null;
  let prevVal = NaN;
  let prevIdx = -1;

  for (let i = i0; i <= i1; i++) {
    const v = store.values[i];
    if (!Number.isFinite(v)) {
      prevX = null;
      prevY = null;
      continue;
    }
    const x = resolveX(store.times[i], i, offset, timeline, timeScale);
    const y = x === null ? null : priceScale.priceToCoordinate(v);
    if (x === null || y === null) {
      prevX = null;
      prevY = null;
      continue;
    }
    if (prevX !== null && prevY !== null && prevIdx >= 0) {
      const st = store.baselineStyles?.[prevIdx];
      const above = prevVal >= opts.baseValue.price;
      const fill1 = above ? (st?.topFillColor1 ?? opts.topFillColor1) : (st?.bottomFillColor2 ?? opts.bottomFillColor2);
      const lineCol = above ? (st?.topLineColor ?? opts.topLineColor) : (st?.bottomLineColor ?? opts.bottomLineColor);

      if (!isTransparent(fill1)) {
        ctx.fillStyle = fill1;
        ctx.beginPath();
        if (steps) {
          const top = Math.min(prevY, yBase);
          const h = Math.abs(yBase - prevY);
          if (h > 0.25 && x > prevX) ctx.rect(prevX, top, x - prevX, h);
        } else {
          ctx.moveTo(prevX, yBase);
          ctx.lineTo(prevX, prevY);
          ctx.lineTo(x, y);
          ctx.lineTo(x, yBase);
          ctx.closePath();
        }
        ctx.fill();
      }
      if (!isTransparent(lineCol)) {
        ctx.strokeStyle = lineCol;
        ctx.beginPath();
        ctx.moveTo(prevX, prevY);
        if (steps) {
          ctx.lineTo(x, prevY);
          ctx.lineTo(x, y);
        } else {
          ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
    }
    prevX = x;
    prevY = y;
    prevVal = v;
    prevIdx = i;
  }
  ctx.setLineDash([]);
}

// ── 6. Filigrane texte (Watermark) & Marqueurs de série (ex. flèches de redémarrage serveur) ──

export function drawTextWatermark(ctx: CanvasRenderingContext2D, opts: TextWatermarkOptions, plotWidth: number, paneHeight: number): void {
  if (opts.visible === false || !opts.lines.length || plotWidth <= 40 || paneHeight <= 30) return;
  let totalH = 0;
  const lineGap = 6;
  for (let i = 0; i < opts.lines.length; i++) {
    totalH += opts.lines[i].fontSize + (i > 0 ? lineGap : 0);
  }
  const hAlign = opts.horzAlign ?? 'center';
  const vAlign = opts.vertAlign ?? 'center';
  const x = hAlign === 'left' ? 16 : hAlign === 'right' ? plotWidth - 16 : plotWidth * 0.5;
  let y = vAlign === 'top' ? 16 : vAlign === 'bottom' ? paneHeight - totalH - 16 : (paneHeight - totalH) * 0.5;

  ctx.save();
  ctx.textAlign = hAlign;
  ctx.textBaseline = 'top';
  for (const l of opts.lines) {
    if (!l.text) continue;
    ctx.font = `${l.fontStyle ?? '600'} ${l.fontSize}px ${l.fontFamily ?? 'sans-serif'}`;
    ctx.fillStyle = l.color;
    ctx.fillText(l.text, x, y);
    y += l.fontSize + lineGap;
  }
  ctx.restore();
}

export function drawSeriesMarkers(
  ctx: CanvasRenderingContext2D,
  markers: readonly SeriesMarker[],
  paneHeight: number,
  timeline: MasterTimeline,
  timeScale: HyperTimeScale,
): void {
  if (!markers.length || timeline.length === 0) return;
  const r = timeScale.getVisibleLogicalRange();
  if (!r) return;
  ctx.save();
  for (const m of markers) {
    const l = timeline.logicalOfTime(m.time);
    if (l < r.from - 2 || l > r.to + 2) continue;
    const x = timeScale.logicalToCoordinate(l);
    if (x === null) continue;
    const sz = (m.size ?? 1) * 5;
    const y = m.position === 'aboveBar' ? 12 : m.position === 'belowBar' ? paneHeight - 12 : paneHeight * 0.5;
    ctx.fillStyle = m.color;
    ctx.beginPath();
    if (m.shape === 'arrowDown') {
      ctx.moveTo(x, y + sz);
      ctx.lineTo(x - sz * 0.85, y - sz * 0.6);
      ctx.lineTo(x + sz * 0.85, y - sz * 0.6);
      ctx.closePath();
    } else if (m.shape === 'arrowUp') {
      ctx.moveTo(x, y - sz);
      ctx.lineTo(x - sz * 0.85, y + sz * 0.6);
      ctx.lineTo(x + sz * 0.85, y + sz * 0.6);
      ctx.closePath();
    } else if (m.shape === 'square') {
      ctx.rect(x - sz * 0.7, y - sz * 0.7, sz * 1.4, sz * 1.4);
    } else {
      ctx.arc(x, y, sz * 0.75, 0, Math.PI * 2);
    }
    ctx.fill();
  }
  ctx.restore();
}
