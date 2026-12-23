# What each job measures in this run
BEST=frpc,poll,keys,dopts,s6
case $1 in
  sysbox) export SCRIPT=stack RUNTIME=sysbox ROUNDS=10 SHOW= VARIANTS="both=$BEST+fast;late=$BEST+fast+late;shares=$BEST+fast+late+shares;host=$BEST+fast+late+shares+host" ;;
  sysbox-vm) export SCRIPT=stack RUNTIME=sysbox-vm ROUNDS=10 SHOW=1 LIFE=1 VARIANTS="logind=keys,logind,mods+fast+late;early=keys,logind,mods,early,masked+fast+late;host=keys,logind,mods,early,masked+fast+late+shares+host" ;;
esac
