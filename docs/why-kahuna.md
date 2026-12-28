# What Kahuna Solves

<iframe
  src="https://www.youtube-nocookie.com/embed/dK_PYFZWeQ4"
  title="What is Kahuna? Distributed locks and shared state for 24/7 apps"
  style={{ width: '100%', aspectRatio: '16 / 9', border: 0 }}
  loading="lazy"
  allow="encrypted-media; picture-in-picture"
  allowFullScreen
/>

Locks and counters built on Redis or Postgres work until a server fails or a request times out, or until the cluster resizes. Then a lock can have two owners after a failover, and a retried increment can give one order two numbers. Teams patch these gaps with their own glue code, and the cases they miss surface in production.

Kahuna handles these cases on the server. This means that each application doesn't have to handle them. Kahuna is for systems that must stay consistent and online, such as fintech or reservation systems.

It gives you three building blocks in one self-hosted cluster. The cluster is [built to stay online](#built-to-stay-online) through node failures and upgrades, and during scaling.

| Solution | What it provides | Common uses |
|----------|------------------|-------------|
| [Distributed key/value store](/docs/distributed-keyvalue-store/) | Replicated shared state with conditional writes and multi-node transactions | Configuration, service metadata, feature flags, reservations |
| [Distributed locks](/docs/distributed-locks/) | One active owner and expiring leases, with fencing tokens | Scheduled jobs, leader election, exclusive resource access |
| [Distributed sequencer](/docs/distributed-sequencer/) | Retry-safe allocation of ordered values or ranges | Invoice numbers, tickets, order IDs, offsets |

Use Kahuna when several application instances must agree on **state** or **ownership**, or on **ordering**. This applies especially when a wrong answer is worse than a temporary error. For the full story, read [Couldn't You Just Use Redis and Postgres?](/blog/redis-postgres-and-kahuna/).

## Where Single-Server Patterns Break

### Shared State Needs an Authority

If there is no single authority, replicas can accept conflicting writes during a network failure.

In Kahuna, each [partition](/docs/glossary/#partition) has one [leader](/docs/glossary/#leader-follower-and-learner) that orders its writes. A persistent write succeeds only after a [quorum](/docs/glossary/#quorum) of replicas stores it. If the cluster can't agree, the write is rejected or delayed. Kahuna doesn't keep two histories.

In the flow below, node 1 commits the first write because two of three replicas store it. When a network split cuts node 1 off, node 1 can't reach a quorum. It then returns a retryable error for the second write.

```mermaid
sequenceDiagram
    participant C as Client
    participant N1 as Node 1 (leader)
    participant N2 as Node 2
    participant N3 as Node 3
    C->>N1: set balance 100
    N1->>N2: Replicate
    N1->>N3: Replicate
    N2-->>N1: Stored
    Note over N1,N2: 2 of 3 replicas, quorum reached
    N1-->>C: Committed
    Note over N1: Network split cuts node 1 off
    Note over N2,N3: Elect node 2 as new leader
    C->>N1: set balance 50
    N1--xC: Retryable error, no quorum
```

### Expiration Alone Does Not Make a Safe Lock

An expiring key frees a lock when its owner crashes, but it can't stop an owner that only paused. Suppose worker A pauses and its lease expires. Worker B then acquires the lock. When A resumes, both workers believe that they own the resource.

Kahuna issues a **fencing token** when a lock is acquired. For persistent locks, the token always increases. This means that the protected resource can reject late operations from an older owner. See [Leases](/docs/distributed-locks/leases/) and [Fencing Tokens](/docs/distributed-locks/fencing-tokens/).

```mermaid
sequenceDiagram
    participant A as Worker A
    participant K as Kahuna
    participant B as Worker B
    participant R as Resource
    A->>K: Acquire lock
    K-->>A: Fencing token 41
    Note over A: Pauses
    Note over K: Lease expires
    B->>K: Acquire lock
    K-->>B: Fencing token 42
    B->>R: Write with token 42
    Note over A: Resumes
    A->>R: Write with token 41
    R--xA: Rejected, 41 is lower than 42
```

### Atomic Counters Are Not Retry-Safe

Suppose a server allocates invoice number `501`, but the response is lost. The client cannot know whether it should retry. A second increment may allocate `502` for the same request.

Kahuna sequences accept an **[idempotency key](/docs/glossary/#idempotency-key)**. Retrying the same request returns the same allocation. They can also reserve non-overlapping ranges to reduce network calls. See [Idempotent Retries](/docs/distributed-sequencer/idempotency/).

```mermaid
sequenceDiagram
    participant C as Client
    participant K as Kahuna
    C->>K: next-sequence invoices, key order-7
    Note over K: Commits value 501
    K--xC: 501, response lost
    Note over C: Timeout, retry
    C->>K: next-sequence invoices, key order-7
    K-->>C: 501 again
```

## One System for Coordination

The three building blocks share replication and persistence, and the same clients. This means that you don't build your own lock format or multi-key commit protocol.

| Kahuna advantage | Practical benefit |
|------------------|-------------------|
| First-class coordination primitives | Use documented operations. You don't need application-specific recipes. |
| [Revisions](/docs/glossary/#revision), compare-and-set, and historical reads | Detect concurrent changes and read earlier values. |
| Distributed transactions and scripts | Several keys can change together or roll back together. |
| Native .NET and TypeScript clients | Async APIs and transactions fit normal .NET and Node.js services, with cancellation and multiple endpoints. |
| REST, gRPC, CLI, and scripts | Applications and operators can choose the appropriate interface. |
| Hash and key-range routing | Support both general coordination keys and ordered, scan-heavy key spaces. |
| Cache-class speed for temporary state | A local memory [benchmark](/docs/benchmarking/#current-numbers) reached 211k requests per second for an atomic ephemeral rate-limit script, level with a same-machine Valkey Lua counter at 208k, and 705k point reads per second. |
| Tested with Jepsen tools | Public Jepsen workloads test the three building blocks and interactive transactions under faults, with membership churn. |
| MIT license | Use and modify Kahuna, and redistribute it, free of proprietary runtime fees. |

## Built to Stay Online

A Kahuna cluster continues to serve requests through failures and maintenance.

- **No single point of failure:** a partition continues to serve requests while a minority of its replicas is down. See [Raft Consensus](/docs/architecture/raft/).
- **Rolling upgrades:** the [Kubernetes operator](/docs/kubernetes-operator/) replaces one node at a time.
- **Online scaling:** nodes join and leave while the cluster serves traffic, and the operator can autoscale. See [Replica Placement](/docs/replica-placement/).
- **Load balancing:** [leader balancing](/docs/leader-balancing/) and [load-based range splitting](/docs/distributed-keyvalue-store/load-based-range-splitting/) move work to spare capacity.
- **Online backups** with [point-in-time recovery](/docs/backups-and-point-in-time-recovery/).

During a leader election or a node restart, requests to that partition can briefly fail with a retryable error. A partition needs three replicas to survive the loss of one. Ephemeral keys and locks don't survive a restart or a leader change. Use persistent [durability](/docs/glossary/#durability) for state that must survive.

## Extend It With C#

Kahuna is written in C#. This means that you can extend it with ordinary .NET code.

- **[User-defined functions](/docs/scripts/user-defined-functions/):** call your own C# functions from Kahuna Script, in the transaction.
- **[Custom storage engines](/docs/storage/custom-storage-engines/):** plug in your own storage backend.
- **[Embedding](/docs/embedded-kahuna-node/):** run a Kahuna node in your own .NET process.

Extensions execute with full server privileges. All nodes that coordinate scripts must load the same set.

## Replacing a Cache and Database for Small State

Applications often keep durable state in a database and copy hot values into a cache. The application must then keep both copies in sync and decide which one is correct when they disagree.

For coordination and small shared state, Kahuna combines both roles. Hot values stay in memory, persistent values are replicated to disk, and there is only one copy to update. Coordination state often doesn't need a separate cache in front of a separate database. Examples are configuration and sequences.

Kahuna does **not** replace a primary business database. Workloads such as relational queries or analytics belong in systems designed for them. This also applies to large records and bulk data.

### Deterministic Simulation Testing

Kahuna leverages deterministic simulation testing (DST) to uncover subtle bugs by simulating thousands of hours of real-world execution in a fraction of the time. The test harness runs real Kahuna nodes on a simulated clock. It can drop a reply and crash a transaction coordinator just after a participant reserves a key. Tests can replay that fault scenario and check whether the cluster releases the reservation and serves reads again.

See [How Kahuna Tests a Crash at the Worst Possible Moment](/blog/deterministic-simulation-testing/).


## When to Choose Kahuna

Use a simple cache when data can be lost or briefly inconsistent.

Choose Kahuna when one of these problems would cause incorrect behavior.

- Two workers owning the same job
- An acknowledged update disappearing after failover
- Several nodes accepting conflicting values
- A retried request allocating a second ID
- A multi-key update becoming partially visible
- The coordination layer going offline during a node failure or an upgrade, or during a resize

Consensus adds network communication and operational cost. For this reason, Kahuna is intentionally focused on coordination and small strongly consistent state.

Follow the [Tutorial](/docs/intro/) to start a standalone node and execute your first commands.
