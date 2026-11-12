# Plan definitivo — Dataset JRES sintético 2D para peak-picking

> v2 (definitivo) · 2026-10-13. Documento vivo. Fusión del plan JRES original con los
> requerimientos de MR-Ai P3 ("2D-US elongado en F1", `mrai_p3/docs/training_dataset_requirements.md`).
> Implementación: `scripts/generate2DDataset.mjs`. **Cero cambios en `src/`** — se consume
> la API pública (`Spectrum2DGenerator` + `ml-peak-shape-generator` yalc con `mu` por eje).
>
> **v3 (2026-10-14)** — distribución SNR por **cuotas exactas** + **invariante de visibilidad**
> de solapamientos. Detalle y evidencia: `docs/jres-dataset-plan-v3.md`. Las secciones §1, §2,
> §5, §6, §7, §10 y §11 de este documento ya reflejan v3.

## 1. Objetivo

Generar **N = 1000 espectros 2D sintéticos** (tipo J-resuelto, picos elongados en la
dimensión indirecta F1) con **256 picos por espectro** para entrenar **peak-picking**,
con garantías por construcción en cada espectro:

1. **≥ 1 par solapado heterogéneo** que difiere en intensidad (`1.5 ≤ ratioA ≤ 5`),
   ancho (`ratioW ≥ 1.5`) y — en clase MIX — forma (`|Δη| ≥ 0.3`).
2. **η anisotrópico**: la forma (colas) se configura **por eje y por pico**.
3. **Separación de efectos físicos**: η controla solo colas; la elongación va solo en `Γ`.
4. **Rango dinámico realista**: **3 órdenes de magnitud** (`aMin = 1e-3`) con **cuotas
   exactas de SNR por espectro** (70 / 25 / 5 %), impuestas por construcción (§7.1).
5. **Ruido gaussiano** con `SD = min(A) = aMin` del espectro (MR-Ai §6), fijado por un
   pico centinela.
6. **Sin labels fantasma**: todo par solapado (`dVis < 2` FWHM) cumple `ratioA ≤ 5` (§6)
   ⇒ el pico fuerte siempre se deforma visiblemente y el label del débil no es un fantasma.
7. **Labels supervisadas** derivadas **solo de los metadatos** (centros sub-píxel),
   nunca de la señal ruidosa.

## 2. Nomenclatura y matemática (MR-Ai §1)

| Símbolo | Código | Significado | Muestreo |
|---|---|---|---|
| `Γ` | `gammaX` / `gammaY` | FWHM en **puntos** por eje (x = F2, y = F1) | `Γ_F2 ~ U[3,5]` pts; `Γ_F1 = r·Γ_F2` |
| `η` | `etaX` / `etaY` | Fracción **lorentziana** (forma/colas) por eje | MIX: 0.15→0, 0.15→1, 0.70→U(0,1) |
| `r` | `r` | `Γ_F1/Γ_F2` (elongación) — **derivado** | `U[1,3]` continuo por espectro |
| `A` | `A` | Altura del máximo (`z = A` exacto) | log-U **por tramos** con cuotas exactas por banda de SNR (§7.1) |

```text
G(x; Γ) = exp(−4·ln2·x²/Γ²)      L(x; Γ) = 1/(1 + 4x²/Γ²)
V(x; Γ, η) = η·L + (1−η)·G       (FWHM = Γ exacto para todo η — η solo cambia colas)
S_pico(i,j) = A · V_F1 · V_F2    (separable, η independiente por eje)
```

**Frontera única de convención** (la librería usa μ = *ratio of gaussian contribution*):

```js
const toLibMu = (eta) => 1 - eta;   // el manifest guarda η (spec) y μ (lib)
```

### 2.1 Mapa MR-Ai → API `generateSpectrum2D` (verificado en código)

| MR-Ai | API | Nota |
|---|---|---|
| `A` | `peak.z` | `fct(0,0)=1` ⇒ altura exacta |
| `(ν2₀, ν1₀)` centro | `peak.x`, `peak.y` | continuo sub-píxel |
| `Γ_F2`, `Γ_F1` | `peak.fwhm.x` / `.y` | en puntos (`from=0, to=nb−1` ⇒ 1 unidad = 1 punto) |
| `η_F2`, `η_F1` | `peak.shape.mu.x` / `.y` = `1−η` | `{ kind: 'pseudoVoigt' }` por pico |
| `N2_synth`, `N1_synth` | `generator.nbPoints` | x=2048 (F2), y=256 (F1) |
| cobertura de colas | `addPeak(peak, { factor: { x, y } })` | ventana acorde al ruido (§7.3) |
| ruido, labels, split | **sin parámetro en la API** → los hace el script | §7–§9 |

## 3. Volumen, rejilla y split

- **N = 1000** (`--n`), **256 picos/espectro** (`--peaks`; ±1 si hay multiplete).
- Rejilla **x = 2048 (F2) × y = 256 (F1)** (`--nb`), `from = 0`, `to = nb−1`.
- **Split 4:1** (800 train / 200 val), determinista por semilla, listas en `dataset.json`.
- `r ~ U[1,3]` continuo ⇒ `Γ_F1 ≤ 15 pts` (criterio de ventana MR-Ai `Γ_F1 ≤ 20`, holgado).

## 4. Clases de forma (balance exacto)

| Clase | % fijo | η |
|---|---|---|
| PG — puro gaussiano | 15% (150) | todos `η = 0` |
| PL — puro lorentziano | 15% (150) | todos `η = 1` |
| MIX — mezcla anisotrópica | 70% (700) | por pico y por eje: 0.15→0 · 0.15→1 · 0.70→U(0,1) |

Conteos fijos (sin deriva estadística) + orden barajado con semilla. La mixtura por
eje en MIX satisface el requisito MR-Ai de **extremos puros por eje** (10–20%).


## 5. Composición por espectro (40/40/10/10, exacta con 256 picos)

| Grupo | ~% | ~Picos | Definición |
|---|---|---|---|
| Aislados | 40% | 102 | > 4·FWHM de **todo** pico en **ambos** ejes |
| Pares controlados | 40% | 102 | `d` muestreado §6; el **par 0 = heterogéneo garantizado** |
| Triples / clusters | 10% | 24–27 | 3 picos a `d ∈ [0.8, 2]` FWHM del base |
| Hombros extremos | 10% | 26 | `d ∈ [0.3, 1.0]` FWHM (máximos fusionados) |

Los aislados rellenan hasta el objetivo (256). Si un aislado no es colocable tras 400
intentos → **degradado** (mejor esfuerzo, reportado y verificado; esperado ≈ 0).

Los miembros de **pares, hombros y triples** están **atados a su base**
(`A_miembro = A_base · ratio`, `ratio ~ log-U[ratioFloor, 1]`) para que el invariante de
visibilidad (§6) se cumpla **por construcción**; los multipletes usan sus pesos fijos
(`1:1`, `1:2:1`, `1:3:3:1` ⇒ `ratio ≥ 0.33 ≥ ratioFloor`).

**Multipletes J** (~30% de MIX): el primer triple se sustituye por líneas en el **mismo
F2** separadas en **F1** (`J ~ log-U[1,5]` pts; patrones 1:1, 1:2:1, 1:3:3:1) — la
estructura más característica del JRES y fuente natural de solapes alineados en F1.

## 6. Muestreo de solapes (MR-Ai §5)

- **Separación `d`** en unidades del FWHM medio del par, por eje:
  - pares: 70% `log-U[0.5, 2.5]` (zona gris resuelto/no-resuelto, Fig. 8) ·
    30% `log-U[0.3, 5]`; hombros: `log-U[0.3, 1.0]`.
- **Orientación**: 50% solo F1 (mismo F2, típico JRES) · 25% solo F2 · 25% diagonal.
- **Amplitud del par**: el fuerte `A ~ log-U[aMin, aMax]` (garantizado `≥ 1.5·aMin`);
  el débil = fuerte × ratio, `ratio ~ log-U[0.05, 1]` (50% en `[0.05, 0.3]`),
  **re-muestreado** (nunca clamp) para no caer bajo `aMin`.
- **Invariante de visibilidad (v3)**: dos picos a `dVis < 2` FWHM — distancia normalizada por
  el **Γ mayor por eje**, `dVis = hypot(Δx/max Γx, Δy/max Γy)` — deben cumplir
  `ratioA ≤ 1/ratioFloor = 5`, es decir el débil ≥ 20 % del fuerte. Así el fuerte siempre se
  deforma de forma visible y el label del débil no es un fantasma. Alcance por defecto:
  solo cuando realmente solapan (`--snr-scope overlapping`); `always` aplica el suelo a todos
  los pares. Se verifica en `--check` (§10.11) y, si quedara algún caso accidental entre
  unidades distintas, se **reporta** (no falla).
- **Pares secundarios**: difieren en ancho (`ratioW ≥ 1.2`) o en forma (`|Δη| ≥ 0.2`).
- **Prohibición de labels degeneradas**: dos picos nunca redondean al mismo píxel
  (jitter de desempate ±0.45 pts; verificado en `--check`).
- **Reporte MR-Ai §5.4**: % de pares con `d < 2` FWHM por **bin de r** (4 bins en [1,3]).

## 7. Amplitudes y ruido

### 7.1 Amplitud — 3 órdenes + cuotas exactas de SNR

`A ∈ [1e-3, 1]` (`--a-min/--a-max`): rango dinámico 10³. La distribución por banda de SNR
(`A/SD`) se **impone con cuotas exactas por espectro** (redondeo por resto mayor,
`CONFIG.snr.bands`), no se espera del muestreo: con una ley log-uniforme las fracciones
están bloqueadas por el invariante `p₂/p₃ = log₁₀(10/3)/log₁₀(3) ≈ 1.096`, que hace
imposible cualquier objetivo tipo 25/5.

| Banda | SNR (`A/SD`) | % objetivo | ~picos/espectro | papel |
|---|---|---|---|---|
| `solid` | > 10 | **70 %** | 179 | aprendizaje sólido |
| `gray` | 3–10 | **25 %** | 64 | zona gris (transición resuelto/no-resuelto) |
| `detect` | 1–3 | **5 %** | 13 | límite de detección |

Las cuotas se calculan sobre el nº real de picos del espectro (256; 257 con multiplete
⇒ 180/64/13) y `--snr 70/25/5` las sobrescribe (deben sumar 100). Dentro de cada banda `A`
es log-uniforme, así que la ley global pasa a ser **log-U por tramos** (densidad escalonada;
ver `docs/jres-dataset-plan-v3.md` §9). La banda `detect` la absorben los picos **aislados**
(> 4·FWHM de todo) para que los picos débiles no se solapen con otros.

Efecto medido (`--n 200`): `solid 69.9 % · gray 25.0 % · detect 5.1 %`, cuotas exactas en
200/200 espectros.

### 7.2 Ruido — convención del repo

Se reutiliza el mecanismo de `src/util/addNoise.ts` (1D) vía `createRandomArray`
(`ml-spectra-processing`, ya dependencia): `distribution: 'normal'`, semilla propia por
espectro (`seed·7919 + id`, determinista), `SD = min(A) = aMin` del espectro — fijado por un
**pico centinela** (`CONFIG.snr.pinSd`) de modo que `min(A) === aMin` exacto y las bandas de
SNR queden exactas —, añadido **después** del render limpio. Equivalencia con `percent`:
`percent = 100·SD/zMax_limpio`. Nota: `range` se ignora en `createRandomArray` para
`distribution: 'normal'` ⇒ el ruido es `N(0, SD)` sin truncar (máx ≈ 4.4·SD sobre 524 288
píxeles).

### 7.3 Ventana de pintado (truncamiento de colas)

`factor` por eje y por pico, elegido para que la cola truncada quede por debajo de
`0.5·A_min/A` del pico (sin escalones visibles sobre el ruido) y acotado a la rejilla:
alcance gaussiano `√(ln(1/v)/(4·ln2))`, alcance lorentziano `0.5·√(η/v − 1)` con
`v = 0.5·A_min/A`, margen ×1.15, mínimo 1.2·Γ.

## 8. Labels (regla sub-píxel MR-Ai §7.1 + hombros)

Generadas **solo** con centros + rejilla (deterministas, reproducibles del manifest):

```js
f = center − floor(center)            // por eje, independiente
f < 0.25        → único píxel floor(center)      // máximo en punto definido
f > 0.75        → único píxel floor(center)+1    // (= round)
0.25 ≤ f ≤ 0.75 → AMBOS píxeles adyacentes = 1  // máximo entre dos puntos
// píxeles del pico = {cols} × {rows}  → 1, 2 o 4 píxeles (producto cruzado)
```

Ejemplo `(x, y) = (1.2, 2.4)`: x → `{1}` (f = 0.2), y → `{2, 3}` (f = 0.4) ⇒ **2 píxeles**:
`(x=1, y=2)` y `(x=1, y=3)`.

- **Hombros (regla b de MR-Ai)**: el label va al **centro verdadero** de cada pico,
  no al argmax de la suma (el modelo debe aprender a separar máximos fusionados).
- La matriz es binaria (OR): un píxel secundario compartido vale `1` una sola vez.
- `--check` re-deriva las labels desde el manifest y exige igualdad **byte a byte**.


## 9. Salida

```
dataset/
├── dataset.json     # config efectiva + rejilla + split (listas train/val) + convenciones
├── manifest.jsonl   # 1 línea/espectro: clase, r, seed, noise{sd,seed,snr,…}, picos
│                    #   (xPts,yPts,col,row,A,Γ,η spec+lib,factor,grupo,pixelSet), overlaps
├── spectra/NNNN.bin # Float32 [ny][nx] row-major little-endian (~2 MB/espectro)
└── labels/NNNN.bin  # Uint8  [ny][nx] row-major (~0.5 MB/espectro)
```

Total con N=1000 y 2048×256: **~2.5 GB** (spectra 2 GB + labels 0.5 GB) + manifest (~60 MB).
`dataset/` está en `.gitignore` (los datos no se versionan).

`overlaps` por par: `{i, j, group, guaranteed, type(coincident|strong|partial|far),
axis, dxPts, dyPts, dFwhm, ratioA, ratioW, deltaEta}`.

## 10. Validaciones (`--check`)

La validación corre **siempre** tras generar; `--check` a solas (sin `--n`) valida un
dataset existente sin generar. Comprobaciones:

1. **Labels**: re-derivadas del manifest (regla sub-píxel) idénticas **byte a byte**
   al `.bin`; suma de `1`s = unión de pixelSets; sin píxeles fuera de rejilla.
2. **Píxel primario único** por pico (labels separables).
3. **Clases**: PG con todo `η=0`, PL con todo `η=1`; conteos exactos vs `dataset.json`.
4. **Par heterogéneo garantizado** en cada espectro (`ratioA`, `ratioW`, `|Δη|` en MIX).
5. **Aislamiento** de todo pico `isolated` (> 4·FWHM en ambos ejes vs todo pico).
6. **Rangos**: `r ∈ [1,3]`, `A ∈ [aMin·0.9, aMax]`, `Γ_F2 ∈ [3,5]`, `Γ_F1 = r·Γ_F2`,
   conteo de picos = objetivo ±2.
7. **Regeneración profunda** (primeros 3 espectros): render limpio + ruido con la
   semilla registrada reproducen el `.bin` (tolerancia 1e-6).
8. **FWHM medido en rejilla ≈ Γ** (±25%) y `max(z) ≈ A` en aislados fuertes (hasta 8/espectro;
   `max(z) ∈ [0.45·A, 1.12·A]`: el offset sub-píxel puede reducir a la mitad el valor del
   píxel, y las colas lejanas de vecinos alineados —permitidas por la isolación de caja—
   añaden hasta ~10% a esta densidad).
9. **Agregados** (n ≥ 50): composición 40/40/10/10 ±5%, degradados < 8%, split 800/200
   sin solaparse; reporte % pares `d<2` por bin de `r`.
10. **Cuotas SNR exactas (v3)**: por espectro, el conteo de picos por banda de `A/SD`
    (`solid`/`gray`/`detect`) es **igual** a la cuota (`179/64/13`; `180/64/13` con
    multiplete) y, con `pinSd`, `SD === aMin === min(A)`.
11. **Invariante de visibilidad (v3)**: todo par a `dVis < dVisible` cumple
    `ratioA ≤ 1/ratioFloor`; las violaciones **intra-unidad** fallan y las **accidentales**
    entre unidades distintas se agregan en un único aviso (detalle por espectro en
    `ghostAccidental`). El par garantizado cumple `1.5 ≤ ratioA ≤ 5` cuando solapa.

## 11. Configuración y CLI

Todo el diseño vive en el bloque `CONFIG` de `scripts/generate2DDataset.mjs`
(quantities, grid, amplitudes, r, clases, composición, solapes, multipletes, ruido,
split, semilla, salida) y es sobreescribible por CLI:

```bash
node scripts/generate2DDataset.mjs \
  --n 1000 \          # espectros (default 1000)
  --nb 2048x256 \     # rejilla x=F2, y=F1
  --peaks 256 \       # picos/espectro (objetivo)
  --seed 42 \
  --noise on \        # ruido gaussiano SD = A_min
  --a-min 1e-3 \      # → 3 órdenes de rango dinámico
  --a-max 1 \
  --r-min 1 --r-max 3 \
  --snr 70/25/5 \     # cuotas exactas por banda de SNR (deben sumar 100)
  --snr-scope overlapping \  # 'always' aplica ratioFloor a todos los pares
  --ratio-floor 0.2 \ # débil ≥ 20 % del fuerte cuando hay solape
  --d-visible 2 \     # umbral de solape en FWHM (Γ mayor por eje)
  --split 0.8 \       # 4:1
  --out dataset
```

## 12. Suposiciones y limitaciones

1. Síntesis directa en el dominio de la frecuencia (sin FID ni FT): sin fase residual
   ni sinc-wiggles (fase 1 de MR-Ai; simplificación consciente, documentada).
2. Ruido blanco en frecuencia (la correlación por apodización/ZF es 2º orden, documentado).
3. `x = F2 / y = F1` — solo etiquetas de ejes, cambiables en dos literales.
4. Los `.bin` no llevan cabecera: la forma está declarada en `dataset.json`
   (`Float32`/`Uint8`, `[ny][nx]`, row-major, little-endian).
5. Colas lejanas truncadas por el `factor` de §7.3 (por diseño quedan bajo medio SD).

## 13. Pasos de ejecución

1. `npm run build` (lib fresco para el self-import del script).
2. Smoke: `node scripts/generate2DDataset.mjs --n 5 --out dataset-smoke`
   (genera y **auto-valida**; `--check` corre siempre tras generar).
3. Run completo: `node scripts/generate2DDataset.mjs --n 1000` (~2.5 GB, minutos).
4. Verificar el summary (composición, clases, % d<2 por bin de r, SNR, GiB en disco).
5. Re-validar en cualquier momento: `node scripts/generate2DDataset.mjs --check`.

## 14. Visor web

Inspección visual del dataset (uno por uno, contour plot):

```bash
node scripts/viewDataset.mjs [--port 8787] [--out dataset]
# abrir http://localhost:8787/
```

- **Lista lateral** de todos los espectros (id, clase PG/PL/MIX, r, nº de picos, train/val) con filtro de texto; click para seleccionar.
- **Contour plot** (marching squares en el navegador) con raster gris de fondo opcional, ejes en puntos de rejilla (x = F2, y = F1, y hacia arriba) y **overlay de labels** (cruces rojas en los píxeles etiquetados).
- **Zoom en Z**: nº de niveles, nivel mínimo como múltiplo del SD del espectro, nivel máximo como fracción de zMax visible, espaciado log/lineal, y opción de **fijar niveles** al hacer zoom.
- **Zoom por región**: click + drag dibuja un rectángulo y hace zoom (repetible); doble click o «reset zoom» vuelve al espectro completo. Al hacer zoom se recalculan los niveles sobre la región visible (salvo «fijar niveles»).
- Panel de información del espectro (clase, r, SD, SNR, grupos) y tabla de picos plegable (#, grupo, A, Γ, η, centro).
- Servidor sin dependencias (`node:http`): `/`, `/api/dataset`, `/api/manifest`, `/api/spectrum/:id`, `/api/labels/:id` (bytes crudos `Float32`/`Uint8`).



