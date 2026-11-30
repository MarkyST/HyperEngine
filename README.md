# HyperEngine

**Moteur graphique financier Canvas 2D haute performance en TypeScript — conçu pour remplacer intégralement TradingView `lightweight-charts`.**

Zero dépendance externe · API compatible *drop-in* · 4 calques Canvas 2D HiDPI découplés · Stockage colonnaire `Float64Array` · Pyramide LOD M4 · Caméra cinétique 120+ FPS.

---

## Pourquoi HyperEngine ?

`HyperEngine` a été développé pour **remplacer TradingView `lightweight-charts`** dans les applications de trading et d'analyse financière exigeantes (carnet d'ordres, dizaines de milliers de bougies historiques, flux WebSocket haute fréquence, indicateurs multi-panneaux et outils de dessin personnalisés), tout en conservant une **API TypeScript familière et compatible** (`createChart`, `addSeries`, `CandlestickSeries`, `LineSeries`, `AreaSeries`, `BarSeries`, `HistogramSeries`, `BaselineSeries`, `createSeriesMarkers`, `createTextWatermark`, `ISeriesPrimitive`, etc.).

Là où TradingView `lightweight-charts` atteint ses limites lors du chargement de gros historiques, des mises à jour temps réel intensives ou des vues très dézoomées (plus de 14 000 draw calls par frame), HyperEngine repose sur une architecture orientée données et un pipeline de rendu multi-calques conçu dès le départ pour la fluidité extrême.

---

## Comparatif de vitesse : HyperEngine vs TradingView `lightweight-charts` v5

Mesures reproductibles exécutées sur le même environnement (`Node v24.19.0`, `win32 x64`, DOM + contexte Canvas 2D instrumenté identique pour les deux moteurs, `lightweight-charts@5.3.0`).

| Scénario | HyperEngine | TradingView LWC v5 | Avantage HyperEngine |
| --- | ---: | ---: | --- |
| **Chargement `setData` (10 000 bougies)** | **1.17 ms** | 21.29 ms | **18.2× plus rapide** |
| **Chargement `setData` (50 000 bougies)** | **3.61 ms** | 65.94 ms | **18.3× plus rapide** |
| **Chargement `setData` (100 000 bougies)** | **5.58 ms** | 115.79 ms | **20.8× plus rapide** |
| **Streaming temps réel (10 000 ticks `update`)** | **43.69 ms** | 1 863.05 ms | **42.6× plus rapide** |
| **Rendu dézoomé 50 000 bougies (ms / frame)** | **0.67 ms** *(2 560 ops · 35 draws)* | 4.28 ms *(14 797 ops · 14 512 draws)* | **6.4× plus rapide · 414× moins de draw calls** |
| **Mouvement réticule sur 10 000 bougies (ms / frame)** | **0.011 ms** *(25 ops · 8 draws)* | 0.403 ms *(62 ops · 6 draws)* | **35.4× plus rapide** |
| **Taille du bundle (minifié / gzip)** | **91.8 KB / 25.7 KB** | 185.5 KB / 59.5 KB | **56.8 % plus léger (gzip)** |

> **Reproduire le benchmark sur votre machine :**
> ```bash
> npm install
> npm run bench
> ```
> Le script complet est disponible dans [`benchmarks/compare-tradingview.mjs`](./benchmarks/compare-tradingview.mjs). Les temps mesurés en environnement headless reflètent le coût CPU JavaScript + préparation des commandes Canvas 2D ; sur navigateur avec GPU réel, la réduction de **414× du nombre de draw calls** en vue dézoomée amplifie encore davantage l'écart de fluidité.

---

## Comment fonctionne HyperEngine ?

### 1. Compositeur à 4 calques Canvas 2D HiDPI découplés (`hyper-chart.ts`, `dirty.ts`)

Au lieu de redessiner toute la scène à chaque mouvement de souris ou changement d'état, HyperEngine sépare le rendu en **4 calques empilés** pilotés par un masque binaire (`Dirty`) :

| Calque | Contenu | Redessiné uniquement quand… |
| --- | --- | --- |
| **Calque 0 (`bg`)** | Fond (uni / dégradé), grille Prix & Temps, primitives d'arrière-plan (heatmap, profils, rubans) | Redimensionnement, thème, pan/zoom ou options de grille |
| **Calque 1 (`market`)** | Filigrane, bougies/barres/lignes/aires/histogrammes/baselines batchés, séparateurs de panneaux | Changement de données, tick temps réel ou pan/zoom |
| **Calque 2 (`objects`)** | Lignes de prix (alertes, ordres, repères), primitives de premier plan (tracés), axes Prix & Temps | Modification d'objets, d'échelles ou de données |
| **Calque 3 (`overlay`)** | Réticule (`Normal` / `Magnet` / `Hidden`), pastilles d'axes du curseur, marqueurs de survol | Mouvement du pointeur (**< 0.02 ms**, zéro redessin des bougies) |

### 2. Stockage colonnaire `Float64Array` (`columnar-data.ts`)

Les séries OHLC (`ColumnarOhlcStore`) et scalaires (`ColumnarScalarStore`) sont stockées en tableaux typés contigus (`Float64Array` pour `time`, `open`, `high`, `low`, `close`, `value`) plutôt qu'en tableaux d'objets JavaScript :

- **Zéro pression sur le Garbage Collector** lors des chargements de 100 000+ bougies.
- **Accès séquentiel cache-friendly** pour le rendu et le calcul d'auto-échelle.
- **Recherche dichotomique `O(log N)`** (`lowerBoundF64`, `binarySearchF64`) sur la timeline globale (`MasterTimeline`).

### 3. Pyramide M4 LOD & batching vectoriel (`columnar-data.ts`, `series-renderers.ts`)

En vue dézoomée (lorsque plusieurs bougies occupent moins d'un pixel horizontal), dessiner chaque bougie individuellement gaspille des milliers de draw calls pour un résultat visuel identique. HyperEngine maintient automatiquement une **pyramide multi-résolution M4 (`LOD_STRIDES`)** qui agrège les bougies tout en préservant **exactement** l'ouverture, le plus haut, le plus bas et la clôture de chaque tranche :

- **Rendu batché par couleur** : toutes les mèches haussières, corps haussiers, mèches baissières et corps baissiers sont regroupés dans un nombre minimal de `Path2D` / `beginPath()` + `fill()` / `stroke()`.
- **Résultat** : ~**35 draw calls** pour afficher 50 000 bougies contre ~**14 500 draw calls** sur TradingView `lightweight-charts`.

### 4. Échelles exactes `O(1)` & caméra cinétique (`scales-and-camera.ts`)

- Projections temps ↔ pixels et prix ↔ pixels en **`O(1)`**.
- Modes d'échelle de prix : `Normal`, `Logarithmic`, `Percentage`, `IndexedTo100`.
- Solveur anti-collision pour les pastilles d'étiquettes sur l'axe des prix.
- Caméra cinétique : zoom focalisé sous le curseur, pincement tactile à 2 doigts, inertie exponentielle (`τ = 220 ms`).
- Support natif **multi-panneaux** (`IPaneApi`) avec en-têtes compacts par sous-panneau (`pane-header.ts`).

---

## Installation

### Depuis GitHub (prêt à installer et compiler)

```bash
npm install github:mkytbf-sketch/HyperEngine
```

Ou en clonant le dépôt localement :

```bash
git clone https://github.com/mkytbf-sketch/HyperEngine.git
cd HyperEngine
npm install
npm run build
```

Le build génère :
- `dist/index.js` (ESM + sourcemap)
- `dist/index.min.js` (ESM minifié — 91.8 KB, 25.7 KB gzip)
- `dist/index.cjs` (CommonJS + sourcemap)
- `dist/*.d.ts` (déclarations TypeScript complètes)

---

## Exemple d'utilisation (API compatible TradingView)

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

// Série principale en chandeliers japonais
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

// Mise à jour temps réel (WebSocket)
candles.update({
  time: 1700000120,
  open: 50540,
  high: 50650,
  low: 50100,
  close: 50610,
});

// Sous-panneau secondaire (ex: volume ou indicateur)
const volume = chart.addSeries(HistogramSeries, { color: '#26a69a88' }, 1);
volume.setData([
  { time: 1700000000, value: 142.5 },
  { time: 1700000060, value: 218.0 },
  { time: 1700000120, value: 185.3 },
]);

// Moyenne mobile en overlay
const sma = chart.addSeries(LineSeries, { color: '#2962ff', lineWidth: 2 });
sma.setData([
  { time: 1700000000, value: 50200 },
  { time: 1700000060, value: 50350 },
  { time: 1700000120, value: 50310 },
]);

chart.timeScale().fitContent();
```

---

## Scripts disponibles

```bash
npm run check   # Vérification TypeScript stricte (tsc --noEmit)
npm test        # Suite de tests unitaires Vitest (31 tests)
npm run build   # Build ESM + ESM minifié + CJS + déclarations .d.ts
npm run bench   # Benchmark comparatif HyperEngine vs TradingView lightweight-charts v5
```

---

## Architecture des sources

```text
src/
├── index.ts              # Point d'entrée public unique
├── types.ts              # Contrats TypeScript publics (IChartApi, ISeriesApi, options, primitives…)
├── columnar-data.ts      # Stockage colonnaire Float64Array, MasterTimeline & pyramide M4 LOD
├── scales-and-camera.ts  # Échelles Temps/Prix O(1), graduations & caméra cinétique
├── series-model.ts       # Modèle des séries, panneaux, lignes de prix & primitives
├── series-renderers.ts   # Rendu Canvas 2D batché (Candlestick, Bar, Line, Area, Histogram, Baseline)
├── hyper-chart.ts        # Compositeur 4 calques HiDPI, interactions pointeur/clavier/tactile
├── pane-header.ts        # En-têtes compacts des sous-panneaux
├── default-options.ts    # Options par défaut & fusion profonde
├── dirty.ts              # Masque binaire de redessin sélectif par calque
├── headless-ctx.ts       # Contexte Canvas 2D minimal pour tests headless
├── engine.test.ts        # Tests fonctionnels du moteur
└── engine-audit.test.ts  # Tests de non-régression (LOD, axes, réticule, mémoire, bougies creuses)
```

---

## Licence

MIT — voir [`LICENSE`](./LICENSE).
