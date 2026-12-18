
import LeasesImage from '../assets/leases-opt-transparent.png';
import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Leases

If a lock holder crashes or loses its network connection before it releases the lock, the other workers wait forever. A **lease** solves this problem. It is a lock with an expiry time. The holder extends the lease while it works. If the holder disappears, the lock is released when the lease expires.

- **Automatic expiration**: a lease expires after its duration. A client that crashes or loses its network connection can't block the lock forever. After the lease expires, other clients can acquire the lock.
- **Explicit unlock is optional**: Kahuna clients release locks explicitly when they finish, but correctness does not depend on that release arriving, which simplifies handling crashes and network failures.

<div style={{textAlign: 'center'}}>
<img src={LeasesImage} alt="What are leases?" style={{maxWidth: '100%', maxHeight: 250, height: 'auto'}} />
</div>

Leases by themselves do not provide mutual exclusion. A client that pauses (for example, during a long GC pause or a network outage) can resume after its lease expired and another client acquired the lock. Both clients then believe they own it. With [fencing tokens](/docs/distributed-locks/fencing-tokens/), the protected resource can detect a write from an old owner and discard it.

Kahuna's locks are based on the paper [*"Leases: An Efficient
Fault-Tolerant Mechanism for Distributed File Cache Consistency"*](https://web.stanford.edu/class/cs240/readings/leases.pdf) by Cary G. Gray and David R. Cheriton (SOSP 1989), which introduced leases as time-bound grants that the server can safely take back once they expire, even if the holder doesn't answer.

## Choosing a Lease Length

The lease length is the longest time other workers wait for the lock after its owner disappears. Unlocking releases the lock at once. This means that a long lease costs nothing when the owner finishes normally. The lease length matters if the owner crashes or is cut off.

| | Short lease (seconds) | Long lease (minutes) |
|---|---|---|
| Takeover after the owner crashes | Fast | Slow: other workers wait for the lease to expire |
| Extend traffic | More: the owner must extend often | Less |
| Risk of losing the lock during the work | Higher: a GC pause or a slow network can outlast the lease | Lower |

Pick a lease longer than the longest pause you expect in the owner, plus a margin. Extend it well before it ends. Whatever length you choose, a pause can outlast it. For this reason, you should protect writes with [fencing tokens](/docs/distributed-locks/fencing-tokens/).

## Renewing a Lease

When the work takes longer than one lease, extend the lease as you go. An extend sets the lease to end the given duration after the call. The owner and the fencing token don't change.

A failed extend means you no longer hold the lock: the lease already expired, or another owner acquired it. The .NET and TypeScript clients throw an error in this case, and they don't return `false`. Stop the work at that point. Another worker may already be doing it.

This loop processes a job in batches and extends the lease before each batch. Each batch must finish within one lease.

<Tabs groupId="client-examples">
<TabItem value="dotnet" label=".NET">

```csharp
await using KahunaLock myLock = await client.GetOrCreateLock(
    "jobs/nightly-export",
    TimeSpan.FromSeconds(30)
);

if (!myLock.IsAcquired)
    return;

foreach (var batch in batches)
{
    try
    {
        // The lease now ends 30 seconds from this call.
        await myLock.TryExtend(TimeSpan.FromSeconds(30));
    }
    catch (KahunaException)
    {
        // The lease expired or another owner holds the lock. Stop the work.
        return;
    }

    await ExportBatch(batch, myLock.FencingToken);
}
```

`TryExtend` returns `(bool, long)`, the extended flag and the fencing token, when it succeeds. When the lock is lost, it throws a `KahunaException` whose `LockErrorCode` is `LockDoesNotExist` (the lease expired) or `InvalidOwner` (the lock has another owner).

</TabItem>
<TabItem value="typescript" label="TypeScript">

```ts
await using lock = await client.acquireLock("jobs/nightly-export", {
  expiry: 30_000
});

if (!lock.acquired) return;

for (const batch of batches) {
  try {
    // The lease now ends 30 seconds from this call.
    await lock.extend(30_000);
  } catch {
    // The lease expired or another owner holds the lock. Stop the work.
    return;
  }

  await exportBatch(batch, lock.fencingToken);
}
```

`extend` resolves to `{ extended, fencingToken }` when it succeeds. When the lock is lost, the promise is rejected with a `KahunaError` whose code is `lockDoesNotExist` (the lease expired) or `invalidOwner` (the lock has another owner).

</TabItem>
</Tabs>

If a single step can take longer than the lease, extend from a background timer instead, and cancel the step when an extend fails.

## Leases During a Leader Change

What happens to a held lease when a node fails depends on the lock's [durability level](/docs/architecture/durability-levels/).

- **Persistent lock:** the owner and the fencing token are replicated through [Raft](/docs/glossary/#raft) on each acquire and extend, together with the lease's expiry time. After a leader change, the new [partition](/docs/glossary/#partition) leader enforces the same expiry. This means that the lock has the same owner after the change, and the owner can extend it. The lease continues to count down during the election. An owner whose lease ends during the election will lose the lock as usual.
- **Ephemeral lock:** the lock is stored only in the partition leader's memory. A node restart or a leader change loses it. This means that another worker can acquire the lock before the lease would have ended. The fencing token count also restarts at `0`. An ephemeral lock entry can also be [evicted from memory](/docs/architecture/keys-eviction/#locks-and-sequences) when it isn't used for `--cache-entry-ttl` (default 1800 seconds) and its lock actor has 200 or more entries, even if its lease hasn't ended. Extend an ephemeral lock more often than that.
