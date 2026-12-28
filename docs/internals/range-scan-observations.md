# Range-Scan Observations

A range scan that returns a hundred rows may have to look at thousands of entries to find them. Deleted keys ([tombstones](/docs/glossary/#tombstone)) and expired keys cost work, but they don't appear in the result. This also applies to old revisions for historical reads, and to committed transaction writes that aren't [settled](/docs/internals/transaction-lifecycle/#basic-concepts) yet. When a scan is slower than its result size suggests, this hidden work is usually the cause.

Range-scan observations report that hidden work for each page. They show why a scan is slow, for example many dead entries in the scanned range or deep revision history. They also show retries, and pages served from disk or from another node. They are diagnostic data for operators and embedding hosts.

Each page of a paginated range scan can carry a `KeyValueScanObservation`, exposed as `KeyValueGetByRangeResult.Observation` in the server/embedded API and `GrpcScanObservation` on the range-scan gRPC responses.

These are advisory measurements. They don't change visibility or cursor progression, and they don't change retry decisions or returned rows. They aren't a new high-level .NET or TypeScript client scan API.

## Fields

| Field | Meaning |
|---|---|
| `EntriesInspected` | Entries that the walk touched, including entries that it didn't return. These include resident entries and disk heads, and disk rows dropped by as-of projection. |
| `DeadEntriesSkipped` | Touched entries that were omitted. The cause is a tombstone or an expiry, or no committed version at the requested timestamp. A key present in memory and on disk can contribute from both sources. |
| `RevisionRowsExamined` | Revision-history rows traversed or read to resolve as-of values. RocksDB stores a revision row even for a key written once; backends that don't have row-level accounting report one row for each as-of lookup. |
| `RevisionRunSeeks` | Seeks skipping the rest of a key's revision run; also counted by `kahuna.scan.revision_run_seeks_total`. |
| `IntentsMerged` | Committed prepared-intent changes applied to the page: overrides, injected keys, removed keys. |
| `PageRetries` | Transient retries before serving this page, including work from earlier attempts. |
| `ServedRemotely` | A peer served the page or part of it. |
| `DiskFallback` | The page merged a disk read. It didn't use only the resident walk. |

A nonterminal page examines an extra key beyond the returned limit to determine whether more data exists. The next page can examine that key again. Counts are therefore work performed. They aren't unique keys. A retried page includes the accumulated work of all attempts. Adding observations sums counts and ORs the boolean flags.

A null or absent observation means **unknown**. It doesn't mean zero. An older peer may not provide it, or a refusal may occur before a handler executes. Keep that distinction when comparing nodes during a rolling upgrade.

## Blocked Scan Pages

If a range scan exhausts its retries, the error can identify the first key that blocked the page and the transaction involved. In the server and embedded API, inspect `KeyValueGetByRangeResult.Blocker`. An older peer or a refusal before the node examines any keys can leave it unset.

`kahuna.scan.pages_blocked_total` counts refused attempts on the serving node. A single page can increment the counter several times.

| `rule` tag | What delayed the page |
|---|---|
| `replication_intent` | A direct write is being replicated. |
| `claimed_intent` | A transaction has started committing a write that could affect this snapshot. |
| `prepared_write_intent` | A prepared write has a commit timestamp at or before the snapshot. |
| `undecided_intent` | The serving node hasn't learned the transaction's decision. |
| `unflushed_history` | The page may need revisions awaiting a storage flush. |
| `head_not_read` | A change during the read requires a fresh lookup. |
| `read_refused` | The backend read queue couldn't take the page. No specific key blocked it. |

## Total a Streamed Scan

An embedding host can supply a sink to `IKahuna.LocateAndScanRange` and read it after enumeration.

```csharp
using Kahuna.Server.KeyValues;
using Kahuna.Shared.KeyValue;
using Kommander.Time;

KeyValueScanObservationSink observations = new();
await foreach (var item in kahuna.LocateAndScanRange(
    txId: HLCTimestamp.Zero,
    prefix: "orders/",
    startKey: null, startInclusive: true,
    endKey: null, endInclusive: false,
    pageSize: 256,
    readTimestamp: HLCTimestamp.Zero,
    durability: KeyValueDurability.Persistent,
    ct: cancellationToken,
    observations: observations))
{
    Process(item.Key, item.Entry);
}

Console.WriteLine($"Pages: {observations.Pages}, unknown: {observations.PagesUnobserved}");
Console.WriteLine($"Inspected: {observations.Total.EntriesInspected}");
```

The sink records served pages and retry counts. `Total` is complete if `PagesUnobserved == 0`. Early termination also leaves only the work accumulated so far. Use inspected/returned-row ratios to investigate read amplification. Also consider the backend and the timestamp, and the retries and unknown-page counts. Per-page observations complement process-wide metrics; they do not establish a latency guarantee.

Bounded range reads pass inclusive/exclusive end keys into the backend and pending-write overlay, avoiding reads past the requested interval. The extra sentinel row is merged with the page. A separate look-ahead disk read isn't needed. Memory-backed pages can execute inline within an inspection budget; use `kahuna.scan.pages_read_on_actor_total` and `kahuna.scan.pages_read_on_scheduler_total` to distinguish execution paths. For many bounded seeks, see [Batched Probes](/docs/internals/batched-probes/).
