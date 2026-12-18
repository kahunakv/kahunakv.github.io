# Single-Key Script Fast Path

Many counters and rate limiters use the same short script. The script reads one [ephemeral](/docs/glossary/#durability) key, makes a decision, and writes the key back, like a typical Redis Lua script. Kahuna detects this shape and executes it with fewer internal steps than a general transaction. You write the script as usual, without enabling anything.

The optimization changes only the cost. The script result and the final key state are the same, and locks and rollbacks behave the same way.

## When It Applies

In a node, an [actor](/docs/glossary/#actor) owns each key. An actor is a worker that processes one message at a time. A *turn* is one uninterrupted step of that actor. A script can execute in one actor turn if it meets all the conditions in the fast path column. Otherwise, Kahuna uses the general transaction path.

| Condition | Fast path | General path |
|-----------|-----------|--------------|
| Commands | Ephemeral key/value commands: `eget`, `eset`, `eexists`, `edelete`, `eextend` | Persistent key commands |
| Keys, after parameter resolution | Exactly one key | More than one key |
| Transaction form | Auto-commit script | `begin ... commit`, or any `begin` option |
| Statements | Simple statements such as `let`, `if`, `switch`, `return`, `throw` | `sleep`, `for`, bucket reads, prefix scans, batched writes |
| Key space | Default key space | Range-routed [key space](/docs/glossary/#key-space-and-key-range-routing) |
| Node | The node that currently leads the key's [partition](/docs/glossary/#partition) | Another node |

This rate-limit script meets all the conditions.

```kahuna
let current = eget @counter_key

if not found then
  eset @counter_key 1 ex to_int(@expires_ms)
  return 1
end

let count = to_int(current)

if count >= @limit then
  return 0
end

eset @counter_key count + 1 ex to_int(@expires_ms)
return 1
```

On the general path, this kind of script needs a separate actor message for each step.

1. Acquire the key lock.
2. Read the key.
3. Write the key.
4. Prepare the transaction.
5. Check range locks. This step confirms that no transaction has a range lock that covers the key.
6. Commit the transaction.
7. Release the key lock.

On the fast path, the owning actor does the same steps directly in one turn.

If Kahuna first guesses that a script is eligible but then sees a different key or an unsupported statement, it discards the in-turn attempt. It then executes the script again on the general path. Changes from the abandoned attempt aren't visible.

## Configuration

Both optimizations are enabled by default.

| Surface | Default | Disable |
|---------|---------|---------|
| Server script actor turns | enabled | `--disable-script-actor-turns` |
| Server fused ephemeral finalize | enabled | `--disable-fused-ephemeral-finalize` |
| Embedded script actor turns | enabled | `ScriptActorTurns = false` |
| Embedded fused ephemeral finalize | enabled | `FusedEphemeralFinalize = false` |

`ScriptActorTurns` controls the full one-key script turn. `FusedEphemeralFinalize` is a smaller optimization for a transaction that writes one ephemeral key. It does the prepare, range-lock check, and commit steps in one actor turn. It can also help interactive transactions.

## Metrics

The `Kahuna` meter publishes these metrics.

| Metric | Meaning |
|--------|---------|
| `kahuna.transactions.script_actor_turns` | Scripts that executed from start to finish in one actor turn. |
| `kahuna.transactions.script_actor_turn_escapes` | Scripts that left the fast path and executed again on the general path. |
| `kahuna.transactions.fused_ephemeral_finalizes` | Single-ephemeral-key transactions finalized in one actor turn. |

A sustained `script_actor_turn_escapes` rate usually means that scripts look eligible at parse time but resolve to a different key shape at runtime.

## Measured Example

In one local test, the fixed-window rate-limit script reached 194k-203k requests per second. The p50 latency was about 284-289 us, and the p99 latency was about 0.6-0.8 ms.

| Setting | Value |
|---------|-------|
| Machine | One 8-core Apple Silicon machine |
| Processes | Kahuna server and `kahuna-bench` on the same host |
| Storage and WAL | Memory |
| Transport | Cleartext gRPC, with request frames enabled |
| Concurrency | 64 |

On the same machine, a Valkey Lua `EVAL` counter reached 169k requests per second. This is a local comparison. You should benchmark your own deployment.
