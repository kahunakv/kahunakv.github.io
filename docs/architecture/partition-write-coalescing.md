# Partition Write Coalescing

When many clients write to the same [partition](/docs/glossary/#partition) at once, their persistent writes share one replication round trip. Each write doesn't pay for a separate round trip. Like group commit in a relational database, this reduces [WAL](/docs/glossary/#write-ahead-log-wal) appends and [quorum](/docs/glossary/#quorum) round trips, and synchronous disk flushes. This means that bulk imports and busy buckets get higher write throughput, and application code doesn't change.

Kahuna does this by coalescing writes before it proposes them to [Raft](/docs/glossary/#raft). Coalescing is on by default, and the defaults are designed so that most writes don't get visible latency. Most deployments keep the defaults. If you measure a write bottleneck on one partition, see [When It Helps](#when-it-helps) and [Tuning](#tuning).

A direct write is a non-transactional persistent key/value mutation. These operations are direct writes.

- `SET`, including conditional and `NOREV` variants
- `DELETE`
- `EXTEND`
- .NET client equivalents, such as `SetKeyValue(...)` and `DeleteManyKeyValues(...)`
- TypeScript client equivalents, such as `set(...)` and `deleteMany(...)`

Persistent lock mutations use the same per-partition aggregator: acquire, extend, unlock. This means that they coalesce with each other and with key/value writes to the same partition.

Ephemeral writes do not use this path because they are in-memory only. In-flight transactional writes also do not enter this path while the transaction is open; they stage [write intents](/docs/glossary/#write-intent) on their owning [actors](/docs/glossary/#actor). When an all-persistent durable transaction finalizes, its [canonical transaction record](/docs/internals/transaction-lifecycle/#basic-concepts) and prepared-intent deltas use the same partition scheduler as direct writes.

## How It Works

Each persistent write belongs to one Raft partition. For a direct key/value mutation, the partition leader validates the write and stages the in-memory intent. It then serializes the log record and hands that record to a leader-local write aggregator.

The aggregator has a queue for each partition. It doesn't always propose each record immediately. It can send several records for the same partition in one Raft call. Writes from different clients and from batch APIs share the same partition queue. This means that coalescing works across requests, and also in one `SetManyKeyValues(...)` call.

The diagram shows three concurrent callers sharing one Raft call. The queue dispatches when `--kv-write-linger-ms` elapses or a batch reaches `--kv-write-max-batch-items` or `--kv-write-max-batch-bytes`. A write that cannot be admitted, or waits longer than `--kv-write-max-queue-delay-ms`, returns `MustRetry`.

```mermaid
flowchart TD
    A[Caller A] --> Q
    B[Caller B] --> Q
    C[Caller C] --> Q
    Q[Partition queue] -->|"linger elapsed<br/>or batch full"| R[One Raft call]
    Q -.->|"queue full<br/>or max delay"| MR[MustRetry]
    R --> Act["Owning actors apply<br/>committed result"]
    Act --> A2[Resolve A]
    Act --> B2[Resolve B]
    Act --> C2[Resolve C]
```

The scheduler is shared across compatible persistent log types for the same partition. A batch may contain direct key/value records plus durable transaction-record or prepared-intent entries from concurrent durable transactions. Each queued item has a separate completion path. This means that a mixed batch can resolve each caller or transaction finalizer independently.

Durable transaction records have one live writer: the ordered apply stream driven by Raft. A finalizer that submitted a durable record waits for that ordered apply result. It doesn't apply the record from the proposal completion callback. This way, the transaction stores of the proposing leader are in the same log order as followers, including during leadership changes and bundled commits.

The scheduler also tracks keys whose writes have been proposed but are awaiting apply. A named-key read, staged write, point-lock operation, or commit probe can proceed after leadership confirmation if pending entries cannot affect its keys. Work that cannot be narrowed to named keys still uses the partition-level barrier.

Some transaction work is outside this scheduler on purpose. Ephemeral transaction staging, and the ephemeral subset of a mixed transaction, use the legacy in-memory prepare/commit/rollback path. The persistent durable subset enters the scheduler only if finalization writes durable entries: canonical records, prepared intents, materialization records, settlement deltas. By default, settlement apply installs committed values from prepared intents in the same log entry that resolves them. See [Durable Settlement](/docs/internals/durable-settlement/).

Kahuna preserves normal consistency.

- writes for a partition remain ordered
- batches dispatch in FIFO order, with one in-flight batch per partition by default
- different partitions can commit concurrently
- each caller is resolved only after the owning key/value actor applies the committed result
- failed or stale queued writes return `MustRetry`, and they aren't dropped silently
- durable transaction finalization entries are applied in Raft-commit order before their finalizer is resolved

## When It Helps

Write coalescing is most useful when a workload sends many persistent writes to the same partition in a short period.

- bulk imports
- high-concurrency `SetManyKeyValues(...)` or `DeleteManyKeyValues(...)`
- cache refreshes using persistent durability
- service registry updates under one bucket
- ordered key spaces where a hot range maps to one partition
- concurrent durable transactions that update keys on the same partition

It helps less when writes are spread thinly across many partitions or arrive one at a time with little overlap. In that case the batch size may stay close to one, and the main cost is the small aggregator hop.

In the default hash-routed model, keys sharing the same bucket or key-space route to the same partition, which gives the aggregator more to combine. Key-range routing can split large ordered spaces over time. This means that a very large import can spread across multiple partition queues after ranges split.

## Tuning

The defaults are intended to improve throughput, and most direct writes don't get visible latency. Tune only after measuring with representative traffic.

| Server Flag | Default | Description |
|-------------|---------|-------------|
| `--kv-write-linger-ms` | `1` | Delay from the oldest queued persistent partition write before a partition batch is proposed. `0` dispatches an idle partition immediately. |
| `--kv-write-post-completion-hold-ms` | `0` | Optional hold after a batch completes before the next sub-threshold batch dispatches. This can increase batch density under saturated same-partition load. Full batches and queue-age releases bypass the hold. |
| `--kv-write-max-batch-items` | `512` | Maximum submissions selected for one Raft call. An ordered bundle can contribute multiple log entries. |
| `--kv-write-max-in-flight-batches` | `1` | Maximum batches one partition may have awaiting Raft results at once. Higher values pipeline quorum waits while preserving FIFO dispatch order. |
| `--kv-write-max-batch-bytes` | `4194304` | Target serialized bytes selected for one Raft call. A single oversized item dispatches alone. |
| `--kv-write-max-queued-items` | `8192` | Maximum admitted persistent submissions per partition, including writes already in flight. |
| `--kv-write-max-queued-bytes` | `33554432` | Maximum admitted serialized bytes per partition, including writes already in flight. |
| `--kv-write-max-queue-delay-ms` | `1000` | Maximum pre-dispatch wait before a queued write is released as `MustRetry`. |
| `--kv-write-aggregator-inbox-size` | `16384` | Ordinary submission inbox bound per aggregator lane. Control messages are exempt. |
| `--persistence-max-unflushed-items` | `1000000` | Maximum committed key/value writes held in memory awaiting background flush before ordinary writes receive retryable backpressure. |
| `--persistence-max-unflushed-bytes` | `536870912` | Maximum value bytes held in memory awaiting background flush before ordinary writes receive retryable backpressure. |

Durable transaction decisions and settlement use terminal submissions. Materialization and recovery also use them, and so does range-metadata handoff. Terminal submissions have reserved headroom above the ordinary queue caps. This means that a partition saturated with ordinary writes can finish already-prepared transactions. The terminal reserve and node-global queue settings are `KahunaConfiguration` fields today. They aren't public server CLI flags.

Use `--kv-write-linger-ms 0` when uncontended single-write latency matters more than coalescing. Keep a small positive linger, such as the default `1`, when same-partition bursts are expected.

Under sustained load, a completed batch can immediately free the next batch before the linger window has time to collect more arrivals. `--kv-write-post-completion-hold-ms` adds a small wait after completion so sub-threshold batches can grow denser. Keep it at `0` unless metrics show a saturated partition dispatching batches that stay far below the item and byte caps.

`--kv-write-max-in-flight-batches` can help when one partition has enough buffered work that Raft round-trip latency is the bottleneck. Raising it allows multiple batches for that partition to wait on Raft concurrently. Dispatch remains FIFO. However, higher values can increase tail latency and retry fan-out during leadership changes. Increase the value gradually, and measure.

Increasing `--kv-write-max-batch-items` or `--kv-write-max-batch-bytes` can improve throughput for large bursts, but it can also make one partition's committed batch larger. If tail latency rises, reduce the batch caps or the linger window.

Queue limits are backpressure controls. If a partition queue fills, Kahuna returns `MustRetry` so clients can retry through the normal routing path. Don't raise queue limits only to hide sustained overload. First, check whether the partition is hot and whether key-range splitting applies. Also check whether leader balancing can move work to another node.

The persistence backlog limits protect the post-Raft side of the pipeline. Once writes are committed but not yet flushed to the materialized backend, Kahuna stores them in memory. This prevents checkpoints from moving the WAL floor past the only durable copy. If the unflushed item or byte budget is exceeded, ordinary writes receive retryable backpressure with reason `unflushed_backlog`. Terminal durable transaction work has reserved headroom. This means that prepared transactions can finish.

The backlog monitor warns before the gate closes. It logs when the backlog reaches 75% of either budget, logs again when ordinary write backpressure starts, repeats reminders while the gate remains closed, and logs when the backlog drops below the reopen threshold.

The number of aggregator lanes is derived from the key/value worker count. There isn't a separate lane-count flag. Raft work is detached per partition. This means that the lane count isn't the same as Raft concurrency.

## Transactional Set-Many

Non-transactional set-many and all delete-many calls fan out through ordinary per-key writes, which can meet in the aggregator. Transactional set-many sends each actor its items in one message, and it checks all items before it stages any. A batch spanning actors or partition leaders checks all groups before starting the stage round. Staged persistent writes reach replication at transaction commit through durable-intent finalization.

A failed check leaves successful checks as `NotApplied`. They aren't `Set`. Cross-actor checks are not one atomic turn: an optimistic writer can intervene before stage and leave some groups staged. See [Transactional Set-Many](/docs/distributed-keyvalue-store/transactions/#transactional-set-many) for caller handling and pessimistic lock requirements.

## Retry Semantics

A write released from the aggregator returns `MustRetry`. Common causes are leadership changes and full queues. Moved ranges and proposal timeouts can also cause it, and so can a restore in progress or a shutdown.

For direct non-transactional writes, retrying is at-least-once behavior. A timeout near the Raft round trip does not always prove whether the original write committed. If an application needs exactly-once business semantics, use a transaction or a compare condition. An application-level idempotency key also works.

For durable transaction finalization, a rejected prepare or decision entry is reported back to the transaction coordinator. The coordinator then returns the correct transaction-level outcome, commonly `MustRetry` for uncertain infrastructure conditions or `Aborted` for real conflicts.

For the full transaction path that uses the aggregator, see [Transaction Lifecycle](/docs/internals/transaction-lifecycle/).

## Metrics

Write-coalescing metrics are published on the `Kahuna` meter.

| Metric | Type | Meaning |
|--------|------|---------|
| `kahuna.kv.write.admitted` | Counter | Persistent submissions admitted to the aggregator. |
| `kahuna.kv.write.rejections` | Counter | Rejected or released submissions, tagged by reason, for example `queue_full` or `unflushed_backlog`. |
| `kahuna.kv.write.batches` | Counter | Raft batches dispatched by the aggregator. |
| `kahuna.kv.write.entries` | Counter | Log entries dispatched across all aggregator batches. |
| `kahuna.kv.write.stage_entries` | Counter | Dispatched entries tagged by producing stage, distinguishing prepare/decision/materialize/settle/one-phase work. |
| `kahuna.kv.write.batch_submissions` | Histogram | Submissions per batch; ordered bundles can contain multiple entries. |
| `kahuna.kv.write.cycle_stage` | Histogram | Dispatch-to-dispatch cycle stages, in milliseconds. |
| `kahuna.kv.write.cycle_trigger` | Counter | Closed cycles tagged by next dispatch trigger: `completion`, `wake`, `submit`. |
| `kahuna.kv.write.wake_lateness` | Histogram | Wake delay beyond its deadline, tagged by timer kind and flush/age deadline. |
| `kahuna.kv.write.outcomes` | Counter | Batch outcomes tagged by result: `success`, `transient`, `permanent`. |
| `kahuna.kv.write.batch_items` | Histogram | Entries per dispatched batch. |
| `kahuna.kv.write.batch_bytes` | Histogram | Serialized bytes per dispatched batch. |
| `kahuna.kv.write.queue_age` | Histogram | Age of the oldest item in a dispatched batch, in milliseconds. |
| `kahuna.kv.write.submission_queue_delay` | Histogram | Per-submission admission-to-dispatch delay. Tags include the admission class and log type, and the producer stage, such as `prepare` or `settle`. |
| `kahuna.kv.write.raft_duration` | Histogram | Raft-call duration for aggregator batches, in milliseconds. |
| `kahuna.kv.write.completion_delay` | Histogram | Time from Raft returning to the end of the aggregator completion turn. High values with low Raft duration point at completion handling, and not at consensus. |
| `kahuna.kv.write.queued_items` | Gauge | Admitted writes not yet completed. |
| `kahuna.kv.write.queued_bytes` | Gauge | Serialized bytes admitted but not yet completed. |
| `kahuna.kv.write.in_flight_partitions` | Gauge | Partitions with a batch awaiting a Raft result. |
| `kahuna.durable_tx.ordered_apply_waits_released_on_leadership_loss` | Counter | Durable completions released retryably because this node stopped leading before its ordered apply result arrived. |
| `kahuna.durable_tx.ordered_apply_wait_timeouts` | Counter | Durable completions that did not observe ordered apply within the proposal timeout. |
| `kahuna.durable_tx.redundant_applies_skipped` | Counter | Durable completions that reused the ordered apply result. The state wasn't applied a second time. |
| `kahuna.persistence.unflushed_items` | Gauge | Committed key/value writes that are in memory because the background writer hasn't flushed them. |
| `kahuna.persistence.unflushed_bytes` | Gauge | Approximate value bytes that are waiting for background flush. |
| `kahuna.persistence.writer_inbox_items` | Gauge | Pending messages in the background writer inbox. |
| `kahuna.persistence.unflushed_budget_fraction` | Gauge | Highest used fraction of the configured item or byte backlog budget. |
| `kahuna.persistence.backlog_gate_closed` | Gauge | `1` while ordinary persistent writes are being refused with retryable backlog backpressure. |

The main effectiveness signal is this ratio.

```text
kahuna.kv.write.entries / kahuna.kv.write.batches
```

During a healthy coalescing burst, this ratio should move above one and may approach the configured item cap. If it remains near one under heavy write load, writes may be too spread out across partitions, the linger may be too low for the arrival pattern, or the bottleneck may be somewhere else.

## Advanced Tuning: Cycle Accounting and Precise Wakes

This section and the next matter only if you investigate dispatch timing on a saturated partition. Most deployments keep the defaults.

`kahuna.kv.write.cycle_stage{stage}` records these consecutive stages: `raft`, `completion_mailbox`, `completion_turn`, `hold`, `arrival_wait`, `wake_late`, `wake_mailbox`, `dispatch`. Their sum is `cycle`. Cycles whose batch overlaps a later dispatch, or whose partition goes idle, are omitted. Compare the requested hold with wake lateness. Don't assume that a one-millisecond timer fires exactly on time.

`KeyValueWritePreciseWake` defaults to `false` and is exposed as `--kv-write-precise-wake`. When enabled, one dedicated timer thread per node handles all timed wakes, such as linger and hold. It sleeps in milliseconds with a kernel wait and spins only the sub-millisecond remainder. Each partition has one replaceable wake slot; wake IDs prevent an obsolete wake from clearing a newer one. This avoids depending on a thread-pool continuation for the timer but does not guarantee an exact dispatch deadline. Count/byte thresholds and queue-age release can bypass the hold.

## Advanced Tuning: Fill-or-Time Dispatch

`KeyValueWriteFillTargetTrigger` (`--kv-write-fill-target-trigger`) is off by default. When enabled, a held or lingering buffer can dispatch early when its submission count reaches the learned fill target. Each partition uses the upper median of up to its last 16 timer-dispatched batches; at least eight samples are required. After eight consecutive fill-triggered dispatches, the next batch waits for its timer to provide a fresh sample. A timed batch larger than twice the target clears the sample window and relearns. Full batches and queue-age deadlines retain their existing behavior.

The tradeoff is shorter waits against potentially thinner batches. This changes scheduling. It doesn't change acknowledgement or durability semantics. `kahuna.kv.write.fill_target` records target changes. Compare it with `kahuna.kv.write.batch_submissions` and `kahuna.kv.write.cycle_trigger` (`submit`, `wake`, `completion`). `kahuna.kv.write.wake_lateness` distinguishes `timer=delay|precise` and `deadline=flush|age`.
