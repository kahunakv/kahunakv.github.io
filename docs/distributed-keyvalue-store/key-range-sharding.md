# Key-Range Sharding

By default, Kahuna decides which [partition](/docs/glossary/#partition) stores a key by hashing the key's key space (the part before the last `/`). This spreads unrelated data evenly, and you don't need to plan. However, each key space is then on exactly one partition. For a large key space such as `users/...` or `orders/2026/...`, that one partition then stores all of its data and takes all of its writes. The key space can't be split.

Key-range sharding removes that limit for the key spaces you choose. Keys remain in sorted order, and the key space is cut into contiguous ranges that can be on different partitions. Kahuna splits a range when it grows too large or too busy. Use key-range sharding in these cases.

- A key space may outgrow one partition, in data size or in write rate.
- You read keys in order or by range, such as all orders between two IDs, and want those reads to touch only the ranges they overlap.
- Transactions on different parts of a large key space should not contend with each other.

Keep the default hash routing for small key spaces and caches, and for data that you access only by exact key. If you only need a small group of related keys on one partition, [buckets](/docs/distributed-keyvalue-store/buckets/) are simpler.

## Key Spaces

A **key space** is the same boundary that defines a [bucket](/docs/distributed-keyvalue-store/buckets/#what-a-bucket-means): the part of a key before the last `/`. For example, `orders/2026/0001` belongs to key space `orders/2026`.

Kahuna decides the routing mode for each key space. It doesn't decide it for individual keys. This means that hash-routed and range-routed key spaces can coexist in the same cluster.

## Hash Routing

Hash routing is the default because it spreads unrelated workloads across partitions with very little planning.

Hash routing works well for these key spaces.

- caches
- service configuration
- metadata that is read and written by many nodes
- key spaces where locality does not matter

In hash mode, all keys in the same key space route to the same partition because Kahuna hashes the key space boundary. It doesn't hash the full leaf key. This makes `get by bucket` possible for prefixes such as `services/`.

Hash routing can also co-locate related key spaces with a [placement group](/docs/distributed-keyvalue-store/buckets/#placement-groups). Rows and their secondary indexes stored under separate prefixes then land on the same partition.

## Key-Range Routing

Key-range routing is for key spaces where **adjacent keys should stay adjacent**.

Kahuna stores a set of **range descriptors** for that key space. It doesn't hash the key space to one partition forever. Each descriptor maps a contiguous half-open interval of keys to one partition.

```text
[-inf, users/0250)      -> partition A
[users/0250, users/0700) -> partition B
[users/0700, +inf)      -> partition C
```

This gives Kahuna three things that hash routing can't provide.

- **ordered locality** for keys such as `users/0001`, `users/0002`, `users/0003`
- **range-scoped reads** that only touch the ranges they overlap
- **range-scoped locking and contention**, which prevents unrelated slices of a large key space from blocking each other

When a slice grows hot or large, Kahuna can split it into two smaller slices and move the upper half to a different partition while preserving key order. This is the model used by systems such as Spanner and CockroachDB.

## Ordered Range Scans

An ordered scan can read across a split in key order. In the example above, partition B starts at `users/0250`. A scan ending at that key includes it once if `endInclusive` is true. An exclusive end stops before it. A range lock uses the same boundary rule.

For a full traversal, use [`ScanByRange` or `scanByRange`](/docs/distributed-keyvalue-store/api/). If you handle pages directly, **stop when `HasMore` is false**. A page can contain zero rows and a valid `NextCursor` after the server skips deleted keys. Pass the cursor back unchanged to resume after the last key examined. Using the last row returned can repeat work or miss the rest of the scan.

### One Timestamp Across Pages

Servers with `GetScanSnapshot` support select one timestamp for an ordered scan of persistent keys when you omit the read timestamp. The first page reads at that timestamp and the cursor carries it forward. For example, if a transfer updates two balances in different ranges, the scan sees both changes or neither. Starting a second scan selects a new timestamp.

| Ranges covered | How the first page gets its timestamp |
|---|---|
| One | The leader selects a timestamp that covers the commits already applied on the partition. |
| Several | The server asks the relevant leaders in parallel and takes the highest timestamp. This adds a round trip when leaders are remote. |

If a leader can't confirm its leadership, the scan can return `MustRetry` even if page one would end before that leader's range. A first page can also wait up to one second for a commit that might affect its rows. For details, see [Blocked Scan Pages](/docs/internals/range-scan-observations/#blocked-scan-pages).

A shared timestamp doesn't freeze writes. A concurrent write to a range the scan hasn't reached can appear if its commit timestamp falls at or below the selected time. For long scans, use an explicit timestamp and a [snapshot hold](/docs/distributed-keyvalue-store/snapshot-holds/) to protect the required history. Pruning can otherwise cause `SnapshotTooOld`.

This automatic snapshot applies to ordered persistent range scans. Ephemeral scans and bucket reads across ranges can see different moments. Early builds of 1.23.0 lack `GetScanSnapshot`. During a rolling upgrade, a single leader lacking this call can cause a scan to read different ranges at different times. Verify support across the cluster before relying on the shared timestamp.

## Splits, Merges, and Fencing

When a key-range space grows, Kahuna can split one range into two smaller ranges. When two neighboring ranges become too small, Kahuna can merge them.

For example, splitting the range `[users/0250, users/0700)` at `users/0500` leaves the lower half on its partition and gives the upper half to a new partition.

```mermaid
flowchart TD
    subgraph Before[Before the split]
        R["[users/0250, users/0700)<br/>partition B"]
    end
    subgraph After[After the split at users/0500]
        Lo["[users/0250, users/0500)<br/>partition B"]
        Up["[users/0500, users/0700)<br/>new partition D"]
    end
    R -->|lower half| Lo
    R -->|upper half| Up
```

Automatic splitting has two independent triggers. The count trigger splits a range after it reaches a configured number of keys. The opt-in load trigger splits a range whose persistent write rate and [write-ahead log](/docs/glossary/#write-ahead-log-wal) (WAL) backlog remain high, even when the range contains relatively few keys. Load-based splitting selects a split key from observed write distribution and requires [leader balancing](/docs/leader-balancing/) to relocate work across nodes.

For configuration and limitations, see [Load-Based Range Splitting](/docs/distributed-keyvalue-store/load-based-range-splitting/).

Range moves are protected by a **generation fence**. The client or coordinator routes each write with the range descriptor generation it knows. If the range split or moved before the write is replicated, the write is rejected with `MustRetry`, and the caller resolves the key again and retries against the new range owner.

```mermaid
sequenceDiagram
    participant C as Client or coordinator
    participant B as Partition B (old owner)
    participant D as Partition D (new owner)
    C->>B: Write users/0600 with generation g
    Note over B: Range split, users/0600 moved to D
    B-->>C: MustRetry
    Note over C: Resolve the key again
    C->>D: Write users/0600 with new generation
    D-->>C: Success
```

This prevents writes from silently landing on stale partitions after a split or merge.

Splits and merges also pause writes to the moving key interval during the copy and cutover window. Kahuna combines a range lock on the source partition with a replicated descriptor deadline. New writes to that interval can return `MustRetry`. `--range-move-quiesce-ttl` bounds this write fence (default 30 seconds, minimum 1 second). If a move uses up its quiesce window, cutover fails with `QuiesceExpired`. The move must retry. It must not route away from writes admitted after the fence expired.

Before completing the copy, the mover asks the source leader to confirm quorum leadership, apply the updated map and finish previously dispatched writes. Failure to confirm within five seconds returns `QuiesceFailed` and leaves cutover for a retry. An older source lacking this check logs a warning and uses the previous procedure. A leadership change during that window can leave a gap in protection.

An interactive commit that arrives during the pause can return `MustRetry`. Retry with the same handle. If the pause interrupts a commit already in progress, the coordinator may need to abort it to let the copy proceed. See [Range Moves and Retries](/docs/distributed-keyvalue-store/transactions/#range-moves-and-retries).

A copy that can't read a page within five seconds during the pause returns `TransferFailed`. The log can identify the blocking key and transaction, for example `ClaimedIntent on key 'users/0300'`.

Committed data and transaction records are replicated to the destination before cutover, and so are prepared [write intents](/docs/glossary/#write-intent). The partition IDs that a merge retires aren't reused. The mechanics are in [Internals: Handoff and Retirement](#internals-handoff-and-retirement).

Moves also carry revisions at registered snapshot holds, including deletions that occur between copy passes. Merges copy held history while writes to the moving range are paused, which can lengthen that pause. Other old historical timestamps can return `MustRetry` after cutover. A merge bounds history across the entire merged range. See [history across replica and range moves](/docs/distributed-keyvalue-store/snapshot-holds/#history-across-replica-and-range-moves). A key's selected history must fit in one replication message. A very large value or many held revisions can make a move attempt fail before cutover.

## Partition 0

The range-descriptor map is replicated on **partition 0 (the system partition)** so that all nodes can resolve key-range ownership consistently.

The system partition has these roles.

- partition `0` is the system partition
- the range map is committed on partition `0` beside the cluster partition-map coordinator
- data ranges live on data partitions starting at partition `1`

The descriptor map is therefore durable cluster state. It isn't a local cache.

## Choosing Between Buckets and Key Ranges


- **[Buckets](/docs/distributed-keyvalue-store/buckets/)** are a single-partition grouping technique. They are ideal when a small or moderate prefix such as `services/` should stay together on one partition and be read with `get by bucket`.
- **Key ranges** are a scalable locality technique. They are ideal when keys must stay ordered, the key space may grow beyond one partition, and you need range-scoped locality and future splits.

These key spaces often need key-range routing.

- `users/0001`, `users/0002`, `users/0003`
- `orders/2026/000001`, `orders/2026/000002`
- time-ordered event or ledger keys

`get by bucket` is a **single-partition** operation. It remains the right tool for hash-routed bucket prefixes and for small unsplit key spaces.

Once a key-range space has actually split, treat it as a multi-range ordered space, and use **ordered range reads**. Don't plan to fetch the complete bucket from one partition. The cluster serves the data consistently, but the request can span multiple ranges.

## Split Capacity Limits

Each split creates another data partition, with separate replication and WAL work. Use `--raft-max-partitions` to cap the cluster-wide count. Use `--range-max-ranges-per-key-space` to prevent one hot key space from consuming all available slots. Both default to `0` (unbounded). A positive cluster bound must be at least `--initial-cluster-partitions`; configure it identically on all nodes, because the system-partition leader enforces it.

At either bound, a manual split returns `PartitionLimitReached`, `determinate: true` (HTTP 409), with a reason identifying the bound. No destination partition is created and no descriptor changes. Merge or remove partitions, or raise the relevant bound, before retrying. Initial registration can share an existing data partition; the range quota is checked when splitting.

Automatic count-based splitting scans the full range before choosing a split point, even if the range exceeds the count threshold early. With replica placement, the trigger can request scan pages from the range leader when the system-partition leader doesn't host the range. Count- and load-based splitting both honor the capacity limits. After a cluster-limit refusal, the trigger pauses until the committed partition count falls or the cooldown expires (`RangeSplitIndivisibleCooldown`, embedded only, default 5 minutes). A full key space is skipped until its range count drops below its quota. `kahuna.range.split.limit_refusals` labels refusals with `reason="partition_limit"` or `reason="key_space_quota"`.

## How a Key Space Becomes Range-Routed

Key-range routing is an explicit opt-in. The key space must be registered so Kahuna flips that space from hash mode to key-range mode and seeds its initial whole-space descriptor. You register once, and all nodes pick up the routing mode from the committed descriptor map (see [Registration and reconciliation](#registration-and-reconciliation)).

A new space starts on the partition that hash routing selects for its [placement group](/docs/distributed-keyvalue-store/buckets/#placement-groups). If another space in the group already has range descriptors, the new space follows that sibling's first range instead. The sibling named exactly like the group takes precedence; otherwise the lowest ordinal sibling name is used. With this rule, related row and index spaces are together at first, including after the group's anchor range has moved. Later splits can separate them. Registration does not relocate existing data or rewrite existing descriptors.

The CLI contacts the configured endpoints to register and verify their local routing views. If admin authorization is enabled, use a caller that supplies the [admin key](/docs/admin-operations-authorization/).

```bash
kahuna-cli \
  -c "https://kahuna-1:8082,https://kahuna-2:8082,https://kahuna-3:8082" \
  --register-key-range users
```

Committed descriptors propagate the routing mode to other nodes; operators do not need to manually register each node for propagation. CLI fan-out verifies answering nodes. `Indeterminate` means local descriptor visibility was not established and can follow a committed proposal: read again or retry. Don't assume that registration was rolled back.

The registration response has these fields.

| Field | Meaning |
|-------|---------|
| `success` | The answering node routes the space by key range and sees at least one descriptor. |
| `status` | One of these values: `Seeded`, `AlreadySeeded`, `Indeterminate`, `InvalidInput`, `KeyRangeDisabled`. |
| `seeded` | This request committed the initial descriptor. False can be a success if another request already seeded it. |
| `routingMode` | The answering node's local routing mode for the key space. |
| `descriptorCount` | Descriptors visible to the answering node. |

`Indeterminate` means the node-local mode changed but the descriptor is not visible on that node yet. Re-read the range map before writing to the space.

Unregister a key space with this command.

```bash
kahuna-cli \
  -c "https://kahuna-1:8082,https://kahuna-2:8082,https://kahuna-3:8082" \
  --unregister-key-range users
```

## Inspect and Administer Ranges

Read the applied range map from any node.

```bash
kahuna-cli -c "https://kahuna-1:8082" --ranges
kahuna-cli -c "https://kahuna-1:8082" --ranges --key-space users
```

REST exposes the same map.

```http
GET /v1/ranges
GET /v1/ranges?keySpace=users
```

The response includes `initialized` and the answering node's `localEndpoint`, with one entry for each key space. Each key-space entry includes its node-local `routingMode` and its ordered descriptors. A descriptor has these fields: `startKey`, `endKey`, `partitionId`, `generation`.

For metadata-mode clients, `GET /v1/cluster/routing` also publishes the hash placement rule. The rule includes the algorithm (`kahuna.placement-group-jump-xxh32-v1`) and the separators (`/` for key spaces, `|` for placement groups). It also includes the hash pool size and the partition offset. Clients that don't understand the exact rule use their fallback. They don't guess.

Range scan page failures are visible through `kahuna.kv.scan_page_retry_budget_exhausted` and `kahuna.kv.scan_page_failed`. A non-zero rate means that callers receive retryable or loud scan failures. They don't receive silently truncated results.

Force a split at an exact key.

```bash
kahuna-cli \
  -c "https://kahuna-1:8082,https://kahuna-2:8082,https://kahuna-3:8082" \
  --split-range users \
  --split-key users/0500
```

This is the REST equivalent.

```http
POST /v1/ranges/split
Content-Type: application/json

{"keySpace":"users","splitKey":"users/0500"}
```

Only the [leader](/docs/glossary/#leader-follower-and-learner) of the partition that owns the range map can split. A non-leader returns `NotLeader` and can include `leaderHint`.

The split response includes `determinate`. Check it before you take action.

| `status` | `determinate` | Meaning |
|----------|---------------|---------|
| `Succeeded` | `true` | The range split and `newPartitionId` serves the upper half. |
| `NotLeader` | `true` | No action was attempted. Retry against the hinted leader or another endpoint. |
| `NoRange` | `true` | The key space is unregistered or no descriptor covers the split key. |
| `InvalidSplitKey` | `true` | The key would create an empty range or is outside the covering range. |
| `BelowMinRangeSize` | `true` | The policy refused the split because one half would be too small. |
| `PartitionLimitReached` | `true` | Cluster partition limit or key-space range quota reached. No partition was created, and the map didn't change. See [Split Capacity Limits](#split-capacity-limits). |
| `PartitionCreationFailed` | `true` | The map did not change, though an unused partition may have been created. Retry allocates a fresh partition ID. |
| `TransferFailed`, `QuiesceFailed`, `QuiesceExpired`, `CutoverFailed`, `ConcurrentSplit`, `Indeterminate` | `false` | The map can change later. Read `GET /v1/ranges` again. |

Run the merge pass on demand.

```bash
kahuna-cli -c "https://kahuna-1:8082" --merge-ranges
```

This is the REST equivalent.

```http
POST /v1/ranges/merge
```

Merge scans all key-range spaces and folds adjacent ranges that are below the configured minimum. A per-key-space merge API isn't available, and a request-level size override isn't either. A non-leader returns `NotLeader`. It doesn't return `0` merges. This means that `0` shows that a leader executed the pass and found no eligible ranges.

Range admin is also available through gRPC and both clients.

## Internals: Handoff and Retirement

This section describes the mechanics behind splits and merges, and registration. You don't need it to use key-range sharding.

### Handoff

Split/merge quiesce uses a leader-local `WriteFence` range lock: it blocks new mutations while allowing Shared readers and does not plant per-key intents. Descriptor transitions retain a generation fence and deadline. Data and completion receipts must be replicated at the destination before cutover, and so must transaction records and prepared intents. Handoff uses bounded batches (512 items, with a 1 MiB intent-byte target); a single oversized intent or same-key group can exceed those targets.

### Retirement

Merge cutover records `RetiredPartitionIds` in replicated metadata. A later partition 0 leader can finish removing the retired groups; partition identifiers are not reused. The backend remains node-global and range ownership determines slices to move or purge. With explicit replica placement, node-global storage doesn't mean that all nodes store all partitions.

### Registration and reconciliation

Registration has two parts.

- the range-map store reconciles routing modes under its install lock before publishing each committed or restored map; registration waits for local descriptor visibility
- all map paths use this same projection, for example startup and live range-map apply, and also restore and partition-0 snapshot installation; a route captures the map before reading its mode, then re-reads under the install lock if it raced publication
