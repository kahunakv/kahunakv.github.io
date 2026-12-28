# Benchmarking Kahuna

`kahuna-bench` tells you how much load a Kahuna installation sustains and how fast it answers. It sends traffic through the normal `Kahuna.Client` network path. It then shows throughput and latency percentiles as a client sees them.

Use it to size a cluster before rollout or to check tail latency at a required request rate. You can also compare versions, storage backends, or hardware.

## Current Numbers

One Kahuna 1.17.0 node on an 8-core Apple M3 laptop with 8 GB of memory. The benchmark client ran on the same machine, over cleartext gRPC, with 128-byte values and 10,000 keys.

**In memory** (`--storage memory`, `--durability ephemeral`). This is the path for caches and counters, and for short-lived coordination.

| Workload | Throughput | p50 | p99 |
|----------|-----------:|----:|----:|
| Point reads (`get`) | **705,654 req/s** | 283 µs | 1.3 ms |
| Script `RETURN 1` (`script`) | **581,440 req/s** | 344 µs | 2.0 ms |
| 50% reads, 50% writes (`mixed`) | **524,028 req/s** | 386 µs | 1.6 ms |
| Writes (`set`) | **454,264 req/s** | 451 µs | 1.8 ms |
| Batched writes, 100 keys per request (`set-many`) | **629,000 keys/s** | 7.3 ms | 50.5 ms |
| Rate limiter script (`rate-limit`) | **211,499 req/s** | 807 µs | 13.1 ms |
| Lock acquire and release (`lock`) | **50,969 req/s** | 4.9 ms | 7.2 ms |

**Durable** (`--storage rocksdb`, `--durability persistent`). Each write is committed through [Raft](/docs/glossary/#raft) and synced to disk before the client gets its answer.

| Workload | Throughput | p50 | p99 |
|----------|-----------:|----:|----:|
| Point reads (`get`) | **609,434 req/s** | 343 µs | 2.8 ms |
| Sequence allocation (`sequence`) | **99,964 req/s** | 1.7 ms | 8.9 ms |
| 50% reads, 50% writes (`mixed`) | **52,858 req/s** | 2.6 ms | 17.2 ms |
| Writes (`set`), 512 workers | **44,482 req/s** | 11.1 ms | 22.2 ms |
| Lock acquire and release (`lock`) | **10,675 req/s** | 22.8 ms | 52.6 ms |
| Interactive transactions, 4 keys each (`txn`) | **6,830 txn/s** | 29.3 ms | 174.5 ms |

In the durable `mixed` run, reads kept a 0.66 ms p99 while writes ran beside them at a 18.1 ms p99.

These conditions applied to the measurements.

- 256 closed-loop workers unless the row says otherwise, 5 s warmup, 20 s measured. `set-many` used 64 workers.
- Each row is the better result of two measurements: a node with one [partition](/docs/glossary/#partition) and a node with several (eight in memory, four durable). The two differed by less than 10% on most rows; durable writes and transactions were faster on one partition.
- `txn` used `--key-prefix bench/`, which puts a transaction's keys on one partition. Transactions that spanned four partitions reached 3,598 txn/s. Under 0.4% of transactions failed in either run; they are not counted.
- Failed requests: 2 in two million sequence allocations, and at most 2 per run in the in-memory rows. The other rows had none.

**A reference point.** Valkey 9.1.2 ran on the same machine with default settings and persistence turned off. `valkey-benchmark -c 64` with pipelining turned off reached 238,930 `GET` req/s and 241,488 `SET` req/s. A Lua counter equivalent to the rate limiter reached 208,030 req/s. The comparison isn't like for like: the Kahuna client sends requests that are already waiting as one gRPC message (see [Request Frames](#request-frames)), and Kahuna used all eight cores while Valkey ran its default single I/O thread.

**Three nodes.** A local three-node cluster on an earlier release answered 29,948 `mixed` req/s with persistent durability and 256 workers. With several endpoints, [leader-aware routing](/docs/client-routing/#measured-effect) matters: learned routing reached 116,808 read req/s against 72,188 with round-robin.

These are measurements of one laptop. They aren't guarantees. A server with more cores and faster storage will give different numbers, and so will a separate load generator. Run the tool on your own hardware before you plan capacity.

## Run It

:::warning Use a dedicated test environment

The workloads create and update keys under `bench:` and acquire locks. They can also create the persistent sequence `bench:seq:0`. Do not point the tool at a production cluster unless that traffic and data are acceptable.

:::

Install the .NET global tool.

```bash
dotnet tool install --global Kahuna.Benchmark
```

Benchmark a cluster. Pass one reachable node or all endpoints.

```bash
kahuna-bench \
  -c "https://kahuna-1:8082,https://kahuna-2:8082,https://kahuna-3:8082" \
  --workload mixed \
  --duration 60 \
  --concurrency 128
```

Benchmark a local development node. `--insecure` skips TLS validation for a self-signed certificate; localhost endpoints skip it automatically.

```bash
kahuna-bench -c https://127.0.0.1:8082 --workload mixed --duration 30
```

If the server exposes a cleartext gRPC port with `--grpc-cleartext-ports`, use that endpoint.

```bash
kahuna-bench -c http://127.0.0.1:8083 --workload mixed --duration 30
```

A run has three phases.

1. **Seed:** create the keys that `get` or `mixed` read (at most 100,000), or the shared sequence.
2. **Warmup:** generate load for `--warmup` seconds and discard the samples.
3. **Measure:** record operations for `--duration` seconds and print the report.

### Reproduce the Numbers Above

Start one node with memory storage or RocksDB, then run the workload that you want.

```bash
# In memory
kahuna-bench -c http://127.0.0.1:8083 --workload get   --durability ephemeral --concurrency 256
kahuna-bench -c http://127.0.0.1:8083 --workload mixed --durability ephemeral --concurrency 256
kahuna-bench -c http://127.0.0.1:8083 --workload set-many --durability ephemeral \
  --batch-size 100 --key-prefix bench/ --concurrency 64
kahuna-bench -c http://127.0.0.1:8083 --workload rate-limit --durability ephemeral \
  --rate-limit-budget 1000000 --concurrency 256

# Durable
kahuna-bench -c http://127.0.0.1:8083 --workload mixed    --concurrency 256
kahuna-bench -c http://127.0.0.1:8083 --workload set      --concurrency 512
kahuna-bench -c http://127.0.0.1:8083 --workload txn      --key-prefix bench/ --concurrency 256
kahuna-bench -c http://127.0.0.1:8083 --workload sequence --concurrency 256
```

## Read the Report

The console prints one row per operation and one total. This is the durable `mixed` run on one partition, measured for 30 seconds.

```text
Kahuna Benchmark — mixed, 30s + 5s warmup, concurrency=256, target=unbounded
  endpoints : http://127.0.0.1:8083
  tls       : disabled (localhost)
  routing   : RoundRobin (auto)
  key-space : 10000   value-size : 128B   durability : persistent
Seeding key-space…
  Seeding 10,000 keys (parallelism=64)…
Warming up for 5s…
Running measurement for 30s…

Operation       Count    req/s      p50      p90      p95      p99    p99.9       max     mean   errors   misses
get           730,368   24,345    187µs    332µs    380µs    491µs    2.1ms    32.1ms    212µs        0        0
set           730,410   24,347   10.8ms   14.4ms   16.5ms   19.5ms   37.4ms   243.6ms   10.3ms        0        0
TOTAL       1,460,778   48,692    3.1ms   12.4ms   14.4ms   18.1ms   24.5ms   243.6ms    5.3ms        0        0
```

The node answered 48,692 requests per second, and no errors occurred. Reads stayed under half a millisecond at p99. Writes took about 11 ms because each one waits for a replicated, synced commit.

| Column | Meaning |
|--------|---------|
| `Count` | Successful measured operations |
| `req/s` | Successful operations divided by measured time |
| `p50` to `p99.9` | Latency percentiles of successful requests. p99 is the latency 99% of requests stay within |
| `max`, `mean` | Slowest and average successful request |
| `errors` | Errors plus timeouts. JSON and CSV report them separately |
| `misses` | Reads that found no value, or lock attempts that found the lock busy |

Judge latency by p99 and p99.9. Don't judge it by the median or by `max`. A low p50 with a high p99 means occasional stalls; one large `max` is a single request.

Errors and misses do not count toward `req/s`. A `get` or `mixed` run with `--key-space` above 100,000 shows misses. Seeding stops at 100,000 keys.

## Workloads

| Workload | What one operation does |
|----------|-------------------------|
| `set` | Write one key |
| `get` | Read one key |
| `mixed` | Read or write one key; `--read-pct` sets the share of reads |
| `delete` | Delete one key |
| `set-many`, `delete-many` | Write or delete `--batch-size` keys in one request |
| `txn` | Open an interactive transaction, write `--keys-per-txn` keys, commit |
| `txn-get` | Open a session, read one key `--keys-per-txn` times, roll back |
| `bank` | Transfer between two seeded accounts in a contended transaction |
| `rate-limit` | Run a script that counts a subject's requests in a window and decides whether to admit each request |
| `lock` | Acquire and release one lock |
| `sequence` | Allocate the next value of the shared sequence `bench:seq:0` |
| `script` | Execute the script file given with `--script` |

Keys are `bench:{n}` over `--key-space`. A small key space raises contention; a large one spreads the load.

```bash
# Contended read-modify-write transfers with optimistic locking
kahuna-bench -c "$ENDPOINTS" --workload bank --txn-locking optimistic --duration 60

# Your own server-side script
kahuna-bench -c "$ENDPOINTS" --workload script --script ./transfer.4gl --duration 60

# 1 KiB values
kahuna-bench -c "$ENDPOINTS" --workload set --value-size 1024 --duration 60
```

`txn-get` shows each round trip in a separate row: `txnstart`, `txngetfirst` (first read), `txngetfresh` (first read after a write), `txngetnext` (later reads), and `txnrollback`. Its total counts round trips. It doesn't count transactions. For time spent on the server, see the [point-read stage metrics](/docs/internals/point-reads/#stage-metrics).

For interactive transactions, use the server histogram `kahuna.transactions.commit_call_ms` for end-to-end commit latency by path and outcome. `kahuna.transactions.commit_stage_ms` gives cumulative time per stage. A forwarded commit produces a sample on each node, with `path=forwarded` on the sending node. Filter that path out when counting commits served by the cluster.

## Find the Limit, or Verify a Rate

The tool has two load modes, and they answer different questions.

**Closed loop (default).** Each worker sends a request and waits for the answer. It then sends the next request. Use this mode to find maximum throughput. Raise `--concurrency` from one run to the next until `req/s` stops growing.

```bash
kahuna-bench -c "$ENDPOINTS" --workload mixed --concurrency 256 --duration 60
```

A closed loop understates tail latency at saturation. A slow answer also delays the next request.

**Open loop (`--rate`).** Requests start at a fixed rate, and latency is measured from the intended start time. Use it to measure p99 latency at a target rate, such as 20,000 requests per second.

```bash
kahuna-bench -c "$ENDPOINTS" --workload mixed --rate 20000 --concurrency 128 --duration 60
```

If the achieved `req/s` remains below the target while p99 climbs, the installation can't sustain that rate. Open-loop pacing spins one thread. For this reason, keep a CPU core free for the load generator.

## Compare Two Results

Keep all settings identical, except the one under test. Fix the seed, and save machine-readable output.

```bash
kahuna-bench -c "$ENDPOINTS" \
  --workload mixed --read-pct 50 \
  --warmup 10 --duration 60 \
  --concurrency 128 --key-space 100000 --value-size 256 \
  --seed 42 \
  --format json --output build-a.json

jq '.aggregate.p99Ms' build-a.json
```

JSON contains the run parameters with per-operation and aggregate statistics. Stable fields include these: `rps`, `p50Ms`, `p99Ms`, `p999Ms`, `errors`, `timeouts`, `misses`. `--format csv` writes the same rows as CSV. Progress goes to stderr. This means that stdout is clean for a pipe.

For results that you intend to rely on, follow these practices.

- Run the load generator on a separate machine. It then doesn't take CPU from Kahuna.
- Warm up for at least 10 seconds and measure for at least 60.
- Start each run from the same server data.

## Options

**Load**

| Option | Default | Description |
|--------|---------|-------------|
| `-c`, `--connection-source` | required | Comma-separated Kahuna endpoints |
| `--workload` | `mixed` | One of the [workloads](#workloads) |
| `--duration` | `30` | Measured seconds, after warmup |
| `--warmup` | `5` | Warmup seconds; samples are discarded |
| `--concurrency` | `64` | Closed-loop workers, or open-loop consumers |
| `--rate` | `0` | Target requests per second. `0` selects a closed loop |
| `--timeout` | `10` | Per-request timeout in seconds |
| `--seed` | time-based | Random seed; set a nonzero value to repeat a run |

**Data**

| Option | Default | Description |
|--------|---------|-------------|
| `--durability` | `persistent` | `persistent` or `ephemeral`, for key/value and lock workloads |
| `--key-space` | `10000` | Number of distinct keys |
| `--key-prefix` | `bench:` | Prefix of generated keys. End it with `/` to put all keys in one hash key space. A batch or a transaction is then on one partition |
| `--value-size` | `128` | Write payload in bytes |
| `--read-pct` | `50` | `mixed`: percentage of reads. `txn-get`: percentage of sessions that read a key as it was left; the rest write it first |
| `--batch-size` | `100` | Keys per `set-many` or `delete-many` request |
| `--keys-per-txn` | `4` | Keys written per `txn`, or reads per `txn-get` session |
| `--txn-locking` | `pessimistic` | `pessimistic` or `optimistic`. Applies to the transaction workloads: `txn`, `txn-get`, `bank` |
| `--script` | none | Path to the `.4gl` file for the `script` workload |
| `--rate-limit-mode` | `fixed` | `fixed` or `sliding` window |
| `--rate-limit-budget` | `100` | Requests a subject may make per window |
| `--rate-limit-window` | `1000` | Window length in milliseconds |
| `--rate-limit-grace` | `100` | Extra milliseconds on a fixed-window counter's expiry |

**Output**

| Option | Default | Description |
|--------|---------|-------------|
| `--format` | `console` | `console`, `json`, or `csv` |
| `--output` | stdout | File for JSON or CSV |

**Connection and routing**

| Option | Default | Description |
|--------|---------|-------------|
| `--insecure` | `false` | Skip TLS certificate validation |
| `--transport` | `grpc` | `grpc`, `native`, or `native-protobuf` |
| `--native-port` | `0` | Native port override for the host of each configured endpoint. `0` uses each node's advertised native endpoint |
| `--native-tls` | `false` | Use TLS with an explicit `--native-port`. With discovery, the advertised scheme selects TLS |
| `--grpc-channels` | `2` | Connections per endpoint for the selected transport |
| `--no-request-frames` | `false` | Send each key/value request as a separate message |
| `--batch-coalescing-threshold` | `10` | Batch size below which the client may wait briefly for more work. `1` disables the wait |
| `--batch-coalescing-delay` | `2` | Longest such wait in milliseconds. `0` disables it |
| `--routing` | `auto` | `auto`, `roundrobin`, `learned`, or `metadata` |
| `--routing-endpoint-map` | none | Comma-separated `advertised=dialed` pairs for mapped deployments |
| `--allow-unlisted-routing-endpoints` | `false` | Let route hints dial endpoints that were not configured or mapped |
| `--routing-counters` | `false` | Print the `Kahuna.Client.Routing` counters after the run |

## Comparing Commit Paths

When comparing `txn` or `bank` results, record the server's commit settings and how the keys are distributed. With [staged commit](/docs/internals/transaction-lifecycle/#staged-commit-across-partitions) enabled, eligible multi-partition commits can return before the final decision is written. Check `kahuna.durable_tx.staged_gate` for `verdict=entered` to confirm that the workload used this path. Measure reads immediately after commit as well. They can wait for the decision.

## Request Frames

When several key/value requests are already waiting on one stream, the .NET client sends them in one gRPC message and the server answers them together. This reduces transport overhead, and a request isn't held back to fill a frame. Frames cover key/value requests and scripts, and also scans and interactive transaction calls. Lock and sequence requests go one per message.

Frames are on by default. Pass `--no-request-frames` to measure what they contribute.

```bash
kahuna-bench -c http://127.0.0.1:8083 --workload get --durability ephemeral --duration 10
kahuna-bench -c http://127.0.0.1:8083 --workload get --durability ephemeral --duration 10 --no-request-frames
```

## Compare gRPC and Native TCP

Enable a [native listener](/docs/server-configuration/#native-client-listeners) on each test node. Pass the same gRPC URLs for both runs. The native run discovers the separate TCP addresses from those nodes.

```bash
kahuna-bench -c "$ENDPOINTS" --workload get --transport grpc
kahuna-bench -c "$ENDPOINTS" --workload get --transport native
```

Use `native-protobuf` to measure native TCP with protobuf envelopes for single-key sets and gets. The `native` mode uses the binary layout for those operations when eligible. The tool prints native and gRPC fallback counts per endpoint. A native run exits with status 2 if it sends zero native requests or falls back to gRPC because a node has no native endpoint.

Keep the server's [thread pool minimum](/docs/server-configuration/#workers-and-runtime) fixed across runs. The current default uses the .NET runtime minimum. Older servers used 256 worker threads as the minimum, which can affect throughput during bursts.

## Routing

`kahuna-bench` uses the same [leader-aware routing](/docs/client-routing/) as `Kahuna.Client`, and the report header prints the mode in effect: `Learned (auto)` with several endpoints, `RoundRobin (auto)` with one.

Force a mode to measure the cost of forwarded requests.

```bash
kahuna-bench -c "$ENDPOINTS" --workload get --routing roundrobin --duration 60
kahuna-bench -c "$ENDPOINTS" --workload get --routing learned --routing-counters --duration 60
```

`--routing-counters` proves the mode is in use. Few cache hits in a `learned` run mean the working set is larger than `RouteCacheCapacity`. A rising `hints_rejected[endpoint_rejected]` means the servers advertise endpoints this process cannot dial; map them with `--routing-endpoint-map`.

## What It Does Not Do

`kahuna-bench` is a load generator. It does not check correctness and it does not profile the server. For correctness under faults, see the [Kahuna Jepsen suite](https://github.com/kahunakv/kahuna-jepsen), which tests all building blocks and membership changes with fault injection.
