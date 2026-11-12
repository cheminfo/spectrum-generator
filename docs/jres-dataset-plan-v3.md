# Plan v3 — Distribución SNR garantizada y visibilidad de solapamientos

> v3 (modificaciones) · 2026-10-14. Documento de cambios sobre `docs/jres-dataset-plan.md` (v2).
> Implementación: `scripts/generate2DDataset.mjs`. **Cero cambios en `src/`** (se sigue consumiendo
> la API pública: `Spectrum2DGenerator` + `ml-peak-shape-generator` con `mu` por eje).
>
> Hasta que se fusione en v2, este documento **reemplaza** los apartados §1.1, §1.4, §5, §6,
> §7.1, §7.2, §10 y §11 del plan v2.

## 1. Requisitos que originan este cambio

| # | Requisito (literal del usuario) | Traducción técnica |
|---|---|---|
| R1 | «la distribución de §7.1 … requiero que se cumpla» | La fracción de picos por banda de SNR debe ser **exacta y verificable**, no estadística |
| R2 | «me gustaría una distribución 70/25/15» → aclarado: **70/25/5** | Bandas `>10` / `3–10` / `1–3` en unidades de `SD`, con cuotas fijas |
| R3 | «los defaults los puedes volver al estado del plan original, solo se cambiaron para observar resultados» | Restaurar `aMin = 1e-3` (3 décadas) y `hetero.ratioA = 1.5` |
| R4 | «cuando hay un solapamiento … tiene sentido siempre y cuando el ratio de intensidad sea relativamente superior a 0.2» | Invariante de visibilidad: picos solapados con `ratioA ≤ 5` (el débil ≥ 20 % del fuerte) |

## 2. Diagnóstico: por qué v2 no se cumple hoy

Evidencia: `node scripts/generate2DDataset.mjs --n 3 --out /tmp/jres-smoke-1`
(768 picos, `✔ all checks passed`) + análisis numérico del `manifest.jsonl`.

### H1 — `aMin = 1e-2` deja 2 décadas, no 3

`CONFIG.aMin` (línea 43) vale `1e-2` con el comentario *«⇒ 3 orders of dynamic range»*, mientras
que el propio `usage()` (línea 89) y v2 §7.1/§11 dicen `1e-3`. Medido: `decades = 2.000`, todas las
`A` repartidas entre `10⁻¹` (332) y `10⁻²` (436).

La tabla de v2 §7.1 es **exactamente** la de una log-U de 3 décadas con `SD = A_min`:

```
p₁ = P(SNR>10)   = 1 − log₁₀(10)/log₁₀(R) = 66.7 %   (v2 dice 67)
p₂ = P(3<SNR<10) = log₁₀(10/3)/log₁₀(R)   = 17.4 %   (v2 dice 17)
p₃ = P(1<SNR<3)  = log₁₀(3)/log₁₀(R)      = 15.9 %   (v2 dice 16)      con R = 10³
```

Con 2 décadas la propia ley daría 50/26/24 y, con el acoplamiento de pares (§6), se mide:

| Banda `A/SD` | v2 §7.1 | **Medido hoy** |
|---|---|---|
| `> 10` | ~67 % | **43.1 %** |
| `3–10` | ~17 % | 25.1 % |
| `1–3` | ~16 % | **31.8 %** |

### H2 — `hetero.ratioA = 1.2` contradice el comentario y el plan

Línea 61: `ratioA: 1.2, // guaranteed pair: A_max/A_min ≥ 1.5`. El suelo real lo impone
`ratio = logUniform(ratioFull[0], 1/H.ratioA)` (línea 309) ⇒ `ratioA ≥ 1.2`, y `base.A ≥ 1.2·aMin`
(línea 269) frente al `≥ 1.5·aMin` de v2 §6. Como `--check` (línea 811) compara contra el valor
**registrado** en `dataset.json`, la violación de v2 §1.1 pasa en silencio en ≈ **7.9 %** de los
espectros (P(ratio ∈ (2/3, 5/6]) para `ratio ~ log-U[0.05, 0.8333]`).

### H3 — La tabla de v2 §7.1 es **inalcanzable** con una ley log-uniforme

Con `A ~ log-U[aMin,aMax]` y `SD = A_min` existe un invariante que ningún `aMin`, `aMax` ni `SD`
puede romper:

```
p₂ / p₃ = log₁₀(10/3) / log₁₀(3) = 1.096     (fijo)
```

El objetivo 25/5 exige `p₂/p₃ = 5` (y 25/15 exigiría 1.667). Además `p₁ = 70 %` pediría
`log₁₀(R) = log₁₀(10)/0.30 = 3.33` décadas (R ≈ 2154). **Conclusión: la distribución hay que
imponerla por cuotas, no esperarla del muestreo.**

Agravante medido: el acoplamiento de §6 (`partner.A = base.A · ratio`, `ratio ∈ [0.05,1]`,
50 % en `[0.05,0.3]`) es producto de dos log-uniformes y apila masa en el extremo bajo.
Por grupo (década `10⁻²` vs `10⁻¹`):

| Grupo | `A < 4.4·SD` | Reparto por décadas |
|---|---|---|
| `isolated` (log-U pura) | 30.0 % | 47 % / 53 % ✔ esperado |
| `base/other` (log-U pura) | 36.5 % | 49 % / 51 % ✔ esperado |
| **`weak-partner`** (`base × ratio`) | **63.8 %** | **76 % / 24 %** ✘ sesgado |

### H4 — El ruido es gaussiano **no acotado**

`createRandomArray` ignora `range` para `distribution: 'normal'` (verificado en
`ml-spectra-processing/lib/utils/createRandomArray.js`): el ruido es `N(0, SD)` puro. Sobre
2048×256 = 524 288 píxeles el máximo esperado es ≈ **4.4·SD**, y se mide que **42.7 %** de los
picos tienen `A < 4.4·SD`, es decir por debajo de la excursión máxima del ruido. Esto explica la
percepción de «muchos picos en el ruido» y refuerza R1/R2.

## 3. Decisiones cerradas

| # | Decisión | Valor |
|---|---|---|
| D1 | Defaults restaurados al plan v2 | `aMin = 1e-3`, `aMax = 1`, `hetero.ratioA = 1.5` |
| D2 | Distribución SNR objetivo (por espectro) | `>10 → 70 %` · `3–10 → 25 %` · `1–3 → 5 %` |
| D3 | Modo de imposición | `exact` (cuotas fijas por espectro, sin deriva estadística) |
| D4 | `SD` | `SD = min(A) = aMin` **exacto** (pico centinela) ⇒ bandas exactas y v2 §1.5/§7.2 literal |
| D5 | Visibilidad de solapamientos | `dFwhm < dVisible (2 FWHM) ⇒ ratioA ≤ 1/ratioFloor = 5` |

**Cuotas resultantes** (resto mayor sobre el nº real de picos):

| Espectro | `>10` | `3–10` | `1–3` | Σ |
|---|---|---|---|---|
| 256 picos | **179** | **64** | **13** | 256 |
| 257 picos (con multiplete J) | **180** | **64** | **13** | 257 |

Factibilidad (necesaria): `Σ_{k≥2} n_k = 77 ≥ 64` = nº de miembros débiles (51 pares + 13 hombros) ✔

## 4. Diseño — los 7 pasos

### Paso 0 — Defaults al estado de v2

| Ubicación (líneas actuales) | Ahora | Después |
|---|---|---|
| `CONFIG.aMin` (43) | `1e-2` | **`1e-3`** |
| `CONFIG.overlap.hetero.ratioA` (61) | `1.2` | **`1.5`** |
| comentario línea 43 / 19 | «3 orders» | coherente tras el cambio |
| `usage()` (89) | ya dice `1e-3` | sin cambio |

### Paso 1 — Nuevo bloque `CONFIG.snr`

```js
snr: {
  bands: [                                            // unidades de SD (A/SD); Σp = 1 obligatorio
    { name: 'solid',  lo: 10, hi: Infinity, p: 0.70 },
    { name: 'gray',   lo: 3,  hi: 10,       p: 0.25 },
    { name: 'detect', lo: 1,  hi: 3,        p: 0.05 },
  ],
  mode: 'exact',      // 'exact' = cuotas fijas/espectro | 'statistical' = multinomial
  pinSd: true,        // pico centinela ⇒ min(A) === aMin
  tol: 0.005,         // tolerancia de --check en modo 'statistical'
},
```

CLI nuevo: `--snr 70/25/5`, `--snr-mode exact|statistical`, `--snr-tol <f>`.
`buildConfig` valida `Σp = 1` (error explícito), bandas contiguas y cobertura de `[1, aMax/aMin]`.

### Paso 2 — Cuotas exactas por espectro

Redondeo por resto mayor sobre `peaks.length` (no sobre `peaksTarget`, porque el multiplete
desplaza ±1). Ventaja: el agregado es exacto **por construcción**, no «en promedio» — mismo
espíritu que los conteos fijos de clase de v2 §4.

### Paso 3 — Asignación *unit-aware*

El obstáculo: los miembros de una unidad están correlacionados (`débil ≤ fuerte`) y el par
garantizado necesita `ratioA ≥ 1.5`. Orden de asignación:

1. **Par garantizado** (1/espectro): fuerte ∈ banda 1; débil ∈ banda ≥ 2 con `ratioA ≥ 1.5`
   (distancia de banda ≥ 1 ⇒ `ratioA ≥ 10/3` ✔). Descuenta 1 de `n₁` y 1 de la banda del débil.
2. **Multiplete J** (~30 % MIX): unidad atómica. Se elige la banda del prototipo y se derivan las
   bandas de sus 2–4 líneas desde los pesos `1:2:1` / `1:3:3:1`; se descuentan del cupo. Si no cabe
   en ninguna banda, fallback a la banda menos cargada.
3. **Unidades ratio-tied** (pares, hombros y — nuevo — triples): cada miembro consume una pareja de
   bandas con `índice(débil) ≥ índice(fuerte)`. Relleno voraz empezando por las bandas débiles.
4. **Libres** (aislados): absorben el multiconjunto residual.
5. **Comprobación de factibilidad** antes de generar; error claro si la combinación pedida no cabe.

### Paso 3b — Rechazo de «fantasmas» entre unidades (garantía global)

Nuevo predicado `ghostCount(candidato, peaks, hash)` reutilizando el `SpatialHash` existente
(CELL_X/CELL_Y, ya usado por `violationCount`): cuenta picos ya colocados a `dFwhmStrong < dVisible`
cuyo `ratioA > 1/ratioFloor`. Se integra en las colocaciones de pares/hombros/triples con el patrón
ya existente (400 intentos → mejor esfuerzo + `demoted`, reportado y verificado).

### Paso 4 — Muestreo de `A` dentro de la banda + centinela

- `A = aMin · log-U(lo_k, hi_k)` (banda superior: `aMax`).
- **Pares/hombros/triples**: se muestrea el fuerte en su banda y el `ratio` en la intersección de la
  ley de §6 con el intervalo factible `[lo_débil·aMin/A_fuerte, hi_débil·aMin/A_fuerte]`;
  `A_débil = A_fuerte · ratio` cae en su banda **por construcción** y conserva la ley de `ratio`.
- **Centinela**: el pico de banda `detect` con menor `A` se fija a `A := aMin` ⇒ `min(A) = aMin`
  exacto ⇒ `SD = A_min del espectro` (v2 §1.5/§7.2) se cumple **literalmente**.
- `factor` (§7.3), `aMinSpec` y `overlaps` ya se calculan **después** (líneas 482–508), así que la
  pasada se inserta justo antes de la línea 482: geometría, `Γ`, `η` y labels **no se tocan**.

### Paso 5 — Validación y reporte

`--check` (los 9 ítems de v2 §10 se mantienen) añade:

| # | Comprobación |
|---|---|
| §10.10 | Conteo por banda **por espectro** == cuota (modo `exact`) o `|frac_k − p_k| ≤ tol` (`statistical`) |
| §10.10b | `pinSd` ⇒ `|sd − aMin| ≤ 1e-12` |
| §10.11 | Para todo par con `dFwhmStrong < dVisible`: `ratioA ≤ 1/ratioFloor + 1e-6` (0 violaciones) |
| §10.11b | `ratioA` del par garantizado ∈ `[1.5, 5]` |

`printSummary` añade la tabla realizada vs objetivo por banda y el contador de reparaciones
(debe ser 0 en modo `exact`).

### Paso 6 — Documentación

Fusionar en `docs/jres-dataset-plan.md`: §1.1 (`ratioA ∈ [1.5,5]`), §1.4 (3 décadas + distribución
objetivo), §5 (triples atados al base), §6 (ley de `ratio` y invariante de visibilidad), §7.1
(tabla 70/25/5 + nota «la ley de `A` pasa a ser log-U **por tramos**»), §7.2 (`SD = min(A) = aMin`),
§10 (ítems nuevos), §11 (flags nuevos).


## 5. Por qué `ratio ≥ 0.2` (justificación del umbral de D5)

Dos gaussianas de igual ancho, fuerte `A = 1`, débil `r` a distancia `d` (en FWHM del fuerte).
Altura de la suma en el ápice del fuerte y en el centro del débil:

| `d` (FWHM) | `r = 0.05` (estado actual) | `r = 0.2` (D5) |
|---|---|---|
| 0.5 | ápice **+2.5 %** · centro débil 0.55 (sin máximo) → **fantasma** | ápice **+10 %** · centro débil 0.70 → hombro claro |
| 1.0 | ápice **+0.3 %** · centro débil 0.11 → **fantasma** | ápice +1.25 % · centro débil 0.26 → hombro |
| 2.0 | pico propio al 5 % → invisible | pico propio al **20 %** → visible |

Con `r ≥ 0.2` la deformación es **siempre** visible (el fuerte se deforma o el débil es un pico
propio). Con `r ≤ 0.05` desaparece para `d ≲ 1.5`: el label cae en un punto sin característica local
— exactamente el «label fantasma» descrito en R4.

**Qué cubre el invariante** (un solo criterio, todas las familias):

| Caso | Cómo queda |
|---|---|
| Pares y hombros | `ratio = log-U[0.2, 1]`, 50 % en `[0.2, 0.5]` |
| Par garantizado | `ratioA ∈ [1.5, 5]` (sigue cumpliendo `≥ 1.5`) |
| Triples/clusters | hoy `A` independiente (ratios hasta 1000:1) → se atan al base con `ratio ∈ [0.2,1]` |
| **Multipletes** | ya cumplen por construcción: patrones `1:1` / `1:2:1` / `1:3:3:1` ⇒ `ratio ≥ 0.33`, y `dFwhm = J/Γ_F1 ∈ [0.07, 1.67] < 2` |
| Proximidad accidental entre unidades | predicado `ghostCount` (Paso 3b) |

**Lo que NO se cambia a propósito**: `d < 1` FWHM (máximos fusionados) se mantiene porque v2 §5
(«hombros extremos») y §8 («el label va al centro verdadero, el modelo debe aprender a separar
máximos fusionados») lo piden explícitamente. Con `ratio ≥ 0.2` esos hombros **sí** son visibles,
así que no son fantasmas.

## 6. Decisiones abiertas (a confirmar antes de codificar)

### OA1 — Alcance del umbral `ratioFloor`

| Opción | Efecto | Comentario |
|---|---|---|
| **`overlapping`** (recomendada) | El suelo aplica solo si `d < dVisible`; pares resueltos conservan `ratio ∈ [0.05,1]` (satélites débiles realistas, v2 §6) | Fiel al enunciado («cuando hay un solapamiento…») |
| `always` | `ratio ∈ [0.2,1]` en todas las unidades | Más simple y reduce aún más la masa de baja SNR que el mecanismo de cuotas debe recompensar |

Config: `overlap.ratioFloorScope`, CLI `--ratio-scope`.

### OA2 — Banda `detect` (`1–3`, 13 picos) y «fantasmas» en sentido absoluto

Por definición los picos de esta banda **no** son visibles en el ruido (SNR 1–3), así que en sentido
estricto también son labels «fantasma», pero son **intencionales** (v2 §7.1, banda de límite de
detección) y R2 los fija en 5 %.

| Opción | Efecto |
|---|---|
| **Mantener 5 % y asignar `detect` preferentemente a aislados** (recomendada) | Los aislados están a `> 4·FWHM` de todo (v2 §5), así que el invariante de solapamiento no aplica y los dos efectos (débil-en-ruido y solapamiento-no-visible) **no se suman**. También encaja con la aritmética de cuotas (los 13 cupos los absorben los 128 picos libres) |
| Añadir «ningún miembro solapado por debajo de `3·SD`» | Regla extra: `lo = max(ratioFloor, 3·aMin/base.A)` para miembros solapados ⇒ `detect` pasa a ser exclusivamente aislados |
| **Cero fantasmas absolutos** ⇒ `75/25/0` | Cuotas 192/64/0: se elimina la banda de detección (contradice v2 §7.1) |


## 7. Verificación (criterios de aceptación)

```bash
node scripts/generate2DDataset.mjs --n 5  --out /tmp/jres-smoke2     # genera + auto-check
node scripts/generate2DDataset.mjs --n 50 --out /tmp/jres-val        # agregado estable
node scripts/generate2DDataset.mjs --check --out /tmp/jres-val
node scripts/generate2DDataset.mjs --snr 70/25/5 --n 5 --out /tmp/jres-alt   # override CLI
```

Debe cumplirse **todo a la vez**:

1. Cuotas SNR exactas por espectro (`179/64/13`; `180/64/13` con multiplete).
2. `sd == aMin` (modo `pinSd`).
3. **0 violaciones** del invariante de visibilidad (§10.11).
4. `ratioA` del par garantizado ∈ `[1.5, 5]` y `ratioW ≥ 1.5`, `|Δη| ≥ 0.3` en MIX.
5. Los 9 ítems de validación de v2 §10 (labels byte a byte, píxel primario único, clases,
   aislamiento, rangos, regeneración profunda, FWHM/`max(z)`, composición 40/40/10/10 ±5 %,
   degradados < 8 %, split sin solaparse).

## 8. Trazabilidad (líneas actuales de `scripts/generate2DDataset.mjs`)

| Zona | Líneas | Cambio |
|---|---|---|
| `CONFIG` | 39–78 | `aMin`, `hetero.ratioA`, `ratioWeak`/`ratioFull`, `ratioFloor`/`dVisible`, bloque `snr` |
| `usage()` / `parseCLI` / `buildConfig` | 81–152 | flags `--snr`, `--snr-mode`, `--snr-tol`, `--ratio-floor`, `--d-visible`, `--ratio-scope`; validaciones |
| `samplePeakParams` | 253–260 | `A` pasa a muestrearse por banda |
| `buildPairGroup` | 264–341 | reordenar (d y orientación antes de `ratio`), suelo de ratio, `ghostCount` |
| `buildTripleGroup` | 344–360 | miembros atados al base (ratio-tied) |
| `buildMultiplet` | 362–380 | sin cambio de geometría; se integra como unidad en las cuotas |
| `buildIsolated` | 382–393 | absorbe el residual de cupos |
| `buildSpectrumMeta` | 396–510 | nueva pasada `applySnrQuotas` antes de la línea 482; centinela; `dFwhmStrong` en `overlaps` |
| `generateSpectrum` | 547–589 | `sd = meta.aMinSpec` (ahora exactamente `aMin`); sin más cambios |
| `accumulate` / `printSummary` | 621–667 | contadores y tabla de bandas SNR |
| `checkDataset` | 752–904 | ítems §10.10, §10.10b, §10.11, §10.11b |

Sin cambios de esquema en `dataset.json`/`manifest.jsonl`: la banda se **re-deriva** en `--check`
desde `p.A` y `sd` (`sd = e.noise ? e.noise.sd : C.aMin`). Se añade solo `overlaps.dFwhmStrong`.

## 9. Trade-offs asumidos

| Tema | Efecto |
|---|---|
| Ley de `A` | deja de ser una log-U única → densidad escalonada por banda (la banda gris queda más densa que la log-U natural). Lo que se controla es el **SNR**, que es la magnitud relevante para peak-picking |
| Banda `detect` | ~13 picos/espectro realmente enterrados; con la recomendación OA2 serán aislados, no solapados |
| `ratioA ∈ [1.5, 5]` | se pierden diferencias de intensidad extremas dentro de un par; se gana visibilidad y se elimina la masa que rompía §7.1 |
| Runtime | `aMin = 1e-3` agranda la ventana de pintado (§7.3) ~10 % en picos fuertes; impacto menor en tiempo y disco |
| v2 §10.8 (`max(z) ≈ A`) | mejora: la contaminación por colas lejanas es 10× menor en absoluto que con `aMin = 1e-2` |

## 10. Lo que NO cambia (invariantes preservados)

Geometría (`x`, `y`, `Γ`, `η`) · regla sub-píxel de labels (0.25/0.75, producto cruzado) ·
ventana de colas §7.3 · composición 40/40/10/10 · clases 15/15/70 y mixtura de `η` ·
salida (`dataset.json`, `manifest.jsonl`, `spectra/*.bin`, `labels/*.bin`) · visor web §14 ·
**cero cambios en `src/`**.

## 11. Reproducibilidad de las mediciones de §2

```bash
node scripts/generate2DDataset.mjs --n 3 --out /tmp/jres-smoke-1
node scripts/generate2DDataset.mjs --check --out /tmp/jres-smoke-1
# sobre /tmp/jres-smoke-1/manifest.jsonl:
#   decades = log10(aMax/aMin)              -> 2.000   (H1)
#   bandas A/SD por pico                    -> 43.1 / 25.1 / 31.8 %   (H1)
#   ratioA del par garantizado              -> 5.32 / 14.98 / 13.05  (H2)
#   ratioA < 1.5 en pares                   -> 36 / 153              (H2)
#   débiles por década (10^-2 vs 10^-1)     -> 76 % / 24 %            (H3)
#   picos con A < 4.4·SD                    -> 42.7 %                 (H4)
```

> Nota: `scripts/` y `docs/` están **untracked** en git (`?? scripts/`, `?? docs/`), por lo que no
> hay historial que date el cambio de `aMin`; `scripts/generate2DDataset copy.mjs` es
> **byte-idéntico** (mismo mtime) y no conserva una revisión anterior.


## 12. Estado de implementación (2026-10-14)

**Implementado** en `scripts/generate2DDataset.mjs` (cero cambios en `src/`). Decisiones finales
y desviaciones respecto al borrador de este documento:

| Punto | Decisión final | Motivo |
|---|---|---|
| OA1 alcance del `ratioFloor` | **`overlapping`** (default) | fiel a R4; `--snr-scope always` disponible |
| OA2 banda `detect` | **5 % absorbida por picos aislados** | los aislados están a `> 4·FWHM` ⇒ nunca solapan |
| Métrica de solape | **`dVis` = `hypot(dx/max(Γx), dy/max(Γy))`** (Γ **mayor** por eje) | simétrica, independiente de `A` y conservadora; en el borrador se llamó `dFwhmStrong` |
| Reparación de fantasmas | 1) mover solo picos **libres** (amplitud) · 2) **traslación rígida** de la unidad | la 1ª iteración del diseño rompía las leyes internas de las unidades (2 fallos medidos: `ratioA` del par garantizado fuera de `[1.5,5]`); con esta estrategia no puede ocurrir |
| `pinSd` | **siempre `true`** (validado al arrancar) | garantiza `min(A) = aMin` exacto ⇒ bandas exactas y SD literal |
| Garantía | intra-unidad: **dura** (`err`) · accidentales: reparadas, y si quedaran → `WARN` agregado | medido: **0** en 200 espectros |
| `--snr` inválido | error explícito si `Σ ≠ 100` | p.ej. `70/25/15` → `Error: --snr percentages must sum to 100 (got 110)` |

### Resultados medidos (`--n 200`, seed 42)

```text
SNR bands (peak A/SD) realised/target: solid 69.9%/70% · gray 25.0%/25% · detect 5.1%/5%
band quotas exact: 200/200 spectra (max deviation 0)
ghost overlaps: intra-unit 0 (must be 0) · accidental 0
✔ all checks passed                     (0.49 GiB · 11 s)
```

Verificación **independiente** (script externo, sin reutilizar funciones del generador):

| Comprobación | Resultado |
|---|---|
| `min(A) === aMin` | 200/200 |
| cuotas de banda exactas (`179/64/13`, `180/64/13` con multiplete) | 200/200 |
| par garantizado `ratioA ≥ 1.5` y `ratioW ≥ 1.5` | 200/200 |
| violaciones de visibilidad (intra y accidentales) | **0** |
| `A` fuera de `[aMin, aMax]` | 0 |

Distribución por décadas (consecuencia asumida del mecanismo de cuotas, §9):
`10⁻¹` 28.5 % · `10⁻²` 41.4 % · `10⁻³` 30.1 %.

Composición y labels: `isolated 39.4 % · pair 39.8 % · shoulder 10.2 % · triple 10.3 % · multiplet 0.3 % · demoted 0 %`
y `1px 25 % · 2px 50 % · 4px 25 %` — igual que antes de v3 (geometría y regla sub-píxel intactas).

### Cambios de esquema

- `manifest.jsonl`: nuevos `overlaps[].dVis` y `ghostAccidental` (por espectro); la banda se
  **re-deriva** en `--check` desde `p.A` y `sd`, sin nuevos campos por pico.
- `dataset.json`: nuevo `config.snr` (+ `ratioFloor`, `dVisible`, `ratioFloorScope`).
- CLI: `--snr a/b/c`, `--snr-scope overlapping|always`, `--ratio-floor <f>`, `--d-visible <f>`.


---

## 13. Calibración contra datos experimentales reales (2026-11)

Esta sección **supera** los valores numéricos de §3, §4 y §7.1. Los mecanismos de
v2/v3 (cuotas exactas de SNR, invariante de visibilidad, centinela de SD) siguen
vigentes; lo que cambia son las rejillas, los rangos y las **leyes de muestreo**.

### 13.1 Evidencia

300 espectros J-resolved del cohorte `intersaltJRES`
(`jres_quantification/data/intersaltJRES`), **300/300 con rejilla nativa
(256, 16384)** y el mismo protocolo de proceso (F2: SI 16384, 0.612 Hz/pt;
F1: SI 256, 0.305 Hz/pt). Medidos todos con el mismo estimador: máximos locales
en ventana 5×5 con umbral 8σ, después FWHM contiguo en cada eje, borde 2% y
exclusión de la ventana de agua (4.6–5.0 ppm, que en las 300 está presaturada:
mediana 1.9% del máximo).

Dos escalas de variación, y son muy distintas:

| | p5 | p25 | **p50** | p75 | p95 | desv. rel. |
|---|---|---|---|---|---|---|
| FWHM F1 por espectro (px) | 7.556 | 7.676 | **7.753** | 7.812 | 7.915 | **1.6%** |
| FWHM F2 por espectro (px) | 6.543 | 6.635 | **6.697** | 6.755 | 6.837 | **1.5%** |
| r = F1/F2 por espectro | 1.138 | 1.161 | **1.174** | 1.187 | 1.206 | **1.9%** |
| densidad (picos/10⁴ px) | 3.05 | 3.90 | 4.57 | 5.38 | 6.35 | |
| agua / máximo | 0.007 | 0.012 | 0.019 | 0.032 | 0.093 | |

**Entre muestras** la geometría es prácticamente una constante (1.5–1.9% de
desvío). **Dentro de un espectro**, en cambio (574 000 picos agrupados):

| | p5 | p25 | **p50** | p75 | p95 |
|---|---|---|---|---|---|
| FWHM F1 (px) | 3.694 | 5.991 | **7.753** | 9.799 | 23.884 |
| FWHM F2 (px) | 3.210 | 5.443 | **6.697** | 9.256 | 36.638 |
| r = F1/F2 | 0.182 | 0.741 | **1.174** | 1.522 | 3.750 |
| amplitud / máximo | 0.0004 | 0.00055 | **0.00091** | 0.00216 | 0.00959 |

Conclusiones que dirigen el diseño:

1. **intra ≫ inter.** El ancho es propiedad del *tipo de pico* (componente de
   multiplete vs cúmulo solapado), no de la muestra. No hace falta condicionar
   nada por muestra ni añadir variabilidad entre espectros.
2. **r < 1 es real.** El 25% de los picos está por debajo de r = 0.74, o sea son
   más anchos en F2 que en F1. El supuesto «F1 siempre es el eje alargado»
   (`r-min >= 1`) no vale sobre datos reales.
3. **La densidad real es ~1915 picos sobre 8σ por espectro**, no 256.
4. **Las leyes son asimétricas**: masa en lo angosto y cola larga hacia lo ancho.

### 13.2 Consecuencias sobre la configuración

| parámetro | v2/v3 | ahora | motivo |
|---|---|---|---|
| `nbPoints` | 2048×256 | **16384×256** | rejilla nativa de las 300; sin remuestreo en inferencia |
| `gammaXRange` | [3, 5] | **[4, 11]** | cubre el IQR real de Γ_F2 |
| `rRange` | [1, 3] | **[0.6, 2.0]** | r < 1 es real (§13.1-2) |
| `peaksTarget` | 256 | **2700** | 1915 detectables / eficiencia ~0.71 |
| `aMin` | 1e-2 | **1e-4** | 4 décadas de rango dinámico |
| `snr.bands` | 70/25/5 | **84/15/1** | la banda 1–3σ era 0.6% detectable |
| `r` | por espectro | **por pico** | ver §13.3 |
| etiquetas | todas | **solo con máximo propio** | ver §13.3 |
| borde | 1 px / 2% | **1.5·Γ por pico** | Γ_F1 llega a 22 px: 5 filas no alcanzan |

### 13.3 Tres correcciones que no eran de parámetros

**r por pico.** Sortear `r` una vez por espectro produce una delta (medido:
p25 1.389 / p50 1.432 / p75 1.445) y deja Γ_F1 27.6% por encima del dato real.
Como r varía 0.68–1.61 *dentro* de un espectro y sólo 1.9% entre espectros, se
sortea por pico. El manifest reporta la mediana del espectro y `--check` valida
la razón de cada pico contra `rRange`.

**Margen de borde proporcional a Γ.** Un pico a 5 filas del borde con Γ_F1 = 22 px
sale partido. Se coloca con `placeAxis` en `[1.5·Γ, n−1−1.5·Γ]`, se acota con
`clampCoordMargin` (antes `clampCoord` los aparcaba en `[1, n−2]`, que era la
fuente real de los picos pegados) y `translateUnitAway` rechaza traslaciones que
salgan del margen. Medido: **0 de 7800 picos truncados**.

**Auditoría de etiquetas.** Un pico fusionado con un vecino no se puede localizar,
así que etiquetarlo garantiza un falso negativo. `auditLabels` aplica el mismo
estimador que sobre datos reales (8σ, ventana 5×5) y descarta la etiqueta de todo
pico sin máximo propio; el pico **sigue renderizado**, porque su masa es la que
deforma al pico visible. Medido sobre 1900 picos: de 1369 sobre 8σ sólo 1171
tenían máximo propio — 99.5% en `isolated` contra 76.0% en `pair` y 58.3% en
`shoulder`. `labelled` se exporta por pico y el chequeo byte a byte lo respeta.

### 13.4 Leyes de muestreo elegidas

Log-normal truncada, con `gammaXRange`/`rRange` como cotas de truncamiento:

| cantidad | ley | parámetros | real p25/p50/p75 |
|---|---|---|---|
| Γ_F2 | log-normal truncada a [4, 11] | μ = ln 6.70, σ = 0.394 | 5.44 / 6.70 / 9.26 px |
| r | log-normal truncada a [0.6, 2.0] | μ = ln 1.174, σ = 0.533 | 0.74 / 1.17 / 1.52 |
| amplitud | log-normal dentro de la banda SNR | μ = ln 1e-3, σ = 1.741 | mediana 0.1% del máx; 0.4% sobre 10% |

**Los parámetros nominales no son los percentiles medidos.** El estimador es
*compresivo*: la cuantización en píxeles ensancha los picos angostos y el
solapamiento con vecinos trunca los anchos, así que Γ nominal ≠ Γ medido. Copiar
los percentiles como parámetros nominales da una tabla peor que la calibrada.

### 13.5 Resultado medido

3 espectros, 2700 picos, mismo estimador que las 300 reales:

| | antes (uniforme) | después (log-normal) |
|---|---|---|
| F1 p25 | +0.3% | −6.4% |
| F1 p50 | +7.0% | **−2.1%** |
| F1 p75 | +21.0% | **+7.5%** |
| F2 p25 | +2.7% | +8.0% |
| F2 p50 | +6.7% | +6.9% |
| F2 p75 | +0.3% | −4.5% |
| r p25 | +15.5% | **+8.3%** |
| r p50 | +0.3% | −10.4% |
| r p75 | +3.0% | −7.8% |
| amplitud p50 | 1.67% del máx | 0.43% (real 0.10%) |
| amplitud >10% del máx | 26.2% | **1.4%** (real 0.4%) |

Todos los `--check` del generador pasan.

### 13.6 Lo que sigue fallando, y por qué

- **r p50 −10.4%.** El truncamiento en `rRange [0.6, 2.0]` recorta ~16% de la
  cola alta de la log-normal y arrastra la mediana efectiva hacia abajo. El p95
  real de r es 3.75, así que la cota de 2.0 no es inocua.
- **Amplitud 4.3× alta en la mediana.** La distribución global es una mezcla de
  log-normales truncadas por las cuotas de banda; la mediana de la mezcla no es μ.
- **F2 p50 +6.9% con p75 −4.5%.** El estimador comprime; falta una segunda pasada
  de ajuste.

Y una advertencia metodológica: **con 3 espectros cada percentil tiene 2–3% de
ruido de muestreo**, del mismo orden que el error que se intenta corregir. Un
ajuste fino sobre n=3 es sobreajuste a la muestra.

**Procedimiento para recalibrar** (no ejecutado):

1. Generar 30 espectros con `--n 30 --out dataset-cal`.
2. Medir con `measure_synth_dataset.py` (misma ventana, mismo umbral).
3. Ajustar **un parámetro por vez** — μ de cada ley — por la razón en escala log
   entre medido y objetivo; no tocar σ ni las cotas en la misma pasada, porque
   `rRange` acopla en Γ_F1 p75 vía `r·Γ_F2` y el ajuste deja de ser separable.
   (Una segunda iteración que cambió σ y `rRange` a la vez empeoró la tabla:
   F1 p75 +39.9%, mediana de amplitud 0.0115.)
4. Repetir hasta que el error residual quede por debajo del ruido de n=30.

### 13.7 Medición sobre la cohorte completa de 500 y ruido de muestreo

Cohorte generada con `scripts/generateJresCohort.sh`: 10 tandas de 50, seeds
42–51 (los ids vuelven a 0 en cada corrida y `streamSeed(seed, id)` es
determinista, así que con el mismo seed las tandas serían idénticas). 10 GB en
disco, `--check` en verde en las 10 tandas.

Medición con `measure_cohort.py` (mrai_p3): mismo estimador para ambos lados
(máximos 8σ ventana 5×5, FWHM contiguo, borde 2%, agua 4.6–5.0 ppm sólo en los
reales). **1 004 651 picos sintéticos contra 585 332 reales.**

El ruido se cuantifica por **bootstrap agrupado por espectro** (300 remuestreos
de los 500 espectros con reemplazo), no por pico: la unidad independiente es el
espectro, y remuestrear picos trataría un millón de observaciones como
independientes cuando vienen de 500 realizaciones.

| celda | sintético (n=500) | SE | real (n=300) | SE | desvío | z |
|---|---|---|---|---|---|---|
| F1 p25 | 5.6639 | 0.0033 | 5.9907 | 0.0104 | −5.5% | −29.8 |
| F1 p50 | 7.5930 | 0.0043 | 7.7453 | 0.0071 | −2.0% | −18.4 |
| F1 p75 | 10.4796 | 0.0076 | 9.7992 | 0.0196 | +6.9% | +32.4 |
| F2 p25 | 5.8361 | 0.0023 | 5.4429 | 0.0096 | +7.2% | +39.9 |
| F2 p50 | 7.1156 | 0.0027 | 6.6962 | 0.0056 | +6.3% | +67.3 |
| F2 p75 | 8.8841 | 0.0039 | 9.2556 | 0.0354 | −4.0% | −10.4 |
| r p25 | 0.8060 | 0.0004 | 0.7406 | 0.0024 | +8.8% | +26.5 |
| r p50 | 1.0541 | 0.0006 | 1.1732 | 0.0013 | −10.2% | −85.1 |
| r p75 | 1.3986 | 0.0008 | 1.5216 | 0.0029 | −8.1% | −41.0 |
| amplitud p50 | 0.0066 | 0.0001 | 0.0007 | 0.0000 | +819% | +48.9 |
| amplitud >10% | 0.0280 | 0.0008 | 0.0040 | 0.0001 | +601% | +31.0 |

`z = (sint − real)/SE combinado`; |z| > 2 = fuera del ruido.

**Lectura:** el SE del percentil agrupado es de **0.05% relativo**. Todas las
celdas quedan fuera del ruido, con |z| entre 10 y 85. No hay ningún desvío que
pueda atribuirse a muestreo: **el generador está sistemáticamente corrido, no
submuestreado.**

Cuidado con la interpretación: 0.05% es la precisión con la que se estima el
percentil *poblacional* con 500 espectros. La dispersión **entre** espectros es
otra cosa y vale ~1.5–2% (§13.1). O sea: un espectro suelto puede estar 1.5%
corrido, pero el agregado de 500 está medido a 0.05%. Por eso «criterio de
parada en el nivel de ruido» tal como está escrito es inalcanzable — el criterio
práctico razonable es quedar por debajo de la dispersión entre espectros (~2%).

Además, medir la amplitud sobre las 300 reales con el mismo código refinó el
valor de referencia: la mediana es **0.07%** del máximo (no 0.1%, que venía de
una estimación más gruesa) y la fracción sobre 10% del máximo es **0.40%**,
lo que confirma el 0.4% que antes provenía de un único espectro.

### 13.8 Pasadas de recalibración intentadas, y por qué no convergen a mano

**Por qué `r` no se corrige con μ.** El error de r no es de posición sino de
forma:

| | p25 | p50 | p75 | σ efectiva |
|---|---|---|---|---|
| real | 0.7406 | 1.1732 | 1.5216 | **0.533** |
| sintético | 0.8060 | 1.0541 | 1.3986 | **0.409** |

La σ sintética es 1.30× más chica. Subir μ para llevar el p50 a 1.173 también
sube el p25, que ya está +8.8% alto: empeora. Hay que subir σ, y ahí el tope
muerde: con σ ≈ 0.68 y `rRange` en [0.6, 2.0] se trunca el **38%** de las
extracciones (16% debajo de 0.6, 22% encima de 2.0), lo que vuelve a comprimir
la distribución. El p95 real de r es 3.75, así que la cota de 2.0 no es inocua:
**σ y cota no son separables.**

**Γ_F2 tiene el mismo defecto.** σ medida 0.312 contra 0.394 objetivo: 1.26×
comprimida. Que dos leyes independientes muestren casi el mismo factor de
compresión (1.26 y 1.30) indica que es una propiedad del **estimador**, no del
muestreo: la cuantización en píxeles ensancha los picos angostos y el
solapamiento trunca los anchos.

**La pasada de amplitud empeoró la tabla.** Se probó μ: ln 1e-3 → ln 3e-4
(50 espectros, seed 60). Resultado: mediana de amplitud 0.0066 → **0.0107**
(de 9.4× a 13.9× sobre lo real) y arrastró los anchos (F2 p50 +6.3% → +8.6%,
F1 p75 +6.9% → +9.3%). Dos causas:

1. Bajar μ con un piso de truncamiento en `aMin` **sube** la mediana
   condicional: la masa que cae debajo del piso se rechaza y la distribución
   aceptada se renormaliza hacia arriba.
2. La amplitud **no es separable**: decide qué picos superan 8σ y por lo tanto
   qué picos entran en la medición de anchos.

Queda revertida; el generador está en el estado que produjo la cohorte de 500.

**Conclusión:** son 5 parámetros acoplados (`mu` y `sigma` de Γ_F2 y de r, más
la cota de `rRange`) y `Γ_F1 = r·Γ_F2` los mezcla. El procedimiento de §13.6
—un parámetro por pasada— **no converge** en este sistema; ya había fallado una
vez por la misma razón. Lo que corresponde es un ajuste conjunto por
optimización (por ejemplo Nelder–Mead sobre la suma de desvíos logarítmicos
cuadrados), evaluando con ~20 espectros por iteración para que quepa en el disco
disponible. Eso queda **pendiente y no ejecutado**.
