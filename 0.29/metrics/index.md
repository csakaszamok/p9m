# Metrics

Purgatorium can give its numbers to [Prometheus](https://prometheus.io/): how many sandboxes run and sleep, the CPU, memory and disk they use, how long creates and wakes take, and what the egress firewall refused. They are at `GET /metrics`, in Prometheus' text format, and off until you set a token.

A scrape reads only what Purgatorium has in memory. However often one comes, it wakes no sandbox, keeps none awake and measures nothing.

## Turn it on

1. Make a token of its own for it, on the server:

   ```
   openssl rand -hex 32
   ```

1. Put it into `.env` as `METRICS_TOKEN=<the token>`, then run `docker compose up -d`.

1. Try it on the server:

   ```
   curl -H "Authorization: Bearer <the token>" http://127.0.0.1:8081/metrics
   ```

A token shorter than 32 characters, or one with a space in it, is not taken: the log of `p9m` says so at the start, and `/metrics` stays off (`404`).

`METRICS_TOKEN` opens `/metrics` and nothing else, and nothing else opens `/metrics`: no access token, no signed-in browser, and not `ADMIN_TOKEN`. To change it, change it in `.env` and run `docker compose up -d` again.

Keep this token out of your sandboxes. Purgatorium refuses a request from a sandbox even with it, but a program there that reaches the server by its public address looks like anybody outside. With that address in [`HOST_ADDRESSES`](https://csakaszamok.github.io/p9m/0.29/egress/#settings) only an admin can let a sandbox reach it. `setup.sh` fills that setting in; behind NAT, add the public address yourself.

## Prometheus on the same server

This is the simplest way, and it works the same when the server [asks for client certificates](https://csakaszamok.github.io/p9m/0.29/web-ui/#certificates). Run Prometheus beside Purgatorium, in your `docker-compose.override.yml` (when `.env` sets `COMPOSE_FILE`, add that file's name to it):

```
services:
  prometheus:
    image: prom/prometheus:v3.17.0
    restart: unless-stopped
    volumes:
      - ./prometheus.yml:/etc/prometheus/prometheus.yml:ro
      - ./metrics-token:/etc/prometheus/metrics-token:ro
      - prometheus:/prometheus
volumes:
  prometheus:
```

`metrics-token` is a file with the token alone in it, which Prometheus' user (`65534`) has to be able to read. `prometheus.yml`:

```
scrape_configs:
  - job_name: p9m
    scrape_interval: 15s
    authorization:
      credentials_file: /etc/prometheus/metrics-token
    static_configs:
      - targets: ["p9m:3000"]
```

Leave Prometheus in the default network, as here, and do not put it into `traefik-net`: the sandboxes are there. A Prometheus installed on the server itself, without Docker, scrapes `127.0.0.1:8081`.

## Prometheus on another machine

It scrapes the console's public address, over HTTPS:

```
scrape_configs:
  - job_name: p9m
    scheme: https
    authorization:
      credentials_file: /etc/prometheus/metrics-token
    static_configs:
      - targets: ["p9m.example.com"]
```

When the server asks everyone for a [client certificate](https://csakaszamok.github.io/p9m/0.29/web-ui/#certificates), in the [strict mode](https://csakaszamok.github.io/p9m/0.29/web-ui/#let-nobody-in-without-one) too, Prometheus has to show one beside the token. It has to be a user's: one for a single sandbox does not count here. Make one for *a device of a user*, open **For a program** under the file, and give the `.pem` to Prometheus as both files:

```
    tls_config:
      cert_file: /etc/prometheus/client.pem
      key_file: /etc/prometheus/client.pem
```

A revoked or expired one is refused at the next scrape. Such a certificate counts for everything its user may do, so a user who has no sandboxes is the better choice than the admin.

## A dashboard in Grafana

[`p9m.json`](https://csakaszamok.github.io/p9m/0.29/grafana/p9m.json) is a [Grafana](https://grafana.com/) dashboard for these metrics (the numbers in the picture are made up). Purgatorium starts no Grafana itself: bring the dashboard into the one you have, or run one beside Purgatorium. It is tried with Grafana 13.4 and needs no plugin.

The field at the top left is the worst of the eight checks beside it:

| It says           | When                                                                                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ✓ All good        | None of the below                                                                                                                                                   |
| ▲ Needs attention | As many sandboxes run as may, more than 90 % of the server's CPU or memory is used, a sandbox is over its disk limit, or a wake or a create failed in the last hour |
| ▲ Old numbers     | Purgatorium answers, but could not collect its values. The rest shows the last ones known                                                                           |
| ✕ Not answering   | Prometheus cannot read `/metrics`                                                                                                                                   |

The last row, *Each sandbox by its name*, is closed at first. It has something to show only with [`METRICS_SANDBOXES=true`](#each-sandbox-by-its-name). With several servers in one Prometheus, choose one at the top.

### Into a Grafana you have

Download [`p9m.json`](https://csakaszamok.github.io/p9m/0.29/grafana/p9m.json), then in Grafana open **Dashboards → New → Import** and upload it. It asks the Prometheus chosen at its top.

### Grafana beside Purgatorium

This goes with [Prometheus on the same server](#prometheus-on-the-same-server). In Purgatorium's folder, with your version in place of `<version>`, get the files and make a password for Grafana's `admin`:

```
curl --fail-early -fsSL --create-dirs --output-dir grafana --remote-name-all https://raw.githubusercontent.com/csakaszamok/p9m/v<version>/docs/grafana/{p9m.json,datasource.yml,dashboards.yml}
(umask 077; openssl rand -hex 16 > grafana/password)
sudo chown 472 grafana/password   # Grafana's user
```

Add this to your `docker-compose.override.yml`, then run `docker compose up -d`:

```
services:
  grafana:
    image: grafana/grafana:13.4.1
    restart: unless-stopped
    ports:
      - "127.0.0.1:3300:3000"
    environment:
      GF_SECURITY_ADMIN_PASSWORD__FILE: /etc/grafana/password
    volumes:
      - ./grafana/password:/etc/grafana/password:ro
      - ./grafana/datasource.yml:/etc/grafana/provisioning/datasources/p9m.yml:ro
      - ./grafana/dashboards.yml:/etc/grafana/provisioning/dashboards/p9m.yml:ro
      - ./grafana/p9m.json:/etc/grafana/dashboards/p9m.json:ro
      - grafana:/var/lib/grafana
volumes:
  grafana:
```

Only the server itself can open it. From your own computer, go through SSH:

```
ssh -L 3300:127.0.0.1:3300 <your server>
```

Then open `http://127.0.0.1:3300/d/p9m` and sign in as `admin`, with the password that `sudo cat grafana/password` prints on the server. Grafana reads that file only at its very first start: change the password later in Grafana itself.

Leave Grafana in the default network, as Prometheus. Whoever may sign in there sees everything your Prometheus has.

## What there is

The values of the sandboxes are collected in the background every 15 seconds, those of the disk every minute. So scraping more often than every 15 seconds brings nothing new. Values that could not be collected for 2 minutes (the disk's: 5) are left out rather than given as if they were new.

| Metric                                             | Type      | What it says                                                                                                            |
| -------------------------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------- |
| `p9m_build_info{version}`                          | gauge     | Always 1; `version` is Purgatorium's                                                                                    |
| `p9m_metrics_collect_success{part}`                | gauge     | 1 while the values of this `part` (`sandboxes`, `disk`) can be collected, 0 when not                                    |
| `p9m_metrics_last_success_timestamp_seconds{part}` | gauge     | When they were last collected                                                                                           |
| `p9m_sandboxes{state}`                             | gauge     | Sandboxes that are `running` (one being created too), `asleep` and in `deep_sleep`                                      |
| `p9m_sandboxes_running_limit`                      | gauge     | How many may run at once (`SANDBOX_MAX_TOTAL`); not there without a limit                                               |
| `p9m_sandboxes_cpu_used_cores`                     | gauge     | CPU the running sandboxes use together                                                                                  |
| `p9m_sandboxes_cpu_reserved_cores`                 | gauge     | Their CPU limits together                                                                                               |
| `p9m_host_cpu_cores`                               | gauge     | The server's CPU cores                                                                                                  |
| `p9m_sandboxes_memory_used_bytes`                  | gauge     | Memory the running sandboxes use together                                                                               |
| `p9m_sandboxes_memory_reserved_bytes`              | gauge     | Their memory limits together                                                                                            |
| `p9m_host_memory_bytes`                            | gauge     | The server's memory                                                                                                     |
| `p9m_sandboxes_disk_used_bytes`                    | gauge     | Disk all sandboxes use, sleeping ones too, as last measured                                                             |
| `p9m_sandboxes_over_disk_limit`                    | gauge     | Sandboxes that use more disk than their limit                                                                           |
| `p9m_sandbox_create_duration_seconds`              | histogram | How long creates took, until the sandbox could be used                                                                  |
| `p9m_sandbox_creates_failed_total`                 | counter   | Creates that failed                                                                                                     |
| `p9m_sandbox_wake_duration_seconds{from}`          | histogram | How long wakes took, from `sleep` and from `deep_sleep`: from the start of the containers until they run                |
| `p9m_sandbox_wakes_failed_total`                   | counter   | Wakes that failed                                                                                                       |
| `p9m_egress_refused_connections_total`             | counter   | Connections of the sandboxes that the [egress firewall](https://csakaszamok.github.io/p9m/0.29/egress/index.md) refused |

The counters and histograms start from 0 when the `p9m` service starts, which Prometheus' `rate()` and `increase()` allow for. What was refused for a reason of the caller's (somebody at their limit, a name that is taken, a locked sandbox) is not counted as failed. Each try of a sandbox that cannot start is counted, and Purgatorium tries some of them again every minute.

The wakes counted are those that somebody or something asked for: a visitor, a user, an agent, a connection, or Purgatorium for a sandbox that is meant to run all the time. Not counted are those that Purgatorium's executor does by itself, after a [backup](https://csakaszamok.github.io/p9m/0.29/backups/index.md) that stopped the sandbox and at the server's start after a planned stop, and the one a request causes in the moment after a sandbox was put to sleep.

For the average and the slowest creates of the last hour:

```
rate(p9m_sandbox_create_duration_seconds_sum[1h]) / rate(p9m_sandbox_create_duration_seconds_count[1h])
histogram_quantile(0.95, rate(p9m_sandbox_create_duration_seconds_bucket[1h]))
```

### Each sandbox by its name

With `METRICS_SANDBOXES=true` in `.env` there are also values of each running sandbox, with its name as the label `sandbox`:

`p9m_sandbox_cpu_used_cores`, `p9m_sandbox_cpu_limit_cores`, `p9m_sandbox_memory_used_bytes`, `p9m_sandbox_memory_limit_bytes`, `p9m_sandbox_disk_used_bytes` and `p9m_sandbox_disk_limit_bytes`.

It is off by default, because then everybody who can read your Prometheus sees the names of the sandboxes and when each is used. Every sandbox also adds 6 series to it.

## What is never in it

No label has a user, an email address, a token, an app's address or the name of a host a sandbox connected to.

A sandbox's own programs are refused, also with the right token (`403`, in the [strict mode](https://csakaszamok.github.io/p9m/0.29/web-ui/#let-nobody-in-without-one) `401`). Purgatorium knows them by the address they come from, so do not rely on that alone: keep the token out of the sandboxes. Scrapes, refused ones too, are not in the [audit log](https://csakaszamok.github.io/p9m/0.29/audit-log/index.md). Whoever has the token sees how busy the server is, and with `METRICS_SANDBOXES` which sandboxes are in use: keep it as a secret, in a file rather than in `prometheus.yml`, as above.
