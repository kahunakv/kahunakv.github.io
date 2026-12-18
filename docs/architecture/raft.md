# Raft Consensus in Kahuna

A distributed system stores copies of its data on several machines. It can then survive the loss of one machine. The hard part is to make all copies agree on the same changes in the same order, even when machines crash or the network drops messages. A **consensus protocol** solves that problem.

**Raft** is a widely used consensus protocol. One node is elected **leader** and orders all changes. A change counts as committed only after a majority of nodes, called a **quorum**, has stored it. If the leader fails, the remaining nodes elect a new one, and no committed change is lost.

For you as a Kahuna user, Raft gives these guarantees.

- A committed persistent write survives the failure of a minority of replicas. In a group of three, one can fail; in a group of five, two can fail.
- All clients observe changes to a key in the same order.
- The cluster continues to serve requests after a leader fails, after a short election.

You don't configure or call Raft directly in application code. The sections below cover how Kahuna uses Raft for availability and failover, and for recovery.

## Consensus and Replication Mechanisms

```mermaid
flowchart TD
    C[Client]
    subgraph P["Partition P (Raft group)"]
        L["Kahuna 1<br/>leader"]:::leader -->|replicate| F1["Kahuna 2<br/>follower"]
        L -->|replicate| F2["Kahuna 3<br/>follower"]
    end
    C -->|write| L
```

The client sends writes to Kahuna 1, the leader of partition P's Raft group, which replicates each change to the followers Kahuna 2 and Kahuna 3.

In the Raft group of each [partition](/docs/glossary/#partition), only the elected leader can take writes. The leader appends each change to its log and sends the log entries to the followers. This means that all replicas apply changes in one order.

By default, the leader queues its local [write-ahead log (WAL)](/docs/glossary/#write-ahead-log-wal) write and sends proposals to followers at the same time (`--raft-fan-out-before-local-write`; fan-out means sending to the followers). Quorum completion also requires the leader's local write to be durable. A local failure after fan-out can leave the proposal on followers. This means that a retryable result doesn't prove that the write was rejected. Process-loss durability also requires persistent WAL storage and durable write settings.

## Fault Tolerance and Recovery Systems

If a leader becomes unavailable, the remaining replicas elect a new one based on their log state, and the partition resumes service after the election.

Committed entries are delivered in log order, but followers may lag. With `--raft-follower-apply-in-own-turn` enabled (the default), a follower acknowledges an append first and applies the entries later, in a separate executor turn (a separately scheduled slice of work). [Partition 0](/docs/glossary/#partition-0) (the system partition) applies inline, in the same turn as the append. An append acknowledgement does not prove the follower has applied the entry.

## Operational Architecture

Each partition is an independent Raft group. Agreement happens for each partition, and not across the full cluster. This lets the cluster scale horizontally.

When a network failure heals, the leader's log is the authoritative record: reconnected followers reconcile their logs against it.

## Raft Group Configuration

In the default full-replication mode, all roster voters host all partitions. With [replication factor and replica placement](/docs/replica-placement/), each partition has an explicit voter set, such as three or five replicas, and quorum is computed over that partition's voter replicas only.

One replica is elected leader and processes requests for that partition. Followers replicate committed data from the leader. Nodes that don't host a partition can also accept client requests and forward them to a hosting replica.

## Leadership Management

Leadership transitions occur through a voting mechanism triggered when the current leader becomes unresponsive or experiences failures. Each leadership election establishes a new "term" represented by a monotonically increasing counter value. A term has at most one elected leader under Raft voting rules. A stale node can believe that it is the leader from an older term. Quorum confirmation and term fences are needed to reject its authoritative work.

The sequence below shows a failover in a three-replica group. Kahuna 2 and Kahuna 3 form a quorum. This means that they can elect a leader and commit writes while Kahuna 1 is down. When Kahuna 1 returns, it sees the higher term and steps down. It then reconciles its log against the new leader.

```mermaid
sequenceDiagram
    participant K1 as Kahuna 1
    participant K2 as Kahuna 2
    participant K3 as Kahuna 3
    participant C as Client
    Note over K1: Leader in term 1, then fails
    Note over K2,K3: Leader unresponsive
    K2->>K3: Request vote for term 2
    K3-->>K2: Vote granted, log up to date
    Note over K2: Leader in term 2
    C->>K2: Write
    K2->>K3: Replicate entry
    K3-->>K2: Ack, quorum reached
    K2-->>C: Committed
    Note over K1: Returns
    K2->>K1: Append logs, term 2
    Note over K1: Sees term 2, steps down to follower
```

In multi-partition clusters, independent elections can leave one node leading more partitions or more high-traffic partitions than its peers. Kahuna's optional [leader balancer](/docs/leader-balancing/) monitors leader count and partition load, then suggests normal Raft leadership handoffs. It changes leadership placement, but it doesn't move partition data. Replica placement is a separate feature that changes which nodes store and vote for a partition.

## Stale Leader Fencing

A node can briefly believe that it is the leader after it is cut off from the voters that elect a replacement. Kahuna fences that window at several layers.

- Replicated writes and durable transaction phases require a Raft quorum. This means that a cut-off leader returns a retryable result and doesn't commit data.
- Authoritative reads confirm leadership through a quorum before serving from the leader.
- Actor-only state changes also confirm leadership before they change local memory. Examples are interactive transaction staging and transactional locks.
- Proposals carry the term observed when they were admitted. If the node lost leadership and regained it in a newer term before appending the proposal, the proposal is rejected as stale and the caller retries.
- When a node loses leadership for a partition, Kahuna drops the belief-only state for that partition. This state includes staged transactional writes and unprepared write intents. It also includes the transactional locks of the partition, in all locking modes.

Check-quorum step-down is enabled by default for server and clustered embedded nodes. The standalone `EmbeddedKahunaNode` constructor turns it off, together with backfill. Its phantom witnesses aren't real replicas. A leader that stops hearing same-term acknowledgement from a majority steps down, bounding the stale-leader window. See [Server Configuration](/docs/server-configuration/#raft-timing) for `--raft-enable-check-quorum` and `--raft-check-quorum-interval-multiplier`.

## Transaction Support

For persistent writes, each participant partition replicates its prepared changes through Raft, and the transaction's canonical commit-or-abort record is also Raft-replicated, before Kahuna confirms the commit. All participants therefore resolve against one replicated decision, even when the transaction spans nodes and partitions. See [Distributed Transactions](/docs/architecture/distributed-transactions/).

## Multi-Raft Management

Kommander schedules partition groups through shared executors and WAL queues. Partition write coalescing batches compatible proposals; follower apply turns use cooperative time and entry budgets. Capacity depends on workload and storage, and on configured limits. The implementation doesn't guarantee a partition count or a performance level.

## Kommander Implementation

Kahuna implements the Raft protocol through the [Kommander library](https://github.com/kahunakv/kommander). Kommander handles Raft message processing and elections, and also log persistence and state-machine callbacks. Raft log storage is configured separately from Kahuna's materialized key/value backend; each layer can use RocksDB or SQLite depending on server configuration.

## Snapshot Catch-Up and Log Retention

A follower below retained log history needs whole-partition snapshot seeding. Receive staging caps account for disk and memory together; peers acknowledge staging separately and poll installation with a progress-based stall bound. For snapshot options and installation limits, see [Snapshot Installation and Raft Recovery](/docs/snapshot-and-raft-recovery/).

The time that a leader retains log entries decides how often followers need a snapshot. The server passes these options to `RaftConfiguration`. However, `EmbeddedKahunaOptions` doesn't have properties for the replication-scheduling flags or the live-replica lag-window and lag-cap flags. Don't assume that server and embedded configuration match. Flag defaults are in [Raft Communication](/docs/server-configuration/#raft-communication) and [Raft Queueing and Batching](/docs/server-configuration/#raft-queueing-and-batching).

### Live-Replica Retention

A live follower that recently needed snapshot rescue limits compaction to a retention depth. When the recent-history window is enabled, this formula gives the effective depth.

```text
max(CompactionLiveReplicaLagBudget, min(recent-window entries, CompactionLiveReplicaLagCap))
```

`--raft-compaction-live-replica-lag-budget` defaults to 1,000,000 entries. `--raft-compaction-live-replica-lag-window` (180,000 ms) sizes the recent history from the leader's observed commit rate; `0` uses the entry budget alone. `--raft-compaction-live-replica-lag-cap` (10,000,000 entries) caps the window's increase; nonpositive disables that increase, and it does not lower a larger entry budget. A new leader initially uses the entry budget.

This is a bounded catch-up aid. It **doesn't guarantee that a pause of that many milliseconds avoids a snapshot**. These factors also constrain compaction.

- Liveness
- The separate silent-peer retention window
- Checkpoints
- Application durability
- PITR floors

A replica outside retained history needs snapshot seeding.

An unresolved snapshot install also protects retention at its seeding boundary across transfer retries. Followers include the in-progress install index in acknowledgements. This means that a successor leader can preserve that tail too. Peers that are being seeded don't receive entry-carrying backfill while the install occupies their executor. Kahuna waits for a stalled install. It doesn't re-anchor the install as ordinary log catch-up. This can retain more WAL than the normal live-replica budget until the install resolves. It does not guarantee install completion or replace snapshot deadlines.

### Followers Retain the Leader's Catch-Up Floor

The leader sends its effective live-replica retention floor and composed entry budget on AppendLogs/heartbeat traffic. Followers apply that floor to their own WAL compaction when they accept the term's leader. This means that a future leader retains the same protected catch-up history. The history isn't compacted away first. A zero floor report preserves the previous floor, and an explicit no-constraint report clears it. Application-durability and PITR floors also constrain compaction independently.

This extends the bounded retention policy across replicas; it does not retain all history indefinitely or guarantee that a lagging replica can avoid snapshot seeding.

### Message Size Limits

`--raft-grpc-max-message-bytes` defaults to 16 MiB and bounds peer send/receive messages. Keep outbound batch/backfill payload limits below it to allow protocol overhead. Raise receivers' message limits before raising senders' payload sizes. These transport limits do not replace snapshot staging caps.
