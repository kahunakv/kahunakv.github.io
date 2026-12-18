# User-Defined Functions

Kahuna Script can call deployment-specific functions written in C#, much like a user-defined function in a SQL database. Use them when small domain logic, such as a checksum or a tax rule, should execute in the transaction, next to the data.

```kahuna
let total = acme_price_with_tax(@amount, "ES")
set @checksum_key acme_crc32(@payload)
```

Good candidates are pure computations, such as hashing or validation. A function shouldn't do I/O or call back into Kahuna.

## Write a Function

User functions use the `Kahuna.Extensibility` API.

```csharp
using Kahuna.Extensibility;

static KahunaValue Double(in KahunaFunctionContext context, ReadOnlySpan<KahunaValue> args)
{
    return KahunaValue.From(args[0].AsLong() * 2);
}
```

`KahunaValue` supports the same value kinds as the script language.

| Kind | Build | Read |
|------|-------|------|
| `Null` | `KahunaValue.Null` | `IsNull` |
| `Bool` | `KahunaValue.From(bool)` | `AsBool()` |
| `Long` | `KahunaValue.From(long)` | `AsLong()` |
| `Double` | `KahunaValue.From(double)` | `AsDouble()` |
| `String` | `KahunaValue.From(string)` | `AsString()` |
| `Bytes` | `KahunaValue.From(byte[])` | `AsBytes()` |
| `Array` | `KahunaValue.FromArray(values)` | `AsArray()` |

The `As*` methods throw `KahunaFunctionException` when the kind does not match. Use `TryGet*` methods when a script can pass more than one kind.

`KahunaFunctionContext` exposes the call context. It doesn't expose key/value APIs.

- The function name and script line
- The transaction id and read timestamp
- The node name and a logger
- `Fail(message)`, which fails the call

## Register Functions

For an embedded node, register the functions before you construct the node.

```csharp
EmbeddedKahunaOptions options = new();

options.Functions
    .Register("acme_double", Double, minArgs: 1, maxArgs: 1);

await using EmbeddedKahunaNode node = new(options, loggerFactory);
await node.StartAsync(cancellationToken);
```

For `kahuna-server`, publish a provider in an extension assembly.

```csharp
using Kahuna.Extensibility;

public sealed class AcmeFunctions : IKahunaFunctionProvider
{
    public void Register(KahunaFunctionRegistry registry)
    {
        registry.Register("acme_double", Double, 1, 1);
    }
}
```

Then load the assembly at startup.

```bash
kahuna-server \
  --extension-assembly /opt/acme/Acme.KahunaFunctions.dll
```

`--extension-assembly` is repeatable. If you don't pass it, the server doesn't load extension functions.

## Registration Rules

- Names must match `[a-zA-Z_][a-zA-Z0-9_]*`.
- Names are case-sensitive.
- Built-in function names and aliases are reserved.
- Duplicate names are rejected.
- `maxArgs` must be `-1` for variadic functions or greater than or equal to `minArgs`.
- Registration must finish before the node is built.

Starting in Kahuna 1.15.0, the numeric limit functions are reserved built-in names: `max_int`, `min_int`, `max_double`, `min_double`. If an extension uses one of these names, rename it before you upgrade.

Prefix names with an application tag, such as `acme_crc32`. A future built-in function then can't collide with your scripts.

## Cluster Rules

Function registrations aren't replicated. All nodes that can coordinate scripts must load the same function set.

A node that doesn't have a function works normally as a replica. It replicates and recovers data and receives backups. It also serves values that another node computed with the function. The node fails only if it coordinates a script that calls the missing function.

Each node computes a fingerprint of its registered function names and argument counts. The fingerprint is in startup logs and metrics, and in undefined-function errors.

```text
Undefined function 'acme_crc32' on node kahuna-2 (functions 3f2a91c0d4e17b55)
```

Different fingerprints mean the nodes loaded different extension builds.

## Runtime Rules

- Keep functions synchronous and fast.
- Do not perform network or disk I/O.
- Don't call Kahuna APIs, such as `IKahuna` or `KahunaClient`, from a function.
- Keep captured state immutable and thread-safe.
- Make functions idempotent because transactions can be retried.
- Prefer deterministic results. When ordering matters, use `context.ReadTimestamp` or `hlc()`. Don't read the wall clock.
- Return only finite doubles, also in arrays. NaN or infinity fails the call with `Errored`.
- Bound returned strings and byte arrays because returned values can be replicated through [Raft](/docs/glossary/#raft).

Functions cannot appear in key position. Build or choose key names in the client and pass them as placeholders.

## Failures

Function failures roll back the transaction and return `Errored`.

| Cause | Result |
|-------|--------|
| Wrong argument count | `Invalid number of arguments for 'name' function` |
| `context.Fail(...)` or `KahunaFunctionException` | `Function 'name' failed: reason` |
| NaN or infinity returned, including in an array | `Function 'name' returned a value that is not a finite number` |
| Other exception | The exception type is included and logged. |
| Function missing on this node | The error names the node and function fingerprint. |

Slow functions are not aborted by the function dispatcher. The transaction timeout is the backstop.

## Observability

| Instrument | Meaning |
|------------|---------|
| `kahuna.script_functions.registered` | Registered function count, tagged with node and fingerprint. |
| `kahuna.script_functions.calls` | Calls per function since process start. |
| `kahuna.script_functions.elapsed_ms` | Total time spent in each function. |

`--function-slow-warn-ms` logs a warning when a user-defined function takes longer than the threshold. The default is `50` ms. Set it to `0` to disable the slow-call warning.

## Security

Extension assemblies execute in the server process with the privileges of the server. They aren't sandboxed. Treat them like server binaries in your production build and rollout process, and sign them.

Startup fails if an extension assembly is missing or doesn't publish a provider. It also fails if registration throws or registers an invalid name.
