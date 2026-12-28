import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Backups and Point-in-Time Recovery

[Raft](/docs/glossary/#raft) replication protects Kahuna against the loss of a node. However, it doesn't protect against bad data. A faulty deploy or an operator mistake can delete or overwrite keys. Replication then copies that change to all replicas within milliseconds. Backups give you a copy of the data from **before** the mistake.

**Point-in-time recovery (PITR)** goes one step further. You can restore to any chosen moment in a recent window, for example "five seconds before the bad deploy started". The window is one hour by default, and at most six hours. A restore isn't limited to the moment of the last backup.

- **Recovery:** recover from accidental deletes or overwrites, or from corrupted application data.
- **Off-cluster copies:** keep a copy of the data outside the cluster. An incident that destroys the disks of the nodes then can't destroy all copies.
- **Inspection:** inspect the state of the data at an earlier time, in a separate directory. The live cluster isn't affected.
- **Node seeding:** seed a new node from a backup. The node then doesn't need a full transfer from its leader. See [PITR Bootstrap](/docs/pitr-bootstrap/).

Kahuna's backup design combines storage-engine checkpoints with the committed Raft write-ahead log (WAL), the ordered log of all committed changes. This design supports full and incremental backups, and recovery to a selected [Hybrid Logical Clock (HLC)](/docs/glossary/#hybrid-logical-clock-hlc) timestamp. Kahuna doesn't schedule backups. You trigger them from the CLI or a client, usually from a scheduled job. The REST and gRPC APIs also have backup calls. On Kubernetes, the [operator can schedule full and incremental backups](/docs/kubernetes-operator/#scheduled-full-and-incremental-backups) and manage their shared storage and retention.

:::caution Restore scope

Backup and restore are available in the server APIs and clients, and in `kahuna-cli`. Restore is offline. It writes a new storage directory, and it doesn't replace the live state of the node that handles the request.

PITR restore reconstructs committed key/value state. Locks are runtime coordination leases and are not part of the restored PITR image. Range metadata is managed by the cluster and should be rebuilt or caught up through normal membership and Raft recovery. Plan recovery procedures around the data types used by the application and test them before relying on a runbook.

:::

When admin authorization is enabled, backup creation and restore require an [admin key](/docs/admin-operations-authorization/). GC and chain validation also require it. Backup listings and chain reads remain ungated.

## Runbook

The usual cycle, from configuration to a running node on recovered data. The sections below explain each step.

1. **Configure all nodes** with the same shared backup directory and cluster ID, and the same PITR window. Also set a restore root on the nodes that accept restores.

   ```bash
   kahuna-server \
     <cluster-options> \
     --pitr-backup-dir /mnt/kahuna-backups \
     --pitr-backup-cluster-id prod-us-east-1 \
     --pitr-restore-root /var/lib/kahuna/restores \
     --pitr-window 14400
   ```

2. **Take a coordinated full backup.** Only the leader of [partition 0](/docs/glossary/#partition-0) can take it. Other nodes answer `NotBackupCoordinator`. In this case, retry against the current leader. Keep the backup ID that the command prints.

   ```bash
   kahuna-cli -c "https://kahuna-1:8082" --backup-coordinated
   ```

3. **Schedule incrementals** from a job runner such as cron, each one using the previous backup as its parent. Keep the interval well within `--pitr-window`. On Kubernetes, the [operator schedules both](/docs/kubernetes-operator/#scheduled-full-and-incremental-backups).

   ```bash
   kahuna-cli -c "https://kahuna-1:8082" \
     --backup-incremental \
     --parent-backup-id <previous-backup-id>
   ```

4. **Restore to time `T`** into a new, empty directory under the restore root. `T` is Unix epoch milliseconds; `0` restores through the end of the chain. The directory is written on the server node that handles the request.

   ```bash
   kahuna-cli -c "https://kahuna-1:8082" \
     --restore <leaf-backup-id> \
     --target-dir /var/lib/kahuna/restores/at-t \
     --target-time-ms <T>
   ```

5. **Start a node on the restored directory.** Use the same storage engine and storage revision as the source, and a new, empty WAL directory. If you don't pass `--initial-cluster`, the node is a standalone node. It serves the key/value data as of `T`, separately from the live cluster.

   ```bash
   kahuna-server \
     --storage rocksdb \
     --storage-path /var/lib/kahuna/restores/at-t \
     --storage-revision v1 \
     --wal-storage rocksdb \
     --wal-path /var/lib/kahuna/restored-wal
   ```

:::note Whole-cluster recovery is not documented yet

These steps recover the data onto one standalone node. A procedure that restores a multi-node cluster from a backup, with all nodes at the same point in time, isn't documented yet. To seed one new node that joins a running cluster, use [PITR Bootstrap](/docs/pitr-bootstrap/).

:::

## Backup Model

The three recovery operations use the same two artifacts.

| Operation | Artifacts | Purpose |
|-----------|-----------|---------|
| Full backup | Storage checkpoint and manifest, with an optional intent frontier | Creates a complete base image at a known WAL position. |
| Incremental backup | Committed WAL segments and manifest | Stores only changes since a parent backup. Its size depends on the write volume since the parent. The dataset size doesn't affect it. |
| Point-in-time restore | Full checkpoint and an incremental chain | Replays changes in order and stops at the requested HLC timestamp. |

The intent frontier contains the prepared transaction [intents](/docs/glossary/#write-intent) that later incremental replay needs. For more information, see [Prepared-Intent Frontier](#prepared-intent-frontier-and-reader-compatibility).

A full backup is the root of a chain. Each incremental backup references its immediate parent and records a contiguous WAL range for each included [partition](/docs/glossary/#partition).

```mermaid
flowchart LR
    F[(Full checkpoint)] --> I1[Incremental<br/>WAL delta] --> I2[Incremental<br/>WAL delta] --> I3[Incremental<br/>WAL delta]
```

Kahuna validates the complete chain before restore. A chain fails validation if it has one of these problems.

- A missing parent
- A cycle
- A first backup that isn't a full backup
- An unexpected full backup in the middle of the chain
- A gap between partition WAL ranges

## Recoverable Window

Kahuna retains a sliding interval of WAL history for point-in-time recovery. `--pitr-window` sets how far back a restore target may be: `3600` seconds (one hour) by default and at most `21600` seconds (six hours). Increasing it retains more WAL and consumes more disk. `--base-snapshot-interval` (default `1800` seconds, no greater than the window) is the intended interval between base checkpoints. A shorter interval reduces WAL replay during restore but creates checkpoints more often.

For example, this configuration retains four hours of recoverable WAL and plans hourly base checkpoints.

```bash
kahuna-server \
  --pitr-window 14400 \
  --base-snapshot-interval 3600
```

Kahuna normalizes invalid values at startup. For the rules and for all backup flags, see [Server Configuration](/docs/server-configuration/#backups-and-point-in-time-recovery).

Kahuna computes a protected WAL floor with this formula.

```text
now - PitrWindow - BaseSnapshotInterval
```

Raft compaction must not remove entries at or above this floor. The extra snapshot interval makes sure that enough history is retained to connect an available base checkpoint to the oldest recoverable timestamp.

On a timeline, a restore target `T` must be in the PITR window. The protected WAL reaches one base snapshot interval further back.

```mermaid
flowchart LR
    F[Protected WAL floor]
    subgraph W[PITR window]
        O["Oldest target<br/>now − PitrWindow"] --> T[Restore target T] --> N([now])
    end
    F -->|BaseSnapshotInterval| O
```

:::note

`--base-snapshot-interval` is used in retention calculations. It doesn't schedule backups. Trigger backups through the CLI or a client, or through an API.

:::

## Create and Inspect Backups

Configure the server first.

```bash
kahuna-server \
  --pitr-backup-dir /var/lib/kahuna/backups \
  --pitr-backup-cluster-id prod-us-east-1 \
  --pitr-backup-mac-key-file /etc/kahuna/backup-mac.key \
  --pitr-restore-root /var/lib/kahuna/restores \
  --pitr-window 14400 \
  --base-snapshot-interval 3600
```

`--pitr-backup-dir` enables the backup APIs, and Kahuna creates the directory when needed. Use the same shared directory on all production nodes (see [Coordinator and Catalog Placement](#coordinator-and-catalog-placement)). The cluster ID and MAC key protect manifests (see [Confidentiality and Authenticity](#confidentiality-and-authenticity)), and the restore root confines remote restores (see [Restore Target Safety](#restore-target-safety)).

### Backup Targets

The built-in target is `local`. To use an external artifact store, load an extension implementing `IBackupStorageProvider` with `--extension-assembly`, then select its case-sensitive target name with `--pitr-backup-target`. Object-storage providers ship separately; choosing a name alone does not install one. Deploy the same provider bundle and settings on all participating nodes.

Keep `--pitr-backup-dir` set even for a remote target: it enables backup APIs and provides local host state, while the provider determines where manifests and artifacts live. Supply provider settings through `--extension-option key=value`. When the provider requires scratch storage, `--pitr-backup-scratch-dir` is mandatory; size it for one full backup. Backup and scratch directories must not be symlinks or group/world writable; Kahuna creates scratch storage with owner-only permissions.

Kahuna opens and starts the selected target before it joins the cluster. Startup stops if the target name is unknown or the settings are invalid. It also stops if scratch storage is missing or the target connection fails. This means that a target problem doesn't wait until the first backup. PITR bootstrap uses the same provider to read the chain before opening the backend. See [implementing and loading backup providers](/docs/storage/custom-storage-engines/#backup-storage-providers).

<Tabs groupId="client-examples">
<TabItem value="cli" label="CLI">

```bash
# Coordinated full backup, recommended for a multi-partition production snapshot
kahuna-cli -c "https://kahuna-1:8082" --backup-coordinated

# Node-local full backup. Under replica placement it can omit partitions hosted
# elsewhere, and restore then rejects its chain with RestrictedCoverage
kahuna-cli -c "https://kahuna-1:8082" --backup-full

# Incremental backup using the previous backup as its parent
kahuna-cli -c "https://kahuna-1:8082" \
  --backup-incremental \
  --parent-backup-id <backup-id>

# Inspect the local catalog and validate a chain
kahuna-cli -c "https://kahuna-1:8082" --list-backups
kahuna-cli -c "https://kahuna-1:8082" --backup-chain <leaf-backup-id>

# Reclaim backup disk or preview the GC plan
kahuna-cli -c "https://kahuna-1:8082" --backup-gc
kahuna-cli -c "https://kahuna-1:8082" --backup-gc --backup-gc-dry-run
```

Add `--format json` for machine-readable output. Interactive mode has three backup commands: `backup full`, `backup coordinated`, `list backups`.

</TabItem>
<TabItem value="dotnet" label=".NET">

```csharp
using Kahuna.Client;
using Kahuna.Shared.Communication.Rest;

var client = new KahunaClient("https://kahuna-1:8082");

KahunaBackupInfo full = await client.TakeCoordinatedBackupAsync();
KahunaBackupInfo incremental =
    await client.TakeIncrementalBackupAsync(full.BackupId);

List<KahunaBackupInfo> backups = await client.ListBackupsAsync();
List<KahunaBackupInfo> chain =
    await client.GetBackupChainAsync(incremental.BackupId);

KahunaBackupGcResult preview =
    await client.RunBackupGarbageCollectionAsync(dryRun: true);
```

The client supports the backup operations over REST or gRPC. These operations include offline restore and backup garbage collection.

</TabItem>
<TabItem value="typescript" label="TypeScript">

```ts
import { KahunaClient } from "kahuna-client";

const client = new KahunaClient({
  endpoints: ["https://kahuna-1:8082"]
});

const full = await client.takeCoordinatedBackup();
const incremental = await client.takeIncrementalBackup(full.backupId);

const backups = await client.listBackups();
const chain = await client.getBackupChain(incremental.backupId);

const preview = await client.collectBackupGarbage({ dryRun: true });
```

The TypeScript client supports the same backup operations.

</TabItem>
</Tabs>

An incremental request can fall back to a full backup. This happens when the WAL range after the parent was already compacted. It also happens when the topology changed after the parent chain, for example after a membership change or a partition split or merge. The returned fields show the substitution. `ActualKind` is `Full`, though `RequestedKind` is `Incremental`. `SubstitutionReason` explains why Kahuna took a new base image.

## Restore to a New Directory

`RestoreAsync` and `--restore` copy the chain's full checkpoint into a target directory and replay incremental entries. A target time of `0` restores through the natural end of the selected chain. A positive target is the HLC physical component expressed as Unix epoch milliseconds.

Kahuna maps a positive `--target-time-ms` to the inclusive end of that millisecond. That prevents same-millisecond commits with a higher HLC counter from being accidentally excluded.

<Tabs groupId="client-examples">
<TabItem value="cli" label="CLI">

```bash
# Restore the complete chain
kahuna-cli -c "https://kahuna-1:8082" \
  --restore <leaf-backup-id> \
  --target-dir /var/lib/kahuna/restored

# Restore to a specific time
kahuna-cli -c "https://kahuna-1:8082" \
  --restore <leaf-backup-id> \
  --target-dir /var/lib/kahuna/restored-at-t \
  --target-time-ms 1781478000000
```

</TabItem>
<TabItem value="dotnet" label=".NET">

```csharp
KahunaRestoreResponse restored = await client.RestoreAsync(
    leafBackupId: incremental.BackupId,
    targetDir: "/var/lib/kahuna/restored",
    targetTimeMs: 0
);
```

</TabItem>
<TabItem value="typescript" label="TypeScript">

```ts
const restored = await client.restore(
  incremental.backupId,
  "/var/lib/kahuna/restored",
  { targetTimeMs: 0 }
);
```

</TabItem>
</Tabs>

Start a fresh node against the restored directory using the same storage adapter and storage revision as the backup source. Hot in-place restore of a running node is not supported.

The response includes `Outcome` and `EntriesApplied`. It also includes `LastAppliedPhysicalMs` and the exact chain coverage bounds: `MinRecoverablePhysicalMs` and `MaxRecoverablePhysicalMs`. A restore target outside these bounds is rejected, even if it is in the wall-clock PITR window.

Use `--backup-restore-throttle-mbps` (default `0`, unlimited) to cap the checkpoint copy when restore I/O competes with foreground traffic.

### Restore Target Safety

The target path is on the filesystem of the server node that handles the request. It isn't on the machine where you use `kahuna-cli`. A remote restore is refused if the server doesn't set `--pitr-restore-root`. This rule applies to all remote paths, including the CLI. Choose a target under that directory.

```bash
kahuna-server \
  --pitr-backup-dir /var/lib/kahuna/backups \
  --pitr-restore-root /var/lib/kahuna/restores
```

These restore targets are rejected.

- Targets outside the restore root
- Targets that overlap the live storage path or the backup directory
- Symlinked paths
- Target directories that aren't empty

`--pitr-allow-unconfined-remote-restore` allows a remote restore if no restore root is set. It is an administrative escape hatch, and you shouldn't enable it on shared nodes. Restore builds the result in a private staging directory and publishes it with an atomic rename. This means that a cancelled or failed restore doesn't leave a partial directory at the final target path.

### What a Restore Includes

- Only Raft-committed WAL entries are replayed. A transaction prepare (the first phase of [two-phase commit](/docs/glossary/#two-phase-commit-2pc)) can be committed to the log before the transaction is decided; an unfinished or aborted transaction does not become visible because its prepare is present.
- The restore target filters changes by their commit HLC. All participants in a committed distributed transaction share that timestamp, even if they applied the changes at different times.
- The chain must also contain the records that install the values. With [staged commit](/docs/internals/transaction-lifecycle/#staged-commit-across-partitions), a client can receive success before settlement. If the chain ends with a key's prepare and lacks its settlement, restore returns the previous value. Include the incremental that captured settlement to recover the change.
- If the history needed to reconstruct a committed value is missing, restore fails. The value isn't dropped silently.
- No-revision keys can't be rolled back across overwritten values. If such a key changed after the requested cut, an exact backup or restore path isn't allowed. Kahuna doesn't silently over-include the newer value. Use no-revision writes for cache-like keys that don't need PITR.
- Locks and range metadata are not part of the restored image; see the restore scope note at the top of this page.

Offline restore clears the source cluster's application-durability floors before publishing the directory. A custom backend that stores these floors must support clearing them, or restore fails before publication. For the replay mechanics, see the [PITR internals](/docs/internals/backups-and-pitr/#point-in-time-replay).

## Bootstrap a Joining Node

A new node can seed its persistence backend and WAL from a backup before joining an existing cluster. Normal Raft catch-up then transfers changes after the restore point.

```bash
kahuna-server \
  --join-existing \
  --initial-cluster https://kahuna-1:8082 https://kahuna-2:8082 \
  --pitr-backup-dir /var/lib/kahuna/backups \
  --pitr-bootstrap-from <leaf-backup-id> \
  --pitr-target-time-ms 1781478000000
```

Omit `--pitr-target-time-ms` or set it to `0` to bootstrap through the chain's natural end. The server copies and verifies the full base image before it opens an empty backend. It then replays the chain and installs certified WAL snapshot boundaries. `--pitr-bootstrap-from latest` selects the newest seed-compatible chain. The optional `--pitr-bootstrap-fallback-to-join` flag permits a fallback to normal catch-up when retention or a missing chain prevents the bootstrap. Existing data isn't overwritten. For authentication and the exact fallback limits, see [PITR Bootstrap](/docs/pitr-bootstrap/).

## HTTP API

| Method | Path | Operation |
|--------|------|-----------|
| `POST` | `/v1/backups/full` | Create a full backup |
| `POST` | `/v1/backups/incremental` | Create an incremental backup with `{"parentBackupId":"<guid>"}` |
| `POST` | `/v1/backups/coordinated` | Create a coordinated full backup |
| `GET` | `/v1/backups` | List the local catalog in creation order, oldest first |
| `GET` | `/v1/backups/{id}/chain` | Resolve and validate a chain |
| `POST` | `/v1/backups/validate-chain` | Validate the chain identified by `leafBackupId` |
| `POST` | `/v1/restore` | Restore a chain into `targetDir` through `targetTimeMs` |
| `POST` | `/v1/backups/gc` | Run backup garbage collection. Pass `?dryRun=true` to preview the deletions. |

Backup lists break creation-time ties by backup ID. Unreadable manifests follow parsed manifests, then incomplete backups follow unreadable ones. Each of those last two groups is ordered by ID. Creation times come from the machines that wrote the manifests, and clock skew can affect the order in a shared catalog.

The equivalent gRPC `Backups` service has one method for each operation: `TakeFullBackup`, `TakeIncrementalBackup`, `TakeCoordinatedBackup`, `ListBackups`, `GetBackupChain`, `ValidateChain`, `Restore`, `RunBackupGarbageCollection`. Backup endpoints return unavailable when `--pitr-backup-dir` isn't configured on the target node.

## Production Hardening

### Coordinator and Catalog Placement

`POST /v1/backups/coordinated` creates the cluster-wide backup. Only the node that currently leads [partition 0](/docs/glossary/#partition-0) (the system partition) can take it. A request to another node is rejected with `NotBackupCoordinator`. Retry against the current coordinator.

Catalog operations, such as `ListBackups` and restore, read the content of `BackupDir` on the receiving node. The coordinator can move over time. With node-local backup directories, coordinated backups are spread across the nodes that were coordinators, and each node sees only a partial catalog. For production clusters, point `--pitr-backup-dir` on all nodes at the same shared durable storage. A backup doesn't require a shared target. However, other nodes need access to its catalog and artifacts for later restore or chain operations.

Listing responses include `ClusterId` and `CoordinatorNode` when available. Use these fields to verify that a shared catalog contains backups produced by different coordinators. A listing that only shows the local node as coordinator is usually a node-local, partial view.

### Coordinated Cut

Each Raft partition has a separate WAL position. This means that a log index can't identify one cluster-wide moment. A coordinated backup selects one HLC timestamp below all in-flight commits that it observes, and it caps each partition at that timestamp. Before reading its cut or incremental log bounds, each capture source confirms that it has applied the committed frontier of its assigned partitions. Kahuna checks the covered partitions again after capture. The image is discarded if an observed prepared intent has a commit timestamp at or below the cut. Kahuna tries up to three cuts. It then returns retryable `CutUnverified`, and no backup is published. Retry after the workload or replication catches up.

This verification covers durable prepared-intent transactions. Persistent transactions on the ticket path (actor-only staging, used for example by extend-only transactions) keep pending state on participant [actors](/docs/glossary/#actor) that the coordinator does not see. A full backup that isn't coordinated (`--backup-full`, `/v1/backups/full`) doesn't verify the cut. Incrementals extend a coordinated chain, but they don't choose a new coordinated cut. See [Coordinated Cluster Timestamp](/docs/internals/backups-and-pitr/#coordinated-cluster-timestamp) for the mechanism.

### Confidentiality and Authenticity

Backup artifacts contain the physical storage checkpoint and committed WAL segments. Treat the backup directory as sensitive production data.

- Kahuna creates backup directories with restrictive permissions where the platform supports it.
- Directory permissions are checked at startup. Backup, restore and garbage collection recheck the backup and configured scratch directories before operating. A symlink or a group-writable or world-writable POSIX directory returns `InsecureRoot`. The server log identifies the path and permissions. Correct the directory and retry while the server is running.
- Set the same `--pitr-backup-cluster-id` on all nodes. Kahuna stamps it into manifests. Artifacts from another cluster can't be chained or restored.
- `--pitr-backup-mac-key-file` enables HMAC-SHA-256 authentication of the manifest metadata before restore, for example identity and coverage. Store the key outside `BackupDir`, and restrict it to the server user. Deploy the same key contents to all nodes.
- Backup artifacts are not encrypted by Kahuna. Put `BackupDir` on an encrypted volume or an encrypted object-store mount when backups contain sensitive data.
- Error responses are sanitized and include an operation ID. Full paths and backend exception details stay in server logs under that ID.

Enabling a MAC key means older unsigned backups cannot be restored under that configuration. Re-take production backups after enabling the key.

These checks, together with [restore target safety](#restore-target-safety), make backup and restore fail closed before Kahuna writes or trusts production artifacts.

### Topology Changes

A full or coordinated backup can fail with `TopologyChanged` if the topology changes during the backup. Examples are changes to partition ownership, range metadata, or cluster membership. In this case, no backup is published. Retry when the topology is stable.

### Replica Placement Coverage

With the default full-replication topology, each voter has all partitions locally. Any voter can produce a backup that covers the cluster.

With a positive [replication factor](/docs/replica-placement/), a node stores only the partitions that it hosts. Plan backup coverage before you enable one.

- **Backups with replica placement require Kahuna 1.12.5 or later.** These servers compose a coordinated backup from the partition shares of the hosting nodes at one cut. This means that the result covers the full cluster, and no node needs to store all partitions. Composed incrementals preserve that coverage. If such a chain needs a new base, the fallback is a coordinated full backup.
- All participating nodes need backup configuration and the same storage engine. Shares are staged in private scratch space until they are merged. The scratch space is `--pitr-backup-scratch-dir`, or system temporary storage. Shares aren't published as separate backups.
- A full backup that isn't coordinated is node-local and can omit partitions hosted elsewhere.
- Manifests record the cluster partition set and the covered subset. Restore and chain validation reject a chain with `RestrictedCoverage` if a stamped link doesn't cover all cluster partitions. PITR bootstrap also rejects such a chain. Coverage spread across different links isn't enough.
- If a coordinated capture can't get a required share, it doesn't publish a backup and returns `PartitionCaptureFailed`. Retry after availability or topology settles. See [Capture Cost and Lagging Replicas](#capture-cost-and-lagging-replicas).

The [Kubernetes operator](/docs/kubernetes-operator/#scheduled-full-and-incremental-backups) schedules these backups. When placement is configured, the operator doesn't allow recognized older release tags.

## Backup Retention and Garbage Collection

Kahuna has two backup cleanup mechanisms.

| Mechanism | What it deletes | Default |
|-----------|-----------------|---------|
| Orphan sweep | Leftover directories that no valid manifest owns, such as temporary or staging directories. | Always enabled. |
| Retention | Valid backup chains outside the configured retention limits. | Disabled until at least one retention bound is set. |

Retention is chain-aware. A full backup and its incrementals are retained or deleted as a unit. This means that a retained incremental always has its parent chain. The newest chain is always retained, even if it alone exceeds the byte budget.

Enable retention with at least one bound.

- `--backup-retention-max-chains`: the number of most-recent chains to retain.
- `--backup-retention-max-age`: the seconds since the newest backup of a chain.
- `--backup-retention-max-bytes`: the artifact byte budget.

Each bound defaults to `0`, which means unbounded. GC executes inline after backup creation. It also executes periodically, at the interval in `--backup-gc-interval` seconds (default `3600`). `0` disables only the periodic pass. For the flag reference, see [Server Configuration](/docs/server-configuration/#backups-and-point-in-time-recovery). Use `--backup-gc --backup-gc-dry-run` to inspect the plan before anything is deleted.

GC removes manifests before artifacts and deletes descendants before ancestors. If a process stops mid-delete, the remaining artifact directory becomes an orphan and the next sweep can reclaim it. Symlinked top-level artifact entries are unlinked. GC doesn't follow them.

The result shows `RetentionDeletions` and `OrphanReclamations`, with `BytesReclaimed`. It also shows whether the pass was `Applied`.

## Outcomes and Observability

Backup and restore failures have stable outcome names. This means that automation doesn't need to match exception text.

| Outcome | Meaning |
|---------|---------|
| `NotConfigured` | Backup APIs are disabled because no backup directory is configured. |
| `ParentMissing` | The requested incremental parent does not exist. |
| `NeedsFull` | An incremental cannot be produced from the requested parent. |
| `CorruptChain` | The chain structure is invalid, for example a parent link or a partition range. |
| `CorruptArtifact` | Artifact files are damaged or unsafe, for example missing or modified. |
| `TargetConflict` | The restore target isn't safe. For example, it already exists or overlaps a protected path. |
| `TargetOutsideCoverage` | Requested restore time is outside the selected chain coverage. |
| `RetryableLeadershipLoss` | Leadership changed during the operation; retry on the current leader. |
| `PartitionCaptureFailed` | Retryable: a required share could not be captured or partitions did not apply in time. No final backup is published; retry can use another voter. HTTP 503 / gRPC `Unavailable`. |
| `ExactCheckpointUnavailable` | Kahuna cannot prove the base checkpoint exactly represents the requested cut, for example after a backend flush failure, for a cut below the pruned-history floor, or when a no-revision key changed after the cut. No manifest is published. |
| `CutUnverified` | Retryable: coordinated cut verification failed, or a full backup cannot supply prepared intents needed by its chain. No backup is published. HTTP 503 / gRPC `Unavailable`. |
| `UnsupportedFormat` | A legacy or unsupported manifest was found. |
| `TopologyChanged` | Partition topology or membership changed during backup. Retry after the cluster is stable. |
| `NotBackupCoordinator` | The node is not the current coordinated-backup owner. Retry against the partition 0 leader. |
| `InsecureRoot` | The configured backup or restore root is unsafe. Fix permissions or path layout before retrying. |
| `RestrictedCoverage` | The selected chain doesn't cover all cluster partitions. This commonly happens because it was taken on a node that hosted only some partitions under replica placement. |

Metrics are emitted on the `Kahuna` meter. Backup and restore metrics count operations and failures. They also measure bytes and duration, and restored entries. Backup GC metrics count runs and reclaimed bytes, with orphan reclamations and retention deletions.

## Operational Planning

- Estimate retained WAL storage as approximately `PitrWindow * WAL write rate`, plus overlapping base checkpoints.
- Use a shorter base snapshot interval when restore speed is more important than checkpoint overhead.
- Archive full backups externally when recovery beyond six hours is required. The live PITR window is intentionally bounded.
- Store backup artifacts on durable storage separate from the node's live data directories.
- Treat the manifest catalog and its referenced artifacts as one recovery set. Keep the checkpoint and all artifacts and manifests of the chain together. A missing artifact or manifest makes later descendants unusable for restore.
- Validate the chain and artifact checksums before modifying a destination data directory. Kahuna does this automatically before restore, but external archivers should preserve manifests and artifact files together.
- Perform restores offline. Restoring data does not add the restored node to cluster membership.
- Apply the [production hardening](#production-hardening) settings on all nodes.
- Checkpoint cost depends on the storage engine. RocksDB can hard-link existing files. SQLite pauses writes to a shard while it copies that shard. The checkpoints of the memory backend are for testing. They aren't for durable production recovery. See [Storage Checkpoints](/docs/internals/backups-and-pitr/#storage-checkpoints).

A restored node can seed a later cluster join, but membership and Raft catch-up are separate operations. If its restore point is in retained history, replicas can transfer only the remaining log. Otherwise, normal cluster recovery may require a complete state transfer.

## Prepared-Intent Frontier and Reader Compatibility

A full backup can include an `intent_frontier.pb` file: the prepared transaction intents that later incremental replay needs to reconstruct committed values. Upgrade all nodes and tools that restore backups before you produce full backups with a frontier. Older artifact verifiers reject the additional file. Full backups that don't have a frontier also restore. However, they don't get the missing reconstruction data.

Restore also reconstructs two transaction log encodings from prepared intents in the committed WAL, filtered by commit HLC. The first is by-reference [materialization](/docs/internals/transaction-lifecycle/#basic-concepts). It records a committed value as a reference to the prepared intent that each replica already has. The second is the default settlement record, which installs the value directly from the prepared intent. Readers must support those encodings before producers enable them; see [upgrade requirements](/docs/internals/durable-settlement/#rolling-upgrades). The mechanics are in [Durable Intents Across a Full Backup Boundary](/docs/internals/backups-and-pitr/#durable-intents-across-a-full-backup-boundary) and [Durable Materialization Replay](/docs/internals/backups-and-pitr/#durable-materialization-replay).

## Capture Cost and Lagging Replicas

A full capture waits for committed writes to apply before flushing and checkpointing. Coordinated full and composed incremental backups also confirm application before reading their log bounds. `--backup-apply-barrier-timeout-seconds` bounds each wait. It defaults to 30 seconds, and non-positive values select that default.

Coordinated captures take each partition from a voter that hosts it. For composed full and incremental backups, a retry can move a partition from a lagging source to another eligible voter. With full replication (`--raft-replication-factor 0`), the coordinator captures locally and must catch up itself. If a required capture can't complete, the request returns retryable `PartitionCaptureFailed` (HTTP 503 / gRPC `Unavailable`) and publishes no backup. The error includes the lagging partition IDs when the apply wait times out. A failed check after capture can also return `CutUnverified`. See [Composed Captures](/docs/internals/backups-and-pitr/#composed-captures) for source selection.

### Limit Capture I/O

A RocksDB as-of image has several steps.

- Checkpoint creation
- WAL replay and trim, with compaction of the copy
- Hashing and verification

These steps can compete with foreground commits on the same disk, even though backend and Raft scheduler threads are separate.

```bash
kahuna-server \
  --pitr-backup-dir /var/lib/kahuna/backups \
  --backup-capture-throttle-mbps 50 \
  --backup-apply-barrier-timeout-seconds 60
```

`--backup-capture-throttle-mbps` defaults to `0` (unlimited); a positive value is decimal MB/s (`1,000,000` bytes/s). It applies a RocksDB rate limiter to the copied image's work and paces hash/verification reads and staged-image copying. It is a budget for individual capture stages. It isn't a global limit on filesystem traffic, and it doesn't guarantee foreground latency. Concurrent captures can add load. Increasing the budget shortens backups at the cost of more potential contention; lowering it can require a longer overall backup request timeout. `--backup-restore-throttle-mbps` remains a separate restore-copy setting.

When the backup target is on another filesystem, capture can first stage under `<storage-path>/backup-staging`, using hard links on the store's filesystem, then copy the finished image to the target. The copy is synced and published by rename. Staging needs free space for approximately the live store size plus 256 MB. If staging can't be used, RocksDB's direct checkpoint copy can copy SSTs across filesystems, and this copy isn't paced. The budget doesn't cover all possible paths. Staged leftovers are reclaimed by backup GC. Plan local staging space as well as backup-volume capacity.
