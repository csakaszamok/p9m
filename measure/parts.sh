# What each job measures in this run
case $1 in
  image) export SCRIPT=image ROUNDS=4 SHOW='orig;-;debug' VARIANTS='orig;-;frpc;frpc,poll;frpc,poll,keys;frpc,poll,keys,dopts;frpc,poll,keys,dopts,nosup;frpc,poll,keys,dopts,nosup,early' ;;
  sysbox) export SCRIPT=stack RUNTIME=sysbox ROUNDS=3 SHOW=1 VARIANTS='orig=orig;frpc=frpc' ;;
  sysbox-vm) export SCRIPT=stack RUNTIME=sysbox-vm ROUNDS=3 SHOW=1 VARIANTS='orig=orig' ;;
esac
