// Contexte 2D minimal sans erreur pour les tests unitaires jsdom dépourvus de moteur Canvas natif.
export function createHeadlessCtx2D(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const noop = () => {};
  const grad = { addColorStop: noop };
  const target: Record<string, unknown> = {
    canvas,
    measureText: (txt: string) => ({ width: String(txt).length * 7 }),
    createLinearGradient: () => grad,
    createRadialGradient: () => grad,
  };
  return new Proxy(target, {
    get(obj, prop: string) {
      if (prop in obj) return obj[prop];
      return noop;
    },
    set(obj, prop: string, val: unknown) {
      obj[prop] = val;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}
