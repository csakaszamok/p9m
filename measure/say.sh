# The end of a file as one annotation: readable without signing in
say() { local x; x=$(sed 's/\x1b\[[0-9;]*m//g' | tail -c 3700); x=${x//'%'/'%25'}; echo "::notice title=$1::${x//$'\n'/'%0A'}"; }
say "$1" < "$2"
docker compose logs --no-color --no-log-prefix docker-filter 2>&1 | grep ' refused ' | cut -c1-300 | sort -u | say "$1 refused by the filter"
docker compose logs --no-color --no-log-prefix p9m-executor 2>&1 | grep -iE 'weight|shares|rsa|socat|error' | cut -c1-300 | say "$1 executor log"
