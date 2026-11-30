// Default chart options, merged with caller-provided overrides. Extracted from hyper-chart.ts (2026-11-29 audit).

import { type ChartOptions, ColorType, CrosshairMode, type DeepPartial, LineStyle, PriceScaleMode } from './types';

export function createDefaultChartOptions(initial?: DeepPartial<ChartOptions>): ChartOptions {
  return {
    width: initial?.width ?? 0,
    height: initial?.height ?? 0,
    autoSize: initial?.autoSize ?? true,
    layout: {
      background: initial?.layout?.background
        ? (initial.layout.background as ChartOptions['layout']['background'])
        : { type: ColorType.Solid, color: '#141A28' },
      textColor: initial?.layout?.textColor ?? '#AEB7C9',
      fontSize: initial?.layout?.fontSize ?? 12,
      fontFamily: initial?.layout?.fontFamily ?? 'sans-serif',
      attributionLogo: initial?.layout?.attributionLogo ?? true,
      panes: {
        separatorColor: initial?.layout?.panes?.separatorColor ?? '#262b2e',
        separatorHoverColor: initial?.layout?.panes?.separatorHoverColor ?? 'rgba(63, 184, 240, 0.25)',
        enableResize: initial?.layout?.panes?.enableResize ?? true,
      },
    },
    grid: {
      vertLines: {
        color: initial?.grid?.vertLines?.color ?? '#1e2636',
        style: initial?.grid?.vertLines?.style ?? LineStyle.Solid,
        visible: initial?.grid?.vertLines?.visible ?? true,
      },
      horzLines: {
        color: initial?.grid?.horzLines?.color ?? '#1e2636',
        style: initial?.grid?.horzLines?.style ?? LineStyle.Solid,
        visible: initial?.grid?.horzLines?.visible ?? true,
      },
    },
    crosshair: {
      mode: initial?.crosshair?.mode ?? CrosshairMode.Normal,
      vertLine: {
        color: initial?.crosshair?.vertLine?.color ?? '#6d788d',
        width: initial?.crosshair?.vertLine?.width ?? 1,
        style: initial?.crosshair?.vertLine?.style ?? LineStyle.Dashed,
        visible: initial?.crosshair?.vertLine?.visible ?? true,
        labelVisible: initial?.crosshair?.vertLine?.labelVisible ?? true,
        labelBackgroundColor: initial?.crosshair?.vertLine?.labelBackgroundColor ?? '#2a3245',
      },
      horzLine: {
        color: initial?.crosshair?.horzLine?.color ?? '#6d788d',
        width: initial?.crosshair?.horzLine?.width ?? 1,
        style: initial?.crosshair?.horzLine?.style ?? LineStyle.Dashed,
        visible: initial?.crosshair?.horzLine?.visible ?? true,
        labelVisible: initial?.crosshair?.horzLine?.labelVisible ?? true,
        labelBackgroundColor: initial?.crosshair?.horzLine?.labelBackgroundColor ?? '#2a3245',
      },
    },
    rightPriceScale: {
      autoScale: initial?.rightPriceScale?.autoScale ?? true,
      mode: initial?.rightPriceScale?.mode ?? PriceScaleMode.Normal,
      invertScale: initial?.rightPriceScale?.invertScale ?? false,
      alignLabels: initial?.rightPriceScale?.alignLabels ?? true,
      scaleMargins: {
        top: initial?.rightPriceScale?.scaleMargins?.top ?? 0.1,
        bottom: initial?.rightPriceScale?.scaleMargins?.bottom ?? 0.06,
      },
      borderVisible: initial?.rightPriceScale?.borderVisible ?? false,
      borderColor: initial?.rightPriceScale?.borderColor ?? '#262b2e',
      textColor: initial?.rightPriceScale?.textColor,
      visible: initial?.rightPriceScale?.visible ?? true,
      minimumWidth: initial?.rightPriceScale?.minimumWidth ?? 64,
    },
    leftPriceScale: {
      autoScale: initial?.leftPriceScale?.autoScale ?? true,
      mode: initial?.leftPriceScale?.mode ?? PriceScaleMode.Normal,
      invertScale: initial?.leftPriceScale?.invertScale ?? false,
      alignLabels: initial?.leftPriceScale?.alignLabels ?? true,
      scaleMargins: {
        top: initial?.leftPriceScale?.scaleMargins?.top ?? 0.1,
        bottom: initial?.leftPriceScale?.scaleMargins?.bottom ?? 0.06,
      },
      borderVisible: initial?.leftPriceScale?.borderVisible ?? false,
      borderColor: initial?.leftPriceScale?.borderColor ?? '#262b2e',
      textColor: initial?.leftPriceScale?.textColor,
      visible: initial?.leftPriceScale?.visible ?? false,
      minimumWidth: initial?.leftPriceScale?.minimumWidth ?? 64,
    },
    timeScale: {
      rightOffset: initial?.timeScale?.rightOffset ?? 6,
      barSpacing: initial?.timeScale?.barSpacing ?? 8,
      minBarSpacing: initial?.timeScale?.minBarSpacing ?? 0.25,
      maxBarSpacing: initial?.timeScale?.maxBarSpacing ?? 120,
      fixLeftEdge: initial?.timeScale?.fixLeftEdge ?? false,
      fixRightEdge: initial?.timeScale?.fixRightEdge ?? false,
      lockVisibleTimeRangeOnResize: initial?.timeScale?.lockVisibleTimeRangeOnResize ?? false,
      rightBarStaysOnScroll: initial?.timeScale?.rightBarStaysOnScroll ?? false,
      borderVisible: initial?.timeScale?.borderVisible ?? false,
      borderColor: initial?.timeScale?.borderColor ?? '#262b2e',
      visible: initial?.timeScale?.visible ?? true,
      timeVisible: initial?.timeScale?.timeVisible ?? true,
      secondsVisible: initial?.timeScale?.secondsVisible ?? false,
      shiftVisibleRangeOnNewBar: initial?.timeScale?.shiftVisibleRangeOnNewBar ?? true,
      tickMarkFormatter: initial?.timeScale?.tickMarkFormatter,
    },
    localization: {
      locale: initial?.localization?.locale ?? 'en-US',
      priceFormatter: initial?.localization?.priceFormatter,
      timeFormatter: initial?.localization?.timeFormatter,
    },
    handleScroll: initial?.handleScroll ?? true,
    handleScale: initial?.handleScale ?? true,
  };
}
