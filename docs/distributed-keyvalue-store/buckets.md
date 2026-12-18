# Buckets

A **bucket** is a group of keys that share a prefix. These keys are in the `services` bucket.

```text
services/auth
services/matchmaking
services/inventory
```

Kahuna stores all keys of one bucket on the same [partition](/docs/glossary/#partition). This has two benefits.

- **One consistent read of the group.** `get by bucket "services"` returns all keys in the bucket from one partition in one operation. Separate reads could each see a different moment.
- **Local multi-key transactions.** A transaction that touches keys in only one bucket is on one partition. It doesn't span several partitions.

Buckets come automatically from how you name keys. You don't need to configure them. If you know Redis Cluster, a bucket plays the role of a hash tag such as `{services}`, except that Kahuna takes it from the key name itself. Buckets fit small, related sets, such as service discovery entries or the settings of a tenant. For large or growing key spaces, see [Choosing Between Buckets and Key Ranges](/docs/distributed-keyvalue-store/key-range-sharding/#choosing-between-buckets-and-key-ranges).

## What a Bucket Means

For keys shaped like `bucket/item`, the **bucket** is the part before the last `/`.

These examples show the bucket of each key.

```text
services/auth         -> bucket "services"
services/payments     -> bucket "services"
users/0001            -> bucket "users"
orders/2026/0001      -> bucket "orders/2026"
tenant-a/config/api   -> bucket "tenant-a/config"
```

In the default hash-routed model, Kahuna hashes that bucket boundary so that all keys in the same bucket go to the same partition. [Key-range sharding](/docs/distributed-keyvalue-store/key-range-sharding/) calls the same boundary a **key space**.

Bucket prefixes are normalized for routing and locking. `services` and `services/` name the same bucket. This means that operations on a bucket don't split across different [actors](/docs/glossary/#actor) because of a trailing slash. Examples are scans and prefix locks.

## Example: Service Discovery

Store service discovery entries under one bucket.

```kahuna
set "services/auth" "localhost:8081"
set "services/matchmaking" "localhost:8082"
set "services/inventory" "localhost:8083"
```

These keys belong to the same bucket. This means that Kahuna can serve them from one partition.

```kahuna
let services = get by bucket "services"
```

## Buckets and Transactions

`get by bucket` is a consistent operation because one partition serves the keys of the bucket. This makes it useful in transactions for multi-key logic.

```kahuna
begin
 let services = get by bucket "services"
 if count(services) == 3 then
  set "services/users" "localhost:8084"
 end
 commit
end
```

Use this pattern when the bucket is intentionally a **single-partition group**.

## Placement Groups

Hash routing can also co-locate related buckets with a placement group. The group is the part of a key space before the first `|`.

| Key | Key space | Placement group |
|-----|-----------|-----------------|
| `orders|rows/1001` | `orders|rows` | `orders` |
| `orders|by_customer/customer-7/1001` | `orders|by_customer/customer-7` | `orders` |
| `sessions/user-42` | `sessions` | `sessions` |

Keys in `orders|rows/...` and `orders|by_customer/...` remain separate key spaces, for example for bucket reads and prefix locks. However, hash routing places both under the `orders` group. This is useful when an application stores rows and secondary indexes in separate prefixes, and most transactions over them should stay on one partition.

Add the group marker when the key space is created. Changing it later changes placement for new requests, while existing keys remain stored under their old names.

For how hash routing works, see [Hash Routing](/docs/distributed-keyvalue-store/key-range-sharding/#hash-routing).

## When Buckets Are Not Enough

A bucket always lives on one partition. When keys must stay ordered or the key space may grow beyond one partition, use key-range routing instead. See [Choosing Between Buckets and Key Ranges](/docs/distributed-keyvalue-store/key-range-sharding/#choosing-between-buckets-and-key-ranges) for the comparison and examples.
