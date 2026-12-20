#!/usr/bin/perl
# p9m-forward on|off DEVICE... | p9m-forward off --all: IPv4 forwarding on or off for packets that come in on each
# device, and only there. --all: every network device there is (an entry of /sys/class/net with an ifindex: not a file
# such as bonding's bonding_masters). Off skips a device without IPv4 (no /proc/sys/net/ipv4/conf/DEVICE): nothing is
# forwarded from it.
# The kernel forwards a packet only when its input device has forwarding on (IN_DEV_FORWARD); /proc/sys is read-only in
# the container, so this sets it over netlink (RTM_SETLINK, IFLA_AF_SPEC / AF_INET / IFLA_INET_CONF FORWARDING), which
# needs CAP_NET_ADMIN. Each device's value is read back from /proc; any step that fails exits 1.
use strict;
use warnings;
use Socket qw(SOCK_RAW);
$SIG{__DIE__} = sub { print STDERR $_[0]; exit 1 };

my ($want, @devs) = @ARGV;
die "usage: p9m-forward on|off DEVICE... | p9m-forward off --all\n" unless defined $want && $want =~ /^(on|off)$/ && @devs;
my $value = $want eq 'on' ? 1 : 0;
if (@devs == 1 && $devs[0] eq '--all') {
  die "p9m-forward: --all is for off only\n" if $value;
  opendir(my $d, '/sys/class/net') or die "p9m-forward: cannot list /sys/class/net\n";
  @devs = sort grep { !/^\./ && -f "/sys/class/net/$_/ifindex" } readdir $d;
  closedir $d;
  die "p9m-forward: no network device\n" unless @devs;
}

use constant { AF_NETLINK => 16, NETLINK_ROUTE => 0, RTM_SETLINK => 19, NLMSG_ERROR => 2, NLM_F_REQUEST => 1,
  NLM_F_ACK => 4, IFLA_AF_SPEC => 26, AF_INET => 2, IFLA_INET_CONF => 1, IPV4_DEVCONF_FORWARDING => 1 };

socket(my $nl, AF_NETLINK, SOCK_RAW, NETLINK_ROUTE) or die "p9m-forward: netlink: $!\n";
my $seq = 0;
for my $dev (@devs) {
  die "p9m-forward: not a device name: '$dev'\n" unless $dev =~ /^[A-Za-z0-9_.\-]{1,15}$/;
  next if !$value && !-e "/proc/sys/net/ipv4/conf/$dev";
  open(my $f, '<', "/sys/class/net/$dev/ifindex") or die "p9m-forward: no device $dev\n";
  chomp(my $index = <$f>); close $f;
  # nlattr: length, type; the innermost holds the value (u32)
  my $conf = pack('SSL', 8, IPV4_DEVCONF_FORWARDING, $value);
  my $inet = pack('SS', 4 + length $conf, IFLA_INET_CONF) . $conf;
  my $af = pack('SS', 4 + length $inet, AF_INET) . $inet;
  my $spec = pack('SS', 4 + length $af, IFLA_AF_SPEC) . $af;
  # ifinfomsg: family, pad, type, index, flags, change
  my $body = pack('CCSiLL', 0, 0, 0, $index, 0, 0) . $spec;
  $seq++;
  my $msg = pack('LSSLL', 16 + length $body, RTM_SETLINK, NLM_F_REQUEST | NLM_F_ACK, $seq, 0) . $body;
  send($nl, $msg, 0, pack('SSLL', AF_NETLINK, 0, 0, 0)) or die "p9m-forward: send: $!\n";
  my $answer = '';
  defined recv($nl, $answer, 4096, 0) or die "p9m-forward: recv: $!\n";
  my ($len, $type, undef, $aseq) = unpack('LSSL', $answer);
  die "p9m-forward: $dev: no answer to the request\n" unless defined $type && $type == NLMSG_ERROR && $aseq == $seq;
  my $err = unpack('l', substr($answer, 16, 4));
  if ($err) { local $! = -$err; die "p9m-forward: $dev: refused ($!)\n" }
  open($f, '<', "/proc/sys/net/ipv4/conf/$dev/forwarding") or die "p9m-forward: cannot read the forwarding of $dev\n";
  chomp(my $now = <$f>); close $f;
  die "p9m-forward: $dev: forwarding is $now, not $value\n" unless $now eq $value;
}
