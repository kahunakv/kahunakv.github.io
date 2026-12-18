# Internals

This section describes how Kahuna works in a running node. It is for contributors and for operators who debug behavior. It also helps users who want to understand the trade-offs behind durability and performance.

Kahuna is built around a few core ideas.

- **[Raft](/docs/glossary/#raft)-backed [partition](/docs/glossary/#partition) ownership** decides which node can commit changes to the data in a partition.
- **[Actors](/docs/glossary/#actor)** serialize access to in-memory state and isolate concurrency-sensitive code.
- **[Write-ahead logs](/docs/glossary/#write-ahead-log-wal)** make committed Raft operations recoverable.
- **Materialized persistence** stores locks and key/value entries. This means that a node doesn't need to replay all logs from the start.
- **Transaction machinery** provides isolation for key/value scripts and interactive transactions.
  - [MVCC](/docs/glossary/#mvcc): several versions for each key.
  - [Write intents](/docs/glossary/#write-intent): staged, uncommitted changes.
  - Operation registration: deduplicated retries.
  - Priority admission.
  - Durable decisions and deferred [settlement](/docs/internals/transaction-lifecycle/#basic-concepts).

## Main Components

| Component | Role |
|-----------|------|
| `KahunaManager` | Facade that wires the managers and the persistence layer together. |
| `LockManager` | Routes lock operations to lock actors. It also handles lock replication and restore. |
| `KeyValuesManager` | Routes key/value operations to key/value actors, including scripts and transactions. |
| `TransactionCoordinator` | Owns transaction sessions and their working sets. It also handles finalization and cleanup, and the recovery metadata of durable decisions. |
| `SequencerManager` | Implements named sequences on top of key/value operations under a reserved internal keyspace. |
| `BackupService` | Coordinates backups and restores. A backup has a manifest and checkpoints, with incremental WAL segments. |
| `BackgroundWriterActor` | Batches dirty persistent objects and writes materialized state to storage. |
| Kommander `IRaft` | Provides partition leadership and replication. It also has hooks for log restore and checkpoints. |

## Request Flow

A persistent write is routed to its partition leader and committed through Raft. It is then applied to actor memory, and the background writer later flushes it to storage. [Request Flow](/docs/internals/request-flow/) follows that path step by step. [Transaction Lifecycle](/docs/internals/transaction-lifecycle/) covers transactions, from reads and scripts to durable two-phase commit and deferred settlement.

## Pages in This Section

- [Request flow](/docs/internals/request-flow/)
- [Point reads](/docs/internals/point-reads/)
- [Range-scan observations](/docs/internals/range-scan-observations/)
- [Batched point and range probes](/docs/internals/batched-probes/)
- [Transaction lifecycle](/docs/internals/transaction-lifecycle/)
- [Durable settlement](/docs/internals/durable-settlement/)
- [Actor model](/docs/internals/actor-model/)
- [WAL and persistence](/docs/internals/wal-and-persistence/)
- [Backup, restore, and PITR](/docs/internals/backups-and-pitr/)
- [Snapshot transfer](/docs/internals/snapshot-transfer/)
- [Replication and recovery](/docs/internals/replication/)
- [MVCC and transactions](/docs/internals/mvcc/)
- [Sequences](/docs/internals/sequences/)
