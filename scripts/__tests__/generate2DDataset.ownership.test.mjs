import { describe, expect, it } from 'vitest';
import { auditLabels } from '../generate2DDataset.mjs';

/**
 * Test: quien posee un maximo del render limpio.
 *
 * La auditoria decide que picos son objetivos de entrenamiento: un pico solo se
 * etiqueta si posee un maximo local >= sigma*SD en el render limpio. Ese maximo se
 * asignaba al CENTRO DE PICO MAS CERCANO dentro de 1.5 px, y solo desempataba por
 * amplitud si la distancia era exactamente igual. Eso le da la cumbre a un pico que
 * aporta una fraccion de la altura, y se la roba a otro que si domina — medido sobre
 * la cohorte real: 162 etiquetas falsas y 47 falsos negativos cada 27 000 picos.
 *
 * La regla correcta: el render es la suma de los perfiles propios de los picos, asi
 * que la cumbre pertenece a quien MAS CONTRIBUYE en ese pixel (la distancia solo
 * desempata).
 *
 * Las geometrias de abajo son las de dos casos REALES del lote b0 (espectros 4 y 18),
 * escaladas a una grilla de prueba. El primero es la etiqueta falsa; el segundo es el
 * falso positivo del proxy geometrico (dVis < 2 y ratio > 5) que el check rechazaba
 * aunque las dos etiquetas son legitimas.
 */
const SD = 1e-4;
const NX = 96;
const NY = 96;

function render(peaks) {
  const flat = new Float32Array(NX * NY);
  for (const p of peaks) {
    const rx = Math.ceil(3 * p.gx);
    const ry = Math.ceil(3 * p.gy);
    const x0 = Math.max(0, Math.floor(p.x - rx));
    const x1 = Math.min(NX - 1, Math.ceil(p.x + rx));
    const y0 = Math.max(0, Math.floor(p.y - ry));
    const y1 = Math.min(NY - 1, Math.ceil(p.y + ry));
    for (let i = y0; i <= y1; i++) {
      for (let j = x0; j <= x1; j++) {
        const dx = (p.x - j) / p.gx;
        const dy = (p.y - i) / p.gy;
        flat[i * NX + j] += p.A * Math.exp(-4 * Math.LN2 * (dx * dx + dy * dy));
      }
    }
  }
  return flat;
}

const visDistance = (a, b) =>
  Math.hypot(
    (a.x - b.x) / Math.max(a.gx, b.gx),
    (a.y - b.y) / Math.max(a.gy, b.gy),
  );

describe('posesion de un maximo del render limpio', () => {
  // caso real [4] pico 1285: el debil esta a 1.17 px del maximo y el fuerte a 1.92 px,
  // pero el fuerte aporta 11.6x mas intensidad ahi.
  const strong = { x: 46.77, y: 46.91, gx: 7.65, gy: 10.07, A: 9.772e-3 };
  const weak = { x: 47.9, y: 45.74, gx: 5.0, gy: 3.22, A: 9.613e-4 };

  it('no etiqueta un pico que aporta ~11x menos en la cumbre que le queda al lado', () => {
    const flat = render([strong, weak]);
    const labelled = auditLabels([strong, weak], flat, NX, NY, SD, 8);
    expect(labelled.has(strong)).toBe(true);
    expect(labelled.has(weak)).toBe(false);
  });

  it('si el pico domina su propia cumbre, se etiqueta aunque el par rompa el invariante de visibilidad', () => {
    // caso real [18] pico 1431: separados sobre todo en F1 (22.6 px), ratio 15.7x
    const weakWide = { x: 32.0, y: 32.0, gx: 8.12, gy: 13.55, A: 2.376e-3 };
    const strongNarrow = { x: 32.9, y: 54.6, gx: 5.08, gy: 3.21, A: 3.737e-2 };
    // el proxy geometrico del check los declara "ghost pair"...
    expect(visDistance(weakWide, strongNarrow)).toBeLessThan(2);
    expect(strongNarrow.A / weakWide.A).toBeGreaterThan(5);
    // ...pero los dos poseen su propio maximo, asi que las dos etiquetas son validas
    const flat = render([weakWide, strongNarrow]);
    const labelled = auditLabels([weakWide, strongNarrow], flat, NX, NY, SD, 8);
    expect(labelled.has(weakWide)).toBe(true);
    expect(labelled.has(strongNarrow)).toBe(true);
  });
});
