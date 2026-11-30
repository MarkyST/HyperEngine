// Stockage colonnaire Float64Array haute performance et pyramide de décimation M4 LOD (×4, ×16, ×64, ×256).
// Permet des mises à jour temps réel en O(1) sans allocation GC et un rendu exact des mèches extrêmes sur 50 000+ bougies.

import type { BaselineData, OhlcData, SingleValueData, WhitespaceData } from './types';

export const LOD_STRIDES = [4, 16, 64, 256] as const;

export interface OhlcLodPyramid {
  readonly stride: number;
  length: number;
  startIdx: Int32Array;
  endIdx: Int32Array;
  opens: Float64Array;
  highs: Float64Array;
  lows: Float64Array;
  closes: Float64Array;
}

export interface ScalarLodPyramid {
  readonly stride: number;
  length: number;
  startIdx: Int32Array;
  endIdx: Int32Array;
  firsts: Float64Array;
  mins: Float64Array;
  maxs: Float64Array;
  lasts: Float64Array;
}

export interface BaselinePointStyle {
  topLineColor?: string;
  topFillColor1?: string;
  topFillColor2?: string;
  bottomLineColor?: string;
  bottomFillColor1?: string;
  bottomFillColor2?: string;
}

/** Recherche binaire O(log N) du premier indice k tel que arr[k] >= target (dans [0..len)). */
export function lowerBoundF64(arr: Float64Array, len: number, target: number): number {
  let lo = 0;
  let hi = len;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Recherche binaire exacte O(log N) : renvoie l'indice k où arr[k] === target, ou -1. */
export function binarySearchF64(arr: Float64Array, len: number, target: number): number {
  let lo = 0;
  let hi = len - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = arr[mid];
    if (v === target) return mid;
    if (v < target) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

function nextCap(needed: number, current: number): number {
  if (current >= needed) return current;
  let cap = Math.max(256, current);
  while (cap < needed) cap *= 2;
  return cap;
}

function growF64(src: Float64Array, newCap: number, len: number): Float64Array<ArrayBuffer> {
  const dst = new Float64Array(newCap);
  if (len > 0) dst.set(src.subarray(0, len));
  return dst;
}

function growI32(src: Int32Array, newCap: number, len: number): Int32Array<ArrayBuffer> {
  const dst = new Int32Array(newCap);
  if (len > 0) dst.set(src.subarray(0, len));
  return dst;
}

/** Axe temporel maître unifié de toutes les séries d'un graphique. */
export class MasterTimeline {
  times = new Float64Array(256);
  length = 0;
  private cap = 256;
  /** Pas médian estimé en secondes entre deux échantillons consécutifs (pour extrapoler avant 0 et après N-1). */
  stepSec = 60;

  rebuildFrom(seriesTimes: readonly { times: Float64Array; length: number }[]): void {
    const nonEmpty = seriesTimes.filter(s => s.length > 0);
    if (!nonEmpty.length) {
      this.length = 0;
      return;
    }
    // Cas ultra-majoritaire (> 99 %) : la série principale (bougies ou métrique primaire) porte déjà tous les instants.
    let primary = nonEmpty[0];
    for (let i = 1; i < nonEmpty.length; i++) {
      if (nonEmpty[i].length > primary.length) primary = nonEmpty[i];
    }
    let allCovered = true;
    for (const s of nonEmpty) {
      if (s === primary) continue;
      const t0 = s.times[0];
      const t1 = s.times[s.length - 1];
      if (t0 < primary.times[0] || t1 > primary.times[primary.length - 1]) {
        allCovered = false;
        break;
      }
      // Vérifie un échantillon léger (début, milieu, fin) pour détecter un pas différent.
      const mid = s.length >>> 1;
      if (
        binarySearchF64(primary.times, primary.length, t0) < 0 ||
        binarySearchF64(primary.times, primary.length, s.times[mid]) < 0 ||
        binarySearchF64(primary.times, primary.length, t1) < 0
      ) {
        allCovered = false;
        break;
      }
    }
    if (allCovered) {
      this.ensureCap(primary.length);
      this.times.set(primary.times.subarray(0, primary.length));
      this.length = primary.length;
      this.computeStep();
      return;
    }

    // Fusion triée sans doublons (k-way merge léger).
    let totalMax = 0;
    for (const s of nonEmpty) totalMax += s.length;
    this.ensureCap(totalMax);
    const cursors = new Int32Array(nonEmpty.length);
    let out = 0;
    while (true) {
      let minT = Infinity;
      for (let i = 0; i < nonEmpty.length; i++) {
        const c = cursors[i];
        if (c < nonEmpty[i].length) {
          const t = nonEmpty[i].times[c];
          if (t < minT) minT = t;
        }
      }
      if (!Number.isFinite(minT)) break;
      this.times[out++] = minT;
      for (let i = 0; i < nonEmpty.length; i++) {
        const c = cursors[i];
        if (c < nonEmpty[i].length && nonEmpty[i].times[c] === minT) cursors[i] = c + 1;
      }
    }
    this.length = out;
    this.computeStep();
  }

  /** Ajoute un instant strictement supérieur à la fin en O(1) ; renvoie vrai si la longueur a augmenté. */
  appendIfNewer(t: number): boolean {
    if (this.length === 0) {
      this.ensureCap(1);
      this.times[0] = t;
      this.length = 1;
      return true;
    }
    const last = this.times[this.length - 1];
    if (t > last) {
      this.ensureCap(this.length + 1);
      this.times[this.length] = t;
      this.length++;
      if (this.length === 2) this.stepSec = Math.max(1, t - last);
      return true;
    }
    return false;
  }

  indexOfTime(t: number): number {
    return binarySearchF64(this.times, this.length, t);
  }

  /** Indice logique fractionnaire pour un timestamp arbitraire (interpolé ou extrapolé). */
  logicalOfTime(t: number): number {
    const n = this.length;
    if (n === 0) return 0;
    const t0 = this.times[0];
    if (t <= t0) return (t - t0) / this.stepSec;
    const tLast = this.times[n - 1];
    if (t >= tLast) return n - 1 + (t - tLast) / this.stepSec;
    const idx = lowerBoundF64(this.times, n, t);
    if (this.times[idx] === t) return idx;
    const prev = idx - 1;
    const span = this.times[idx] - this.times[prev];
    return span > 0 ? prev + (t - this.times[prev]) / span : prev;
  }

  /** Timestamp associé à un rang logique entier (extrapolé hors bornes). */
  timeAtLogical(logical: number): number | null {
    const n = this.length;
    if (n === 0) return null;
    const i = Math.round(logical);
    if (i < 0) return this.times[0] + i * this.stepSec;
    if (i >= n) return this.times[n - 1] + (i - (n - 1)) * this.stepSec;
    return this.times[i];
  }

  private ensureCap(needed: number): void {
    if (needed <= this.cap) return;
    this.cap = nextCap(needed, this.cap);
    this.times = growF64(this.times, this.cap, this.length);
  }

  private computeStep(): void {
    const n = this.length;
    if (n < 2) return;
    // Échantillonne jusqu'à 7 écarts consécutifs près de la fin pour ignorer un trou isolé.
    const diffs: number[] = [];
    const start = Math.max(1, n - 8);
    for (let i = start; i < n; i++) {
      const d = this.times[i] - this.times[i - 1];
      if (d > 0) diffs.push(d);
    }
    if (!diffs.length) return;
    diffs.sort((a, b) => a - b);
    this.stepSec = diffs[diffs.length >>> 1];
  }
}

/** Stockage colonnaire OHLC (Candlestick / Bar) + pyramide M4 LOD à mise à jour O(1). */
export class ColumnarOhlcStore {
  times = new Float64Array(256);
  opens = new Float64Array(256);
  highs = new Float64Array(256);
  lows = new Float64Array(256);
  closes = new Float64Array(256);
  colors: (string | undefined)[] | null = null;
  borderColors: (string | undefined)[] | null = null;
  wickColors: (string | undefined)[] | null = null;
  length = 0;
  private cap = 256;
  readonly lods: OhlcLodPyramid[] = LOD_STRIDES.map(stride => ({
    stride,
    length: 0,
    startIdx: new Int32Array(64),
    endIdx: new Int32Array(64),
    opens: new Float64Array(64),
    highs: new Float64Array(64),
    lows: new Float64Array(64),
    closes: new Float64Array(64),
  }));

  setData(rows: readonly (OhlcData | WhitespaceData)[]): void {
    const n = rows.length;
    this.ensureCap(n);
    this.colors = null;
    this.borderColors = null;
    this.wickColors = null;
    for (let i = 0; i < n; i++) {
      const r = rows[i];
      this.times[i] = r.time;
      if ('open' in r && Number.isFinite(r.open)) {
        this.opens[i] = r.open;
        this.highs[i] = r.high;
        this.lows[i] = r.low;
        this.closes[i] = r.close;
        if (r.color !== undefined) (this.colors ??= new Array(n))[i] = r.color;
        if (r.borderColor !== undefined) (this.borderColors ??= new Array(n))[i] = r.borderColor;
        if (r.wickColor !== undefined) (this.wickColors ??= new Array(n))[i] = r.wickColor;
      } else {
        this.opens[i] = NaN;
        this.highs[i] = NaN;
        this.lows[i] = NaN;
        this.closes[i] = NaN;
      }
    }
    this.length = n;
    this.rebuildAllLods();
  }

  /** Mise à jour en place ou ajout en queue en O(1) (ou O(log N) pour historicalUpdate). */
  update(row: OhlcData | WhitespaceData): 'append' | 'replace' | 'ignore' {
    const t = row.time;
    const n = this.length;
    let idx = -1;
    let action: 'append' | 'replace' = 'replace';
    if (n === 0 || t > this.times[n - 1]) {
      idx = n;
      this.ensureCap(n + 1);
      this.length = n + 1;
      action = 'append';
    } else if (t === this.times[n - 1]) {
      idx = n - 1;
    } else {
      idx = binarySearchF64(this.times, n, t);
      if (idx < 0) return 'ignore';
    }
    this.times[idx] = t;
    if ('open' in row && Number.isFinite(row.open)) {
      this.opens[idx] = row.open;
      this.highs[idx] = row.high;
      this.lows[idx] = row.low;
      this.closes[idx] = row.close;
      if (row.color !== undefined || this.colors) (this.colors ??= [])[idx] = row.color;
      if (row.borderColor !== undefined || this.borderColors) (this.borderColors ??= [])[idx] = row.borderColor;
      if (row.wickColor !== undefined || this.wickColors) (this.wickColors ??= [])[idx] = row.wickColor;
    } else {
      this.opens[idx] = NaN;
      this.highs[idx] = NaN;
      this.lows[idx] = NaN;
      this.closes[idx] = NaN;
    }
    this.updateLodBucketForIndex(idx);
    return action;
  }

  /** Choisit le niveau M4 optimal pour un espacement horizontal en pixels donné. */
  chooseLod(barSpacingPx: number): OhlcLodPyramid | null {
    if (this.length < 512 || barSpacingPx >= 1.1) return null;
    // On garantit qu'un bucket couvre au maximum ~1,15 pixel écran : aucune perte visuelle de mèche haute/basse.
    const maxStride = Math.max(1, Math.floor(1.15 / Math.max(0.001, barSpacingPx)));
    let chosen: OhlcLodPyramid | null = null;
    for (const lod of this.lods) {
      if (lod.stride <= maxStride && lod.length > 0) chosen = lod;
    }
    return chosen;
  }

  /** Renvoie le dernier cours de clôture valide, et son indice. */
  lastValid(): { index: number; time: number; open: number; close: number } | null {
    for (let i = this.length - 1; i >= 0; i--) {
      const c = this.closes[i];
      if (Number.isFinite(c)) return { index: i, time: this.times[i], open: this.opens[i], close: c };
    }
    return null;
  }

  /** Extrêmes [min, max] sur la plage d'indices locaux [i0..i1] incluse (en O(N/stride) via LOD sur grandes fenêtres !). */
  minMaxInLocalRange(i0: number, i1: number): [number, number] | null {
    const start = Math.max(0, i0);
    const end = Math.min(this.length - 1, i1);
    if (start > end) return null;
    let lo = Infinity;
    let hi = -Infinity;
    const span = end - start + 1;
    // Accélération M4 : au-delà de 256 barres visibles, les blocs intérieurs de 64 sont lus en 1 instruction.
    const lod64 = span >= 256 ? this.lods[2] : null;
    if (lod64 && lod64.length > 0) {
      const bStart = Math.ceil(start / 64);
      const bEnd = Math.floor((end + 1) / 64) - 1;
      if (bStart <= bEnd) {
        const leftEnd = bStart * 64 - 1;
        for (let i = start; i <= leftEnd; i++) {
          const l = this.lows[i];
          const h = this.highs[i];
          if (l < lo) lo = l;
          if (h > hi) hi = h;
        }
        for (let b = bStart; b <= bEnd; b++) {
          const l = lod64.lows[b];
          const h = lod64.highs[b];
          if (l < lo) lo = l;
          if (h > hi) hi = h;
        }
        const rightStart = (bEnd + 1) * 64;
        for (let i = rightStart; i <= end; i++) {
          const l = this.lows[i];
          const h = this.highs[i];
          if (l < lo) lo = l;
          if (h > hi) hi = h;
        }
        return lo <= hi ? [lo, hi] : null;
      }
    }
    for (let i = start; i <= end; i++) {
      const l = this.lows[i];
      const h = this.highs[i];
      if (l < lo) lo = l;
      if (h > hi) hi = h;
    }
    return lo <= hi ? [lo, hi] : null;
  }

  private ensureCap(needed: number): void {
    if (needed <= this.cap) return;
    const prev = this.length;
    this.cap = nextCap(needed, this.cap);
    this.times = growF64(this.times, this.cap, prev);
    this.opens = growF64(this.opens, this.cap, prev);
    this.highs = growF64(this.highs, this.cap, prev);
    this.lows = growF64(this.lows, this.cap, prev);
    this.closes = growF64(this.closes, this.cap, prev);
  }

  private ensureLodCap(lod: OhlcLodPyramid, bucketsNeeded: number): void {
    if (bucketsNeeded <= lod.opens.length) return;
    const newCap = nextCap(bucketsNeeded, lod.opens.length);
    lod.startIdx = growI32(lod.startIdx, newCap, lod.length);
    lod.endIdx = growI32(lod.endIdx, newCap, lod.length);
    lod.opens = growF64(lod.opens, newCap, lod.length);
    lod.highs = growF64(lod.highs, newCap, lod.length);
    lod.lows = growF64(lod.lows, newCap, lod.length);
    lod.closes = growF64(lod.closes, newCap, lod.length);
  }

  private computeLodBucket(lod: OhlcLodPyramid, b: number): void {
    const s = b * lod.stride;
    const e = Math.min(this.length - 1, s + lod.stride - 1);
    let open = NaN;
    let high = -Infinity;
    let low = Infinity;
    let close = NaN;
    let firstValid = s;
    let lastValid = e;
    for (let i = s; i <= e; i++) {
      const o = this.opens[i];
      if (!Number.isFinite(o)) continue;
      if (!Number.isFinite(open)) {
        open = o;
        firstValid = i;
      }
      const h = this.highs[i];
      const l = this.lows[i];
      if (h > high) high = h;
      if (l < low) low = l;
      close = this.closes[i];
      lastValid = i;
    }
    lod.startIdx[b] = firstValid;
    lod.endIdx[b] = lastValid;
    lod.opens[b] = open;
    lod.highs[b] = Number.isFinite(open) ? high : NaN;
    lod.lows[b] = Number.isFinite(open) ? low : NaN;
    lod.closes[b] = close;
  }

  private rebuildAllLods(): void {
    const n = this.length;
    for (const lod of this.lods) {
      if (n === 0) {
        lod.length = 0;
        continue;
      }
      const buckets = Math.ceil(n / lod.stride);
      this.ensureLodCap(lod, buckets);
      lod.length = buckets;
      for (let b = 0; b < buckets; b++) this.computeLodBucket(lod, b);
    }
  }

  private updateLodBucketForIndex(idx: number): void {
    const n = this.length;
    for (const lod of this.lods) {
      const buckets = Math.ceil(n / lod.stride);
      this.ensureLodCap(lod, buckets);
      lod.length = buckets;
      const b = Math.floor(idx / lod.stride);
      this.computeLodBucket(lod, b);
    }
  }
}

/** Stockage colonnaire scalaire (Line / Area / Histogram / Baseline) + enveloppe M4 min/max. */
export class ColumnarScalarStore {
  times = new Float64Array(256);
  values = new Float64Array(256);
  colors: (string | undefined)[] | null = null;
  baselineStyles: (BaselinePointStyle | undefined)[] | null = null;
  length = 0;
  private cap = 256;
  readonly lods: ScalarLodPyramid[] = [16, 64, 256].map(stride => ({
    stride,
    length: 0,
    startIdx: new Int32Array(64),
    endIdx: new Int32Array(64),
    firsts: new Float64Array(64),
    mins: new Float64Array(64),
    maxs: new Float64Array(64),
    lasts: new Float64Array(64),
  }));

  setData(rows: readonly (SingleValueData | BaselineData)[]): void {
    const n = rows.length;
    this.ensureCap(n);
    this.colors = null;
    this.baselineStyles = null;
    for (let i = 0; i < n; i++) {
      const r = rows[i];
      this.times[i] = r.time;
      const v = r.value;
      this.values[i] = typeof v === 'number' && Number.isFinite(v) ? v : NaN;
      if ('color' in r && r.color !== undefined) (this.colors ??= new Array(n))[i] = r.color;
      if ('topLineColor' in r || 'topFillColor1' in r || 'bottomLineColor' in r) {
        const b = r as BaselineData;
        if (
          b.topLineColor !== undefined ||
          b.topFillColor1 !== undefined ||
          b.topFillColor2 !== undefined ||
          b.bottomLineColor !== undefined ||
          b.bottomFillColor1 !== undefined ||
          b.bottomFillColor2 !== undefined
        ) {
          (this.baselineStyles ??= new Array(n))[i] = {
            topLineColor: b.topLineColor,
            topFillColor1: b.topFillColor1,
            topFillColor2: b.topFillColor2,
            bottomLineColor: b.bottomLineColor,
            bottomFillColor1: b.bottomFillColor1,
            bottomFillColor2: b.bottomFillColor2,
          };
        }
      }
    }
    this.length = n;
    this.rebuildAllLods();
  }

  update(row: SingleValueData | BaselineData): 'append' | 'replace' | 'insert' {
    const t = row.time;
    const n = this.length;
    let idx = -1;
    let action: 'append' | 'replace' | 'insert' = 'replace';
    if (n === 0 || t > this.times[n - 1]) {
      idx = n;
      this.ensureCap(n + 1);
      this.length = n + 1;
      action = 'append';
    } else if (t === this.times[n - 1]) {
      idx = n - 1;
    } else {
      const pos = lowerBoundF64(this.times, n, t);
      if (pos < n && this.times[pos] === t) {
        idx = pos;
      } else {
        // Insertion rare en milieu/fin de série partielle (ex. indicateur qui acquiert son premier point à `pos`).
        this.ensureCap(n + 1);
        this.times.copyWithin(pos + 1, pos, n);
        this.values.copyWithin(pos + 1, pos, n);
        if (this.colors) this.colors.splice(pos, 0, undefined);
        if (this.baselineStyles) this.baselineStyles.splice(pos, 0, undefined);
        this.length = n + 1;
        idx = pos;
        action = 'insert';
      }
    }
    this.times[idx] = t;
    const v = row.value;
    this.values[idx] = typeof v === 'number' && Number.isFinite(v) ? v : NaN;
    if ('color' in row && (row.color !== undefined || this.colors)) {
      (this.colors ??= [])[idx] = row.color;
    }
    if ('topLineColor' in row || 'topFillColor1' in row || 'bottomLineColor' in row || this.baselineStyles) {
      const b = row as BaselineData;
      if (
        b.topLineColor !== undefined ||
        b.topFillColor1 !== undefined ||
        b.topFillColor2 !== undefined ||
        b.bottomLineColor !== undefined ||
        b.bottomFillColor1 !== undefined ||
        b.bottomFillColor2 !== undefined
      ) {
        (this.baselineStyles ??= [])[idx] = {
          topLineColor: b.topLineColor,
          topFillColor1: b.topFillColor1,
          topFillColor2: b.topFillColor2,
          bottomLineColor: b.bottomLineColor,
          bottomFillColor1: b.bottomFillColor1,
          bottomFillColor2: b.bottomFillColor2,
        };
      } else if (this.baselineStyles) {
        this.baselineStyles[idx] = undefined;
      }
    }
    if (action === 'insert') this.rebuildAllLods();
    else this.updateLodBucketForIndex(idx);
    return action;
  }

  lastValid(): { index: number; time: number; value: number; color?: string } | null {
    for (let i = this.length - 1; i >= 0; i--) {
      const v = this.values[i];
      if (Number.isFinite(v)) {
        const c = this.colors?.[i];
        return { index: i, time: this.times[i], value: v, ...(c && c !== 'transparent' ? { color: c } : {}) };
      }
    }
    return null;
  }

  minMaxInLocalRange(i0: number, i1: number): [number, number] | null {
    const start = Math.max(0, i0);
    const end = Math.min(this.length - 1, i1);
    if (start > end) return null;
    let lo = Infinity;
    let hi = -Infinity;
    const span = end - start + 1;
    const lod64 = span >= 256 ? this.lods[1] : null;
    if (lod64 && lod64.length > 0) {
      const bStart = Math.ceil(start / 64);
      const bEnd = Math.floor((end + 1) / 64) - 1;
      if (bStart <= bEnd) {
        for (let i = start; i < bStart * 64; i++) {
          const v = this.values[i];
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
        for (let b = bStart; b <= bEnd; b++) {
          const l = lod64.mins[b];
          const h = lod64.maxs[b];
          if (l < lo) lo = l;
          if (h > hi) hi = h;
        }
        for (let i = (bEnd + 1) * 64; i <= end; i++) {
          const v = this.values[i];
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
        return lo <= hi ? [lo, hi] : null;
      }
    }
    for (let i = start; i <= end; i++) {
      const v = this.values[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    return lo <= hi ? [lo, hi] : null;
  }

  chooseLod(barSpacingPx: number): ScalarLodPyramid | null {
    if (this.length < 1024 || barSpacingPx >= 0.45) return null;
    const maxStride = Math.max(1, Math.floor(0.8 / Math.max(0.005, barSpacingPx)));
    let chosen: ScalarLodPyramid | null = null;
    for (const lod of this.lods) {
      if (lod.stride <= maxStride && lod.length > 0) chosen = lod;
    }
    return chosen;
  }

  private ensureCap(needed: number): void {
    if (needed <= this.cap) return;
    const prev = this.length;
    this.cap = nextCap(needed, this.cap);
    this.times = growF64(this.times, this.cap, prev);
    this.values = growF64(this.values, this.cap, prev);
  }

  private ensureLodCap(lod: ScalarLodPyramid, bucketsNeeded: number): void {
    if (bucketsNeeded <= lod.firsts.length) return;
    const newCap = nextCap(bucketsNeeded, lod.firsts.length);
    lod.startIdx = growI32(lod.startIdx, newCap, lod.length);
    lod.endIdx = growI32(lod.endIdx, newCap, lod.length);
    lod.firsts = growF64(lod.firsts, newCap, lod.length);
    lod.mins = growF64(lod.mins, newCap, lod.length);
    lod.maxs = growF64(lod.maxs, newCap, lod.length);
    lod.lasts = growF64(lod.lasts, newCap, lod.length);
  }

  private computeLodBucket(lod: ScalarLodPyramid, b: number): void {
    const s = b * lod.stride;
    const e = Math.min(this.length - 1, s + lod.stride - 1);
    let first = NaN;
    let min = Infinity;
    let max = -Infinity;
    let last = NaN;
    let firstIdx = s;
    let lastIdx = e;
    for (let i = s; i <= e; i++) {
      const v = this.values[i];
      if (!Number.isFinite(v)) continue;
      if (!Number.isFinite(first)) {
        first = v;
        firstIdx = i;
      }
      if (v < min) min = v;
      if (v > max) max = v;
      last = v;
      lastIdx = i;
    }
    lod.startIdx[b] = firstIdx;
    lod.endIdx[b] = lastIdx;
    lod.firsts[b] = first;
    lod.mins[b] = Number.isFinite(first) ? min : NaN;
    lod.maxs[b] = Number.isFinite(first) ? max : NaN;
    lod.lasts[b] = last;
  }

  private rebuildAllLods(): void {
    const n = this.length;
    for (const lod of this.lods) {
      if (n === 0) {
        lod.length = 0;
        continue;
      }
      const buckets = Math.ceil(n / lod.stride);
      this.ensureLodCap(lod, buckets);
      lod.length = buckets;
      for (let b = 0; b < buckets; b++) this.computeLodBucket(lod, b);
    }
  }

  private updateLodBucketForIndex(idx: number): void {
    const n = this.length;
    for (const lod of this.lods) {
      const buckets = Math.ceil(n / lod.stride);
      this.ensureLodCap(lod, buckets);
      lod.length = buckets;
      const b = Math.floor(idx / lod.stride);
      this.computeLodBucket(lod, b);
    }
  }
}
