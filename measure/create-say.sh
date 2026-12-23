# Each result as an annotation
for f in measure/out/*.txt; do x=$(head -c 3700 "$f"); x=${x//'%'/'%25'}; echo "::notice title=$(basename "$f" .txt)::${x//$'\n'/'%0A'}"; done
