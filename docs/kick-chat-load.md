# Kick chat load check

Measured on the production VPS on 30 November 2026 using a separate short-lived Node process. [Live/protocol/parser run](https://github.com/nctay/dawgostan-monorepo/actions/runs/46495219301), [host baseline](https://github.com/nctay/dawgostan-monorepo/actions/runs/46494687832). No database, worker configuration or Telegram state changed.

## Results

| Measurement | Result |
| --- | --- |
| Host | 2 CPUs, 3916 MiB RAM, 2642 MiB available at baseline |
| Existing worker snapshot | Docker-reported container memory 62.11 MiB, CPU 12.80% of one core |
| Kick transport | 1 outgoing Centrifugo socket, 4 accepted chatroom subscriptions |
| Live sample | 299 messages in 60 seconds; 1 message contained a URL |
| Incoming WS payload | 263778 bytes in the sample |
| Probe CPU | 916.7 ms over 60.76 s, about 1.51% of one core |
| Probe memory | RSS 55.2 → 75.9 MiB, heap 10.3 MiB at end |
| Protocol | 2 ping/pong exchanges; forced token refresh acknowledged; no observed errors |
| Separate synthetic parser/filter sample | 100000 messages, ~439 bytes each, 10% with URLs; 409 ms wall time / 428.6 ms CPU |

The observed four-channel input fits this VPS comfortably. The synthetic result only measures JSON parsing and lightweight URL/author filtering. It excludes database work, URL resolution, downloads, ffmpeg, classification and Telegram. The probe RSS belongs to an entire additional Node process; it is not measured incremental memory inside the existing worker. This short sample does not establish a peak chat rate, long-run memory bound or uptime guarantee. Refresh was forced before token expiry; a soak crossing the actual guest-token TTL remains a launch check.

Media throughput is a separate constraint. Keep receipt and durable persistence independent of resolution/download/Telegram, bound memory and use the existing download parallelism and disk/day budget. The [Telegram FAQ](https://core.telegram.org/bots/faq#my-bot-is-hitting-limits-how-do-i-avoid-this) documents a 20-message-per-minute bot limit in a group. The shared group delivery queue must respect that budget across topics and handle `retry_after` (#11/#15); adding sockets does not increase Telegram capacity.

## Repeat

With dependencies installed and core built, run from the repository root:

```bash
pnpm --filter @dawgostan/core build
node scripts/probe-kick-chat.mjs
```

On an existing production worker image (host checkout supplies the script on stdin):

```bash
docker compose -f docker-compose.prod.yml exec -T worker node --input-type=module < scripts/probe-kick-chat.mjs
```

The script uses the four public NASRAL chatroom IDs, fetches a guest token in memory, subscribes for 60 seconds and runs a bounded parser sample afterward. It prints aggregate counts, HTTP statuses and resource measurements; it omits chat text and credentials. It neither sends chat messages nor enables capture. Public channel/chatroom IDs and internal API/protocol compatibility must be rechecked if Kick changes its website.

[Kick's statement on unsupported internal APIs](https://github.com/KickEngineering/KickDevDocs/issues/349), [Centrifugo framing, multiplexing and heartbeat](https://centrifugal.dev/docs/transports/client_protocol).
