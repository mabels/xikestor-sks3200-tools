# xikestor-sks3200-tools

CLI tools for managing Xikestor managed switches.

- **SKS3200 series** — web-only units, driven over HTTP/CGI.
- **SKS7300 series** — Cisco-like CLI over SSH (password auth only, no public
  keys), driven by the `xike-7300` adapter.

Everything is Deno/TypeScript; there is no Python dependency.

## Tools

### switch-stats

HTTP metrics exporter (InfluxDB line protocol) for Telegraf. Scrapes port
statistics from switch web UIs.

- Listens on `:9100`
- `GET /metrics` — port stats in InfluxDB line protocol
- `GET /health` — health check

Config via `VLANS_YAML` env var (default `/config/vlans.yaml`).

Optional `stats` section in the YAML to tune polling behaviour:

```yaml
stats:
  timeout_ms: 10000 # per-switch HTTP timeout (default 10 000)
  cache_ms: 55000 # cache metrics for this long (default 55 000)
```

Uses `@adviser/cement` `Lazy(resetAfter)` so the switches are polled at most
once per `cache_ms`; intermediate `/metrics` requests return the cached result.
Uses `timeouted` to abort hanging switch connections after `timeout_ms`.

### vlan-transform

CLI tool that reads `vlans.yaml`, resolves the VLAN membership/PVID per port and
applies it to switches through a per-family adapter.

```
vlan-transform -f vlans.yaml                        # JSON output
vlan-transform -f vlans.yaml --dry-run               # show the plan, send nothing (implies --http)
vlan-transform -f vlans.yaml --http                  # show the plan (HTTP requests or CLI script)
vlan-transform -f vlans.yaml -x                      # apply the plan
vlan-transform -f vlans.yaml -x --save               # apply + persist (save.cgi / write memory)
vlan-transform -f vlans.yaml --http -x               # print the plan, then apply
vlan-transform -f vlans.yaml -s sw1 -v 100           # filter by switch key or name / VLAN
```

### Source layout

| File                  | Responsibility                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------- |
| `vlan-transform.ts`   | CLI entry point, flags and exit codes.                                                      |
| `vlan-transformer.ts` | `vlans.yaml` reader/schema, desired-state model, adapter registry and apply orchestration.  |
| `switch-adapter.ts`   | The `SwitchAdapter` interface plus shared plan/session types and VLAN range formatting.     |
| `xike-3200.ts`        | SKS3200 adapter: HTTP/CGI (`xike-3200`, legacy `xike`).                                     |
| `xike-7300.ts`        | SKS7300 adapter: SSH CLI (`xike-7300`), including the ported transport, parsers and driver. |

To support another switch family, implement `SwitchAdapter` in a new file and
register it in `ADAPTERS` in `vlan-transformer.ts`. Adapters only consume the
neutral `SwitchPlan` (VLANs, ports and each port's VLAN roles), so they do not
need to know how `vlans.yaml` is structured.

Switch auth is typed in `vlans.yaml`:

```yaml
auth:
  type: xike-3200 # HTTP/CGI, needs the md5 `resp` cookie
  user: admin
  pass: slam
  resp: 9a38378937c0aa614b920517615afafc
```

```yaml
auth:
  type: xike-7300 # SSH CLI, password auth
  user: admin
  pass: secret
```

The SKS7300 adapter uses [`@ein/ssh2-ts`](https://jsr.io/@ein/ssh2-ts), a
pure-Deno/TypeScript port of ssh2 with no native bindings. It needs Deno 2.9.4
or newer.

## Docker

Multi-stage image with both tools compiled as static binaries.

```
docker pull ghcr.io/mabels/xikestor-sks3200-tools:latest
```

Default entrypoint is `switch-stats`. To run `vlan-transform`:

```
docker run --rm \
  -v ./vlans.yaml:/config/vlans.yaml:ro \
  ghcr.io/mabels/xikestor-sks3200-tools:latest \
  vlan-transform -f /config/vlans.yaml -x --save
```

## Notes

- [FACTORY-URLS.md](FACTORY-URLS.md) — undocumented `.cgi` routes, factory
  pages, and how to change the reported device model.

## Development

Requires [Deno](https://deno.land/) 2.9.4 or newer.

```
deno run --allow-net --allow-read --allow-env switch-stats.ts
deno run --allow-net --allow-read --allow-env --allow-write vlan-transform.ts -f vlans.yaml
deno test --allow-read --allow-env xike-7300_test.ts
deno check vlan-transform.ts
deno lint
deno fmt --check
```

`xike-7300_test.ts` covers the SKS7300 output parsers against captured CLI
output. Live writes are exercised by `vlan-transform --http -x`; use `--dry-run`
first.
