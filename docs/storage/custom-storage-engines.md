# Custom Storage Engines

Kahuna includes several storage engines, such as RocksDB and SQLite. If your platform standardizes on another storage engine, or you need a special-purpose store for testing, you can plug in your own engine as a .NET class. Kahuna loads it the same way as [user-defined functions](/docs/scripts/user-defined-functions/): from an extension assembly that you name at startup.

This is a low-level extension point. Kahuna handles replication and transactions, including the order of writes. Your engine stores and reads what a node has committed. However, a mistake in the engine can lose or hide committed data. Treat the engine with the same care as the server itself.

## External Integration: Solarium

[Solarium.Kahuna](https://solariumdb.github.io/docs/integrations/kahuna/) provides both Kahuna's data store and Raft WAL through an external extension. A node that uses it doesn't need the native RocksDB library. It requires Kahuna 1.14.2 or later. For installation and configuration, and for the differences from RocksDB, see the linked guide.

## Two Engines, Two Interfaces

A node has two independent storage layers. You can replace one of them or both.

```mermaid
flowchart TD
    S["--storage name"] --> BP[IPersistenceBackendProvider]
    BP --> B["IPersistenceBackend<br/>key/value and lock rows"]
    W["--wal-storage name"] --> WP[IWalProvider]
    WP --> L["IWAL<br/>Raft log entries"]
```

| Layer | Interface | Selected with | Stores |
|-------|-----------|---------------|--------|
| Persistence backend | `IPersistenceBackendProvider`, which opens an `IPersistenceBackend` | `--storage` | Committed key/value rows and lock rows, with revision history |
| Write-ahead log | `IWalProvider`, which opens a Kommander `IWAL` | `--wal-storage` | The Raft logs of the partitions (see [WAL](/docs/glossary/#write-ahead-log-wal)) |

Both interfaces are in `Kahuna.Core` (namespace `Kahuna.Server.Persistence.Providers`). For the contents of each layer, see [Storage Engines](/docs/storage/overview/).

## Create the Project

Create a class library that targets the same .NET version as the server (`net10.0`). The library must reference `Kahuna.Core` at the version of the server that you use.

```xml
<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <Nullable>enable</Nullable>
    <ImplicitUsings>enable</ImplicitUsings>
  </PropertyGroup>
  <ItemGroup>
    <ProjectReference Include="../kahuna/Kahuna.Core/Kahuna.Core.csproj" />
  </ItemGroup>
</Project>
```

The server loads the dependencies of the extension from the extension's directory. This means that you can ship a private library next to it.

## Implement a Persistence Backend

The example below is a complete engine that stores the current row of each key and lock in memory. It is the smallest useful engine. It shows the required members, but it doesn't store revision history or support backups.

```csharp
using System.Collections.Concurrent;
using Kahuna.Server.KeyValues;
using Kahuna.Server.Locks.Data;
using Kahuna.Server.Persistence;
using Kahuna.Server.Persistence.Backend;
using Kahuna.Server.Persistence.Pitr;
using Kahuna.Server.Persistence.Providers;
using Kommander.Time;
using Microsoft.Extensions.Logging;

namespace Acme.KahunaStorage;

// Selected with --storage acme-memory.
public sealed class AcmeStorageEngine : IPersistenceBackendProvider
{
    public string StorageType => "acme-memory";

    // Everything lives in memory, so the node creates no storage directory.
    public bool KeepsDataOnDisk => false;

    public IPersistenceBackend Open(PersistenceBackendContext context) => new AcmeBackend();

    // Backups and restores need checkpoints; this engine does not support them.
    public IPersistenceBackend OpenAt(string directory, string revision, ILogger logger) =>
        throw new NotSupportedException("acme-memory keeps no checkpoints.");

    public string DataDirectory(string storageRoot, string revision) => storageRoot;

    public bool HasData(string storageRoot, string revision) => false;

    public void MergeCheckpointInto(string targetDirectory, string targetRevision, string sourceDirectory, CancellationToken ct) =>
        throw new NotSupportedException("acme-memory keeps no checkpoints.");
}

internal sealed class AcmeBackend : IPersistenceBackend
{
    private readonly ConcurrentDictionary<string, ReadOnlyKeyValueEntry> keyValues = new(StringComparer.Ordinal);

    private readonly ConcurrentDictionary<string, LockRow> locks = new(StringComparer.Ordinal);

    public bool StoreLocks(List<PersistenceRequestItem> items)
    {
        foreach (PersistenceRequestItem item in items)
            locks[item.Key] = new LockRow(
                item.Value,
                item.Revision,
                new(item.ExpiresNode, item.ExpiresPhysical, item.ExpiresCounter),
                new(item.LastUsedNode, item.LastUsedPhysical, item.LastUsedCounter),
                new(item.LastModifiedNode, item.LastModifiedPhysical, item.LastModifiedCounter),
                (LockState)item.State);

        return true;
    }

    public bool StoreKeyValues(List<PersistenceRequestItem> items)
    {
        foreach (PersistenceRequestItem item in items)
        {
            // Never let an older record replace a newer current row.
            if (keyValues.TryGetValue(item.Key, out ReadOnlyKeyValueEntry? current) && current.Revision > item.Revision)
                continue;

            keyValues[item.Key] = new ReadOnlyKeyValueEntry(
                item.Value,
                item.Revision,
                new(item.ExpiresNode, item.ExpiresPhysical, item.ExpiresCounter),
                new(item.LastUsedNode, item.LastUsedPhysical, item.LastUsedCounter),
                new(item.LastModifiedNode, item.LastModifiedPhysical, item.LastModifiedCounter),
                (KeyValueState)item.State);
        }

        return true;
    }

    public LockRow? GetLock(string resource) => locks.GetValueOrDefault(resource);

    public ReadOnlyKeyValueEntry? GetKeyValue(string keyName) => keyValues.GetValueOrDefault(keyName);

    // This engine keeps current rows only, so it can serve a past revision only if it is the current one.
    public ReadOnlyKeyValueEntry? GetKeyValueRevision(string keyName, long revision) =>
        GetKeyValue(keyName) is { } row && row.Revision == revision ? row : null;

    public ReadOnlyKeyValueEntry? GetKeyValueRevisionAtOrBefore(string keyName, long maxRevision, HLCTimestamp readTimestamp) =>
        GetKeyValue(keyName) is { } row && row.Revision <= maxRevision && row.LastModified.CompareTo(readTimestamp) <= 0 ? row : null;

    public List<(string, ReadOnlyKeyValueEntry)> GetKeyValueByPrefix(string prefixKeyName) =>
        [.. keyValues.Where(pair => pair.Key.StartsWith(prefixKeyName, StringComparison.Ordinal))
                     .Select(pair => (pair.Key, pair.Value))];

    public List<(string, ReadOnlyKeyValueEntry)> GetKeyValueByRange(string prefix, string? startKey, int limit) =>
        [.. keyValues.Where(pair => pair.Key.StartsWith(prefix, StringComparison.Ordinal)
                                    && (startKey is null || string.CompareOrdinal(pair.Key, startKey) >= 0))
                     .OrderBy(pair => pair.Key, StringComparer.Ordinal)
                     .Take(limit)
                     .Select(pair => (pair.Key, pair.Value))];

    // No revision history to prune.
    public bool PruneKeyValueRevisions(
        IReadOnlyCollection<string>? keys, int retentionCount, TimeSpan retentionAge, int batchSize, HLCTimestamp floorTimestamp,
        out RevisionPruneResult result)
    {
        result = default;
        return true;
    }

    public CheckpointResult CreateCheckpoint(string destinationPath, long appliedIndex, HLCTimestamp appliedTime) =>
        throw new NotSupportedException("acme-memory keeps no checkpoints.");
}
```

### The Provider

| Member | What Kahuna uses it for |
|--------|-------------------------|
| `StorageType` | The name you pass to `--storage`. Compared ordinally. |
| `KeepsDataOnDisk` | `true` when the engine stores files under the storage path. The node then creates that directory, puts snapshot staging under it, and can install a point-in-time recovery base image into it. `false` for an in-memory engine. |
| `Open` | Opens the node's backend. The context carries the storage path, the storage revision, the node configuration, and a logger. |
| `OpenAt`, `DataDirectory`, `HasData`, `MergeCheckpointInto` | Used for backups and restores, and for bootstrap. These members open staged checkpoints and merge the checkpoints of a cluster-wide backup. |
| `AdoptRevision`, `StagesLiveCheckpointsInStore` | Optional. For an engine whose file names contain the revision, or that must stage checkpoints on the same file system as the store. |

### The Backend

The example implements all the members that don't have a default implementation. These members store and read rows, including revisions and prefix and range reads. They also prune revision history and create checkpoints (`CreateCheckpoint`).

The most important rule is that **`StoreKeyValues` must not let an older record replace a newer current row.** The same committed write can reach the backend more than once and out of order. This means that the current row of a key must only move forward. A backend that breaks this rule can make committed data invisible.

The other members have defaults. Override them when your engine can do better or when you need the feature.

| Member | Default | Needed for |
|--------|---------|-----------|
| `ScanKeyValues`, `ScanLocks`, `DeleteKeyValues`, `DeleteLocks` | Throw `NotSupportedException` | Seeding a replica with a full partition copy, and moving replicas between nodes. If they aren't implemented, this node can't seed a lagging replica that the log alone can't catch up. |
| `CreateCheckpointAsOf` and the `Supports*Checkpoint` flags | Fall back to `CreateCheckpoint`, or report no support | Exact and key-filtered backups. |
| `StoreDurabilityFloors`, `GetDurabilityFloor`, `RemoveDurabilityFloor`, `RemoveAllDurabilityFloors` | No durability floor | Recording which log entries are already stored. A restart then replays less. |
| `GetFailStopReason` | No fault | Reporting permanent backend corruption. When a fault is latched, requests return `StorageCorrupt`, and the node is contained. |
| `KeepsDurabilityFloors` | `false` | Reporting floor `0` for an empty floor-tracking store. Recovery then can't skip a missing application prefix. |
| `SupportsStoreIdentity`, `GetStoreIdentity`, `WriteStoreIdentity`, `HoldsDurableState` | No identity support | Detecting foreign stores and empty replacement directories before trusting their durability floors. See [node identity](/docs/storage/overview/#storage-damage-and-node-identity). |
| `GetPrunedHistoryFloor` | No history was pruned | Persistent historical reads below the floor return `SnapshotTooOld`, and backups fail safely when pruning prevents an exact cut. Override it if your engine prunes history, and advance the durable floor with the deletions. |
| `GetKeyValues`, `GetKeyValueWithRecentRevisions`, `GetKeyValueByPrefixAtOrBefore` | Built from the required reads | Faster batch reads and historical bucket and prefix reads. |

An engine that throws in its checkpoint members, like the example, works for reads and writes, but backups and restores fail on it.

## Implement a WAL

`IWalProvider` is small. It has a name and a `KeepsDataOnDisk` flag, and its `Open` method returns a Kommander `IWAL`. The `IWAL` interface is large. It covers all the operations on the Raft log of each partition. You should start from one of Kommander's implementations. This provider reuses Kommander's in-memory WAL.

```csharp
using Kahuna.Server.Persistence.Providers;
using Kommander.WAL;

namespace Acme.KahunaStorage;

// Selected with --wal-storage acme-memory.
public sealed class AcmeWalEngine : IWalProvider
{
    public string StorageType => "acme-memory";

    public bool KeepsDataOnDisk => false;

    public IWAL Open(WalContext context) => new InMemoryWAL(context.Logger);
}
```

When `SyncWrites` in the `WalContext` is `true`, each write must be durable before it is acknowledged. The context also includes the WAL path and revision, and the logger.

## Load the Engine

For `kahuna-server`, name the assembly and select the engines by name.

```bash
kahuna-server \
  --extension-assembly /opt/acme/Acme.KahunaStorage.dll \
  --storage acme-memory \
  --wal-storage acme-memory \
  --extension-option acme.mode=fast acme.region=west
```

The sample on this page doesn't read those settings. A real provider can read `context.ExtensionOptions` in `Open`, for either `PersistenceBackendContext` or `WalContext`. Kahuna passes the same map to both contexts and doesn't interpret its keys. Use an engine-prefixed key so that several extensions can coexist, and reject invalid values in the provider.

Pass several `key=value` pairs after one `--extension-option`. The first `=` separates the key from its value. This means that the value can contain another `=`. Empty or repeated keys cause a startup failure. For an [embedded node](/docs/embedded-kahuna-node/), set `EmbeddedKahunaOptions.ExtensionOptions` instead. Give the same settings to all nodes that load the engine.

At startup, the server logs the extension assemblies that it loads, with the SHA-256 of each assembly and the engines that it registered.

```text
Loaded extension assembly /opt/acme/Acme.KahunaStorage.dll (sha256 ...): 0 provider(s), 0 function(s), storage engines [storage:acme-memory, wal:acme-memory]. ...
```

For an [embedded node](/docs/embedded-kahuna-node/), register the providers in code before you create the node.

```csharp
using Kahuna;

EmbeddedKahunaOptions options = new()
{
    Storage = "acme-memory",
    WalStorage = "acme-memory",
};

options.StorageProviders.Register(new AcmeStorageEngine());
options.StorageProviders.Register(new AcmeWalEngine());

await using EmbeddedKahunaNode node = new(options, loggerFactory);
await node.StartAsync(cancellationToken);
```

## Backup Storage Providers

The same extension mechanism can store backups outside the local filesystem. You don't need to replace the key/value backend or the Raft WAL for this. Implement `IBackupStorageProvider` from `Kahuna.Server.Persistence.Pitr`.

| Member | Contract |
|---|---|
| `TargetName` | Case-sensitive name selected by `--pitr-backup-target`. The built-in name is `local`. |
| `RequiresLocalScratch` | Require a local checkpoint staging directory; remote artifact stores need one. |
| `Open(BackupStorageContext)` | Validate the settings, but don't do I/O. Then return an `IBackupStorage`. The context has these properties: `BackupDir`, `ScratchDir`, `Configuration`, `Logger`, `ExtensionOptions`. |

`IBackupStorage.StartAsync(CancellationToken)` connects and validates the target before the node joins. Only after success may callers use its `Manifests` (`IBackupStorageTarget`) and `Artifacts` (`IBackupArtifactStore`). A failed start must permit another attempt. `Dispose` can race with startup and must release partially constructed clients. PITR bootstrap opens a separate instance before the node exists. This means that a provider must support more than one `Open` in each process.

Publish a public concrete provider with a public parameterless constructor, and load its assembly with `--extension-assembly`. Select its name, pass provider-prefixed settings through `--extension-option`, and configure [backup and scratch directories](/docs/backups-and-point-in-time-recovery/#backup-targets). For embedded hosts, register the provider with `options.StorageProviders.Register(provider)` before constructing the node and set `BackupTarget`; the old `BackupStorageProvider` factory option no longer exists.

Publish the extension with its dependencies and `.deps.json`. Kahuna shares its `Kahuna.Core` and Kommander assemblies with the extension. An extension built against a newer shared dependency than the running server causes a startup failure with a version mismatch. When you validate settings, don't include secret values in exception messages.

## Important Considerations

- **Trust:** an extension assembly executes in the server process with the privileges of the server. It isn't sandboxed. Sign it, and treat its build and rollout like a server binary.
- **Names:** on `kahuna-server`, an extension can't reuse the name of an engine that is already registered, such as `rocksdb`. If it tries, startup fails. In embedded code, `StorageProviders.Register` replaces an engine with the same name.
- **Startup failures:** startup also fails if the assembly is missing, or if it doesn't publish at least one extension, such as a storage engine. Duplicate backup target names, including `local`, are refused by the extension loader.
- **All nodes:** each node opens a separate storage. This means that all nodes that use the engine must load the same extension build. Compare the SHA-256 in the startup logs.
- **Versions:** the interfaces are part of `Kahuna.Core`. Build the extension against the `Kahuna.Core` version of the server you run.

## Related Topics

- [Storage Engines](/docs/storage/overview/)
- [User-Defined Functions](/docs/scripts/user-defined-functions/)
- [Server Configuration](/docs/server-configuration/), for the extension and storage flags
- [Backups and Point-in-Time Recovery](/docs/backups-and-point-in-time-recovery/)
