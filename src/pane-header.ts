// En-tête compact en haut à gauche d’un sous-panneau (nom de l’étude ou du flux, valeurs courantes ou survolées).
// Extrait de hyper-chart.ts (audit du 29/11/2026).

import type { InternalPane } from './series-model';
import {
  type AreaSeriesOptions,
  type BaselineSeriesOptions,
  type ChartOptions,
  ColorType,
  type HistogramSeriesOptions,
  type LineSeriesOptions,
} from './types';

/** Ce dont l’en-tête a besoin du compositeur : géométrie de la zone de tracé et options du graphique. */
export interface PaneHeaderEnv {
  leftAxisW: number;
  plotW: number;
  opts: ChartOptions;
}

/** Dessine l'en-tête compact en haut à gauche d'un sous-panneau (nom de l'étude/flux + valeurs courantes ou survolées). */
export function paintSubPaneHeader(
  ctx: CanvasRenderingContext2D,
  pane: InternalPane,
  hoverTime: number | undefined,
  env: PaneHeaderEnv,
): void {
  const entries: { title: string; value: string; color: string }[] = [];
  // Panneau de volume : sa première série visible est un histogramme sans titre ; les courbes titrées qui le
  // suivent (moyenne du volume) l'accompagnent. Reconnu par sa structure, plus par le libellé « MA » / « MM » de la
  // moyenne (qui dépendait de la langue et du nom choisi).
  const lead = pane.series.find(s => s.visible);
  const volumePane = !!lead && lead.type === 'Histogram' && !lead.opts.title;
  const hasMainStudyTitle = !volumePane && pane.series.some(s => s.visible && s.opts.title);
  let hasUntitledHistogram = false;
  let histValue = '';
  let histColor = '';

  for (const s of pane.series) {
    if (!s.visible) continue;
    let valNum: number | null = null;
    let ptColor: string | undefined;
    if (hoverTime !== undefined) {
      valNum = s.valueAtOrBefore(hoverTime);
    } else {
      const last = s.lastValueBadge();
      if (last) {
        valNum = last.price;
        ptColor = last.color;
      }
    }
    if (s.type === 'Histogram' && !s.opts.title) {
      if (!hasMainStudyTitle) {
        if (!hasUntitledHistogram && valNum !== null && valNum > 0) {
          hasUntitledHistogram = true;
          histValue = s.formatValue(valNum);
          histColor = ptColor || (s.opts as HistogramSeriesOptions).color || env.opts.layout.textColor;
        }
      } else if (valNum !== null) {
        histValue = s.formatValue(valNum);
        histColor = ptColor || (s.opts as HistogramSeriesOptions).color || env.opts.layout.textColor;
      }
      continue;
    }
    const lineOpts = s.opts as LineSeriesOptions;
    if (lineOpts.lineVisible === false && !lineOpts.pointMarkersVisible && !s.opts.title) continue;
    let baseCol = ptColor || '';
    if (!baseCol) {
      if (s.type === 'Area') baseCol = (s.opts as AreaSeriesOptions).lineColor;
      else if (s.type === 'Baseline') {
        const bo = s.opts as BaselineSeriesOptions;
        baseCol = (valNum ?? 0) >= bo.baseValue.price ? bo.topLineColor : bo.bottomLineColor;
      } else {
        baseCol = (s.opts as LineSeriesOptions | HistogramSeriesOptions).color;
      }
    }
    if (!s.opts.title && entries.length > 0 && valNum !== null) {
      // Sortie secondaire d'un oscillateur multi-courbes (ex. ligne Signal ou Histogramme du MACD).
      entries.push({ title: '', value: s.formatValue(valNum), color: baseCol });
    } else if (s.opts.title) {
      entries.push({ title: s.opts.title, value: valNum !== null ? s.formatValue(valNum) : '', color: baseCol });
    }
  }

  if (hasUntitledHistogram) {
    entries.unshift({ title: 'Vol', value: histValue, color: histColor });
  } else if (hasMainStudyTitle && histValue) {
    entries.push({ title: '', value: histValue, color: histColor });
  }
  if (!entries.length) return;

  const bg = env.opts.layout.background;
  const pillBg =
    bg.type === ColorType.Solid && bg.color && bg.color !== 'transparent'
      ? bg.color
      : bg.type === ColorType.VerticalGradient
        ? bg.topColor
        : '#141A28';

  ctx.save();
  ctx.beginPath();
  ctx.rect(env.leftAxisW, pane.top, Math.max(0, env.plotW - 8), pane.height);
  ctx.clip();
  ctx.font = `500 11px ${env.opts.layout.fontFamily}`;

  let totalW = 10;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (i > 0) totalW += 8;
    if (e.title) totalW += 8 + ctx.measureText(e.title).width + (e.value ? 5 : 0);
    if (e.value) totalW += ctx.measureText(e.value).width;
  }
  totalW = Math.min(env.plotW - 14, Math.ceil(totalW));

  const bx = env.leftAxisW + 6;
  const by = pane.top + 4;
  ctx.fillStyle = pillBg;
  ctx.globalAlpha = hoverTime !== undefined ? 0.96 : 0.82;
  ctx.beginPath();
  ctx.roundRect(bx, by, totalW, 18, 4);
  ctx.fill();
  ctx.globalAlpha = 1;

  let cx = bx + 5;
  const cy = by + 9.5;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (i > 0) cx += 8;
    if (cx > bx + totalW - 12) break;
    if (e.title) {
      ctx.fillStyle = e.color || env.opts.layout.textColor;
      ctx.beginPath();
      ctx.arc(cx + 2.5, cy - 0.5, 2.5, 0, Math.PI * 2);
      ctx.fill();
      cx += 8;
      ctx.fillStyle = env.opts.layout.textColor;
      ctx.font = `500 11px ${env.opts.layout.fontFamily}`;
      ctx.fillText(e.title, cx, cy);
      cx += ctx.measureText(e.title).width + (e.value ? 5 : 0);
    }
    if (e.value) {
      ctx.fillStyle = e.color || env.opts.layout.textColor;
      ctx.font = `600 11px ${env.opts.layout.fontFamily}`;
      ctx.fillText(e.value, cx, cy);
      cx += ctx.measureText(e.value).width;
    }
  }
  ctx.restore();
}
