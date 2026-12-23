# What each job measures in this run
BEST=frpc,poll,keys,dopts
case $1 in
  image) export SCRIPT=image ROUNDS=10 SHOW=- VARIANTS="orig;$BEST;$BEST,nosup;$BEST,s6" ;;
  sysbox) export SCRIPT=stack RUNTIME=sysbox ROUNDS=10 SHOW=1 LIFE=1 VARIANTS="orig=orig;p9m=orig+fast;foxglove=$BEST,s6;both=$BEST,s6+fast" ;;
  sysbox-vm) export SCRIPT=stack RUNTIME=sysbox-vm ROUNDS=10 SHOW=1 LIFE=1 VARIANTS='orig=orig;machine=keys,logind,mods,updated;both=keys,logind,mods,updated+fast' ;;
esac
