import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Client Leader-Aware Routing

Each Kahuna node can take requests. If a request reaches a node that isn't the [leader](/docs/glossary/#leader-follower-and-learner) of the target [partition](/docs/glossary/#partition), that node forwards the request to the current owner. Client leader-aware routing removes many of those extra hops. The client learns where a resource is and sends later requests there directly.

The gain is lower latency and less work on the cluster. A request that goes straight to the partition leader skips one network hop between nodes, and nodes spend less effort forwarding traffic. Most applications get this benefit, and they don't need a change. The default `Auto` mode turns on learned routing when the client has several endpoints. Change the mode only to turn routing off (`RoundRobin`), or to route the first request for a resource directly (`Metadata`).

Routing is advisory. When the request arrives, the server resolves the target again. It checks that the key's range didn't split or move since the route was learned, and it verifies leadership. A stale route costs a forward or retry, not a wrong result.

```mermaid
sequenceDiagram
    participant C as Client
    participant N1 as Node 1
    participant N2 as Node 2 (leader for k)
    Note over C: No route for k yet, so pick an endpoint round-robin
    C->>N1: GET k
    N1->>N2: Forward (extra hop)
    N2-->>N1: Value
    N1-->>C: Value and route hint, k is on Node 2
    Note over C: Remember k → Node 2
    C->>N2: GET k
    N2-->>C: Value, no forward
    Note over C,N2: If the route goes stale, the server forwards or returns MustRetry
```

With several configured endpoints, the .NET client can also switch nodes after a connection failure. For retry budgets and the operations that can be repeated after an uncertain response, see [Automatic Retries](/docs/dotnet-client/#automatic-retries).

## Modes

Set `KahunaOptions.Routing` in .NET or `routing` in TypeScript.

| Mode (.NET / TypeScript) | Behavior |
|------|----------|
| `Auto` / `"auto"` | Default. Uses `Learned` when the client has several endpoints and `RoundRobin` when it has one. |
| `RoundRobin` / `"roundRobin"` | Rotates over configured endpoints. It doesn't learn routes. |
| `Learned` / `"learned"` | Reuses the endpoint reported by a previous response for the same resource. Unknown resources fall back to round-robin selection. |
| `Metadata` / `"metadata"` | Uses learned routes and also reads cluster routing metadata so unseen resources can route directly. |

<Tabs groupId="client-examples">
<TabItem value="dotnet" label=".NET">

```csharp
using Kahuna.Client;
using Kahuna.Client.Routing;

var client = new KahunaClient(
    [
        "https://node1:8082",
        "https://node2:8084",
        "https://node3:8086"
    ],
    options: new KahunaOptions
    {
        Routing = KahunaRoutingMode.Metadata
    }
);
```

</TabItem>
<TabItem value="typescript" label="TypeScript">

```ts
import { KahunaClient } from "kahuna-client";

const client = new KahunaClient({
  endpoints: [
    "https://node1:8082",
    "https://node2:8084",
    "https://node3:8086"
  ],
  routing: "metadata"
});
```

</TabItem>
</Tabs>

`Auto` is usually the right starting point. A single-endpoint client uses `RoundRobin`. It can't use hints that name other nodes, unless those endpoints are also configured or mapped.

`Auto` looks only at the number of configured endpoints. A client with one endpoint and a `RoutingEndpointMap` (or `AllowUnlistedRoutingEndpoints`) also resolves to `RoundRobin` and ignores the map. If that client should follow hints to the mapped nodes, set `Learned` or `Metadata` explicitly.

To check which mode a client resolved, read `client.EffectiveRouting` in .NET or `client.routing` in TypeScript. Both return the mode in force, with `Auto` already resolved.

## What Routes

| Operation | Routing behavior |
|-----------|------------------|
| Point key/value operations | Routed by key after a route is learned or resolved from metadata. |
| Lock operations | Routed by lock resource in a separate routing domain from key/value keys. |
| Sequence operations | Routed by the sequence storage key rule. |
| Batch point operations | Server-dispatched, while per-item routes are learned from the response. |
| Prefix, bucket, and range scans | Server-dispatched, because one coordinator owns the fan-out and pagination, and the merge. |
| Transaction scripts and sessions | Routed by coordinator identity. An individual data key doesn't decide the route. |
| Administration calls | Not routed by key. Range administration and cluster placement calls honor an explicit `nodeUrl` argument, and so do leave calls. Other administration calls don't take a `nodeUrl`, for example cluster membership and backup calls. They rotate through the configured endpoints in both clients. |

Forwarded point and batch reads resolve ownership again at the receiving node. A follower that has a copy of the partition doesn't answer from that copy. It forwards the request. Each forwarded request carries a small hop budget, a limit on how many times it can be forwarded. This means that a brief disagreement about the leader can't cause a forwarding loop. When the budget is used up, the node returns `MustRetry`. It doesn't serve its local state. Forwarded sequence operations work the same way. A follower redirects them to the leader, and it returns a refusal when the budget is used up.

Batch calls intentionally stay server-dispatched. Splitting one batch into several client requests would make transport failures ambiguous per group, while the server already returns per-item outcomes and route hints.

## Server Advertisement

Servers include advisory route hints in REST and gRPC responses by default. Configure what endpoint a node advertises with these flags.

| Flag | Meaning |
|------|---------|
| `--advertised-client-endpoint` | Base URL this node tells clients to dial. Empty derives it from the Raft endpoint and advertised scheme. |
| `--advertised-client-scheme` | Scheme prepended to peer Raft endpoints when deriving peer client URLs. Empty follows `--raft-grpc-scheme`. |
| `--disable-peer-endpoint-advertisement` | Do not name peer nodes in hints. Use this when peer client URLs cannot be derived from Raft endpoints. |
| `--disable-routing-hints` | Return no routing hints. Clients keep their configured endpoint selection. |

This is the default derived endpoint.

```text
<advertised scheme><raft host>:<raft port>
```

Set `--advertised-client-endpoint` explicitly when clients reach a node through a different host or port than the cluster uses internally, such as container port mapping or separate internal and external DNS names.

In `MutualTls` deployments, routing hints must name application listeners. They must not name the mTLS cluster listener. Set `--advertised-client-endpoint` on each node, and use `--disable-peer-endpoint-advertisement` unless all peer application URLs can be derived safely. A normal client cannot follow a hint that points at a listener requiring node certificates.

## Endpoint Mapping

A response cannot make the client dial an arbitrary address by default. A hint is accepted only if it resolves to a configured endpoint.

Use `RoutingEndpointMap` when servers advertise internal addresses but the application dials external addresses:

<Tabs groupId="client-examples">
<TabItem value="dotnet" label=".NET">

```csharp
var client = new KahunaClient(
    [
        "https://localhost:8082",
        "https://localhost:8084",
        "https://localhost:8086"
    ],
    options: new KahunaOptions
    {
        Routing = KahunaRoutingMode.Learned,
        RoutingEndpointMap = new Dictionary<string, string>
        {
            ["https://172.30.0.2:8082"] = "https://localhost:8082",
            ["https://172.30.0.3:8084"] = "https://localhost:8084",
            ["https://172.30.0.4:8086"] = "https://localhost:8086"
        }
    }
);
```

</TabItem>
<TabItem value="typescript" label="TypeScript">

```ts
const client = new KahunaClient({
  endpoints: [
    "https://localhost:8082",
    "https://localhost:8084",
    "https://localhost:8086"
  ],
  routing: "learned",
  routingEndpointMap: {
    "https://172.30.0.2:8082": "https://localhost:8082",
    "https://172.30.0.3:8084": "https://localhost:8084",
    "https://172.30.0.4:8086": "https://localhost:8086"
  }
});
```

</TabItem>
</Tabs>

Set `AllowUnlistedRoutingEndpoints = true` (`allowUnlistedRoutingEndpoints: true` in TypeScript) only if all advertised node URLs are trusted and client-reachable, including nodes added after the client starts.

## Metadata Mode

`Metadata` mode reads `GET /v1/cluster/routing` or the equivalent gRPC `Cluster.GetRoutingMetadata` call. The map includes these parts.

- hash-routing rules for normal key spaces, including [placement groups](/docs/distributed-keyvalue-store/buckets/#placement-groups) (related key spaces kept on the same partition)
- key-range descriptors and generations for range-routed key spaces
- sequence storage-key routing rules
- advisory partition leaders

The current hash algorithm identifier is `kahuna.placement-group-jump-xxh32-v1`. It names one exact rule: take the key space (the part of the key before the last `/`), reduce it to its placement group (the part of the key space before the first `|`), and hash that group to a partition with a jump consistent hash. Key spaces that share a placement group, such as `orders|rows/...` and `orders|by_customer/...`, route to the same hash partition.

The metadata read is not on the critical path of an operation. If no usable map is available, the operation goes out through learned routing or round-robin selection and the refreshed map helps later operations.

Clients don't use metadata that they can't interpret exactly. Examples are unknown schema versions and unknown hash algorithms, and key-range gaps. In those cases, the client uses learned routing or round-robin selection. It doesn't guess.

To compare two nodes, use [`kahuna-cli --cluster-routing`](/docs/kahuna-cli/#cluster-routing) or call `GetRoutingMetadata` from the .NET client. Inspecting the map works in any routing mode and doesn't change how subsequent requests are routed.

```csharp
var map = await client.GetRoutingMetadata(keySpace: "users", nodeUrl: "https://kahuna-1:8082");
if (map.Initialized && map.Coherent)
{
    foreach (var leader in map.Leaders)
        Console.WriteLine($"{leader.PartitionId} -> {leader.Endpoint}");
}
```

A custom transport must implement `IKahunaRoutingTransport` for this call. Otherwise it throws `NotSupportedException`.

## Cache and Metrics

The table lists the relevant client options. The .NET options are `TimeSpan` values, and the TypeScript options are in milliseconds.

| .NET option | TypeScript option | Default | Meaning |
|-------------|-------------------|---------|---------|
| `RouteCacheCapacity` | `routeCacheCapacity` | `4096` | Learned route entries kept in memory. |
| `RouteHintLifetime` | `routeHintLifetimeMs` | 60 seconds (`60000`) | Maximum age of a learned route before it must be observed again. |
| `RoutingEndpointCooldown` | `routingEndpointCooldownMs` | 5 seconds (`5000`) | Time an endpoint is skipped after a transport failure. |
| `RoutingMetadataLifetime` | `routingMetadataLifetimeMs` | 60 seconds (`60000`) | Metadata map lifetime in `Metadata` mode. |
| `RoutingEndpointMap` | `routingEndpointMap` | none | Maps server-advertised URLs to URLs this client dials. |
| `AllowUnlistedRoutingEndpoints` | `allowUnlistedRoutingEndpoints` | `false` | Allows dialing advertised endpoints that are neither configured nor mapped. |

The .NET client publishes routing counters under the `Kahuna.Client.Routing` meter. All instrument names start with `kahuna.client.routing.`.

| Counter | Meaning |
|---------|---------|
| `kahuna.client.routing.cache_hits` and `kahuna.client.routing.cache_misses` | Learned-route cache outcomes. |
| `kahuna.client.routing.metadata_hits` | Operations routed from the metadata map. |
| `kahuna.client.routing.hints_learned` | Accepted response hints. |
| `kahuna.client.routing.hints_rejected` | Dropped hints, tagged by `reason` (`endpoint_rejected`, `superseded`, `unknown_provenance`). |
| `kahuna.client.routing.endpoints_suppressed` | Endpoints put into failure cooldown. |
| `kahuna.client.routing.suppressed_routes_skipped` | Cached routes skipped because their endpoint was cooling down. |
| `kahuna.client.routing.metadata_refreshes` | Metadata reads issued. |
| `kahuna.client.routing.metadata_refreshes_coalesced` | Metadata reads served by the in-flight read of another caller. No new request was sent. |
| `kahuna.client.routing.metadata_refresh_failures` | Metadata reads that produced no usable map. |

If `hints_rejected` with `reason=endpoint_rejected` climbs while cache hits stay low, the server is advertising endpoints the client was not configured or mapped to dial.

The TypeScript client publishes no meter. For diagnostics, `client.router?.metrics` contains in-process counters with the same meanings (`cacheHits`, `cacheMisses`, `metadataHits`, `hintsLearned`, `hintsRejected`, `endpointsSuppressed`, `suppressedRoutesSkipped`, `metadataRefreshes`, `metadataRefreshesCoalesced`, `metadataRefreshFailures`). They don't have a `reason` breakdown. `client.router` is `null` when the client uses `roundRobin`.

## Measured Effect

In one local test, learned routing reached 116,808 requests per second. The same benchmark with round-robin endpoint selection reached 72,188 requests per second. This means that the removal of the extra forwarding hop improved this read-heavy workload by about 62%.

| Setting | Value |
|---------|-------|
| Cluster | Three local nodes |
| Transport | Cleartext gRPC |
| Storage | In memory |
| Partitions | 12 |
| Workload | 2,000 hot keys, 64 concurrent `get` workers |

Treat this as a concrete example. It isn't a guaranteed ceiling. The benefit is largest when operations repeat resources and the client can reuse learned routes. Workloads dominated by writes pay the Raft replication cost as usual, and very large key spaces may need `Metadata` mode or a larger `RouteCacheCapacity` to keep hit rates high.

## Rollout

1. Upgrade servers. Route hints are additive and older clients ignore them.
2. Confirm what a node advertises with `GET /v1/cluster/routing`.
3. Configure `--advertised-client-endpoint` or `RoutingEndpointMap` if advertised URLs differ from dialed URLs.
4. Upgrade clients. A multi-endpoint client in `Auto` starts using learned routing.
5. Use `Routing = RoundRobin` (`routing: "roundRobin"`) for clients that should keep the old endpoint-selection behavior.
