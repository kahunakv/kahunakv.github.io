# Embedded Kahuna Node

Kahuna normally runs as a separate server that applications reach over the network. An embedded node executes the same engine in your .NET process. You don't install a server or open a port, and operations don't make network calls.

Embed Kahuna when only your process needs the data. Run [Kahuna Server](/docs/server-installation/) when other applications or processes must share it. An embedded node doesn't expose a REST or external gRPC endpoint. This means that other processes can't connect to it.

These are typical uses.

- **Integration tests** that need real Kahuna behavior, for example transactions and [Raft](/docs/glossary/#raft) replication, without Docker or a running cluster. [`EmbeddedKahunaCluster`](#in-memory-embedded-cluster) starts several nodes in one process. This means that tests can also cover elections and failover.
- **Local tools and single-process applications** that want Kahuna's transactional key/value engine as a library.
- **Browser and WebAssembly hosts**, through the [thread-free build](#thread-free-browserwasm-mode).

`EmbeddedKahunaNode` starts a single-node Kahuna engine in the current .NET process, without the ASP.NET server or Kestrel.

```csharp
using System.Text;
using Kahuna;
using Kahuna.Shared.KeyValue;
using Kommander.Time;

await using var node = new EmbeddedKahunaNode(new()
{
    Storage = "memory",
    WalStorage = "memory",
    InitialPartitions = 1
});

await node.StartAsync();
await node.WaitForLeaderForKeyAsync("tenant/table/key-a");

byte[] value = Encoding.UTF8.GetBytes("value-a");

await node.Kahuna.LocateAndTrySetKeyValue(
    transactionId: HLCTimestamp.Zero,
    key: "tenant/table/key-a",
    value: value,
    compareValue: null,
    compareRevision: -1,
    flags: KeyValueFlags.Set,
    expiresMs: 0,
    durability: KeyValueDurability.Persistent,
    cancellationToken: CancellationToken.None
);
```

## API

```csharp
public sealed class EmbeddedKahunaNode : IAsyncDisposable
{
    public IKahuna Kahuna { get; }
    public IRaft Raft { get; }

    public EmbeddedKahunaNode(
        EmbeddedKahunaOptions options,
        ILoggerFactory? loggerFactory = null
    );

    public Task StartAsync(CancellationToken cancellationToken = default);
    public Task<string> WaitForLeaderForKeyAsync(string key, CancellationToken cancellationToken = default);
    public ValueTask DisposeAsync();
}
```

`node.Kahuna` exposes the core `IKahuna` API. Its `LocateAndTryGetValue` now returns `ValueTask<(KeyValueResponseType, ReadOnlyKeyValueEntry?)>`: ordinary `await` calls remain valid, but adapters requiring a `Task` must convert with `.AsTask()`. Consume each returned `ValueTask` once. This change does not affect the network client's `KahunaClient.GetKeyValue` API.

### Interactive Transaction Client Leases

A client lease lets an embedded host keep a long transaction timeout while releasing locks sooner if the caller goes away. The caller can enter through one node while its session lives on another. If the caller's node stops, the session's node can detect the silence before the transaction times out.

Set `ClientLeaseMs` in `KeyValueTransactionOptions` when calling `LocateAndStartTransaction`. A value of zero or less disables the lease, which is the default. The server caps the lease at the effective transaction timeout. Renewals and transaction operations count as client activity. Renew open sessions well before the lease expires, including during idle periods. A paused or disconnected caller can lose its session.

For example, set `Timeout = 120_000` and `ClientLeaseMs = 15_000`, and renew the open handles every five seconds. Pass them as an `IReadOnlyList<TransactionHandle>` to `node.Kahuna.LocateAndRenewTransactionLeases(handles, cancellationToken)`. The method batches renewals by node and returns one result per handle in input order.

| Result | Meaning |
|--------|---------|
| `Extended` | The open session acknowledged the renewal. Sessions with the lease disabled can also return this result. |
| `DoesNotExist` | The session is no longer open. Use the same handle to resolve an uncertain commit or rollback. |
| `MustRetry` | The renewal could not be confirmed, for example when a peer is unreachable or doesn't support lease renewal. Retry within the lease window. |
| `Errored` | The handle is empty. |

`node.Kahuna.GetLocalTransactionSessions()` returns a diagnostic snapshot of the sessions hosted by that node. It includes the effective timeout and lease, the time since the last caller activity, and the entry node endpoint when available. Query each node for a cluster-wide view. The sweeper logs lease expirations at Warning and increments `kahuna.transactions.client_lease_reaps`. For cleanup timing, see [Abandoned Sessions and Reaping](/docs/architecture/distributed-transactions/#abandoned-sessions-and-reaping).

## In-Memory Embedded Cluster

`EmbeddedKahunaCluster` starts several full Kahuna nodes in one process. Each member has a separate storage and Raft log, with separate [actors](/docs/glossary/#actor) and [partition](/docs/glossary/#partition) leadership. The members communicate through in-memory Kahuna and Raft transports. Sockets aren't opened, but replication and elections work as in a real cluster, and so do failover and catch-up.

Use it for integration tests and deterministic failure scenarios.

```csharp
await using EmbeddedKahunaCluster cluster =
    await EmbeddedKahunaCluster.CreateInMemoryAsync(
        3,
        new EmbeddedKahunaOptions
        {
            NodeName = "demo",
            Storage = "memory",
            WalStorage = "memory",
            InitialPartitions = 2
        },
        loggerFactory,
        cancellationToken
    );

EmbeddedKahunaNode node = cluster.GetNode(1);

int leader = await cluster.GetLeaderIndexAsync(0, cancellationToken);
await cluster.StopNodeAsync(leader);
await cluster.RestartNodeAsync(leader, cancellationToken);
```

`CreateInMemoryAsync` copies the base options for each member.

- It assigns node IDs `1..N`.
- It names the members `{NodeName}-{id}`.
- It assigns ports from `Port + index`, or from `7000 + index` when `Port` is `0`.

Storage and WAL must both be `memory`. A restarted member starts empty and catches up from the others.

The cluster has these operations.

| API | Purpose |
|-----|---------|
| `GetNode(index)` | Return a running embedded node. |
| `GetLeaderIndexAsync(partitionId)` | Poll until a running member believes it leads the partition. Treat the result as a routing hint during failover. |
| `StopNodeAsync(index)` | Stop a member as if its host crashed. Other members elect new leaders. |
| `RestartNodeAsync(index)` | Recreate a stopped member under the same endpoint and let it catch up. |
| `BlockLink(from, to)` / `BlockLinkBothWays(a, b)` | Drop in-memory traffic between members for partition tests. |
| `IsolateNode(index)` | Cut one member off from all other members. The member continues to operate. |
| `UnblockLink`, `UnblockLinkBothWays`, `UnblockAllLinks` | Restore blocked in-memory links. |

During failover, forwarded calls can fail with `KahunaServerException` or return `MustRetry` until a new leader is elected. Retry through the normal client or test harness path.

## Thread-Free Browser/WASM Mode

Kahuna also ships a thread-free embedded build for hosts that can't create threads, especially `browser-wasm` with `WasmEnableThreads` disabled. To select that build, target `net10.0-browser` or `net11.0-browser`.

```xml
<Project Sdk="Microsoft.NET.Sdk.WebAssembly">
  <PropertyGroup>
    <TargetFramework>net10.0-browser</TargetFramework>
    <RuntimeIdentifier>browser-wasm</RuntimeIdentifier>
    <WasmEnableThreads>false</WasmEnableThreads>
  </PropertyGroup>
</Project>
```

Thread-free mode uses Kommander's host-pumped scheduler and supports only in-memory storage and WAL. These features aren't included.

- The ASP.NET Core server surface
- External gRPC and REST listeners
- RocksDB and SQLite
- Socket-based inter-node communication

Use `EmbeddedKahunaNode` or `EmbeddedKahunaCluster` with `Storage = "memory"` and `WalStorage = "memory"`.

```csharp
await using EmbeddedKahunaNode node = new(new EmbeddedKahunaOptions
{
    Storage = "memory",
    WalStorage = "memory",
    InitialPartitions = 1
}, loggerFactory);

await node.StartAsync(cancellationToken);
```

Keep host code fully asynchronous. Blocking waits such as `.Result` or `GetAwaiter().GetResult()` can stall a single-threaded WebAssembly runtime. Avoid console loggers that start a background thread.

In a browser cluster, all nodes and timers share one event loop. You should use the embedded Raft timing defaults unless you measured the heartbeat gaps. To get metrics under WebAssembly, set `MetricsSupport = true`. `System.Diagnostics.Metrics` is commonly disabled by default there.

Kahuna's REST and persistence JSON paths use source-generated metadata. This means that trimmed and reflection-disabled WebAssembly builds don't need reflection-based JSON serialization for Kahuna payloads.

## Options

Options are properties of `EmbeddedKahunaOptions`. The groups follow [Server Configuration](/docs/server-configuration/); where a server flag exists, its section explains the same setting. Embedded names and units can differ from the server flags, and so can some defaults.

### Node Identity

Related server flags: [Cluster Identity and Discovery](/docs/server-configuration/#cluster-identity-and-discovery).

| Option | Default | Description |
|--------|---------|-------------|
| `NodeName` | `embedded-1` | Logical node name. |
| `NodeId` | `1` | Raft node identifier. |
| `Host` | `localhost` | Must be a concrete host. `*` isn't allowed. |
| `Port` | `0` | Not used by in-memory communication, but it is part of the Raft configuration. |
| `InitialPartitions` | `1` | Number of Raft partitions. |
| `JoinExistingSeeds` | `null` | Seed endpoints for joining an existing embedded cluster through the cluster constructor. Null or empty boots from the configured discovery roster. |

### Storage and WAL

Related server flags: [Storage and WAL](/docs/server-configuration/#storage-and-wal).

| Option | Default | Description |
|--------|---------|-------------|
| `Storage` | `memory` | Key/value storage backend. Values: `memory`, `sqlite`, `rocksdb`. |
| `StoragePath` | empty | Storage directory for persistent backends. |
| `StorageRevision` | generated | Storage revision name. Keep stable when reopening persisted state; it also determines the automatic receive-staging directory. |
| `WalStorage` | `memory` | Raft WAL backend. Values: `memory`, `sqlite`, `rocksdb`. |
| `WalPath` | empty | WAL directory for persistent backends. |
| `WalRevision` | generated | WAL revision name. |
| `WalSyncWrites` | `true` | Require synchronous durable writes for RocksDB or SQLite WAL storage. |
| `StorageProviders` | `StorageProviders.CreateDefault()` | Storage engines the node can open by type name for `Storage` and `WalStorage`. The default registers Kahuna's own engines; register other engine types here before constructing the node. |
| `ExtensionOptions` | empty map | Engine-specific settings passed to each provider's `PersistenceBackendContext` or `WalContext`. See [Custom Storage Engines](/docs/storage/custom-storage-engines/). |
| `RaftWalShardWriteBufferSizeMb` | `null` | RocksDB Raft WAL shard memtable size in MiB. Null uses Kommander's default. Applies only when `WalStorage` is `rocksdb`. |
| `RaftWalShardMinWriteBufferNumberToMerge` | `null` | Immutable memtables merged into one RocksDB WAL shard flush. Null uses Kommander's default. |
| `RaftWalShardMaxWriteBufferNumber` | `null` | Maximum mutable plus immutable memtables per RocksDB WAL shard. Null uses Kommander's default. |
| `RaftWalShardLevel0FileNumCompactionTrigger` | `null` | Level-0 file count that triggers compaction for RocksDB WAL shard column families. Null uses Kommander's default. |
| `RaftWalShardLevel0SlowdownWritesTrigger` | `null` | Level-0 file count at which RocksDB starts slowing WAL writers. Null uses Kommander's default. |
| `RaftWalShardLevel0StopWritesTrigger` | `null` | Level-0 file count at which RocksDB stops WAL writers. Null uses Kommander's default. |
| `RaftWalShardMaxBytesForLevelBaseMb` | `null` | RocksDB `max_bytes_for_level_base` for WAL shard column families, in MiB. Null uses Kommander or RocksDB defaults. |
| `RaftWalShardUniversalCompaction` | `null` | Selects universal compaction for RocksDB WAL shard column families when set to `true`; null uses Kommander's default. |
| `RocksDbSharedMemoryEnabled` | `false` | Share one RocksDB block cache and write-buffer manager between the key/value backend and Raft WAL when both use RocksDB. |
| `StorageSharedCacheMb` | `0` | Cache budget in MiB shared by the store and WAL. Required above 0 for shared RocksDB memory. |
| `StorageSharedMemtableBudgetMb` | `0` | Shared memtable budget in MiB, part of the shared cache when present. Required above 0 for shared RocksDB memory. |
| `StorageCompactionRateBytesPerSec` | `0` | Throughput budget for materialized store flush and compaction writes; 0 is unlimited. |
| `StorageMaxBackgroundCompactions` | `0` | Maximum concurrent materialized store compactions; 0 uses the backend default. |
| `RocksDbDirectReads` | `true` | Read RocksDB SST files with direct I/O. The RocksDB block cache is then the primary read cache. Applies only when `Storage` is `rocksdb`. |
| `RocksDbStepOverDeadRuns` | `true` | [Skip eligible delete records](/docs/storage/overview/#range-scans-over-deleted-keys) during paginated RocksDB range scans. |
| `RocksDbStatistics` | `false` | Enable RocksDB internal statistics collection, with LOG dumps each 60 seconds. Useful for tuning or diagnosis, but it adds per-operation overhead. Applies only when `Storage` is `rocksdb`. |

To limit RocksDB memory across both the embedded key/value backend and Raft WAL, enable shared RocksDB memory. Set both storage layers to RocksDB.

```csharp
EmbeddedKahunaOptions options = new()
{
    Storage = "rocksdb",
    WalStorage = "rocksdb",
    RocksDbSharedMemoryEnabled = true,
    StorageSharedCacheMb = 512,
    StorageSharedMemtableBudgetMb = 128,
    RocksDbDirectReads = true,
    RocksDbStatistics = false
};
```

RocksDB uses these shared budgets only when both storage layers are `rocksdb` and `RocksDbSharedMemoryEnabled` is true. Custom providers can read the shared budgets and compaction settings from their context. The older `RocksDbSharedMemoryBudgetMb` and `RocksDbSharedMemtableBudgetMb` properties remain as obsolete aliases.

### Workers and Runtime

Related server flags: [Workers and Runtime](/docs/server-configuration/#workers-and-runtime).

| Option | Default | Description |
|--------|---------|-------------|
| `LocksWorkers` | `0` | Lock actors per durability ring. `0` auto-sizes to `max(32, CPU cores * 4)`. |
| `KeyValueWorkers` | `0` | Key/value actors per durability ring. `0` auto-sizes to `max(32, CPU cores * 4)`. |
| `BackgroundWriterWorkers` | `1` | Background persistence worker count. |
| `SequencerWorkers` | `0` | Sequence actors. `0` auto-sizes to `max(8, CPU cores)`. |
| `SequencerBlockSize` | `1000` | Values reserved from one durable sequence record per compare-and-set (CAS) for sequences that don't set a block size. Larger blocks reduce storage traffic but can leave larger gaps if an abandoned block is not fully issued. |
| `SequencerIdempotencyRetentionMax` | `256` | Maximum keyed sequence-reservation idempotency entries retained per sequence record. A non-positive value disables the count cap. |
| `SequencerIdempotencyRetentionTtl` | `10 minutes` | Window in which retrying a keyed sequence reservation replays the same allocation. `TimeSpan.Zero` disables age pruning. |
| `SequencerMaxSequencesPerActor` | `10000` | Maximum sequence records that one sequence actor has in memory before it evicts least-recently-used records and abandons their reserved blocks. A non-positive value leaves residency unbounded. |
| `SequencerBlockLease` | `5 seconds` | Maximum time a reserved sequence block can be served from memory before revalidation against the durable record. Safe sequence updates wait this long and refuse allocations during the wait. A non-positive value disables revalidation and sequence updates. |
| `BackendReadIOThreads` | `4` | Size of the dedicated Kahuna backend read pool for point gets and scans, and other backend reads. Separate from the Raft WAL read pool. |
| `BackendWriteIOThreads` | `1` | Dedicated Kahuna backend writer pool size for background batch writes and pruning. |
| `BackendReadQueueDepth` | `4096` | Per-partition pending queue depth for the backend read scheduler. |
| `ScanPageRetryBudgetMs` | `5000` | Maximum retry window for one range-scan page that returns retryable state repeatedly before the scan fails loudly with a retryable server error. |
| `Functions` | empty registry | User-defined script functions callable by this embedded node. Register functions before constructing the node. |
| `FunctionSlowWarnMs` | `50` | Logs a warning when a user-defined function takes longer than this many milliseconds. `0` disables the warning. |
| `OutOfMemoryRestartBreakerThreshold` | `3` | Early-recovery OOM exits under the same heap limit before withholding candidacy/readiness on the next start. `0` disables the breaker. See [recovery steps](/docs/snapshot-and-raft-recovery/#repeated-out-of-memory-restarts). |
| `FailFastOnOutOfMemory` | `true` | Fail fast on `OutOfMemoryException` so an orchestrator can restart the embedded process. When disabled, Kahuna records the fatal fault and shows an unhealthy state through health surfaces that expose the core state. |

### Transactions, Admission, and Scripts

Related server flags: [Workers and Runtime](/docs/server-configuration/#workers-and-runtime).

| Option | Default | Description |
|--------|---------|-------------|
| `SessionOwnedIntentCeilingMs` | `0` | Maximum age for session-owned write intents and no-expiry range locks after their owner disappears. `0` derives the ceiling from the transaction timeout and related timers. Prepared durable intents are exempt. |
| `StagedBaseFenceRetentionMs` | `600000` | How long the prepared-intent store remembers recently committed heads for validated-base fencing. Keep this above the longest transaction lifetime allowed by the deployment. Use the same value on all nodes when `OnePhaseApplyTimeValidation` is enabled. |
| `CommittedHeadLedgerMaxEntries` | `500000` | Soft budget of committed heads per partition. Exceeding it shortens the validation horizon, which can refuse older transactions; `0` disables the budget. Must match across replicas with apply-time validation enabled. See [ledger bounds](/docs/internals/transaction-lifecycle/#committed-head-ledger-budget). |
| `OnePhaseApplyTimeValidation` | `false` | Allows eligible read-modify-write and read-carrying durable transactions to use the one-phase fast path in multi-process Raft groups by validating their reads and bases at apply time against the replicated committed-head ledger. Enable only after all nodes in the group support the ledger and gate. |
| `DefaultTransactionTimeout` | `5000` | Default transaction timeout in milliseconds. |
| `KeyScopedApplyWait` | `true` | Let eligible named-key reads, staged writes, locks and commit checks proceed when pending entries can't affect their keys. Set `false` to wait for partition-wide application. |
| `MaxTransactionTimeout` | `300000` | Maximum admitted interactive transaction timeout in milliseconds. Caller-provided timeouts are clamped to this bound. |
| `MaxIntentWaitMs` | `1000` | Cap in milliseconds on opt-in transactional read waits behind foreign intents. Nonpositive disables waiting. |
| `MaxParkedReadsPerKey` | `64` | Maximum waiting reads per key; additional reads use ordinary read semantics. |
| `MaxParkedReadsPerActor` | `4096` | Maximum waiting reads across a key/value actor's keys; additional reads use ordinary read semantics. |
| `MaxConcurrentTransactions` | `0` | Script transactions that may execute concurrently before further ones queue and start in priority order. `0` disables the script admission gate. |
| `MaxConcurrentSessions` | `0` | Interactive transaction sessions that may be open concurrently before further ones queue and start in priority order. `0` disables the session admission gate. |
| `TransactionPriorityReservedSlots` | `0` | Slots out of each transaction concurrency ceiling that only `High` and `Critical` transactions may occupy. |
| `TransactionPriorityAgingThreshold` | `1000` | Milliseconds a queued transaction waits to gain one effective priority level. `0` disables aging. |
| `TransactionPriorityMaxQueued` | `4096` | Callers that may wait for an admission slot per gate before further ones receive `AdmissionRefused`. `0` makes the queue unbounded. |
| `DefaultAdmissionWaitMs` | `5000` | Admission wait used when the caller does not specify one. |
| `MaxAdmissionWaitMs` | `30000` | Maximum admission wait allowed by the embedded node. Caller-supplied waits are clamped to this value. |
| `StagedWriteIntentLeaseMs` | `15000` | Lease for staged writes before the commit probe. A successful probe protects the original intent through commit; cleanup or the session-owned ceiling bounds the hold. |
| `ScriptActorTurns` | `true` | Let eligible auto-commit scripts over one ephemeral key execute in one actor turn. |
| `FusedEphemeralFinalize` | `true` | Let a transaction whose complete write set is one ephemeral key finalize in one actor turn. |
| `ScriptCacheExpiration` | `1 minute` | How long parsed scripts stay cached. |
| `MaxScriptLength` | `65536` | Largest transaction script accepted, in bytes. Oversized scripts are refused before parsing. |
| `MaxScriptDepth` | `256` | Deepest transaction script syntax tree accepted. This bounds parser and evaluator stack use. |
| `TransactionOutcomeRetentionMax` | `10000` | Strict maximum retained terminal transaction outcomes. A non-positive value disables best-effort outcome retention. |
| `TransactionOutcomeRetentionTtl` | `5 minutes` | Age window for retained terminal transaction outcomes. A non-positive value disables age-based removal. |

### Client Request Limits

These options configure public REST/gRPC entry points; direct embedded operations don't inherit these request limits. Snapshot-hold bounds also apply to in-process hold calls. See [Key/Value Request Limits](/docs/distributed-keyvalue-store/request-limits/). `0` disables each bound.

| Option | Default | Description |
|--------|---------|-------------|
| `MaxKeyBytes` | `16384` | Maximum UTF-8 key bytes on client writes and transaction lock acquisition. |
| `MaxValueBytes` | `4194304` | Maximum value or compare-value bytes on client writes. |
| `MaxBatchItems` | `20000` | Maximum items in a client batch call. |
| `MaxTransactionMutations` | `20000` | Separate written-key and acquired-lock limits in client-started transactions. |
| `SnapshotHoldMaxLeaseMs` | `86400000` | Maximum requested lease on snapshot-hold acquire and renew. |
| `SnapshotHoldMaxPerHolder` | `4096` | Maximum registered snapshot holds per holder. |
| `SnapshotHoldMaxTotal` | `65536` | Maximum registered snapshot holds cluster-wide. |
| `AdminApiKeyFile` | `""` | Admin key file path. A custom HTTP/gRPC host must also [register the gate](/docs/admin-operations-authorization/#custom-hosts). |

### Caching and Collection

Related server flags: [Workers and Runtime](/docs/server-configuration/#workers-and-runtime).

| Option | Default | Description |
|--------|---------|-------------|
| `RevisionsToKeepCached` | `4` | Number of key revisions to keep cached in memory. |
| `TrimFlushedRevisions` | `false` | Trim persistent archived revisions after backend flush, retaining unflushed revisions and the snapshot-hold boundary. Historical reads may fall back to disk more often. |
| `PinnedValuePayloads` | `false` | Copy qualifying committed payloads to the pinned object heap; trades allocation/copy work for less GC relocation. |
| `PinnedValuePayloadMinBytes` | `256` | Minimum payload size for pinned allocation when enabled. |
| `CacheEntryTtl` | `5 minutes` | Age threshold used by lock cleanup and legacy cleanup paths. Key/value LRU eviction is budget-based. |
| `CacheEntriesToRemove` | `1000` | Maximum entries removed by cleanup paths that use this cap. Key/value collection uses `CollectBatchMax`. |
| `CollectionInterval` | `60 seconds` | Interval for cache collection and eviction checks. |
| `MaxEntriesPerActor` | `50000` | Maximum cached entries per actor before collection pressure applies. |
| `MaxBytesPerActor` | `268435456` | Approximate maximum cached bytes per actor before collection pressure applies. |
| `CollectBatchMax` | `1000` | Maximum number of entries evicted in one collection pass. |
| `RevisionRetention` | `4` | Recent revisions per key in memory. Persistent history can be read from disk. Ephemeral history older than this doesn't have a disk copy. |
| `DirtyObjectsWriterDelay` | `1000` | Delay between dirty object writer flush passes, in milliseconds. Longer values can increase batching but keep dirty persistent entries pinned in memory longer. |
| `CheckpointInterval` | `30 seconds` | Minimum checkpoint cadence for dirty partitions after flushes. Shorter intervals advance WAL compaction sooner; longer intervals reduce checkpoint churn. |

### Durable Transactions

Use `EmbeddedKahunaOptions` to configure [durable transaction finalization](/docs/server-configuration/#durable-transaction-finalization). The same [upgrade requirements](/docs/internals/durable-settlement/#rolling-upgrades) apply to embedded replicas.

Point set, delete, and extend through `IKahuna` return `KeyValueWriteAnswer`. Its `RecordAnchorKey` can be present after a registered persistent transaction write. The result still deconstructs into response type, revision, and last-modified timestamp. Rebuild integrations that implement `IKahuna` and update methods that declare the old tuple return type.

Related server flags: [Durable Transaction Retention](/docs/server-configuration/#durable-transaction-retention).

| Option | Default | Description |
|--------|---------|-------------|
| `CompletionReceiptRetentionTtl` | `10 minutes` | Age after which orphaned durable completion receipts can be dropped once their transaction record has already been reclaimed. |
| `DurableDecisionOutstandingMax` | `100000` | Maximum outstanding undecided canonical durable transaction records admitted by this node. Completed records do not count against this budget. |
| `DurableDecisionDeadlineFloorMs` | `5000` | Lower clamp for the durable transaction decision-deadline margin. |
| `DurableDecisionDeadlineCeilingMs` | `60000` | Upper clamp for the durable transaction decision-deadline margin. |
| `DurableDecisionDeadlineMaxExtensions` | `8` | How many times one finalize attempt may renew its decision-deadline lease while it waits productively, for example on settlement of a decided predecessor. This prevents slow settlement from turning a healthy commit into a presumed abort. `0` disables renewal. |
| `AbandonedFinalizeGraceMs` | `15000` | Grace in milliseconds after an unresolved durable commit or rollback returns `MustRetry`. Set it above the longest pause between finalization retries. `0` disables early cleanup. |
| `DurableRecordRetentionMax` | `200000` | Maximum retained terminal durable transaction records per node before older records are reclaimed early. A non-positive value disables the count budget. |
| `DurableRecordRetentionMaxBytes` | `268435456` | Estimated heap-byte budget for terminal durable transaction records plus completion receipts. A non-positive value disables the byte budget. |
| `DurableRecordRetentionHeapPressure` | `0.85` | Managed-heap load ratio above which terminal records older than the retention floor are reclaimed aggressively. A non-positive value disables this pressure valve. |
| `DurableRecordRetentionFloor` | `90 seconds` | Minimum age below which terminal durable records aren't reclaimed early by size or heap-pressure budgets. |
| `DurableMaintenanceInterval` | `5 seconds` | Tick interval for prepared-intent recovery and durable record-retention sweeps. `TimeSpan.Zero` uses `CollectionInterval`. |
| `DurableRecordGcMaxPerPass` | `4096` | Maximum terminal transaction records reclaimed in one retention sweep batch. |
| `DurableStagedCommit` | `false` | [Commit across partitions in one round](/docs/internals/transaction-lifecycle/#staged-commit-across-partitions) when eligible. Requires `OnePhaseApplyTimeValidation` and `DurableDeferredSettlement`. Upgrade all replicas first. |
| `DurableDeferredSettlement` | `true` | Allow a successful commit to return before the replicas install the values and remove prepared intents. |
| `DurableMaterializeOnResolve` | `true` | Install values from local prepared intents during settlement apply, before removing them. Overrides by-reference materialization; enable only after all replicas support this encoding. See [Durable Settlement](/docs/internals/durable-settlement/). |
| `DurableMaterializeByReference` | `true` | Materialize committed durable transactions with a value-free record that references the prepared intent already held by each replica. Set `false` only during mixed-version rollouts from builds that cannot apply `MaterializeIntent`. |
| `DurablePreparedIntentMaxCount` | `500000` | Resident prepared-intent count bound for durable transactions. A non-positive value disables the count bound. |
| `DurablePreparedIntentMaxBytes` | `1073741824` | Resident prepared-intent value-byte bound for durable transactions. A non-positive value disables the byte bound. |

### Key/Value Watch and History

Related server flags: [Key/Value Watch and History](/docs/server-configuration/#keyvalue-watch-and-history). See [Watch Persistent Key Changes](/docs/distributed-keyvalue-store/watches/).

| Option | Default | Description |
|--------|---------|-------------|
| `CommitAdmissionLagMs` | `0` | Milliseconds a commit timestamp may trail the log entry that carries it. A positive value enables watch progress watermarks and resume; `0` allows live watches only. Use the same value on all nodes, and only when all nodes understand it. |
| `HistoryHoldMaxLeaseMs` | `86400000` (one day) | Longest lease a history hold may request. `0` removes the bound. |
| `HistoryHoldMaxPerHolder` | `4096` | Maximum history holds one holder may register. `0` removes the bound. |
| `HistoryHoldMaxTotal` | `65536` | Maximum history holds in the registry. `0` removes the bound. |
| `WatchMaxCapacity` | `65536` | Largest frame capacity a watch may request. |
| `WatchMaxBufferedBytesPerNode` | `1073741824` (1 GiB) | Aggregate watch buffer budget; exceeding it ends the largest-buffered watch. `0` is unbounded. |
| `WatchMaxBufferedBytes` | `67108864` (64 MiB) | Bytes one watch may buffer for a slow reader before it ends with an overflow. |
| `WatchMaxPerNode` | `65536` | Most watches open on the node at once. `0` removes the bound. |
| `WatchMaxPerCall` | `1024` | Most watches one gRPC watch call may hold open. `0` removes the bound. |
| `WatchMaxConcurrentReplays` | `64` | Most watch replays (one per resumed partition) the node does at once. `0` removes the bound. |
| `TransactionOriginTags` | `false` | Keep a transaction's origin label in its prepared intents so watch events carry it. Enable only when all nodes understand it. |

### Key/Value Write Coalescing

Related server flags: [Key/Value Write Coalescing](/docs/server-configuration/#keyvalue-write-coalescing).

| Option | Default | Description |
|--------|---------|-------------|
| `KeyValueWriteLingerMs` | `1` | Delay from the oldest queued persistent partition write before a partition batch is proposed. `0` dispatches an idle partition immediately. |
| `KeyValueWritePostCompletionHoldMs` | `0` | Optional hold after a partition batch completes before the next sub-threshold batch is dispatched. This can improve batch density under saturated same-partition write load. |
| `KeyValueWriteMaxBatchItems` | `512` | Maximum log entries selected for one partition write coalescing Raft call. |
| `KeyValueWriteMaxInFlightBatchesPerPartition` | `1` | Maximum coalesced batches a partition may have awaiting Raft results at once. Higher values pipeline quorum waits while preserving FIFO dispatch order. |
| `KeyValueWriteMaxBatchBytes` | `4194304` | Target serialized bytes selected for one partition write coalescing Raft call. |
| `KeyValueWritePreciseWake` | `false` | Use one dedicated timer thread per node for write-path wakes, for example linger wakes. It sleeps whole milliseconds and spins the remainder. |
| `KeyValueWriteFillTargetTrigger` | `false` | Dispatch held/lingering buffers early at the learned submission-count target, with periodic timed probes. |
| `PublishedHeadReads` | `true` | Serve quiet resident latest point gets from immutable published heads after leadership confirmation; fall back to actors whenever guards fail. |
| `KeyValueWriteMaxQueuedItemsPerPartition` | `8192` | Maximum admitted persistent submissions per partition, including writes already in flight. |
| `KeyValueWriteMaxQueuedBytesPerPartition` | `33554432` | Maximum admitted serialized bytes per partition, including writes already in flight. |
| `KeyValueWriteMaxQueueDelayMs` | `1000` | Maximum pre-dispatch wait before a queued write is released as `MustRetry`. |
| `MaxKeyValueWriteAggregatorInboxSize` | `16384` | Ordinary-submission inbox bound per aggregator lane. Control messages are exempt. |
| `PersistenceMaxUnflushedItems` | `1000000` | Maximum committed key/value writes held in memory awaiting background flush before ordinary writes receive retryable backpressure. `0` disables the bound. |
| `PersistenceMaxUnflushedBytes` | `536870912` | Maximum value bytes held in memory awaiting background flush before ordinary writes receive retryable backpressure. `0` disables the bound. |
| `PersistenceWriteStallWarnMs` | `500` | Milliseconds an in-flight backend store write may stay unacknowledged before the node logs a stall warning. `0` disables the log lines; the stall gauge and store-write histogram are always published. |

### Persistent Revision Retention

Related server flags: [Persistent Revision Retention](/docs/server-configuration/#persistent-revision-retention).

| Option | Default | Description |
|--------|---------|-------------|
| `PersistentRevisionRetentionCount` | `0` | Maximum persisted revisions retained per key. `0` disables count-based retention. |
| `PersistentRevisionRetentionAge` | `0` | Maximum persisted revision age. `TimeSpan.Zero` disables age-based retention. |
| `PersistentRevisionCleanupInterval` | `5 minutes` | Minimum interval between full persistent-revision cleanup sweeps. |
| `PersistentRevisionCleanupBatchSize` | `10000` | Maximum revision records deleted per cleanup pass. |
| `PersistentRevisionCleanupOnWrite` | `true` | Queue keys touched by writes for targeted revision cleanup. |
| `RevisionPruneConfirmTimeout` | `1 second` | Catch-up confirmation deadline before destructive revision pruning; timeout skips pruning. Nonpositive values normalize to this default. |
| `RevisionPruneConfirmRetryInterval` | `5 seconds` | Delay before retrying confirmation after a timeout. Nonpositive values normalize to this default. |
| `PersistentRevisionCleanupTimeBudget` | `250 ms` | Wall-clock budget for one targeted persistent revision cleanup pass during a flush cycle. |

Registered [snapshot holds](/docs/distributed-keyvalue-store/snapshot-holds/), including expired holds not yet released or purged, clamp persistent revision cleanup. Until removal, the boundary revision needed by the held timestamp and all newer revisions are retained even if `PersistentRevisionRetentionCount` or `PersistentRevisionRetentionAge` would otherwise remove them.

### Backups and Point-in-Time Recovery

Related server flags: [Backups and Point-in-Time Recovery](/docs/server-configuration/#backups-and-point-in-time-recovery).

| Option | Default | Description |
|--------|---------|-------------|
| `PitrWindow` | `1 hour` | Recoverable WAL history. Values are normalized to more than zero and at most 6 hours. |
| `BaseSnapshotInterval` | `30 minutes` | Intended interval between base checkpoints. It must be positive and no greater than `PitrWindow`. It also contributes to the protected WAL floor. |
| `BackupDir` | empty | Root directory for backup manifests and artifacts. Backup methods on `node.Kahuna` are disabled when empty. |
| `BackupTarget` | `local` | Case-sensitive target registered in `StorageProviders`. `local` uses `BackupDir`; external targets implement `IBackupStorageProvider`. `BackupDir` must be set to enable backups for all targets. |
| `BackupScratchDir` | empty | Local staging directory for backup targets that cannot receive checkpoints directly. Size it for one full backup. |
| `BackupClusterId` | empty | Operator-assigned cluster identity stamped into backup manifests. Use the same value on all nodes. |
| `BackupMacKeyFile` | empty | Path to the HMAC-SHA-256 key file used to authenticate backup manifests. Keep it outside `BackupDir`. |
| `RestoreRoot` | empty | Server-owned root directory that restore targets must be contained within. Setting it enables confined remote restore. |
| `AllowUnconfinedRemoteRestore` | `false` | Allows remote restore without `RestoreRoot`. Use only in trusted administrative environments. |
| `BackupRetentionMaxChains` | `0` | Keep at most this many most-recent backup chains. `0` is unbounded. Retention is off unless at least one retention bound is set. |
| `BackupRetentionMaxAge` | `0` | Delete backup chains whose newest backup is older than this age. `TimeSpan.Zero` is unbounded. |
| `BackupRetentionMaxBytes` | `0` | Keep the most-recent backup chains within this artifact byte budget. The newest chain is always kept. `0` is unbounded. |
| `BackupGcInterval` | `1 hour` | Periodic backup garbage-collection cadence. `TimeSpan.Zero` disables the periodic pass, but GC continues after backups. |
| `BackupCaptureThrottleBytesPerSec` | `0` | Per-capture byte budget for capture work, for example RocksDB image compaction and staged copy. Non-positive is unlimited. |
| `BackupApplyBarrierTimeout` | `30 seconds` | Apply wait for full captures and pre-capture confirmation for coordinated full and composed incremental backups. Non-positive uses the default. |
| `BackupRestoreThrottleBytesPerSec` | `0` | Throughput budget for a restore checkpoint copy. `0` is unlimited. |

### Key-Range Split and Merge

Related server flags: [Key-Range Split and Merge](/docs/server-configuration/#key-range-split-and-merge).

| Option | Default | Description |
|--------|---------|-------------|
| `RangeSplitThreshold` | `1000` | Sampled key count that triggers count-based range splitting. `0` disables this trigger. |
| `RangeSplitMinRangeSize` | `10` | Minimum sampled keys required in each child range. |
| `RangeMergeMinSize` | `10` | Adjacent key ranges smaller than this value can be considered for automatic merging. `0` disables automatic merge. |
| `RangeSplitLoadThreshold` | `0` | Replicated writes per second required for load-based splitting. `0` disables this trigger. |
| `RangeSplitLoadMinQueueDepth` | `8` | WAL backlog required alongside the load threshold. |
| `RangeSplitLoadMinCommitWaitMs` | `0` | Optional commit-wait gate in milliseconds. `0` disables it. |
| `RangeSplitLoadWindow` | `15 seconds` | Time the complete load predicate must remain satisfied. |
| `RangeSplitLoadPollInterval` | `5 seconds` | Frequency of load-based split checks. |
| `RangeSplitLoadImbalanceMax` | `0.8` | Maximum acceptable write fraction assigned to either child. |
| `RangeSplitIndivisibleCooldown` | `5 minutes` | Delay before reconsidering an indivisible range. |
| `RangeSplitSettleWindow` | `10 seconds` | Post-split delay before evaluating either child again. |
| `RangeMoveSettleTimeout` | `10 seconds` | Maximum quiesce wait for in-flight transactions in a moving range before split or merge cutover. |
| `RangeMoveQuiesceTtl` | `30 seconds` | Lifetime of a split/merge write fence. Cutover fails when the window is used up. Minimum 1 second. |
| `RangeMaxRangesPerKeySpace` | `0` | Per-key-space range quota; `0` is unbounded. |

### Leader Balancing

Related server flags: [Raft Leader Balancing](/docs/server-configuration/#raft-leader-balancing).

| Option | Default | Description |
|--------|---------|-------------|
| `EnableLeaderBalancer` | `false` | Enable cross-node load data and leader redistribution. Required with load splitting. |
| `LeaderBalancerReportInterval` | `5 seconds` | Interval between node load updates. |
| `LeaderBalancerInterval` | `30 seconds` | Interval between balancing passes. |
| `LeaderBalancerReportTtl` | `20 seconds` | Maximum accepted load-report age. |
| `MinLeaderStability` | `5 seconds` | Minimum leadership age before transfer. |
| `LeaderBalancerOpsWeight` | `1.0` | Operations-per-second weight in the balancer load score. |
| `LeaderBalancerQueueWeight` | `0.5` | Queue-depth weight in the balancer load score. |

### Replica Placement and Membership

Related server flags: [Replica Placement](/docs/server-configuration/#replica-placement).

| Option | Default | Description |
|--------|---------|-------------|
| `MaxPartitions` | `0` | Maximum data partitions cluster-wide; `0` is unbounded. A positive value must be at least `InitialPartitions`. Set identically on all nodes. |
| `ReplicationFactor` | `0` | Desired voter replicas per partition. `0` means full replication. Prefer odd values such as `3` or `5` in multi-node deployments. |
| `EnablePlacementRebalancer` | `false` | Enable ongoing replica-placement repair and balancing. Initial placement applies as usual when `ReplicationFactor` is positive. |
| `JoinTimeout` | `60 seconds` | Join admission/initialization ceiling; does not bound the learner promotion wait. |
| `JoinPromotionStallTimeout` | `5 minutes` | No-progress ceiling during learner promotion. It doesn't limit the total catch-up duration. |
| `StartupLeaderWait` | `Timeout.InfiniteTimeSpan` | How long `StartAsync` waits for a partition to elect a leader before the start fails. The default waits until the start is cancelled or the node is disposed. This means that a node that restarts during a leaderless moment can vote. Set a finite value only when a supervisor restarts the process. |
| `PlacementPassInterval` | `5 seconds` | Cadence for placement-controller passes. Commit-triggered passes can start immediately. |
| `MaxReplicaMovesPerPass` | `4` | Maximum new replica add/remove sequences started in one placement pass across repair and balance priorities. |
| `MaxConcurrentReplicaTransfers` | `1` | Maximum partitions with an in-flight learner catch-up or replica removal caused by balance moves. |
| `MaxConcurrentReplicaRepairs` | `3` | Maximum in-flight repair moves for under-replicated ranges or replicas stranded on departed nodes. |
| `RaftDeadMemberEvictionGrace` | `null` (10 minutes) | How long a member is `Dead` before roster removal. A supplied value must be positive. |
| `DecommissionDrainTimeout` | `2 minutes` | Graceful leave wait for evacuating this node's hosted replicas before removal. |
| `ReplicaCountDeadband` | `1` | Replica-count imbalance tolerated before balance moves start. |
| `Zone` | `null` | Optional zone or rack hint used to spread replicas across failure domains. |
| `EnableLoadReports` | `false` | Gossip per-partition load data even when the features that use it are disabled, for example leader balancing. |

### Raft Communication

Related server flags: [Raft Communication](/docs/server-configuration/#raft-communication).

| Option | Default | Description |
|--------|---------|-------------|
| `ReadIOThreads` | `4` | Number of Raft read I/O threads. |
| `WriteIOThreads` | `8` | Number of Raft write I/O threads. |
| `EnableSharedExecutorPool` | `true` | Share a bounded worker pool across Raft partitions. Without it, each partition uses one OS thread. |
| `PartitionExecutorPoolSize` | `0` | Shared Raft executor worker count. `0` auto-sizes to the processor count. |
| `EnableHostPumpedScheduling` | `true` | Thread-free browser builds only. Kommander's scheduling work uses async continuations on the host's scheduler, for example the browser event loop. Worker threads aren't used. Requires `EnableSharedExecutorPool` and `memory` storage and WAL. Set it to `false` only when something else pumps the node. |
| `HttpScheme` | `https://` | HTTP scheme used by Raft REST communication. |
| `HttpAuthBearerToken` | empty | Bearer token sent with Raft REST communication. |
| `TransportSecurity` | `null` | Optional node-to-node transport security options passed to Kommander. Embedded in-memory peers do not need it, but custom hosts that expose Kahuna gRPC services on a real transport use it for node-only trust checks. |
| `RaftMaxClockOffset` | `null` | [Clock offset limit](/docs/architecture/hybrid-logical-clocks/#clock-offset-limit) as a `TimeSpan`. The default is 15 seconds. Use a value above 10 seconds or `TimeSpan.Zero` to disable the limit. |
| `RaftClockOffsetWarnThreshold` | `null` | Warn about peer clock differences above this `TimeSpan` (500 ms by default). `TimeSpan.Zero` disables warnings. |
| `HttpTimeout` | `5` | Raft REST request timeout in seconds. |
| `HttpVersion` | `2.0` | HTTP protocol version used by Raft REST communication. |

The snapshot receive staging and deadline options are nullable: `RaftSnapshotMaxPendingBytes`, `RaftSnapshotMaxPendingSessions`, `RaftSnapshotStagingDirectory`, `RaftSnapshotStagingMemoryBytes`, `RaftSnapshotChunkAckTimeout`, `RaftSnapshotTransferStepTimeout`. With disk staging, the default receive cap is 64 GiB and the transfer-step timeout is 15 minutes. With memory staging, they are 512 MiB and 2 minutes. Other unset options use Kommander defaults. For validation rules and an embedded example, see [Snapshot Options](/docs/snapshot-and-raft-recovery/#snapshot-options). The server flags for follower-apply scheduling and the live-replica lag window don't have matching embedded options.

`RaftLostAcknowledgedEntriesPolicy` is nullable and defaults to Kommander's `Quarantine` policy. It controls recovery after acknowledged WAL entries disappear; see [WAL loss recovery](/docs/snapshot-and-raft-recovery/#lost-acknowledged-wal-entries). Some server features don't have matching `EmbeddedKahunaOptions` settings, for example Kestrel connection caps and automatic server OTLP export.

### Raft Timing

Related server flags: [Raft Timing](/docs/server-configuration/#raft-timing).

| Option | Default | Description |
|--------|---------|-------------|
| `HeartbeatInterval` | `100 ms` | Leader heartbeat interval. |
| `RecentHeartbeat` | `HeartbeatInterval / 4` | Recent-heartbeat de-duplication window. Leave unset to track the heartbeat cadence safely; set it explicitly only if it is below `HeartbeatInterval`. |
| `VotingTimeout` | `1500 ms` | Vote wait timeout. |
| `EnableCheckQuorum` | `true` | Clustered embedded nodes honor this option. The standalone node constructor forces it off, along with backfill, because its phantom witnesses aren't real replicas. |
| `CheckQuorumIntervalMultiplier` | `0` | Heartbeat intervals that pass without majority acknowledgement before check-quorum steps down a leader. `0` derives the window from `StartElectionTimeout`. |
| `CheckLeaderInterval` | `250 ms` | Leader check interval. |
| `TimerInitialDelay` | `2500 ms` | Initial delay before Raft timers start. |
| `UpdateNodesInterval` | `5000 ms` | Node registry update interval. |
| `StartElectionTimeout` | `500` | Minimum election timeout in milliseconds. |
| `EndElectionTimeout` | `1500` | Maximum election timeout in milliseconds. |
| `StartElectionTimeoutIncrement` | `100` | Minimum election timeout increment in milliseconds. |
| `EndElectionTimeoutIncrement` | `200` | Maximum election timeout increment in milliseconds. |

### Raft Logging, Batching, and Compaction

Related server flags: [Raft Logging and Compaction](/docs/server-configuration/#raft-logging-and-compaction).

| Option | Default | Description |
|--------|---------|-------------|
| `SlowRaftStateMachineLog` | `50` | Slow state-machine operation log threshold in milliseconds. |
| `SlowRaftWALMachineLog` | `25` | Slow WAL state-machine operation log threshold in milliseconds. |
| `RaftMaxWalGroupBatchPartitions` | `64` | Maximum partitions coalesced into one cross-partition WAL group-commit batch. |
| `RaftWalGroupCommitLingerMs` | `0` | Optional group-commit linger window in milliseconds. `0` disables linger. |
| `RaftWalGroupCommitReturnWindowMicroseconds` | `1000` | Maximum wait for the next writes from partitions expected to submit soon, so they can share an fsync. Applies to synced RocksDB WAL writes. Values below `100` disable the window. |
| `RaftWalSingleFsyncCommit` | `false` | Enables Kommander's single-fsync commit fast path for embedded nodes. Server defaults differ; embedded hosts opt in explicitly. |
| `CompactEveryOperations` | `1000` | Number of committed operations between automatic Raft WAL compaction checks. |
| `CompactNumberEntries` | `50` | Number of Raft WAL entries removed per compaction batch. |
| `MaxEntriesPerCompaction` | `5000` | Maximum Raft WAL entries processed per compaction run. |

## Notes

- The embedded node uses in-memory Raft and inter-node communication.
- `StartAsync` joins the single-node cluster and waits for leaders for the configured partitions.
- `WaitForLeaderForKeyAsync` waits for the partition that owns a specific key.
- Use distinct `StoragePath` and `WalPath` values when using `sqlite` or `rocksdb`.
- Set `BackupDir` to enable the backup and offline restore methods through `node.Kahuna`. See [Backups and Point-in-Time Recovery](/docs/backups-and-point-in-time-recovery/).
- Load-based splitting requires a multi-node embedded deployment with key-range-routed spaces. It also requires `EnableLeaderBalancer = true`. See [Load-Based Range Splitting](/docs/distributed-keyvalue-store/load-based-range-splitting/).
- Positive `ReplicationFactor` values are intended for multi-node embedded deployments. `0` is the single-node and full-replication default. See [Replication Factor and Replica Placement](/docs/replica-placement/).
- Use `EmbeddedKahunaCluster.CreateInMemoryAsync` when tests need cluster behavior without Docker or sockets, for example failover or network partitions.
- Always dispose the node with `await using` or `DisposeAsync` to stop local Raft/actors and release resources. Disposal is not an operator membership-removal guarantee; explicitly decommission clustered nodes when removing them from the roster.

## Disposal and In-Flight Work

`DisposeAsync` first signals background maintenance to stop. It then drains the partition write aggregator while Raft and replication callbacks are attached. Queued writes are released with a retryable result. In-flight durable batches can get ordered apply results. The write drain has a five-second budget. After callbacks detach, parked durable completions are released as unobserved. They don't wait for an apply that can't arrive.

Raft is then disposed and actors receive a separate five-second graceful-stop budget. These are per-stage limits. They don't guarantee that the complete dispose takes five seconds, or that all pending transactions and backend rows are flushed. A shutdown result can remain uncertain; do not infer rollback from an unobserved completion. To help you diagnose slow teardown, logs show the duration of each stage.

## Internal Defaults

These `KahunaConfiguration` fields use their internal defaults. `Kahuna.Server` command-line flags and `EmbeddedKahunaOptions` don't expose them. They are listed for reference.

| Option | Default | Description |
|--------|---------|-------------|
| `ScriptCacheMaxEntries` | `1000` | Maximum parsed scripts retained in the server-side script cache. New entries are dropped when the limit is reached. |
| `MaxKeyValueActorInboxSize` | `16384` | Maximum ordinary user messages queued in one key/value actor before new ordinary messages receive retryable backpressure. Control messages, for example completions and maintenance, are exempt. `0` disables the bound. |
| `KeyValueWriteTerminalReserveItemsPerPartition` | `256` | Extra per-partition item headroom reserved for terminal durable transaction work, for example decision and settlement. |
| `KeyValueWriteTerminalReserveBytesPerPartition` | `4194304` | Extra per-partition byte headroom reserved for terminal durable transaction work. |
| `KeyValueWriteMaxQueuedItemsGlobal` | `131072` | Node-wide ordinary submission item cap across all partitions. |
| `KeyValueWriteMaxQueuedBytesGlobal` | `536870912` | Node-wide ordinary submission byte cap across all partitions. |
| `KeyValueWriteTerminalReserveItemsGlobal` | `8192` | Node-wide item headroom reserved for terminal durable transaction work. |
| `KeyValueWriteTerminalReserveBytesGlobal` | `67108864` | Node-wide byte headroom reserved for terminal durable transaction work. |
| `KeyValueWriteMaxOperationBytes` | `67108864` | Hard ceiling for one admitted serialized partition write. Values above the ceiling are rejected retryably. |
| `KeyValueWriteBatchExecutionTimeoutMs` | `30000` | Maximum Raft round-trip time for one aggregator batch before the batch is released retryably. |
| `DurableRecoveryMaxPartitionsPerPass` | `64` | Maximum partitions driven by prepared-intent recovery in one sweep. |
| `DurableDecisionDeadlineMultiplier` | `4` | Multiplier applied to the larger of total finalize p99 and per-intent p99 × manifest size, before clamping the decision-deadline margin. |
| `SnapshotHoldStartupGraceWindow` | `5 minutes` | Grace window for durable snapshot holds loaded after restart. Expired holds restored from disk are protected briefly so holders can renew before cleanup advances the snapshot floor. |

`HttpsTrustedThumbprint` also exists on `KahunaConfiguration`, but configuration validation derives it from `HttpsCertificate`. It isn't an independent operator setting.
