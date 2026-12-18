# Architecture Overview

Kahuna combines [distributed locks](/docs/distributed-locks/) and [key/value storage](/docs/distributed-keyvalue-store/) with a [distributed sequencer](/docs/distributed-sequencer/) in one strongly consistent cluster. This means that you operate one system for three coordination problems. This page explains how the cluster survives node failures and where request latency comes from.

The cluster is split into [partitions](/docs/glossary/#partition). Each partition is a [Raft](/docs/glossary/#raft) group: a set of replicas that agree on one ordered log of writes. A group has one [leader](/docs/glossary/#leader-follower-and-learner) and several followers. Clients can connect to any node. Kahuna routes or forwards each request to the leader of the partition that owns the target. New clients can also use [leader-aware routing](/docs/client-routing/) to learn the owners and skip many forwarding hops.

```mermaid
flowchart TB
    C([Client])
    subgraph K1[Kahuna 1]
        direction TB
        K1A[Partition A · leader]:::leader
        K1B[Partition B]
        K1C[Partition C]
        K1D[Partition D]
        K1S[(RocksDB/SQLite)]
        K1A ~~~ K1B ~~~ K1C ~~~ K1D ~~~ K1S
    end
    subgraph K2[Kahuna 2]
        direction TB
        K2A[Partition A]
        K2B[Partition B]
        K2C[Partition C · leader]:::leader
        K2D[Partition D]
        K2S[(RocksDB/SQLite)]
        K2A ~~~ K2B ~~~ K2C ~~~ K2D ~~~ K2S
    end
    subgraph K3[Kahuna 3]
        direction TB
        K3A[Partition A]
        K3B[Partition B · leader]:::leader
        K3C[Partition C]
        K3D[Partition D · leader]:::leader
        K3S[(RocksDB/SQLite)]
        K3A ~~~ K3B ~~~ K3C ~~~ K3D ~~~ K3S
    end
    C <--> K1 & K2 & K3
```

The diagram shows three nodes and four partitions. A node can lead some partitions and replicate others. This means that leadership and work are spread across the cluster.

## Partitions

Kahuna routes each operation to one partition.

| Operation | Routed by |
|-----------|-----------|
| Point key/value operations | Key |
| Locks | Resource name |
| Sequences | Reserved key/value entries |
| Keys in a registered key range | Key range (range routing). Other keys use hash routing. |

The leader of a partition serializes the operations for that partition. Persistent mutations are replicated through Raft before they are acknowledged. If the leader fails, another replica can be elected and continue from the committed log.

By default, all voters host all partitions. Operators can also configure a [replication factor](/docs/replica-placement/). Each partition is then hosted by a smaller replica set. Nodes that don't host a partition continue to forward client requests for it.

## Consensus

Kahuna uses [Kommander](https://github.com/kahunakv/kommander) for Raft. Each partition has a separate Raft log and leader, and a separate replication group.

A persistent write takes these steps.

1. The receiving node finds the partition leader.
2. The leader validates and orders the operation.
3. Raft replicates the log entry to a [quorum](/docs/glossary/#quorum), a majority of the partition's voting replicas.
4. The committed entry is applied to memory owned by an [actor](/docs/glossary/#actor), a worker that processes one message at a time for its keys.
5. Background writers materialize the state to the configured storage engine.

[Request Flow](/docs/internals/request-flow/) shows this path as a sequence diagram, including forwarding and background persistence.

With this design, the client API is simple, and each partition has one committed history.

## Correctness Testing

Kahuna has a public [Jepsen test suite](https://github.com/kahunakv/kahuna-jepsen) for distributed correctness testing. The suite tests a multi-node cluster under faults such as network partitions and process pauses. It also tests membership changes.

| Workload | What it checks |
|----------|----------------|
| `register` | Linearizable compare-and-set (CAS) register behavior over the key/value store. Single-key reads and writes, and CAS operations, each appear to take effect at one instant, in real-time order. |
| `lock` | [Lease](/docs/glossary/#lease)-aware mutual exclusion and [fencing-token](/docs/glossary/#fencing-token) monotonicity |
| `append` | Serializability of list-append histories over interactive transactions, checked by Elle, Jepsen's transaction checker |
| `sequencer` | Duplicate-free allocation and allocation-range integrity, with idempotent replay |
| `membership` | Leave and rejoin fault injection around the Raft roster while workloads continue |

These tests add to the unit and integration tests and the benchmarks. Each test is scoped to the workload that it models. A passing run is evidence for the covered properties. It isn't proof that all Kahuna features are correct.

## Scaling and Membership

Kahuna scales by adding partitions and distributing partition leadership.

- New nodes can join an existing cluster and catch up. They can then lead partitions.
- Nodes can leave for maintenance or decommissioning.
- A positive replication factor spreads partition replicas. Nodes don't need to store all partitions.
- The opt-in [leader balancer](/docs/leader-balancing/) can gradually redistribute partition leadership.
- Key-range spaces can split when a range becomes too large or too hot.

Membership changes are separate from request routing. Clients can use multiple endpoints and let Kahuna find the current leader for each operation.

## Storage and Runtime

Kahuna separates the replicated log from materialized state.

- Kommander stores the Raft [write-ahead log (WAL)](/docs/glossary/#write-ahead-log-wal).
- Kahuna stores the materialized state of locks and key/value entries, with revisions and sequence state.
- RocksDB is the default persistent storage engine.
- SQLite is available for smaller deployments and easier inspection.
- Memory storage is available for tests and embedded usage, or for temporary state.

Actors keep hot state in memory. Background writers flush committed persistent state to the configured backend. Maintenance tasks, such as eviction and revision cleanup, work on the same committed state. WAL checkpointing and the retention of backups and [point-in-time recovery (PITR)](/docs/glossary/#point-in-time-recovery-pitr) data are also maintenance tasks.

## Performance Paths

Several optimizations make the strongly consistent path practical.

- Actor-local state for hot reads and mutation staging
- Direct leader routing after the target partition is known, including learned client-side routes
- Partition write coalescing for persistent key/value writes
- Dedicated backend read and write schedulers
- Background materialization
- Eviction and checkpointing

These optimizations don't replace Raft. They reduce avoidable work around the replicated path.

## When to Use Kahuna

Use Kahuna when several application instances must agree on state or ownership, or on order.

- **Shared configuration and hot small state:** for example, [service discovery records](/docs/recipes/service-discoverability/) and [feature flags](/docs/recipes/feature-flags/). Persistent values stay in memory and reload from RocksDB or SQLite after eviction. This means that you don't coordinate a database copy and a cache copy. Use ephemeral values when the loss of that state is acceptable.
- **Exclusive ownership and shared limits:** scheduled jobs and [leader election](/docs/recipes/leader-election/) with lock leases. [Distributed rate limiters](/docs/distributed-rate-limiting/) also fit, within the limits of their durability model. Protected resources must enforce fencing tokens to reject work from an expired owner.
- **Multi-key changes and ordered allocation:** update related keys together with transactions or scripts, as in [inventory reservations](/docs/recipes/inventory-reservation/). Allocate invoice numbers or order IDs through [sequences](/docs/distributed-sequencer/), with idempotency keys for retries. Sequences can also reserve non-overlapping ranges.

Use a simpler cache or local store when data can be lost or briefly inconsistent. Kahuna doesn't replace a primary business database. For example, it isn't designed for relational queries or analytics, or for bulk data. For the trade-offs, see [Why Kahuna?](/docs/why-kahuna/).

## Visibility and Recovery Details

Latest transactional reads pin committed observations for each key. This differs from fixed-timestamp historical reads. A persistent commit records a [canonical decision](/docs/internals/transaction-lifecycle/#basic-concepts) before optional deferred settlement. Durability after a process loss depends on a persistent Raft WAL that is written durably. For the full guarantees and failure limits, see [Transaction Reads and Locks](/docs/distributed-keyvalue-store/read-and-lock-semantics/) and [Durable Settlement](/docs/internals/durable-settlement/). For recovery, see [Snapshot Installation and Raft Recovery](/docs/snapshot-and-raft-recovery/).
