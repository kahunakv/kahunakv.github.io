import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';


# Fencing Tokens

A lock [lease](/docs/distributed-locks/leases/) can expire while its holder is running. A long garbage-collection pause or a slow network can freeze a process for longer than its lease. Kahuna then correctly gives the lock to another client, but the paused process doesn't know that. When it resumes, it continues as if it owns the lock, and two processes write to the same resource.

A paused process can't check anything while it is paused. This means that the lease alone can't prevent this problem. A **fencing token** lets the protected resource itself reject the late writer.

A fencing token is a number that increases each time the lock is acquired. Kahuna returns it as `FencingToken` when a lock is acquired.

Use fencing tokens when a lock protects writes to another system, such as a database or an external API, and a duplicate or out-of-order write would cause damage. The protected system must store the highest token that it accepted and reject lower ones. Kahuna can't do that check for systems outside the cluster.

## Lock Acquisition

A client acquires a lock on a resource name, such as `my-resource`, with a lease. Kahuna stores a fencing token for each lock. The token is an incrementing counter.

## Using the Fencing Token

When a client acquires the lock, it receives the fencing token. It sends the token with its operations to the services that the lock protects. Each service should reject an operation whose token is lower than the highest token that it saw.

## Handling Client Failures

If a client pauses or crashes and its lease expires, Kahuna doesn't delete the lock. The lease stops being valid.
Another client can now acquire the lock with a new lease and gets the previous fencing token plus one.
For persistent locks, the token always increases. For ephemeral locks, it increases only while the lock entry is in the memory of the partition leader. After a node restart or a leader change, the count restarts at `0`. Eviction of an idle entry also restarts the count.
When the first client resumes, downstream systems reject its operations because its fencing token is lower.

```mermaid
sequenceDiagram
    participant A as Client A
    participant K as Kahuna
    participant B as Client B
    participant S as Storage
    A->>K: Lock my-resource
    K-->>A: Acquired, fencing token 5
    A->>S: Write with token 5
    S-->>A: Accepted, highest token is 5
    Note over A: GC pause or network outage
    Note over K: Lease of Client A expires
    B->>K: Lock my-resource
    K-->>B: Acquired, fencing token 6
    B->>S: Write with token 6
    S-->>B: Accepted, highest token is 6
    Note over A: Client A resumes
    A->>S: Write with token 5
    S--xA: Rejected, 5 is lower than 6
```

## Checking the Token in the Protected Resource

The check and the write must happen in one step. If the resource first reads the highest token and then writes in a separate request, a late writer can slip in between.

When the protected data is stored in Kahuna, one [Kahuna Script](/docs/scripts/) does both. It stores the highest accepted token next to the data and throws an error for an older token. The script is one transaction. This means that the check and both writes take effect together or not at all.

```kahuna
let last = get @token_key
if not is_null(last) && to_int(@token) < to_int(last) then
  throw "stale fencing token"
end
set @token_key @token
set @data_key @data
```

Keys and values are strings. The script uses `to_int` to compare the tokens as numbers. Otherwise, `"10"` would sort before `"9"`. An equal token is accepted. This means that the current holder can write several times. `throw` rolls the transaction back, and the client receives the error.

Pass the fencing token from the lock.

<Tabs groupId="client-examples">
<TabItem value="dotnet" label=".NET">

```csharp
const string WriteIfNotStale = """
    let last = get @token_key
    if not is_null(last) && to_int(@token) < to_int(last) then
      throw "stale fencing token"
    end
    set @token_key @token
    set @data_key @data
    """;

try
{
    await client.ExecuteKeyValueTransactionScript(
        WriteIfNotStale,
        parameters: [
            new() { Key = "@token_key", Value = "reports/daily/fencing-token" },
            new() { Key = "@data_key", Value = "reports/daily" },
            new() { Key = "@token", Value = myLock.FencingToken.ToString() },
            new() { Key = "@data", Value = report }
        ]
    );
}
catch (KahunaException ex) when (ex.Message.StartsWith("stale fencing token"))
{
    // A newer lock holder already wrote. Discard this result.
}
```

</TabItem>
<TabItem value="typescript" label="TypeScript">

```ts
const writeIfNotStale = client.loadScript(`
let last = get @token_key
if not is_null(last) && to_int(@token) < to_int(last) then
  throw "stale fencing token"
end
set @token_key @token
set @data_key @data
`);

try {
  await writeIfNotStale.run({
    parameters: [
      { key: "@token_key", value: "reports/daily/fencing-token" },
      { key: "@data_key", value: "reports/daily" },
      { key: "@token", value: String(lock.fencingToken) },
      { key: "@data", value: report }
    ]
  });
} catch (error) {
  if (!(error instanceof Error && error.message.startsWith("stale fencing token"))) throw error;
  // A newer lock holder already wrote. Discard this result.
}
```

</TabItem>
</Tabs>

For a resource outside Kahuna, apply the same rule with that system's single conditional write, for example an update that only succeeds when the stored token is not higher than yours.

## Additional Recommendations

Long GC pauses and poor network conditions can make two processes believe that they own the same lock. These recommendations reduce the risk.

 - In clients built with garbage-collected languages and platforms, prioritize using concurrent or low-pause GC algorithms to avoid prolonged stop-the-world events that could delay lease renewals or lock releases.
 - Send the fencing token with writes to a protected resource. The resource can then reject writes from a stale owner.
 - Configure automatic lease expiration with a safety buffer. The buffer should cover possible GC pauses and poor network conditions. It should also cover retry delays and short outages of external services.
