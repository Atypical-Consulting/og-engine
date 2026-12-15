# ATY-397 — @napi-rs/canvas PNG encode ladder on linux/amd64

Run: `49523305469` on `090cfe34a6abebee50cfbf86a85606d188c6b490`

## Environment

```
runner: Linux/x86_64 7.0.0-1020-azure
docker.io/oven/bun:1
base image: oven/bun:1 (sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18)
bun: 1.4.5
distro: Debian GNU/Linux 13 (trixie)
libc: ldd (Debian GLIBC 2.41-12+deb13u4) 2.41
cpu: AMD EPYC 7763 64-Core Processor
nproc: 4
```

## PNG encode, 1200x630, 60 iterations, identical canvas content

| @napi-rs/canvas | PNG P50 | PNG P95 | PNG bytes | WebP P50 | WebP bytes |
|---|---|---|---|---|---|
| 1.0.3 | 46.93ms | 47.78ms | 78,952 B | 42.17ms | 8,022 B |
| 1.0.10 | 46.82ms | 47.77ms | 78,952 B | 42.21ms | 8,022 B |
| 1.0.11 | 46.91ms | 47.88ms | 78,952 B | 42.12ms | 8,022 B |
| 1.0.12 | 155.26ms | 156.26ms | 250,884 B | 45.65ms | 6,400 B |
| 1.0.13 | 154.27ms | 156.85ms | 250,884 B | 45.50ms | 6,400 B |
| 1.2.1 | 153.50ms | 156.21ms | 250,884 B | 45.20ms | 6,400 B |

## Raw

```json
{"version":"1.0.3","platform":"linux/x64","iterations":60,"png":{"p50":46.9269740000002,"p95":47.77761099999998,"bytes":78952},"webp":{"p50":42.17165800000021,"p95":42.53117699999984,"bytes":8022}}
{"version":"1.0.10","platform":"linux/x64","iterations":60,"png":{"p50":46.82018500000004,"p95":47.76596299999994,"bytes":78952},"webp":{"p50":42.21028200000001,"p95":42.37535899999966,"bytes":8022}}
{"version":"1.0.11","platform":"linux/x64","iterations":60,"png":{"p50":46.90775799999983,"p95":47.88068800000019,"bytes":78952},"webp":{"p50":42.123029000000315,"p95":43.05700100000013,"bytes":8022}}
{"version":"1.0.12","platform":"linux/x64","iterations":60,"png":{"p50":155.25782800000025,"p95":156.25605700000006,"bytes":250884},"webp":{"p50":45.65005399999973,"p95":46.710628999999244,"bytes":6400}}
{"version":"1.0.13","platform":"linux/x64","iterations":60,"png":{"p50":154.27023499999996,"p95":156.85095100000012,"bytes":250884},"webp":{"p50":45.50124000000142,"p95":45.729067000000214,"bytes":6400}}
{"version":"1.2.1","platform":"linux/x64","iterations":60,"png":{"p50":153.5014040000001,"p95":156.21481399999993,"bytes":250884},"webp":{"p50":45.202611999999135,"p95":45.57682399999976,"bytes":6400}}
```
