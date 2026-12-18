# Snapshot Transfer Internals

When a replica falls too far behind to catch up from the log, Kahuna copies all the data of the [partition](/docs/glossary/#partition) to it. Examples are a new replica, or a replica that was offline for a long time. Use this page when you investigate a slow or failed snapshot install, or its memory and disk use.

Kahuna registers whole-partition state transfer with Kommander, its [Raft](/docs/glossary/#raft) library. A replica that needs history older than the leader's Raft log floor is seeded from the leader's snapshot. The log floor is the oldest entry that the leader has retained. The replica then replays the retained tail. This page describes how the snapshot is exported and verified, and how it is installed. For when snapshots happen, and for their options and outcomes, see [Snapshot Installation and Raft Recovery](/docs/snapshot-and-raft-recovery/).

## What a Data-Partition Snapshot Carries

`PartitionStateTransfer` exports these parts of the partition state.

- Key/value rows
- Persistent lock state
- Completion receipts
- Transaction records
- Prepared [intents](/docs/glossary/#write-intent)
- The committed-head/settled-transaction ledger

Ownership is derived from the range map or hash routing over the node-global backend.

Export uses a state-transfer-only writer flush. The flush drains queued backend writes and persists durability floors. It doesn't run revision pruning, and it doesn't wait for its partition 0 catch-up confirmation. Export then reads backend rows, and the rows include state applied through the requested boundary. This boundary is an **at-least boundary**. It isn't an exact point-in-time image. Pages and store slices can include later applies, and the receiver replays the retained tail idempotently. Don't use it as an operator backup cut.

Export writes paged, checksummed rows and store payloads into separate spillable buffers. A buffer is in memory up to 64 MiB. After that, it uses a file under `{StoragePath}/snapshot-export_{StorageRevision}`. The complete export is assembled before it is sent. The buffers limit the memory of each buffer. They don't limit decoded state or total heap. If a usable spill directory isn't available, the buffers remain in memory. For more information, see [snapshot sizing and defaults](/docs/snapshot-and-raft-recovery/#snapshot-options).

Exports include revisions at registered hold timestamps and a recent continuous history window. Installation records its coverage before reporting success; older timestamps outside that coverage return `MustRetry`. A pin covers its exact timestamp only. See [historical coverage](/docs/distributed-keyvalue-store/snapshot-holds/#history-across-replica-and-range-moves).

[Partition 0](/docs/glossary/#partition-0) (the system partition) uses `MetaSystemStateTransfer` instead: it transfers the range map and snapshot-floor hold registry together. The data-partition streaming-install description below does not apply to that separate metadata decoder.

## Export Ordering

Whole-partition export captures prepared intents and the committed-head ledger before it drains persistence. It then scans rows and locks. With this order, if a captured head is missing its intent, its materialized row is flushed before the scan. A by-reference replay that an installed snapshot already reflects verifies persisted row coverage. A ledger entry alone doesn't prove that the value exists. Missing reconstruction is a [containment](/docs/internals/replication/#containment) condition: the node stops serving the partition and requests reseeding. The write isn't skipped silently.

## Verification and Installation

The receiver stages the complete transfer before it installs it. Data-partition import makes two passes through the seekable staged stream.

1. **Verify before changing state.** Check the partition id and each page and store checksum. Also check the decoding of receipts and records, and of intents. A truncated stream or a checksum failure leaves the prior state untouched, and so do undecodable store entries. When `OnePhaseApplyTimeValidation` is enabled, a snapshot lacking the committed-head ledger is refused.
2. **Replace the owned state.** Mark the install incomplete. Run the same state-transfer-only persistence drain. Purge the old owned rows and store slices, and stream in the replacement state. Release the old intent/ledger slice before you build its replacement. Persist store snapshots and invalidate resident key/value and lock state. Then record the install for watch resume. After all fallible hooks complete, persist the application-durability floor at the installed boundary. Don't lower an existing higher floor. Then clear the incomplete marker and notify the live durability tracker. If success is reported before this floor is durable, a restart could request the snapshot that was just installed. Compaction could also use an obsolete floor.

## Batching and Memory

Backend batches flush at 4,096 rows, or when accumulated value bytes reach 16 MiB. The final row can exceed the byte threshold. The threshold isn't a maximum value size. Records and receipts are decoded one entry at a time. However, the intent/ledger section is decoded in full for replacement, and the final installed state must fit the node. Streaming reduces temporary working memory. Total memory continues to depend on partition size.

A non-seekable input is copied once into pooled memory segments. Kommander's staged receive streams are seekable, including disk-backed streams.

## Partial Installs and Concurrency

Installation is a **recoverable replacement**. It isn't a backend transaction over the entire partition. A storage or invalidation-hook failure after mutation starts can leave partial rows. The incomplete marker remains, and a retry purges the owned state of that attempt before it installs again. The marker records the interruption on disk. However, no production code calls `IsInstallIncomplete`, and the marker alone doesn't create a startup serving fence. Don't assume automatic crash recovery from that marker.

A second import of the same partition during an import is refused. It isn't queued. The in-process install flag is released on success or failure, and other partitions have independent install gates. Install and un-host purge of one partition can't interleave. Cancellation, or the loss of a sender acknowledgement, doesn't roll back an install that is already in progress in Kommander's installer.

## Install Timing

`kahuna.partition_install.phase_duration` records milliseconds tagged by `phase`. The tag has these values: `verify`, `gate`, `drain`, `purge_rows`, `purge_stores`, `rows`, `stores`, `snapshots`, `floor`, `hooks`, `total`. Each install logs a breakdown at Information level. An install that takes 10 seconds or more also logs at Warning and increments `kahuna.partition_install.slow_total`.

The purge log shows the owned pages deleted and the backend pages scanned, with the rows in those pages. A purge can scan a large part of node-wide storage and delete little. Its cost depends on the backend family as well as on the size of the installed partition. Use the dominant phase to find the source of a delay, for example writer drain or backend scanning. An import occupies the partition executor. This means that normal apply waits until the import finishes.

## Startup Decoding

Transaction-record and receipt snapshot files are also decoded entry by entry at startup. Prepared intent snapshots are parsed directly from a file stream, but the decoded intent state is retained in memory.
