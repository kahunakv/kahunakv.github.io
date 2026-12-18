# Batched Point and Range Probes

When an embedding host or storage integration needs many related keys or bounded ranges at once, a batched probe reads them with fewer hand-offs between [actors](/docs/glossary/#actor) and the backend scheduler. One get or scan for each item needs more hand-offs. Use `IKahuna.LocateAndTryProbeMany` and `IKahuna.LocateAndTryProbeManyRanges`. These are server and embedded APIs with inter-node gRPC support. They aren't new methods on `Kahuna.Client` or the TypeScript SDK.

A **point probe** returns the ordinary get outcome for each requested key. A **range probe** returns one ordinary bounded range page per seek. Both preserve input order and can optionally acquire Shared transaction locks as part of the read. Inspect each result. A batch can contain successful reads and missing keys together, and also refusals and held locks.

## Point Reads

```csharp
using Kahuna.Server.KeyValues;
using Kahuna.Shared.KeyValue;
using Kommander.Time;

KeyValueProbeResult[] results = await kahuna.LocateAndTryProbeMany(
    transactionId: HLCTimestamp.Zero,
    readTimestamp: HLCTimestamp.Zero,
    keys: new[] { "orders/100", "orders/200" },
    lockMode: KeyValueProbeLock.None,
    expiresMs: 0,
    durability: KeyValueDurability.Persistent,
    cancellationToken: cancellationToken);

for (int i = 0; i < results.Length; i++)
    Console.WriteLine($"Item {i}: {results[i].Type}, locked={results[i].Locked}");
```

Keys must belong to one key space, determined by the portion before the last `/`. Keys that don't contain `/` are individual key spaces. Each of them can only be probed alone, and that probe can't take locks. All items share durability and the requested read timestamp. A point result exposes these properties: `Type`, `Entry`, `HolderTransactionId`, `Locked`.

The router groups requests by [partition](/docs/glossary/#partition), retains order within each group, and combines remote work per leader. A split key space can therefore involve several actors and leaders. Point visibility and transaction pins follow the same rules as single gets; batching does not establish a cluster-wide atomic snapshot. Use the [transaction read rules](/docs/distributed-keyvalue-store/read-and-lock-semantics/) to choose latest or fixed-timestamp reads.

## Bounded Range Reads

```csharp
KeyValueProbeRangeResult[] pages = await kahuna.LocateAndTryProbeManyRanges(
    transactionId: HLCTimestamp.Zero,
    readTimestamp: HLCTimestamp.Zero,
    prefix: "orders/",
    seeks: new[]
    {
        new KeyValueProbeRange("orders/100", true, "orders/199", true, 16),
        new KeyValueProbeRange("orders/200", true, "orders/299", true, 16)
    },
    lockMode: KeyValueProbeLock.None,
    expiresMs: 0,
    durability: KeyValueDurability.Persistent,
    cancellationToken: cancellationToken);
```

Each seek has start and end keys and inclusivity flags, with a positive limit. Null bounds are open. A result exposes these properties: `Type`, the ordered `Items`, `HasMore`, `ResumeKey`, `HolderTransactionId`, `Locked`. `HasMore` is per seek: resume through the normal range-scan path after `ResumeKey`, **exclusive**, keeping the original prefix and end bound. A null resume key with `HasMore` means start again at the seek's original start bound. Use an explicit fixed read timestamp from the outset if continuation must retain that historical view.

A partition-local range-probe handler reads its seeks at one read instant. The router can split a batch across partitions; a seek spanning partition boundaries uses the ordinary range-lock and page paths. It doesn't use the single-actor optimization. That fallback does not make cross-partition work one actor turn or one global read instant. A replay of such a spanning seek returns `MustRetry`. It doesn't take new locks.

## Shared Locks and Partial Results

`KeyValueProbeLock.Shared` requires a nonzero transaction identity and a nonnegative [lease](/docs/glossary/#lease). A point key uses Shared bounds `[key,key]`; a range seek locks its requested bounds, and not only its returned rows. In the actor path, the lock grant and the initial read occur in the same turn. These are the usual leader-local transaction range locks. Their renewal and compatibility rules, and their failure limits, are the same.

Within each partition group, the first **lock-acquisition refusal** stops further work in that group. Earlier items retain their results and locks. The refused item shows the refusal and the holder. Later items return `MustRetry`, and they don't get locks or values. Other partition groups can already have succeeded. A read refusal after a successful lock does not imply release: `Locked` can remain true even if the read returned `MustRetry`. Do not treat a partially refused batch as an automatic rollback.

Registered transaction probes use `coordinatorKey` and `operationId` as one coordinator operation. Completion records confirmed latest-read observations and acquired locks for validation and cleanup. Yielding sessions reject Shared predicate locks. If completion cannot be confirmed, results become `MustRetry` while retaining lock flags; retry the same operation identity to recover its registration.

A completed operation replay reads again, but it doesn't fold a new read set. For locking probes, it renews only the exact Shared bounds that the transaction owns. It doesn't acquire additional locks. A missing lock returns `MustRetry` and does not stop later replay items. `SharedReentryOnly` implements this internal replay mode; registered callers cannot request it directly. A replay is not a cached copy of the original values.

Lock-grant term proofs also apply. If no routing key can represent a granted range on its partition, the server logs a warning that the grant cannot supply leadership-change evidence at commit. Do not interpret `Locked=true` as a stronger guarantee than the underlying [transaction lock proof](/docs/distributed-keyvalue-store/read-and-lock-semantics/#detecting-locks-lost-during-failover).

## Limits and Execution Cost

| Core setting | Default | Limit |
|---|---|---|
| `KahunaConfiguration.MaxProbeBatchSize` | `512` | Keys in a point probe or seeks in a range probe. |
| `KahunaConfiguration.MaxProbeRangeEntries` | `65536` | Sum of requested range-seek limits. |

Some requests return `InvalidInput` for their result slots: oversized or mixed-key-space point requests, malformed range requests, locking requests that don't have a transaction. Split large requests to fit. These settings are core configuration fields. They don't have server CLI flags or corresponding `EmbeddedKahunaOptions` fields.

Point probes batch missing-head reads. On RocksDB/SQLite, range probes read the open seeks together in one scheduler operation and merge them in one resume turn per round; seeks needing more source rows continue in later rounds. The memory backend can read and merge inline under a shared inspection budget, then fall back to the scheduler. This reduces hand-offs. It doesn't promise parallel disk reads or constant latency. See [Backend I/O Scheduler](/docs/backend-io-scheduler/) and [Range-Scan Observations](/docs/internals/range-scan-observations/).

## Scheduler Execution

Persistent range pages on the `memory` backend can read and merge on the key/value actor thread while within the scan inspection budget. Work beyond that budget resumes through the [backend read scheduler](/docs/backend-io-scheduler/), releasing the actor between rounds. RocksDB and SQLite pages continue on the read pool. `kahuna.scan.pages_read_on_actor_total` and `kahuna.scan.pages_read_on_scheduler_total` distinguish those backend page paths.

Range probes follow the same split, as described in [Limits and Execution Cost](#limits-and-execution-cost); they do not parallelize reads within the partition. Explicit end bounds also reach the storage backends and the unflushed overlay. This means that bounded seeks don't need to read a full page beyond their requested key interval.

Backend schedulers are owned by `KahunaManager` and stop after the actor system drains. That order lets in-flight backend I/O finish cleanly during shutdown. Otherwise, the I/O would fail because the shared Raft scheduler already stopped.
