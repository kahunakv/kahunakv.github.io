
# Scripts: Overview

**Kahuna Script** executes short pieces of logic in the cluster, next to the data. It is similar to a Lua script in Redis or a stored procedure in a relational database. A script can read and write values, and it can acquire transactional locks. The script finishes as one all-or-nothing operation.

A multi-step workflow, such as "read the stock, check it, decrement it", becomes one server-side transaction. The client sends one script. It doesn't coordinate many round trips or recover partial work itself.

## Key Advantages

- **Atomicity & Transaction Safety**: All Kahuna scripts execute in a transaction. The accepted changes commit together or roll back together.
- **No Client-Side Coordination**: While a script executes, the server records its confirmed reads and writes, together with its locks and cleanup state. The client doesn't need to track or undo anything.
- **Multi-Key Operations**: Scripts can read and modify key/value pairs across [partitions](/docs/glossary/#partition). The caller doesn't see routing details.
- **Performance**: Multiple operations run from one request, reducing client/server round trips.
- **Single-Key Fast Path**: Short auto-commit scripts over one [ephemeral](/docs/glossary/#durability) key can execute in one uninterrupted step on the node that owns the key. This makes counters and rate limiters much cheaper.
- **Custom Logic on the Key/Value Store**: Scripts embed decision logic directly on the server side.
- **User-Defined Functions**: Deployments can add trusted C# functions and call them from scripts like built-ins.
- **Safe Error Handling**: If a script throws or fails validation, the transaction rolls back, and no partial update is left.
- **Historical Snapshot Reads**: Scripts can read keys and scan buckets and prefixes **as of a past [HLC](/docs/glossary/#hybrid-logical-clock-hlc) timestamp**. This is useful for audits and incident reconstruction.

## How Script Transactions Work

Scripts go through Kahuna's transaction coordinator. As commands succeed, the coordinator records the script's [working set](/docs/internals/transaction-lifecycle/#basic-concepts): its confirmed reads and modified keys, with its acquired locks. It then commits or rolls back from that record.

- Scripts are transactional even if they don't have an explicit `begin` block.
- `begin (...)` customizes the transaction. For the options and their defaults, see [BEGIN Options](/docs/scripts/semantics/#begin-options).
- `commit` makes accepted changes visible.
- `rollback` cancels the transaction and releases transactional state.
- `throw` aborts the script and rolls back the transaction.
- Snapshot scripts created with `begin (snapshot=...)` are read-only historical views.
- When a statement fails for a retryable reason, the script returns that specific outcome. This means that your client can tell a conflict (`Aborted`) from a transient condition worth retrying (`MustRetry`).

For more information about transaction behavior and retries, see [Transactions](/docs/distributed-keyvalue-store/transactions/).

For the exact script shapes that Kahuna optimizes for hot counters and temporary coordination state, see [Single-Key Script Fast Path](/docs/scripts/single-key-fast-path/).

## Script Results

Script execution returns a result type and the values that the script produces. Each returned value includes the key and the value bytes. It also includes metadata such as the revision, the expiration time, and the last-modified timestamp. The .NET client exposes these values through `KahunaKeyValueTransactionResult.Values`. For scripts that return one value, it also has helpers such as `FirstValue` and `FirstRevision`. The TypeScript client returns the same shape as `result.values`. When a script returns one value, decode `values[0].value`.

REST and gRPC expose the same result shape for each value. This means that scripts return the same revision and timestamp metadata with each transport.

## When to Use Scripts

- When you need to apply **short-lived logic** to read or modify values **consistently and atomically** within the key/value store.
- To **change multiple keys** and apply business logic **safely**, with consistent data.
- To **avoid multiple network calls** when logic depends on several keys.
- To let the server **batch and pipeline** the steps of a **multi-node or multi-key transaction**. The client doesn't send each step.

## Examples

A script can be as simple as a single command that sets a value.

```kahuna
set `services/email/instance-3` '{"ip": "10.1.1.22", "port": 9090}'
```
```text
r0 set 19ms
```

A script can also be a longer program that solves a real problem. In the examples below, names that start with `@`, such as `@inventory_key`, are placeholders. Placeholders are parameters that your client passes with the script. For more information, see the [.NET client](/docs/dotnet-client/) and [TypeScript client](/docs/typescript-client/) pages.

### Atomic Compare-and-Set (CAS)

Update a value only if it matches what you expect (optimistic concurrency control). This prevents race conditions when several clients update shared state, such as a balance or a session record.

The built-in `cmprev` modifier on `set` does this. For example, this command updates the value only if the key exists and its current revision is `0`. On a missing key, `cmprev 0` is refused. To create a key only if it is absent, use `nx`.

```kahuna
set `election/leader` "node-A" cmprev 0
```

A failed condition such as `nx` on an existing key returns `NotSet` and the script continues. Use the [`not set` guard](/docs/scripts/semantics/#statement-result-guards) to handle it. If the store couldn't execute the statement, the script stops before the guard and the transaction doesn't commit.

```kahuna
set `election/leader` "node-A" cmprev 0
if not set then
  return false
end
return true
```

You can also throw an exception if the value can't be changed.

```kahuna
set `election/leader` "node-A" cmprev 0
if not set then
  throw "election failed"
end
return true
```

Basic commands and control structures can also express a create-if-absent claim. This is the same check that the `nx` modifier does.

```kahuna
let current_leader = get `election/leader`
if not found then
  set `election/leader` "node-A"
else
  throw "election failed"
end
```

### Token Bucket Rate Limiter

Limit how many actions a user or IP address can take over time, such as login attempts or API calls, to throttle traffic and slow brute-force attacks.

The bucket can contain up to `@capacity_param` tokens. It gains one token after each interval of `@refill_interval_param` milliseconds. Each allowed call spends one token. The script returns `1` when the call is allowed and `0` when it is throttled.

```kahuna
let rate_limit = get @rate_limit_param
let last_refill = get @last_refill_param

let capacity = to_int(@capacity_param)
let refill_interval = to_int(@refill_interval_param)
let current_time = current_time()

let tokens = capacity
let last_refill_time = current_time
if not is_null(rate_limit) then
  let tokens = to_int(rate_limit)
  let last_refill_time = to_int(last_refill)
end

let refill = floor((current_time - last_refill_time) / refill_interval)
let tokens = min(tokens + refill, capacity)
let last_refill_time = last_refill_time + refill * refill_interval

if tokens <= 0 then
  return 0
end

set @rate_limit_param tokens - 1
set @last_refill_param last_refill_time
return 1
```

### Atomic Inventory Reservation

Reserve stock only if enough is available. This means that flash sales and ticketing systems don't oversell under high load.

```kahuna
let inventory_value = get @inventory_key

let inventory = to_int(inventory_value)
let requested = to_int(@requested_amount)

if inventory >= requested then
  set @inventory_key inventory - requested
  return 1
else
  return 0
end
```

### Expiring Counter

Count events (like logins or API hits) and auto-expire the counter after some time.

```kahuna
let current_value = get @counter_key
let current_count = 0
if not is_null(current_value) then
  let current_count = to_int(current_value)
end

let expected_increment = to_int(@expected_increment)
let expected_limit = to_int(@expected_limit)

let new_count = current_count + expected_increment

if new_count >= expected_limit then
  set @counter_key new_count ex to_int(@expiration_ms)
else
  set @counter_key new_count
end

return new_count
```

### Session Refresh (Sliding Expiration)

Extend the expiration of a user session only if the session exists. Active users then aren't logged out.

```kahuna
let exists_key = exists @session_key
if exists_key then
 extend @session_key 1800000
 return 1
end
return 0
```

`extend` takes the new expiration as an integer literal in milliseconds (here 30 minutes). It changes the expiry, but the value and the revision don't change.
