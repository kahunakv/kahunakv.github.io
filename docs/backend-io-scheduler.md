# Backend I/O Scheduler

A burst of application scans shouldn't hold up the log reads that keep replicas in sync. For this reason, storage-engine reads and background writes use dedicated backend I/O thread pools. This is similar to a separate database connection pool for reporting queries. The backend pools are separate from the I/O pools of Kommander, Kahuna's [Raft](/docs/glossary/#raft) library, which reads the [write-ahead log (WAL)](/docs/glossary/#write-ahead-log-wal). This means that user-facing scans and backend flushes don't compete with the WAL reads used for consensus and recovery.

The pools separate queues. They share the same CPU and storage bandwidth. This means that scan-heavy workloads and backup capture can affect replication and foreground latency. The isolation is on by default, and most deployments don't change it. If persistent reads or scans queue under load, or if you size nodes for a scan-heavy workload, see [Tuning](#tuning).

## Backend Pools

Storage backends such as RocksDB and SQLite do synchronous I/O when they read and persist data. On [actor](/docs/glossary/#actor) threads, that work would block [partition](/docs/glossary/#partition) progress. On the Raft WAL read pool, it would let application traffic interfere with replication and recovery. Each kind of work has a separate pool.

| Pool | Used for | Default |
|------|----------|---------|
| Backend read | Persistent point reads and scans. Point reads include `EXISTS`, lock loads, and read-before-write checks. | `8` threads |
| Backend write | Background persistence batches (`StoreKeyValues` and `StoreLocks`) and revision-pruning batches. | `1` thread |
| Raft WAL read | Raft log reads for replication and recovery. | `4` threads |

## Configuration

The backend pools have three settings. Embedded nodes use the same settings with different names.

| Server flag | Embedded option | Server default | Embedded default |
|-------------|-----------------|----------------|------------------|
| `--backend-read-io-threads` | `BackendReadIOThreads` | `8` | `4` |
| `--backend-write-io-threads` | `BackendWriteIOThreads` | `1` | `1` |
| `--backend-read-queue-depth` | `BackendReadQueueDepth` | `4096` | `4096` |

The queue depth is the number of reads that can wait in each partition's queue. When the queue is full, backend reads get retryable backpressure. All three values must be positive. A node with a value of `0` or less won't start.

`--read-io-threads` sets the size of the Kommander WAL read pool. Kahuna storage-engine reads don't use this pool. For the flag reference, see [Workers and Runtime](/docs/server-configuration/#workers-and-runtime) and [Raft Communication](/docs/server-configuration/#raft-communication).

## Tuning

- Increase `--backend-read-io-threads` when persistent point reads or scans queue while CPU and storage have headroom.
- Leave `--backend-write-io-threads` at `1`. Background write batches share one queue and are processed one at a time. This means that extra writer threads are idle.
- Increase `--backend-read-queue-depth` if short bursts are rejected too often. Sustained rejections usually mean that the node is storage-bound.
- Size the Raft WAL read pool for replication and catch-up. Application scans don't use it.

When the backend read queue is full, Kahuna returns retryable backpressure. Actor progress isn't blocked. When background writes get backpressure, the dirty batch is left in the queue for the existing retry loop.

For more information about these schedulers, such as shutdown order and batched probes, see [Batched Point and Range Probes](/docs/internals/batched-probes/#scheduler-execution).
