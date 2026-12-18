import Kahuna3 from './assets/kahuna3.png';

# Getting Started

Services that run on many machines keep hitting the same coordination problems: two workers run the same job, a retried request creates a second order number, or instances disagree about a configuration value. Kahuna is an open-source, self-hosted cluster that solves them with three building blocks: **distributed locks, a distributed key/value store, and a distributed sequencer**.

<div style={{textAlign: 'center'}}>
<img src={Kahuna3} height="250" />
</div>

> _Kahuna_ is a Hawaiian word that refers to an expert in any field. Historically, it has referred to doctors and priests, among other experts.

Follow these steps to get started.

1. **Run Kahuna.** Start a standalone server with Docker; see [Server Installation](/docs/server-installation/). For an easy way to run a local cluster, [add Kahuna to a .NET Aspire AppHost](/docs/server-installation/#start-a-three-node-cluster): one declaration creates the nodes and connects them, with storage and readiness checks.
2. **Do a tutorial.** Each tutorial uses the [Kahuna CLI](/docs/kahuna-cli/) against your local server: [Key/Value Store](/docs/intro/), [Distributed Locking](/docs/tutorials/distributed-locking/), [Distributed Sequencer](/docs/tutorials/distributed-sequencer/).
3. **Pick a building block** for your problem from the sections below. [Why Kahuna?](/docs/why-kahuna/) explains when Kahuna is a good fit and when it is not.

## Distributed Locking

Use a lock when only one process at a time may do something, such as run a scheduled job or apply a database migration. It works like a `lock` statement shared by all your servers. Each lock has a [lease](/docs/glossary/#lease). This means that a crashed holder can't block it forever. Each lock also has a [fencing token](/docs/glossary/#fencing-token) that lets a protected resource reject a holder whose lease already expired.

[See More](/docs/distributed-locks/)

## Distributed Key/Value Store

Store small shared state that all instances must read the same way, such as configuration and feature flags. Persistent writes are replicated before they are acknowledged. [Revisions](/docs/glossary/#revision) and compare-and-set let you update a key, and another client's change isn't overwritten.

[See More](/docs/distributed-keyvalue-store/)

## Distributed Sequencer

Allocate increasing values from named sequences, like a database identity column that several services can share. An [idempotency key](/docs/glossary/#idempotency-key) makes retries safe. A retried request gets the same value, and not a new one. Each sequence is ordered separately. Values from different sequences aren't ordered relative to each other. Typical uses are order IDs and invoice numbers, or ordered identifiers in event-driven systems.

[See More](/docs/distributed-sequencer/)

## Common Use Cases

The recipes show how to combine these building blocks into common application patterns.

- [Service discovery](/docs/recipes/service-discoverability/) for registering and reading live service instances
- [Leader election](/docs/recipes/leader-election/) for selecting one active worker from many contenders
- [Feature flags and configuration](/docs/recipes/feature-flags/) for consistent dynamic rollout state
- [Rate limiting](/docs/recipes/rate-limiting/) for fixed-window and sliding-expiration counters
- [Idempotent jobs](/docs/recipes/idempotent-jobs/) for keeping retried jobs from repeating completed work
- [Ordered IDs](/docs/recipes/ordered-ids/) for application-level identifiers backed by the sequencer
- [Inventory reservation](/docs/recipes/inventory-reservation/) for atomic stock checks and decrements
- [Distributed circuit breakers](/docs/recipes/distributed-circuit-breaker/) for sharing failure state across nodes
- [Watch key changes](/docs/recipes/watch-key-changes/) for refreshing a local copy when a persistent key changes

---

## License

Kahuna is licensed under the MIT License. See the [LICENSE](https://github.com/kahunakv/kahuna/blob/main/LICENSE) file for details.

---

