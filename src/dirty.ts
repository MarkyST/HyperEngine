// Drapeaux d’invalidation par calque du compositeur (un bit par calque, plus la mise en page).
export const Dirty = {
  None: 0,
  Layout: 1 << 0,
  Bg: 1 << 1,
  Market: 1 << 2,
  Objects: 1 << 3,
  Overlay: 1 << 4,
  All: (1 << 0) | (1 << 1) | (1 << 2) | (1 << 3) | (1 << 4),
} as const;
