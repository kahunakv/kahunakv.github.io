---
slug: kahuna-cluster-in-a-browser-tab
title: "Running a Kahuna Cluster in a Browser Tab"
description: "A distributed system is hard to judge from its documentation. A page can tell you that a cluster survives the loss of a node. To see it, you have to start several nodes, load some data, stop one of them, and read the logs. Few people who are still choosing a tool will spend an evening on that."
authors: [andresgutierrez]
tags: [kahuna, webassembly, raft, playground, dotnet]
---

# Running a Kahuna Cluster in a Browser Tab

![The Kahuna playground in a browser: the Transfer script runs, kahuna-3 is stopped, its partitions elect new leaders, and a read through kahuna-1 returns the committed balance](./playground-failover.gif)

A distributed system is hard to judge from its documentation. A page can tell you that a cluster survives the loss of a node. To see it, you have to start several nodes, load some data, stop one of them, and read the logs. Few people who are still choosing a tool will spend an evening on that.

I built the [Kahuna playground](/playground/) to remove that step. It starts four Kahuna servers in your browser tab. Each one is the engine of the server binary, compiled to WebAssembly, and the cluster elects leaders and replicates writes as a networked cluster does. You can stop a server and watch its partitions elect new leaders before you install anything.

<!-- truncate -->

In the recording above, I transfer 100 between two wallets and stop `kahuna-3`, the leader of their partition. `kahuna-4` is elected in its place, and a read through `kahuna-1` returns the committed balance. To repeat it, follow the steps in [A Failover to Try](#a-failover-to-try).

A browser demo of a database is usually a simulation written for the page. The servers in this tab use the script parser, the transaction coordinator, and the Raft log of the server binary. This means that the examples in the documentation are executed by the code you would deploy, and you can check what happens to a transaction when its leader stops. Stopping a leader in the middle of a transfer is also more fun than reading about it.

I didn't have to write a second implementation to get there. Kahuna is written in C#, and .NET has an official runtime that executes the same compiled code in WebAssembly. The browser version is a second build of the same source. The first commit of that build changed 22 files, and today 14 of the 829 source files in the two Kahuna libraries contain a browser-specific region.

This post describes the playground cluster and the platform features that a browser tab lacks. It then explains why the port was small, and what Kahuna and [Kommander](https://github.com/kahunakv/kommander), its Raft library, changed to work on one thread.

## The Cluster in the Tab

Kahuna splits its keys into partitions. Each partition is replicated with Raft, a protocol that acknowledges a write after a majority of the replicas store it. One replica of a partition is its leader and takes the writes.

The playground cluster starts with four servers and can grow to nine. It has eight data partitions, each with replicas on three servers, and one system partition for the roster and the partition map. A server has a separate key/value store and a separate Raft log, both in memory. The servers exchange Raft messages and forwarded requests through in-memory transports, because a tab can't open a socket.

```mermaid
flowchart TB
    subgraph tab["Browser tab, one thread"]
        page["Playground page"]
        engine["Kahuna engine (WebAssembly)"]
        n1["kahuna-1"]
        n2["kahuna-2"]
        n3["kahuna-3"]
        n4["kahuna-4"]
        transport["In-memory transports"]
        page --> engine
        engine --> n1 & n2 & n3 & n4
        n1 & n2 & n3 & n4 <--> transport
    end
```

The page sends each action to the engine, and the engine performs it on the cluster.

| Action | Result |
| --- | --- |
| Stop a server | The server stops as if its host crashed. The partitions that it led elect new leaders from their other replicas. |
| Restart a server | The server comes back empty and catches up from its peers. |
| Add a server | The server joins as a learner, which receives the log but doesn't vote. After it catches up it becomes a voter, and the rebalancer moves replicas to it. |
| Remove a server | The replicas of the last server are moved to other servers, and then the server leaves the roster. |
| Run a script | The script is executed as one transaction on the selected server. If another server leads the partition of a key, the request is forwarded to that leader. |

## A Failover to Try

The **Transfer** example moves 100 between two wallets in one transaction.

```kahuna
let alice_value = get `wallets/alice`
let bob_value = get `wallets/bob`
let alice = to_int(alice_value)
let bob = to_int(bob_value)

if alice < 100 then
  throw "insufficient funds"
end

set `wallets/alice` alice - 100
set `wallets/bob` bob + 100
get by bucket `wallets`
```

1. Open the [playground](/playground/) and wait for the four servers to start.
2. Run the **Transfer** example. The result table shows the partition of each key and the leader of that partition.
3. Select the leader of the `wallets/alice` partition and stop it.
4. Read the **Cluster journal**. The election appears as a line such as `P3 leader: kahuna-2 → kahuna-4`.
5. Select a running server and run ``get `wallets/alice` ``. The committed balance is returned.

A data partition has a majority while two of its three replicas are up. If you stop two servers that hold replicas of one partition, that partition can't elect a leader, and a script that needs it will return an error after 15 seconds. Restart one of the two servers to restore the majority.

## Platform Features a Browser Tab Lacks

The default .NET WebAssembly runtime has one thread. A normal Kahuna node depends on five features that this runtime doesn't have.

| Feature | Effect in the browser |
| --- | --- |
| Threads | `new Thread(...).Start()` throws `PlatformNotSupportedException`. A normal node starts threads for its partition executors and its log schedulers. |
| Blocking waits | A call such as `.Wait()` or `.Result` doesn't return, because a second thread isn't available to release it. |
| Sockets | The gRPC client between nodes needs `SocketsHttpHandler`. |
| ASP.NET Core | A `browser-wasm` runtime pack doesn't exist. An app that references the normal package fails to build with `NETSDK1082`. |
| Native libraries | RocksDB and SQLite need native code and file access. |

.NET also has a multithreaded WebAssembly runtime. However, it needs COOP/COEP response headers that GitHub Pages doesn't send, and it doesn't run under Node.js, where our checks run.

## One Codebase, Two Builds

Kahuna has a thread-free build for these hosts. A project gets it when it targets `net10.0-browser` or `net11.0-browser`, and the normal build is unchanged.

```xml
<Project Sdk="Microsoft.NET.Sdk.WebAssembly">
  <PropertyGroup>
    <TargetFramework>net10.0-browser</TargetFramework>
    <RuntimeIdentifier>browser-wasm</RuntimeIdentifier>
    <WasmEnableThreads>false</WasmEnableThreads>
  </PropertyGroup>
</Project>
```

Four properties of .NET and of the codebase kept the port small.

- **Multi-targeting.** One project builds `Kahuna.Core` for `net10.0`, `net11.0`, and the two browser targets. NuGet selects the assembly by the target framework of your app, and the browser-specific code is in `#if KAHUNA_THREAD_FREE` regions.
- **Async code.** `Kahuna.Core` has more than 1,000 async methods. An awaited call is resumed by the thread pool on a server and by the event loop in a tab, and the source is the same.
- **Actors.** Kahuna stores its in-memory state in [actors](/docs/internals/actor-model/), and an actor processes one message at a time. This model is the same on one thread and on many.
- **Interfaces for transports and storage.** The in-memory transports and the in-memory storage already existed for tests. The browser build uses them in place of gRPC and RocksDB.

The schedulers did need new code, because they started threads.

## A Host Pump in Place of Worker Threads

In the normal build, Kommander does the Raft work of each partition on worker threads. The thread-free build replaces them with a host pump, an async loop on the browser event loop. Each pass of the pump does three steps.

1. It starts a drain for each ready partition executor, up to 64 at one time.
2. It writes the pending log batches.
3. It flushes the outbound transport.

After a pass that moves no work, the pump waits for new work with a timeout that starts at 1 ms and doubles to 20 ms. The pump awaits and doesn't block, which leaves the thread to the page between passes.

Kahuna changes four more areas in this build.

| Area | Normal build | Thread-free build |
| --- | --- | --- |
| Storage reads and writes | Worker threads | Each operation is executed inline on the caller |
| Storage and Raft log | `memory`, `sqlite`, `rocksdb` | `memory` |
| Transport between nodes | gRPC, or in memory | In memory |
| gRPC and REST server surface | Included | Not included |

An option that the build can't honor, such as `Storage = "rocksdb"`, throws an `ArgumentException` that names the option when the node is constructed.

## Raft Timings on One Event Loop

In the tab, the timers of all servers share one thread. A heartbeat that is sent late looks like a dead leader, and it starts an election that no fault caused. The election timeout must stay well above the longest gap between two heartbeats.

We measured that gap with 3 nodes and 2 data partitions under Node.js, for 30 seconds idle and then 30 seconds at 4 transactions per second.

| Timings | Election timeout | Largest heartbeat gap | Elections in 60 s |
| --- | --- | --- | --- |
| Embedded defaults: heartbeat 100 ms, leader check 250 ms | 500 to 1500 ms | 255 to 275 ms | 0 |
| Fast values: heartbeat 50 ms, leader check 25 ms | 100 to 250 ms | 81 to 103 ms | 0 |

Both rows passed, but with the fast values the shortest election timeout is about equal to the largest gap, and one slow pass of the event loop can start an election. You should use the embedded defaults for a cluster in a browser.

The playground puts up to nine servers and nine partitions on the loop, and its election timeout is 1.5 to 3 seconds. This means that a follower on the page waits at least 1.5 seconds for a heartbeat before it starts an election. That delay comes from the playground's settings and doesn't describe a networked cluster.

## Checks on the Same Runtime

A test on normal .NET can't prove that the thread-free build works. Library code resumes with `ConfigureAwait(false)`. On normal .NET, a continuation that would block moves to another thread, and the test passes.

In Kahuna's CI, a small app is published for `browser-wasm` and started under Node.js, which uses the same single-threaded runtime as a tab. The app starts a 3-node cluster and checks replication and failover on it.

- It commits a transaction through each node and reads each value through all three.
- It leaves the cluster idle for 30 seconds and then under a light write load for 30 seconds. An election in this time fails the check.
- It stops the leader of the system partition, waits for another node to take over, and commits a write.
- It restarts the stopped node and reads that write through it.
- It isolates the leader of a data partition. The isolated node must fail to commit, and the majority must elect a leader and commit.

A thread start, a blocking wait, a stall, or a wrong result fails the check.

In December 2026 the check found a defect in a dependency. Nixie, the actor library under Kahuna, compiled its `net11.0` target with runtime async in version 2.0.0. Runtime async is a .NET 11 option that lets the runtime suspend and resume async methods, and the compiler then generates no state machines. Version 2.0.0 had no browser target, and a `net11.0-browser` app loaded the `net11.0` assembly on the Mono runtime of `browser-wasm`. Mono doesn't support runtime async, and the check failed with `InvalidProgramException`. Nixie 2.0.1 adds a browser target that uses state machines.

The documentation site has a second check. It starts the playground engine under Node.js, and each example script must succeed on it. It then does each server action from the table above.

## Limits of the Playground

- **Storage is in memory.** A reload starts an empty cluster. A restarted server has no local log to recover from, and it copies its state from its peers.
- **The network isn't modeled.** A message between two servers is a method call. The page shows crashes, and it can't show latency or a network partition. For results under network faults, see [Breaking Kahuna on Purpose with Jepsen](/blog/jepsen-testing-kahuna/).
- **Script times aren't a performance signal.** Up to nine servers share one thread, and the times on the page don't predict the times of a deployed cluster.
- **The download is large.** The engine is 36 files and about 11 MB before compression.

## The Same Cluster in Your Tests

`EmbeddedKahunaCluster` gives .NET tests the same in-memory cluster, in the normal build and in the thread-free build.

```csharp
await using EmbeddedKahunaCluster cluster = await EmbeddedKahunaCluster.CreateInMemoryAsync(
    3,
    new EmbeddedKahunaOptions { NodeName = "demo", Storage = "memory", WalStorage = "memory", InitialPartitions = 2 },
    loggerFactory,
    cancellationToken);

int leader = await cluster.GetLeaderIndexAsync(0, cancellationToken);
await cluster.StopNodeAsync(leader);                       // another node takes over
await cluster.RestartNodeAsync(leader, cancellationToken); // restarts empty and catches up
```

The class also has `IsolateNode` and `BlockLink`, which cut the traffic between members to test a network partition. For more information, see [Embedded Kahuna Node](/docs/embedded-kahuna-node/).
