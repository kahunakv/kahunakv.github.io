# Keys Eviction

Kahuna serves hot keys from memory, but memory is limited. Eviction limits the memory use of each node. It first removes expired and deleted entries. If that isn't enough, it drops the least recently used entries.

- **Persistent keys are safe.** Eviction drops only the in-memory copy. The next read loads the value from disk, which is slower but returns the same data.
- **Ephemeral keys can disappear.** Their only copy is in memory. This means that an evicted ephemeral key is gone, even before its expiration time. Use [ephemeral durability](/docs/architecture/durability-levels/) only for data you can rebuild, such as caches and counters.
- **The budget is configurable.** If a node uses too much memory, or evicts hot data too often, see [Configuration Surface](#configuration-surface).

Most deployments keep the defaults.

Kahuna stores key/value state in memory in each `KeyValueActor`, an [actor](/docs/glossary/#actor) that owns a group of keys. Persistent keys also have durable storage behind them, but the in-memory copy avoids disk reads for hot data. Ephemeral keys are stored only in memory. This means that eviction of an ephemeral key removes the value from the node.

The current key/value eviction algorithm is a bounded collector. It reclaims definite garbage first. It uses true least-recently-used ordering only if the actor is over its configured entry or byte budget. Revision and [MVCC](/docs/glossary/#mvcc) metadata are trimmed where they grow. This means that hot keys with large histories can't grow without limit.

The diagram shows one collection pass. Both phases share the `CollectBatchMax` limit.

```mermaid
flowchart TD
    S["Collect message<br/>or budget check"] --> G["Reclaim Deleted, Undefined,<br/>and expired entries"]
    G --> B{"Over entry or<br/>byte budget?"}
    B -->|no| Done[Pass done]
    B -->|yes| L["Evict from cold end of LRU,<br/>skipping dirty and intent entries"]
    L --> F{"Batch limit hit and<br/>still over budget?"}
    F -->|no| Done
    F -->|yes| Q[Schedule follow-up pass]
```

## Collection Triggers

Collection can start in three ways.

- A `KeyValueCollectorActor` periodically fans out `Collect` messages to all ephemeral and persistent key/value actors.
- The fan-out is staggered across the configured collection interval. This means that the actors don't all sweep at the same time.
- Each `KeyValueActor` checks its memory budget after a few hundred non-collection operations. If the actor is over budget, it starts collection immediately.

If one collection pass reaches its batch limit and the actor is over budget, the actor schedules a follow-up collection message for itself. This prevents one request from doing unbounded cleanup work, and memory pressure drains over multiple passes.

## Actor Budgets

Each key/value actor tracks two values.

- number of entries in its in-memory `BTree`
- the approximate bytes of keys and values, with revision history and MVCC metadata

These settings control collection pressure.

| Setting | Meaning | Default |
|---------|---------|---------|
| `MaxEntriesPerActor` | Maximum cached key/value entries per actor before LRU pressure applies. | `50000` |
| `MaxBytesPerActor` | Approximate maximum bytes per actor before LRU pressure applies. | `268435456` |
| `CollectBatchMax` | Maximum entries removed in one collection pass. | `1000` |

The estimate includes key text and value bytes, plus entry and index overhead. Revision history, MVCC metadata and the published head used for point reads also count. The entry and published head share value bytes, which are counted once. Expect higher `kahuna.store.bytes` readings and earlier eviction where the byte budget is the limiting factor after upgrading from a build with the older accounting.

Memory limits apply to each key/value actor in each durability ring (the separate set of actors for persistent keys and for ephemeral keys). They don't apply to each Raft [partition](/docs/glossary/#partition). `KeyValueWorkers` determines actor count; one actor can own keys from multiple partitions and a partition can span actors. These approximate budgets are collection thresholds. They aren't hard heap caps. Tune actor count and cache budgets against observed residency; adding partitions alone does not add an actor budget.

## Phase 1: Garbage Reclamation

Each collection pass first removes entries that are safe to reclaim, and the actor budget isn't considered.

- entries in `Deleted` state
- entries in `Undefined` state
- entries whose expiration timestamp is set and has passed

Entries with an active [write intent](/docs/glossary/#write-intent) or replication intent are skipped. Kahuna does not evict objects currently participating in local mutation or replication work.

Kahuna uses auxiliary structures for this work.

- Deleted and undefined entries are tracked through a [tombstone](/docs/glossary/#tombstone) queue. The collector drains the queue and checks the current entry again before it removes it. This means that a key that was deleted and later recreated isn't removed by mistake.
- Expiring entries are tracked in an expiry heap ordered by expiration time. The collector pops expired entries until it reaches the first future expiration. This means that cleanup work is proportional to the number of expired keys. It isn't proportional to the number of cached keys.

This phase is bounded by `CollectBatchMax`. If the actor is over budget after the pass reaches its batch limit, the actor schedules a follow-up collection.

## Phase 2: LRU Eviction

After tombstones and expired entries are reclaimed, Kahuna projects the actor's remaining entry count and byte usage. If the actor is over either budget, it evicts cold live entries in least-recently-used order.

Each cached entry is in an intrusive LRU list.

- reads and writes move the entry to the hot end of the list
- the cold end identifies the least recently used entries, and a sort or a scan of the full `BTree` isn't needed
- eviction walks from the cold end until the actor is under budget or the batch limit is reached

These entries are excluded from LRU eviction: entries already selected for garbage eviction, entries with write intents or replication intents, dirty persistent entries.

## Dirty Persistent Entries

Persistent writes become visible in memory before the background writer flushes the materialized state to RocksDB or SQLite. During that short window, the in-memory entry can be newer than disk. Evicting it would make the next read reload stale data. For this reason, Kahuna pins dirty entries until they are safe to drop.

The collector uses the entry's flushed revision and a safety window based on `DirtyObjectsWriterDelay` to avoid evicting a persistent entry whose latest change might not be on disk yet. The same rule protects deletes. This means that an unflushed delete can't be evicted in a way that resurrects an older value from disk.

This safety rule affects memory behavior: under heavy write load, recently modified persistent keys may remain in memory longer than cold clean keys.

## Metadata Trimming

Eviction isn't the only way that Kahuna reduces memory. Revision and transaction metadata are bounded inline, where they grow.

- Each new archived revision trims settled history toward `RevisionRetention`. Committed revisions that wait for backend flush are retained beyond that target.
- If an MVCC snapshot hold is active, trimming also retains the boundary revision at or before the protective registered-hold floor.
- When a transaction commits or rolls back, or releases a lock, its MVCC snapshot is removed. Expired sibling snapshots are also cleaned up.

A hot key may never be selected by LRU, but its revision or transaction metadata can still grow. Inline trimming lets Kahuna reduce memory, and it doesn't scan the entire store or evict the current value. Snapshot holds protect a boundary revision in memory; unflushed revisions can add more. Persistent history retains the boundary and all newer revisions until the protective floor advances.

| Setting | Meaning | Default |
|---------|---------|---------|
| `RevisionRetention` (`--revisions-to-cache`) | Recent in-memory revisions per key; persistent keys can use disk history, ephemeral keys cannot. | `4` |

Persistent revision cleanup is also clamped by the protective registered-hold floor. While a hold remains registered, including after lease expiry until replicated purge or release, the persistent backend must keep the boundary revision and all newer revisions, even if `PersistentRevisionRetentionCount` or `PersistentRevisionRetentionAge` would otherwise prune them.

## Optional Memory Tuning

`--trim-flushed-revisions` removes persistent archived revisions once the background writer confirms them on disk, while retaining unflushed revisions and the boundary pinned by a snapshot hold. This reduces resident history for hot keys, but historical reads may perform more disk I/O. It does not delete persisted history or change retention settings. Ephemeral keys keep their usual `--revisions-to-cache` archive. The option is off by default.

`--pinned-value-payloads` copies committed payloads of at least `--pinned-value-payload-min-bytes` (default 256) onto .NET's pinned object heap, where GC does not relocate them. It adds an allocation and copy when retaining a value and shifts collection to generation 2. It is off by default; compare allocation and GC pauses, and memory use, under your workload before you enable it. It changes neither durability nor the public byte-payload format.

The actor cache now maintains a point-lookup dictionary alongside its ordered BTree. Reads by key use the dictionary; ordered scans use the BTree. This is automatic and adds index memory; it does not change ordering or visibility semantics.

## Persistent Revision Pruning

These rules govern the destructive cleanup of persistent revision history.

### Pruning Confirmation

Destructive revision cleanup confirms local system-partition application before sampling the protective hold floor. Failure skips the pass (`kahuna.snapshot_floor.prune_skipped_unconfirmed_total`). Acquire overlapping a local prune generation returns `MustRetry`; this is not a cluster-wide atomic barrier and cannot restore already-deleted history. See [Snapshot Holds](/docs/distributed-keyvalue-store/snapshot-holds/#acquire-and-prune-races).

### Idle RocksDB Revision Sweeps

After a complete clean sweep, RocksDB can skip later backend-wide revision-pruning cycles while no relevant state has changed. Sweep work starts again after new writes or snapshot-floor changes. A change of retention settings, or the next age-expiry frontier, also starts it. `kahuna.persistence.revision_prune.sweep_idle_total` counts skipped idle cycles. Quiescence avoids repeated scans; it does not disable configured retention or remove snapshot-hold protection.

If a pass deleted rows and used up its budget, an idle writer starts another pass immediately. Queued writes take priority. Deletes use shared unsynced batches. This means that a crash can leave history to reclaim again. Ending a sweep flushes the memtable, and delete-heavy tables become candidates for background compaction. Filesystem space is reclaimed asynchronously. For age retention and hold protection, see [deleted-key history cleanup](/docs/storage/overview/#reclaiming-deleted-key-history).

## Persistent vs Ephemeral Keys

Persistent and ephemeral keys use the same in-memory key/value collector, but eviction only drops the memory copy of a persistent key, while it removes an ephemeral key for good; see [Durability Levels](/docs/architecture/durability-levels/).

## Reads, Scans, and Cache Reloads

Latest point gets first try a quiet resident published head after leadership confirmation, then fall back to the actor cache. For guards and metrics, see [Point Reads and Published Heads](/docs/internals/point-reads/). If a persistent key is missing from memory, Kahuna loads it from the configured backend and usually caches it again. Ephemeral keys cannot be reloaded after eviction because memory was the only copy.

Large ordered scans use paginated range reads. They merge in-memory and on-disk state while carrying a consistent snapshot across pages. Keys that are read from disk during a large scan aren't forced back into the cache. This means that full-table or large-prefix iteration doesn't flood the cache or disturb hot-key recency.

Non-paginated prefix and bucket scans return the matching set in one call and are capped. They are intended for small, known-bounded prefixes. Use paginated range scans for large or unbounded iteration.

For per-page read amplification, see [Range-Scan Observations](/docs/internals/range-scan-observations/). A missing page observation means unknown. It doesn't mean zero.

## Locks and Sequences

The algorithm above applies to key/value actors. Lock actors currently use a simpler cleanup path.

- cleanup is checked after each 500 lock operations
- cleanup starts only if the actor has at least 200 lock entries
- entries whose `LastUsed` age exceeds `CacheEntryTtl` are removed
- each cleanup pass is capped by `CacheEntriesToRemove`

Sequences are not managed by the key/value collector.

## Configuration Surface

The server command line currently exposes these options.

| Command Line Option | Meaning | Default |
|---------------------|---------|---------|
| `--cache-entry-ttl` | Age threshold used by cache cleanup paths, in seconds. | `1800` |
| `--cache-entries-to-remove` | Maximum number of entries removed by cleanup passes that use this cap. | `100` |
| `--disable-published-head-reads` | Disable the resident published-head get path for diagnosis; all gets use actors. | disabled |
| `--dirty-objects-writer-delay` | Delay between dirty object writer flush passes, in milliseconds. Longer delays can increase batching but keep dirty entries pinned longer. | `200` |

Embedded nodes expose the full collector configuration as .NET options. See [Embedded Kahuna Node](/docs/embedded-kahuna-node/) for the full option table.

## Observability

When a key/value collector pass evicts entries, Kahuna logs a summary. The summary shows the number of reclaimed entries and the source breakdown (`tombstone`, `expired`, `lru`). It also shows the resulting store size and byte estimate, with the elapsed time. The last field shows whether a follow-up pass is queued. Frequent backlog or high `lru` counts indicate sustained memory pressure on that actor.

## Log Compaction

Key eviction is separate from Raft [write-ahead log (WAL)](/docs/glossary/#write-ahead-log-wal) compaction. Each Raft group also compacts its WAL through [Kommander](https://github.com/kahunakv/kommander), removing old log entries that are no longer needed after checkpointing. WAL compaction reduces disk usage; key/value eviction reduces in-memory cache usage.
