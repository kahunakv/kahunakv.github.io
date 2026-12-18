# Seed a Joining Node from a PITR Backup

When a new node joins a cluster, it starts empty. Normally each partition leader sends it a complete copy of the partition (a [Raft snapshot](/docs/glossary/#snapshot)) over the network, and then the log entries that follow. With large partitions, this full transfer takes time and uses network bandwidth. It also adds memory and I/O load to the leaders while they serve traffic.

**PITR bootstrap** lets the new node load most of that data from an existing [point-in-time recovery (PITR) backup](/docs/backups-and-point-in-time-recovery/) instead. The node restores the backup locally. It then asks the leaders only for the changes committed after the backup point. Use PITR bootstrap in these cases.

- You add nodes to a cluster with a large data set, and a full snapshot transfer per partition is slow or expensive.
- You replace a failed node and want it to serve again sooner.
- You already take regular backups to storage the new node can read.

You do not need it for small clusters or small data sets: the normal join path works without any extra configuration. The backup must also be recent enough: a chain older than the PITR retention window stops startup, unless `--pitr-bootstrap-fallback-to-join` is set, in which case the seed is skipped and the node joins through the normal path.

In detail, PITR bootstrap initializes an empty node from a backup chain, then joins the existing cluster and catches up through Raft. Besides restoring data, it records a **snapshot boundary** for each partition in the node's [write-ahead log (WAL)](/docs/glossary/#write-ahead-log-wal). The boundary shows that the node already has the partition's state up to a log position, and it tells the leader where catch-up should start. If you only open a restored data directory with an empty WAL, those boundaries aren't recorded. The node can then present at index zero and receive a replacement snapshot.

This is a **server/embedded-host** facility. The [Kubernetes operator](/docs/kubernetes-operator/) does not automatically provision backup access or invoke it for scale-up nodes. A seed also does not recover cluster membership by itself or turn a partial backup into a cluster-wide image.

## Startup Configuration

On a joining server, add these options to its normal configuration, for example its identity and storage settings.

```bash
kahuna-server \
  --join-existing \
  --initial-cluster https://kahuna-1:8082 https://kahuna-2:8082 \
  --storage rocksdb --storage-path /var/lib/kahuna/data --storage-revision v1 \
  --wal-storage rocksdb --wal-path /var/lib/kahuna/wal \
  --pitr-backup-dir /var/lib/kahuna/backups \
  --pitr-backup-cluster-id production \
  --pitr-bootstrap-from latest \
  --pitr-bootstrap-fallback-to-join
```

`--pitr-bootstrap-from` takes a leaf backup GUID or `latest`. It requires `--join-existing` and seed peers, with a backup directory. RocksDB and SQLite are supported for the base-image step; memory storage is refused. Storage engine and storage revision must match the full backup.

Omit `--pitr-target-time-ms` or set it to zero to use the chain's natural end. A nonzero value selects an inclusive end-of-millisecond [HLC](/docs/glossary/#hybrid-logical-clock-hlc) target within chain coverage. An embedded host can call `IKahuna.BootstrapFromPitrBackupAsync` before joining; that already-open-backend API expects the full checkpoint to have been loaded separately. The server startup path performs the pre-open base-image copy described below.

## What Startup Does

1. Resolve and validate the chain through the configured backup target. Apply the safety checks, for example backup-root permissions and cluster identity. If a MAC (message authentication code) key is configured, authenticate the manifests. The checks also cover partition coverage and storage compatibility, and the retention window.
2. Before opening the backend, copy the full's `checkpoint/` objects to staging in the storage path. Verify file sizes and digests against the manifest, then publish them under `kahuna-pitr-seed.json`.
3. Open the backend and replay incremental records, using the full backup's [prepared-intent frontier](/docs/backups-and-point-in-time-recovery/#prepared-intent-frontier-and-reader-compatibility) where necessary.
4. Install each restored partition's checkpoint as a certified WAL snapshot boundary, and retain its range HLC. Clear the image's application-durability floors and set each seeded partition's floor to its checkpoint index.
5. Mark the seed complete, then join. Normal Raft replication supplies the subsequent state; the backup is not assumed current indefinitely.

RocksDB's base image goes under `<storage-path>/<storage-revision>/`; SQLite uses the storage root. Registered backup storage providers can supply the objects through the same abstraction as restore. The stock server does not register a GCS provider merely because `--pitr-backup-target` names one; deploy a host/provider that supports it or make a local catalog and artifacts available.

A configured `--pitr-backup-mac-key-file` requires authenticated manifests just as restore does. For an explicitly selected chain, a manifest cluster ID that differs from this node's nonempty configured backup cluster ID is refused. Legacy manifests that don't have an ID remain accepted. If a cluster ID isn't configured, that extra identity guard is disabled. Configure a stable cluster ID and a MAC key for stronger provenance checks. Checksums alone detect corruption. They don't detect malicious replacement of both a manifest and its artifacts.

## `latest` and Fallback

`latest` considers structurally valid manifests matching the configured backup cluster ID exactly; when that ID is empty it considers all IDs. It orders candidates by the leaf's maximum covered commit HLC, breaking ties by creation time, and selects the newest chain that passes seed-chain and storage compatibility checks. Invalid candidates are skipped. They aren't selected as usable data. This differs from explicitly naming a legacy unstamped chain, which may be accepted.

The retention guard requires the target not precede `now − PitrWindow − BaseSnapshotInterval`. By default an old chain, or no valid chain for `latest`, stops startup. `--pitr-bootstrap-fallback-to-join` permits those cases to log a skipped seed and join through normal catch-up with the empty store. It isn't a repair mechanism. Startup fails as usual for a corrupt explicit chain or a foreign identity, and for failed authentication. With `latest`, invalid candidates can leave no selectable chain, which is the no-chain fallback case; no invalid candidate is restored. Staged checkpoint-copy verification failures also stop startup.

## Restart and Crash Behavior

The seed marker, `kahuna-pitr-seed.json`, moves through three states during the startup steps above.

```mermaid
stateDiagram-v2
    [*] --> Publishing: step 2, checkpoint verified
    Publishing --> Materialized: base image published
    Materialized --> Seeded: steps 3 and 4 complete
    Seeded --> [*]: step 5, join
```

With the marker, the flag can stay configured across restarts safely for the implemented cases.

| Storage state | Action |
|---|---|
| No marker and no data for this backend/revision | Seed. Unrelated contents such as `lost+found` or another revision directory are preserved. |
| No marker but existing backend data | Skip. Existing node data is not overwritten. |
| Marker `Publishing` | Remove the names recorded by the interrupted publish, then retry the base-image step. |
| Marker `Materialized` | Resume replay and WAL seeding from the recorded chain. An explicit different backup ID is refused because the WAL may already contain part of the first seed. |
| Marker `Seeded` | Skip. Completed seeding is not repeated on that storage path. |

The marker is recovery state. It isn't a request to overwrite an existing cluster. Keep it with the storage path. A partial replay/seed is idempotent under the same chain. Inspect failures before changing backup IDs or paths; mixing an old WAL with a different base image is not a supported reseed workflow. Bootstrap failures are exposed as typed `KahunaBackupException` outcomes at the node API and detailed startup logs.

## Operational Limits

- Restore/seed chains must cover the complete recorded cluster partition set. With replica placement, a node-local full backup that isn't coordinated can return `RestrictedCoverage`. Coordinated backups can compose complete coverage from hosting replicas on servers that meet the [placement backup version requirement](/docs/backups-and-point-in-time-recovery/#replica-placement-coverage); each stamped chain link must cover the cluster independently.
- Membership changes and partition split/merge can invalidate incremental ancestry. The backup service substitutes a new full when topology diverged. Inspect the substitution fields, for example `ActualKind` and `SubstitutionReason`. Don't assume that each incremental request produced a segment.
- Retention protects available WAL going forward; it cannot recreate already-compacted entries. Missing indexes in a claimed incremental range fail closed. Holes aren't published.
- Join admission and initialization use `--raft-join-timeout`. [Learner](/docs/glossary/#leader-follower-and-learner) promotion has a separate no-progress timeout and may take longer while catch-up advances. See [join controls](/docs/server-configuration/#raft-membership-and-catch-up).
