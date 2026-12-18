# Durability Levels

Each key and lock that you write to Kahuna has a **durability level**. It decides where the data lives and what it survives. It is the main trade-off between safety and speed.

| | Persistent | Ephemeral |
|---|---|---|
| Where it lives | Replicated to a [quorum](/docs/glossary/#quorum) of nodes through [Raft](/docs/glossary/#raft), then written to disk | Only in the memory of the [partition](/docs/glossary/#partition) leader |
| Survives a node crash or restart | Yes | No |
| Survives a leader change | Yes | No |
| Survives [memory eviction](/docs/architecture/keys-eviction/) | Yes, reloaded from disk | No |
| Write cost | Waits for replication; higher latency | In memory; lowest latency |
| Typical data | Configuration, balances, job state, leader election, anything you cannot lose | Caches, sessions, rate-limit counters, short-lived locks |

You select the level on each operation: `KeyValueDurability` and `LockDurability` in the .NET client, the `durability` option in the TypeScript client, and `set` versus `eset` (and the other `e`-prefixed commands) in [Kahuna Script](/docs/scripts/). Sequences are always persistent.

**How to choose:** ask what happens if the value disappears. If the application can rebuild it or start again, use ephemeral and get faster operations. A cache entry is an example. If the loss would cause wrong results or lost money, use persistent.

The rest of this page explains what Kahuna does internally for each level.

## Write and Read Path

Kahuna stores persistent data (locks, keys, and sequences) through Raft replication and materialized local storage. This means that it can recover from node crashes. Suppose you store a key named `my-config` with the value `'my-value'`.

- **Partition Determination:**  A consistent hash is computed for `my-config` to determine its partition. For example, **CH(`my-config`) = 42**.
- **Leader Identification:**  The node designated as the leader for Raft partition 42 is identified. The leader can be a different node from the one that received the request. In that case, Kahuna forwards the request.
- **Proposal and Consensus:**  The leader proposes the mutation as a Raft log entry. A quorum must replicate and commit the entry before the write is considered committed.
- **Apply to Memory:**  Once Raft commits the entry, Kahuna applies it to the in-memory state owned by the key's [actor](/docs/glossary/#actor).
- **Background Materialization:**  The dirty key/value entry is queued to `BackgroundWriterActor`, which flushes materialized state and selected revision history to the configured backend, for example RocksDB.
- **Visibility:**  The committed value becomes visible through the partition leader. If the write is part of a transaction, visibility is controlled by the transaction protocol. For more information, see [write intents](/docs/glossary/#write-intent), [MVCC](/docs/glossary/#mvcc), and [two-phase commit](/docs/glossary/#two-phase-commit-2pc).

Raft orders and replicates persistent data. Materialized storage lets a node recover efficiently, because it doesn't have to replay the complete [write-ahead log (WAL)](/docs/glossary/#write-ahead-log-wal).

**For ephemeral keys this differs:** partition determination and leader identification are the same. However, a Raft proposal and a disk write don't happen. The leader creates or gets the in-memory entry for `my-config` and applies the change. This means that the value lives only in the memory (RAM) of the partition leader. The value is visible through the leader. In a transaction, the transaction coordinator and MVCC state control visibility. Conflicting operations are serialized, for example through actor ownership or locks. Reads and writes are consistent under concurrent access.

The diagram compares the two write paths. A persistent write is acknowledged after a quorum commits it and the leader applies it to memory; the disk write to the materialized backend happens later, in the background. An ephemeral write is acknowledged from the leader's memory.

```mermaid
flowchart TD
    C[Client write] --> L[Partition leader]:::leader
    L -->|persistent| R["Raft log entry<br/>committed by a quorum"]
    R --> AP[Apply to memory]
    AP --> A1[Ack]
    AP -.->|background| D[("RocksDB/SQLite")]
    L -->|ephemeral| M[Leader memory only]
    M --> A2[Ack]
    M -.-> X["Lost on restart<br/>or leader change"]
```

**Reads** follow the same partition and leader steps. The leader usually serves the latest value from actor-owned memory. If a persistent entry was evicted from memory, it can be reloaded from durable storage.

## Cache Entries

Both **Ephemeral** and **Persistent** durability modes maintain in-memory key/value entries to accelerate reads. Persistent entries can be reloaded from durable storage after eviction, while ephemeral entries are removed permanently because they have no durable backing store.

Each actor has a separate bounded key/value collector. The collector first removes definite garbage, for example deleted or expired entries. It uses [tombstone](/docs/glossary/#tombstone) and expiration indexes to find them. If the actor remains above its entry or byte budget, it evicts cold live entries from an intrusive LRU list. Persistent entries whose latest change may not be flushed to disk are pinned until they are safe to reload from storage. Revision and MVCC metadata are trimmed inline where they grow.

See [Keys Eviction](/docs/architecture/keys-eviction/) for the full algorithm and configuration details.

## Trade-offs

The table above shows the main differences. These are the other trade-offs.

- **Persistent:** Raft replication and consensus keep reads and writes consistent across failures, but they need more computational and storage resources, and waiting for the Raft commit can add latency under heavy load.
- **Ephemeral:** Avoiding disk writes and replication lowers resource use. An ephemeral lock, like an ephemeral key, is lost on a node restart or a leader change: it can be acquired again before its lease would have expired, and its [fencing token](/docs/distributed-locks/fencing-tokens/) count restarts.

## Use Cases

- **Persistent:** configuration that must be recoverable after a failure, distributed locks that must survive reboots, and balances where a lost write means lost money. Kahuna is a store for coordination state, and it isn't your system of record. Keep financial transaction records and long-term audit logs in a primary database (see [Why Kahuna?](/docs/why-kahuna/#replacing-a-cache-and-database-for-small-state)).
- **Ephemeral:** user sessions and caches for frequently accessed data. Ephemeral keys also fit short-lived data in real-time analytics, and test environments where temporary storage is acceptable.
