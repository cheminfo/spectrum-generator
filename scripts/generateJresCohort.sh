#!/usr/bin/env bash
# Genera la cohorte sintetica J-resolved en tandas y con guarda de disco.
#
# Por que tandas con seed distinto: los ids vuelven a 0 en cada corrida y
# streamSeed(cfg.seed, id) es determinista, asi que dos tandas con el mismo seed
# producen EXACTAMENTE los mismos espectros. Cada lote usa seed 42+k.
#
# Por que guarda de disco: un espectro pesa ~20 MB (16 MB spectra/ + 4 MB labels/),
# asi que 500 espectros son ~10 GB. Se frena antes de empezar una tanda que no
# entre, dejando lo ya generado en disco.
#
# Uso: ./scripts/generateJresCohort.sh [outDir] [nLotes] [porLote] [seedBase] [auditSigma]
#
# auditSigma (opcional) es el umbral de la auditoria de etiquetas en sigmas del ruido:
# se pasa a --audit-sigma. Vacio = el default del script (8).
set -euo pipefail

out=${1:-dataset-jres500}
batches=${2:-10}
size=${3:-50}
seedBase=${4:-42}
auditSigma=${5:-}
minFreeGiB=${MIN_FREE_GIB:-2}

mkdir -p "$out"
for k in $(seq 0 $((batches - 1))); do
  free=$(df -g . | tail -1 | awk '{print $4}')
  if [ "$free" -lt "$minFreeGiB" ]; then
    echo "disco insuficiente: ${free} GiB libres, freno antes del lote $k" >&2
    break
  fi
  echo "=== lote $k seed $((seedBase + k)) libre ${free} GiB $(date +%H:%M:%S)"
  node scripts/generate2DDataset.mjs \
    --n "$size" --seed $((seedBase + k)) --out "$out/b$k" \
    ${auditSigma:+--audit-sigma "$auditSigma"}
done

echo "=== fin $(date +%H:%M:%S)"
du -sh "$out"
echo -n "espectros generados: "
ls "$out"/*/spectra/*.bin 2>/dev/null | wc -l
df -g . | tail -1 | awk '{print "libre final: "$4" GiB"}'
