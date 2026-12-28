import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Watch Persistent Key Changes

A service that stores local copies of Kahuna data needs to know when those copies are stale. A key/value watch streams committed changes to one key or a key prefix. It can also stream changes to a key range. A watch can trigger a cache refresh or update a search index, and your service doesn't need to poll Kahuna. The idea is the same as an etcd watch. Unlike Redis keyspace notifications, each event carries the key's [revision](/docs/glossary/#revision). With progress watermarks enabled, a consumer can resume after a disconnect. Watches cover persistent keys only.

For a working CLI and client cache example, follow the [Watch Key Changes recipe](/docs/recipes/watch-key-changes/).

## Open a Watch

The clients open watches over persistent keys. They return after the watch is registered on all partitions in the scope.

<Tabs groupId="client-examples">
<TabItem value="dotnet" label=".NET">

```csharp
using Kahuna.Client;
using Kahuna.Shared.KeyValue;

await using KahunaWatch watch = await client.WatchKeyValues(
    new KeyValueWatchRequest(
        KeyValueWatchScope.ForPrefix("config/prod/search/"),
        KeysOnly: true),
    cancellationToken);

await foreach (KeyValueWatchFrame frame in watch.ReadAllAsync(cancellationToken))
{
    if (frame.Event is { } change)
        Console.WriteLine($"{change.Kind}: {change.Key}");
    else if (frame.IsTerminal)
        Console.WriteLine($"Watch ended: {frame.Type}");
}
```

</TabItem>
<TabItem value="typescript" label="TypeScript">

```ts
import { watchPrefix } from "kahuna-client";

await using watch = await client.watchKeyValues({
  scope: watchPrefix("config/prod/search/"),
  keysOnly: true
});

for await (const frame of watch) {
  if (frame.type === "event") {
    console.log(`${frame.event!.kind}: ${frame.event!.key}`);
  } else if (frame.type === "lagged" ||
             frame.type === "historyUnavailable" ||
             frame.type === "refused") {
    console.log(`Watch ended: ${frame.type}`);
  }
}
```

</TabItem>
</Tabs>

Open the watch before you read the initial state. The watch delivers changes after registration. It doesn't send the current value when it opens. Dispose it when done to close the streams on its serving nodes (`await using` in TypeScript, or `await watch.close()`).

In this order, a change committed after your read also reaches you as an event.

```mermaid
sequenceDiagram
    participant S as Service
    participant K as Kahuna
    participant W as Writer
    S->>K: Open watch on config/prod/search/
    K-->>S: Registered on every partition
    S->>K: Read the current values
    K-->>S: Initial state
    W->>K: Set config/prod/search/limit
    K-->>S: Event Set, with revision
```

| Scope | .NET factory | TypeScript factory | Matches |
|---|---|---|---|
| Key | `ForKey("orders/42")` | `watchKey("orders/42")` | One exact key. |
| Prefix | `ForPrefix("orders/")` | `watchPrefix("orders/")` | Any key beginning with that text. |
| Range | `ForRange("orders", "orders/100", "orders/200")` | `watchRange("orders", "orders/100", "orders/200")` | Direct children of the `orders` key space from `orders/100` inclusive to `orders/200` exclusive. |

Prefix comparisons are ordinal. A range covers one key space: `orders/150` matches the example, while `orders/150/lines` does not. A prefix can span many [partitions](/docs/glossary/#partition). The client opens streams on the [replicas](/docs/glossary/#replica-and-replication-factor) needed to cover them, even when no single node hosts the full scope.

## Stream Events

An `Event` frame describes a committed mutation of one of three kinds: `Set`, `Deleted`, `Extended`. It carries the key and the kind, with the revision and the commit timestamp. It also carries the transaction ID and the partition ID. A `Set` also carries the new value unless `KeysOnly` is true. Deletes and extends have no value in the event. There is no previous value.

`Extended` means the key's expiry was refreshed. It **does not advance the revision**. The passing of an expiry time doesn't send a watch event. Expiration is local eviction. It isn't a committed mutation. A watch on ephemeral keys is refused. Their writes don't enter the replicated log.

For a key, first deliveries of new revisions arrive in revision order, but an older event may be repeated. Events for different keys or partitions do not form one commit timestamp order. If you apply `Set` and `Deleted` values from events, discard revisions you have already applied. Handle `Extended` separately. Its revision doesn't change. A new read of the key is a simple way to refresh its value and expiry. A keys-only watch is useful when each event triggers a read or cache eviction.

## When a Watch Ends

A watch can end with `Lagged` for several reasons. Examples are a full buffer and a dropped connection. A change of the serving partition, or a node that can't prove a continuous stream, also ends the watch. `HistoryUnavailable` means that a requested replay can't be proven complete. `Refused` means that a watch couldn't be opened. No events follow a terminal frame, and changes may be missing just before it.

For a cache, register a new watch and then refresh all state it covers. Registering first closes the gap between the new read and later changes. The [recipe](/docs/recipes/watch-key-changes/) shows this pattern for one flag. A service should also retry transient failures to open a watch with backoff.

## Resume a Complete Change Feed

Consumers that must process all changes need progress watermarks and retained history. A `Progress` frame gives a timestamp for one partition: no event at or below that timestamp will arrive later on that partition. Store the latest watermark **for each partition** after your consumer committed its progress. Resume from those watermarks. Don't resume from the timestamp of the last event. Events between progress frames can arrive out of timestamp order.

Progress frames and resume require `--commit-admission-lag-ms` to be positive and equal on all nodes. The default is `0`, which supports live watches but sends no progress watermarks. With the window enabled, a prepare or write whose timestamp falls outside the admitted window is refused retryably. Direct writes that first load the key from the backend mint their commit timestamp after that read. This means that cold-read latency doesn't consume their admission window. A larger lag window accommodates slower commits, but watermarks are then further behind. See [Server Configuration](/docs/server-configuration/#keyvalue-watch-and-history).

The .NET client can try automatic resume with `WatchKeyValues(request, autoResume: true)`; TypeScript uses `client.watchKeyValues(request, { autoResume: true })`. They reopen interrupted node streams from their latest progress watermarks. This requires a watermark for each partition in that stream. Replayed events can repeat. Some conditions end the watch, even with automatic resume. Examples are range-map changes and `HistoryUnavailable`.

The log needed for replay can be compacted. A history hold pins a partition's log from a timestamp on its replicas for a leased period. The watch doesn't acquire history holds automatically. Consumers must manage them: acquire, renew, advance, release. A hold improves the chance of replay, but cannot restore history already lost. On `HistoryUnavailable`, rebuild from a fresh snapshot before continuing. The [source guide](https://github.com/kahunakv/kahuna/blob/main/docs/keyvalue-watch-streams-guide.md) walks through the snapshot and history hold workflow.

## Buffer and Connection Limits

Replay preserves the live order of changes to each key. A full output buffer makes replay wait for the consumer. Changes waiting for a pending transaction to resolve have a separate bound, the same limit as live frames queued during replay. Exceeding it ends the watch with `Lagged(Overflow)`.

A watch can overflow its frame capacity or byte limit. It can also be ended because aggregate node buffering is too large. The per-watch byte default is 64 MiB; `--watch-max-buffered-bytes-per-node` defaults to **1 GiB** across all watches (`0` is unbounded). When a frame would exceed the node budget, the broker ends the watch currently buffering the most with `Lagged(Overflow)`, which may be a different watch from the one receiving that frame. Replay buffers and frames waiting behind pending intents count too. These limits are buffer accounting limits. They aren't total process heap limits.

Keep the aggregate budget above `--max-value-bytes`. `kahuna.kv.watch.node_budget_overflows_total` counts these terminations; they also appear in `kahuna.kv.watch.streams_lagged_total`. Refresh or resume through the usual [watch recovery flow](#when-a-watch-ends); increasing one watch's capacity does not bypass the node budget.

REST watches write an SSE keep-alive comment after 15 idle seconds by default (`--watch-sse-keepalive-seconds`; `0` disables it). SSE clients ignore the comment. A failed keep-alive write closes the request and unregisters its watch. This helps detect disconnected idle clients, but it doesn't guarantee an exact disconnect deadline.

`--max-concurrent-connections` defaults to 16,384 across the server's Kestrel listeners. Excess connections close immediately; `0` removes the cap. Peer connections count when Raft uses those listeners. For this reason, leave capacity for peers to reconnect. A connection can carry several watches; this limit is separate from watch-count limits. See [Server Configuration](/docs/server-configuration/#keyvalue-watch-and-history) for all watch limits.

## Interfaces

The .NET and TypeScript clients support watches over gRPC and REST. The server also provides bidirectional gRPC `Watch` and `POST /v1/kv/watch` as a server-sent-events stream. `kahuna-cli` can watch a prefix interactively or with `--watch`.

See [Revisions](/docs/distributed-keyvalue-store/revisions/) for per-key revision behavior and [Snapshot Holds](/docs/distributed-keyvalue-store/snapshot-holds/) for retaining historical values during snapshot reads. Snapshot holds protect key/value revisions; history holds protect the partition log used by watch replay.
