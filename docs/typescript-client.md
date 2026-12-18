# TypeScript Client

The TypeScript client (`kahuna-client`) gives Node.js applications the same building blocks as the [.NET client](/docs/dotnet-client/). This means that a TypeScript service and a C# service can share the same locks and keys. The client also has [leader-aware routing](/docs/client-routing/).

| Area | What the client supports |
|------|--------------------------|
| Coordination | [Distributed locks](/docs/distributed-locks/) and the [distributed sequencer](/docs/distributed-sequencer/) |
| Data | The [key/value store](/docs/distributed-keyvalue-store/), with batches and range scans |
| Change tracking | Watches and snapshot holds |
| Logic | [Kahuna Script](/docs/scripts/) and interactive [transactions](/docs/distributed-keyvalue-store/transactions/) |
| Rate limiting | [Distributed rate limiters](/docs/distributed-rate-limiting/) and HTTP middleware |
| Administration | Backups and restore, cluster membership, and key ranges |

## Installation

```bash
npm install kahuna-client
```

Use Node.js `20.11` or later. The package is ESM-only.

## Connect

```ts
import { KahunaClient } from "kahuna-client";

await using client = new KahunaClient({
  endpoints: ["https://127.0.0.1:8082"],
  allowInsecureCertificateValidation: true
});
```

`await using` closes the client's transport when the block exits. If your runtime does not support explicit resource management, call `await client.close()` yourself.

For a cluster, pass the endpoints of several nodes.

```ts
const client = new KahunaClient({
  endpoints: [
    "https://node1:8082",
    "https://node2:8084",
    "https://node3:8086"
  ]
});
```

## Transport

The TypeScript client supports gRPC and REST.

```ts
new KahunaClient({ endpoints, transport: "grpc" });
new KahunaClient({ endpoints, transport: "rest" });
```

gRPC is the default and has lower per-operation overhead. REST is useful when HTTP/2 isn't available, or when a deployment is easier to proxy through HTTP infrastructure. The package includes Kahuna's `.proto` files and loads them at runtime. This means that gRPC doesn't need a code-generation step.

## Options

| Option | Default | Meaning |
|--------|---------|---------|
| `endpoints` | required | One node URL or several node URLs. |
| `transport` | `"grpc"` | `"grpc"` or `"rest"`. You can also pass a custom transport. |
| `routing` | `"auto"` | `"auto"`, `"roundRobin"`, `"learned"`, or `"metadata"`. |
| `routingEndpointMap` | none | Maps server-advertised URLs to URLs this client can dial. |
| `allowUnlistedRoutingEndpoints` | `false` | Allows the client to dial advertised endpoints not listed or mapped in options. |
| `routeCacheCapacity` | `4096` | Learned route entries retained in memory. |
| `routeHintLifetimeMs` | `60000` | Maximum age of a learned route hint. |
| `routingEndpointCooldownMs` | `5000` | Time a failed endpoint is skipped. |
| `routingMetadataLifetimeMs` | `60000` | Metadata map lifetime in metadata routing mode. |
| `upgradeUrls` | `false` | When possible, a lock handle uses the node that served its acquisition. |
| `defaultOperationTimeoutMs` | `30000` | gRPC transport only. Deadline for a call when you don't pass an `AbortSignal`. `0` means no deadline. If you don't pass a signal to a REST call, the call waits until the server answers. |
| `allowInsecureCertificateValidation` | `false` | Skips TLS certificate validation. Use only for local development. |
| `trustedServerCertificateThumbprints` | `[]` | SHA-256 certificate pins in hexadecimal. |
| `useHttp2` | `false` | REST transport only. |
| `bearerToken` | `"xxx"` | REST transport only. Sent as `Authorization: Bearer <token>` on REST requests. The default is a placeholder, the same value the .NET REST client sends. |

## Key/Value

```ts
await client.set("config/prod/search/enabled", "true", {
  expiry: 60_000,
  durability: "persistent"
});

const flag = await client.get("config/prod/search/enabled");
if (flag.success) {
  console.log(flag.valueAsString(), flag.revision);
}

await client.set("config/prod/search/enabled", "true", {
  mode: "ifNotExists"
});

await client.compareRevisionAndSet(
  "config/prod/search/enabled",
  "false",
  flag.revision
);

await client.delete("config/prod/search/enabled");
```

Use `setNoRevision(...)` for cache-style keys where you don't need old versions.

```ts
await client.setNoRevision("cache/product/42", JSON.stringify(product), {
  expiry: 30_000
});
```

The current [revision](/docs/glossary/#revision) advances, but Kahuna doesn't store a historical revision record for that write.

## Watch Key Changes

Use a watch to refresh local state when persistent keys change. A watch can cover a single key or a key prefix. It can also cover a key range. Open the watch before you read the current value. Changes that happen during the read are then queued.

```ts
import { watchPrefix, isTerminalWatchFrame } from "kahuna-client";

await using watch = await client.watchKeyValues({
  scope: watchPrefix("config/prod/search/"),
  keysOnly: true
});

for await (const frame of watch) {
  if (frame.type === "event") {
    console.log(`Refresh ${frame.event!.key} (${frame.event!.kind})`);
  } else if (isTerminalWatchFrame(frame)) {
    console.log(`Watch ended: ${frame.type}`);
  }
}
```

`keysOnly: true` omits value bytes. The watch is an async iterable. `await using` closes its server streams, or you can call `await watch.close()` yourself. A terminal frame can mean that changes were missed. Reopen the watch and refresh the state that it covers.

For a complete change feed, `client.watchKeyValues(request, { autoResume: true })` can replay from progress watermarks. This requires that the cluster enables the commit admission window and retains the needed log. For the delivery contract, see [Watch Persistent Key Changes](/docs/distributed-keyvalue-store/watches/). For a refresh loop, see the [watch recipe](/docs/recipes/watch-key-changes/).

## Batch Operations

```ts
await client.setMany([
  { key: "a", value: "1" },
  { key: "b", value: "2" }
]);

const rows = await client.getMany([{ key: "a" }, { key: "b" }]);
const byKey = new Map(rows.map((row) => [row.key, row]));

console.log(byKey.get("a")?.valueAsString());
```

Batch results can return in the order that the [partitions](/docs/glossary/#partition) respond. Match rows by `key`. The array position of a row can differ from the request order.

A batch isn't atomic. Each item succeeds or fails separately. This means that you should check `success` on each row. Use a [transaction](#transactions) when all items must commit or roll back together.

## Scans and Historical Reads

```ts
const services = await client.getByBucket("services/payments");
const allSearchConfig = await client.scanAllByPrefix("config/prod/search");

const page = await client.getByRange(
  {
    prefix: "users",
    startKey: "users/000100",
    endKey: "users/000200",
    endInclusive: false
  },
  { limit: 100 }
);

for await (const row of client.scanByRange({ prefix: "users" }, { limit: 500 })) {
  console.log(row.key, row.valueAsString());
}
```

`limit` is the page size, and it defaults to `100`. It doesn't cap the total number of rows. `getByRange` returns one page. `scanByRange` reads all the pages of the range, with `limit` rows per request.

Pass `snapshotMs` to read as of a historical wall-clock millisecond.

```ts
const latest = await client.get("config/prod/search/enabled");

const historical = await client.get("config/prod/search/enabled", {
  snapshotMs: latest.lastModified
});
```

## Locks

```ts
import { isLockCode, type KahunaLock } from "kahuna-client";

await using lock = await client.acquireLock("jobs/daily-report", {
  expiry: 30_000,
  wait: 5_000,
  retry: 250
});

if (!lock.acquired) {
  throw new Error("job is already running");
}

console.log(lock.fencingToken);

async function stillOwned(lock: KahunaLock): Promise<boolean> {
  try {
    const outcome = await lock.extend(30_000);
    return outcome.extended; // true; the fencing token is unchanged
  } catch (error) {
    if (isLockCode(error, "invalidOwner") || isLockCode(error, "lockDoesNotExist")) {
      return false; // the lease expired; another worker may hold the lock
    }
    throw error;
  }
}

if (!(await stillOwned(lock))) {
  throw new Error("lost the lock, stopping the job");
}
```

`lock.extend()` resolves to `{ extended: true, fencingToken }` when the lease was extended. The token doesn't change. When this handle no longer owns the lock, `extend()` throws a `KahunaError` with a lock code such as `invalidOwner` or `lockDoesNotExist`. Treat that error as a lost lock. `lock.info()` (or `client.getLockInfo(resource)`) reads the current owner and expiry time of the lock, together with its fencing token.

Disposing an acquired `KahunaLock` releases it. If your runtime doesn't support `await using`, call `await lock.release()`.

## Transactions

`loadScript` loads a script, and `run` executes it on the server with parameters.

```ts
const script = client.loadScript(`
begin (locking="optimistic")
  let balance = get @account
  if to_int(balance) >= to_int(@amount) then
    set @account to_int(balance) - to_int(@amount)
  end
  commit
end
`);

const result = await script.run({
  parameters: [
    { key: "@account", value: "accounts/17" },
    { key: "@amount", value: "25" }
  ],
  priority: "high"
});
```

Use an interactive transaction when the logic belongs in application code.

```ts
await client.withTransaction(
  {
    locking: "optimistic",
    readValidation: "trackAndValidate",
    decisionDurability: "durable",
    timeout: 10_000
  },
  async (session) => {
    const alice = await session.get("accounts/alice");
    const bob = await session.get("accounts/bob");

    if (alice.valueAsNumber() >= 50) {
      await session.set("accounts/alice", String(alice.valueAsNumber() - 50));
      await session.set("accounts/bob", String(bob.valueAsNumber() + 50));
    }

    await session.commit();
  }
);
```

`withTransaction(...)` starts a new transaction when the callback throws a `KahunaError` with `aborted`, `mustRetry`, or `alreadyLocked`. It makes up to 10 attempts with a jittered backoff capped at 500 ms. After the last attempt, it throws `aborted`. Other errors are raised at once. `mustRetry` can mean that the commit outcome is unknown. This means that the callback may execute more than once. Use `withTransaction` only for work that is safe to repeat.

To control finalization yourself, open a session with `beginTransaction`.

```ts
import { isKeyValueCode } from "kahuna-client";

await using session = await client.beginTransaction({
  locking: "pessimistic",
  timeout: 5_000
});

const stock = await session.get("inventory/sku-42");
if (stock.valueAsNumber() > 0) {
  await session.set("inventory/sku-42", String(stock.valueAsNumber() - 1));
}

try {
  await session.commit();
} catch (error) {
  if (!isKeyValueCode(error, "mustRetry")) throw error;
  // The outcome is not known yet: retry the same commit on the same session.
  await session.commit();
}
```

`commit()` resolves to `true` when the transaction committed. With the built-in transports, a refused commit throws a `KahunaError`, and `commit()` doesn't return `false`. The client already retries a transient `mustRetry` a few times on the same session. If `commit()` throws `mustRetry` after these retries, the transaction may have committed. The session is left pending, and you can call `commit()` again. After `aborted`, start a new transaction. Disposing a pending session rolls it back. For more information, see [Retry Outcomes](/docs/distributed-keyvalue-store/transactions/#retry-outcomes).

`commitWithTimestamp()` commits the same way and also returns `{ committed, commitTimestamp }`. The writes of the transaction and their watch events carry that timestamp. This means that a change-feed consumer can line up a snapshot with a watch cursor. The timestamp is zero when the commit wrote no persistent key through the durable path.

Set `origin` in the transaction options to label maintenance writes, such as `origin: "nightly-cleanup"` (at most 64 characters). Prepared intents and watch events carry the label if the cluster is started with `--transaction-origin-tags`. If the flag isn't set, they don't carry the label.

## Sequences

```ts
await client.createSequence("orders", {
  initialValue: 1000,
  increment: 1
});

const orderId = await client.nextSequenceValue("orders", {
  idempotencyKey: "create-order-1001"
});

const batch = await client.reserveSequenceRange("orders", 100, {
  idempotencyKey: "import-batch-456"
});

console.log(orderId, batch.start, batch.end);
```

## Snapshot Holds

Snapshot-hold calls take no `nodeUrl` and rotate through the configured endpoints. Snapshot holds are replicated cluster state. This means that any node can serve them. `renewSnapshotHold(holdId, leaseMs)` extends a hold, and `getSnapshotFloor()` returns the current floor. For more information, see [Snapshot Holds](/docs/distributed-keyvalue-store/snapshot-holds/#typescript-client).

```ts
import { snapshotAt } from "kahuna-client";

const timestamp = snapshotAt(Date.now());

const hold = await client.acquireSnapshotHold(
  "branch/customer-analytics",
  timestamp,
  300_000
);

try {
  const value = await client.get("config/prod/search/enabled", {
    snapshotMs: timestamp.physical
  });
  console.log(value.valueAsString());
} finally {
  await client.releaseSnapshotHold(hold.holdId);
}
```

## Backups and Restore

Backup and restore calls take no `nodeUrl` and rotate through the configured endpoints. A backup catalog belongs to the node that serves the call. For backup and restore work, use a client with a single endpoint.

```ts
await using admin = new KahunaClient({ endpoints: "https://node1:8082" });
```

```ts
const full = await admin.takeCoordinatedBackup();
const incremental = await admin.takeIncrementalBackup(full.backupId);

const backups = await admin.listBackups();
const chain = await admin.getBackupChain(incremental.backupId);

const preview = await admin.collectBackupGarbage({ dryRun: true });

const restored = await admin.restore(
  incremental.backupId,
  "/var/lib/kahuna/restored",
  { targetTimeMs: 0 }
);
```

Restore target paths are server-side paths, matching the CLI and .NET client behavior.

## Rate Limiting

The rate limiters store their budget in Kahuna. This means that the replicas of an application draw from one shared limit. The TypeScript limiters use the same scripts and key names as the .NET limiters. .NET and TypeScript replicas that use the same key and settings share one budget.

| Limiter | Limits |
|---------|--------|
| `KahunaFixedWindowRateLimiter` | Requests in a fixed time window |
| `KahunaSlidingWindowRateLimiter` | Requests in a sliding time window |
| `KahunaTokenBucketRateLimiter` | Requests with a token bucket |
| `KahunaConcurrencyLimiter` | Requests that are in progress at the same time |
| `KahunaPartitionedRateLimiter` | Requests for each partition key, such as a user or tenant, with one limiter per key |

`rateLimitKeyFor(policy, partition)` returns the key `rate-limit/<policy>/<partition>`. If you omit the partition, the key is `rate-limit/<policy>`.

`kahuna-client/middleware` has two adapters. `kahunaRateLimit` is for Express, Connect, and `node:http`. `withKahunaRateLimit` is for Fetch-style handlers that take a `Request` and return a `Response`. A refused request gets status 429. When the retry time is known, the response also has a `Retry-After` header.

```ts
import express from "express";
import { kahunaRateLimit } from "kahuna-client/middleware";

const app = express();

// 5 login attempts per email, then 1 more every 5 minutes, across every replica.
app.post("/login", kahunaRateLimit<express.Request>({
  client,
  policy: "login_attempts",
  partitionBy: (req) => String(req.query.email ?? "unknown"),
  tokenBucket: { tokenLimit: 5, replenishmentPeriodMs: 5 * 60_000, tokensPerPeriod: 1 }
}), login);
```

Limiter state is ephemeral by default. For more information, such as the durability trade-off and failure modes, see [Distributed Rate Limiting](/docs/distributed-rate-limiting/).

## Cluster and Range Administration

```ts
const membership = await client.getClusterMembership();
const placement = await client.getClusterPlacement();

await client.setReplicationFactor(0, 3);
await client.leaveCluster({ nodeUrl: "https://node3:8086" });

await client.registerKeyRange("orders");
await client.splitRange("orders", "orders/50000");
await client.mergeRanges();
```

Range registration seeds the descriptor through the leader of partition 0 (the system partition) and waits for local visibility. Other nodes update their local routing when they apply the committed range map. A restore and the install of a Raft [snapshot](/docs/glossary/#snapshot) also update it. An `Indeterminate` result doesn't mean that the change rolled back, because the proposal may have committed. Verify the result or retry the call. For more information, see [Key-Range Sharding](/docs/distributed-keyvalue-store/key-range-sharding/#how-a-key-space-becomes-range-routed).

## Errors and Cancellation

Protocol failures throw `KahunaError`.

```ts
import { KahunaError, isKeyValueCode } from "kahuna-client";

try {
  await client.set("", "value");
} catch (error) {
  if (error instanceof KahunaError) {
    console.log(error.domain, error.code);
  }

  if (isKeyValueCode(error, "admissionRefused")) {
    await backoff();
  }
}
```

You can pass an `AbortSignal` to any operation.

```ts
await client.get("key", { signal: AbortSignal.timeout(2_000) });
```

JavaScript numbers are safe up to `Number.MAX_SAFE_INTEGER`. Values such as revisions and sequence values cross the wire as 64-bit integers. Avoid sequence ranges above the JavaScript precision limit.

## Other APIs

The client has more methods than this page shows. Each method is documented on its feature page.

| Area | Methods | Documentation |
|------|---------|---------------|
| Locks | `client.getLockInfo`, `client.extendLock`, `client.releaseLock`, `lock.info()` | [Distributed Locks](/docs/distributed-locks/#api) |
| Key/value | `compareValueAndSet`, `extend`, `exists` | [Key/Value API](/docs/distributed-keyvalue-store/api/#compare-value-and-set) |
| Batches | `deleteMany`, `existsMany` | [Batch Operations](#batch-operations) |
| Revisions | `getRevision` | [Revisions](/docs/distributed-keyvalue-store/revisions/#querying-previous-revisions) |
| Scripts | `client.executeScript(script, { parameters })`, which loads and executes a script in one call | [Kahuna Script](/docs/scripts/) |
| Sequences | `updateSequence`, `getSequence`, `deleteSequence` | [Sequencer Clients](/docs/distributed-sequencer/clients/#typescript-methods) |
| Snapshot holds | `renewSnapshotHold`, `getSnapshotFloor` | [Snapshot Holds](/docs/distributed-keyvalue-store/snapshot-holds/) |
| History holds | `acquireHistoryHolds`, `renewHistoryHolds`, `releaseHistoryHolds`, `listHistoryHolds` | [Resume a Complete Change Feed](/docs/distributed-keyvalue-store/watches/#resume-a-complete-change-feed) |
| Ranges | `getRanges`, `removeKeyRange` | [Inspect and Administer Ranges](/docs/distributed-keyvalue-store/key-range-sharding/#inspect-and-administer-ranges) |
| Routing | `client.routing`, which returns the routing mode in force, with `"auto"` resolved | [Client Leader-Aware Routing](/docs/client-routing/) |
