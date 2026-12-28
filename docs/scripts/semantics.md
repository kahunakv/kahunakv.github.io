# Script Semantics

Kahuna Script is intentionally small. However, some of its rules differ from Lua or JavaScript. For example, conditions need real booleans, and numbers compare exactly. Literals also have size limits. Use this page when a script fails or returns an unexpected result. It is the exact reference that the other script pages summarize.

## Conditions

Conditions in `if` and the logical operators require boolean values. Other values, such as numbers or `null`, aren't truthy or falsy.

```kahuna
if count(items) > 0 then
  return true
end
```

Use a comparison or an explicit conversion when a value should become a condition.

`&&` and `||` short-circuit. If the left side decides the result, the right side isn't evaluated.

```kahuna
if divisor != 0 && total / divisor > 10 then
  return "above threshold"
end
```

## Numbers

These numeric rules describe Kahuna 1.15.0. Earlier versions can wrap integer results or accept non-finite floats.

Division by zero is a script error, for numbers and for numeric strings.

### Overflow and Finite Values

Integer arithmetic must stay within the signed 64-bit range. This includes unary minus and `abs`. Overflow returns a script error with the line of the expression. The result doesn't wrap, and it isn't promoted to a float. For example, `max_int() + 1` and `abs(min_int())` fail.

Floats must be finite. Arithmetic and `pow` can't introduce NaN or infinity. This also applies to literals and casts, and to user-defined function results. Values in arrays follow the same rule. For example, `pow(10, 400)` and `pow(-1, 0.5)` are errors. Floating-point arithmetic can round or underflow to zero. However, a nonzero float **literal** that parses as zero is refused. An integer or float literal outside the range of its type is also refused.

Use the [numeric limit functions](/docs/scripts/functions/math/#numeric-limits), such as `max_int()` and `max_double()`, to check headroom before you calculate. You can't write the smallest integer as a literal. The minus sign is an operator, and the magnitude of the smallest integer is larger than the largest positive integer. Write `min_int()`.

Stored text such as `"NaN"` is readable and comparable as text. It can't be converted to a script number. Numeric parsing and formatting use invariant culture. `.` is the decimal separator, and thousands separators aren't accepted in numeric strings.

### Exact Comparisons

Numeric equality is exact. `1 == 1.0` is `true`, and `1 == 1.0009` is `false`.

```kahuna
return 1 == 1.0
```

```kahuna
return 1 == 1.0009
```

Mixed integer and float comparisons also use exact values. The integer isn't rounded to a float first. For example, `9007199254740993 > 9007199254740992.0` is `true`, and equality is `false`. This rule applies to all numeric comparisons, including `switch` statements and the `min` and `max` functions.

Use `nearly_equals(a, b, tolerance)` when a calculation needs a tolerance.

```kahuna
return nearly_equals(1, 1.0009, 0.001)
```

### Literals

Integer literals can be decimal or hexadecimal.

```kahuna
let decimal = 42
let hex = 0x2A
```

The `0x` prefix must be lowercase, but the digits can be either case. `0X2A` is a syntax error. Exponent notation isn't supported. For example, write `1000` or `1500.0`, and don't write `1e3` or `1.5e3`. A float literal needs digits on both sides of the point. For example, `0.5` is valid, and `.5` isn't.

A minus sign is an operator. It isn't part of the literal.

```kahuna
let delta = -amount
let result = 5-3
```

### Numeric Statement Options

Statement options reject fractions and out-of-range values, and some options reject negative values. They don't narrow a value silently.

| Option | Accepted value |
|--------|----------------|
| `set … ex ms` / `eset … ex ms` | Integer milliseconds from `0` to `2147483647`; `0` means no expiry |
| `extend key ms` / `eextend key ms` | Integer literal from `0` to `2147483647` |
| `get key at revision` / `exists key at revision` (and ephemeral forms) | Non-negative integer literal |
| `get … as of ms` | Whole-number Unix epoch milliseconds greater than zero, within int64 range |
| `set … cmprev revision` / `eset … cmprev revision` | Whole number within int64 range |

`as of` and `cmprev` also take a whole-number float, or a string that contains an integer. `extend` and `at` also accept hexadecimal integer literals, such as `extend key 0xEA60` for 60,000 ms.

## Ranges

`a..b` includes both bounds.

```kahuna
let ids = 1..10
```

That range contains `1` through `10`. If the start is greater than the end, the result is an empty array. Ranges are materialized when evaluated and are capped at 100000 elements.

## Array Literals

Square brackets around a comma-separated list of expressions make a new array. The elements are evaluated in source order, and each evaluation makes a new array.

```kahuna
let empty = []
let mixed = ["hello", false, 100.2, null]
let computed = [a, a * 2, upper(name)]
let nested = [[1], [2, 3]]
```

A bracket at the start of an expression is a literal. A bracket after a complete expression is an index. For example, `[10, 20, 30][2]` returns `30`.

A trailing comma or an empty element is a syntax error, for example `[1,]` or `[1, , 2]`. An unclosed bracket such as `[1, 2` is also a syntax error.

Kahuna limits how deeply a parsed script can nest (`MaxScriptDepth`, 256 by default), and each element of an array literal counts as one level. A literal can therefore contain at most about 250 elements. A longer literal is refused with a "nested too deeply" error. Use a range or `split` to make a long array.

A literal is capped at 100000 values in total. The count includes all values of the arrays nested in it. This means that `[1..100000]` is refused. The cap also stops a loop that puts the same array into a literal two times on each iteration. Each iteration doubles the total.

## Strings and Escapes

Double-quoted and single-quoted strings decode escapes, and backtick identifier literals also decode them.

| Escapes | Meaning |
|---------|---------|
| `\n`, `\t`, `\r` | Line feed, tab, carriage return |
| `\\`, `\"`, `\'` | Backslash, double quote, single quote |
| Octal escapes, `\xHH` | A character by its octal or hexadecimal code |
| `\uHHHH`, `\UHHHHHHHH` | A Unicode code point |

Single-quoted and double-quoted strings can also contain raw line breaks. The value preserves LF or CRLF exactly as supplied.

```kahuna
set `messages/welcome` "first line
second line"
```

Backtick identifiers must be on one line. Other raw control characters are invalid, such as a tab in a literal. Use `\t`. An unclosed literal is a script error. Diagnostics after multiline literals have the correct source line numbers.

Unknown escapes are script errors. They aren't preserved or dropped silently.

String helper functions compare characters ordinally. They don't use locale-aware rules. This means that script results are the same on nodes with different operating-system locale settings. For more information, see [String Functions](/docs/scripts/functions/string/).

## Clocks

Use `hlc()`, which reads the [hybrid logical clock](/docs/glossary/#hybrid-logical-clock-hlc), for distributed deadlines and ordering values that another node may compare later. Use `current_time()` for human-readable timestamps.

```kahuna
set @lease_deadline hlc() + 30000
set @audit_timestamp current_time()
```

`hlc_counter()` returns the logical counter for the same HLC reading. See [Time Functions](/docs/scripts/functions/time/).

## BEGIN Options

`begin (...)` takes a comma-separated list of options, and all of them apply.

```kahuna
begin (locking="optimistic", priority="high", admissionWait=2000, timeout=10000)
  let row = get `orders/42`
  set `orders/42` row
  commit
end
```

This is the full list of script transaction options. Values can be quoted or bare (`locking="optimistic"` or `locking=optimistic`). The last column names the matching option for [interactive sessions](/docs/distributed-keyvalue-store/transactions/#transaction-options) in the .NET client (`KahunaTransactionOptions`) and the TypeScript client (`TransactionOptions`).

| Option | Values | Default | What it does | .NET / TypeScript option |
|---|---|---|---|---|
| `locking` | `pessimistic`, `optimistic` | `pessimistic` | `pessimistic` locks keys up front and can also acquire prefix or range locks during transactional reads. `optimistic` locks only on write, revalidates read dependencies during commit, and aborts on concurrent write intents over the read set. See [Locking Modes](/docs/distributed-keyvalue-store/transactions/#locking-modes). | `Locking` / `locking` |
| `timeout` | Milliseconds, greater than zero (`timeout=3000`) | Server `DefaultTransactionTimeout` (`5000` ms) | Maximum time the transaction may run. A transaction that does not complete in time is rolled back automatically. The server clamps the value to its maximum transaction timeout. Scripts are designed for short executions. For this reason, a large increase of this value isn't recommended. | `Timeout` / `timeout` |
| `admissionWait` | Milliseconds, `0` or more (`admissionWait=2000`) | Server `DefaultAdmissionWaitMs` | How long the script waits for a transaction admission slot before it starts. Separate from `timeout`, which bounds the run after admission. The server clamps the value to `MaxAdmissionWaitMs`. `admissionWait=0` means "start only if a slot is free right now". If the wait expires, Kahuna returns `AdmissionRefused` and no transaction was started. | `AdmissionWaitMs` / `admissionWaitMs` |
| `priority` | `background`, `low`, `normal`, `high`, `critical` | `normal` | Admission priority when the node is at its transaction concurrency ceiling. Overrides the priority carried by the transport. It affects only the start of the transaction. The transaction protocol doesn't change, for example locking and MVCC. See [Transaction Priority Admission](/docs/distributed-keyvalue-store/transaction-priority-admission/). | `Priority` / `priority` |
| `snapshot` | Non-zero Unix epoch milliseconds (`snapshot=1718392012345`) | None (latest reads) | Serves all reads as of one fixed past timestamp and makes the transaction read-only. See [Snapshot Transactions](#snapshot-transactions). | `ReadTimestamp` / `readTimestamp` |
| `readValidation` | `none`, `trackAndValidate` | `none` | `trackAndValidate` records latest reads and validates them at commit. If another transaction changed a key that was read, the transaction aborts. It doesn't commit against a stale read set. Optimistic locking validates reads automatically; this option adds the same validation to pessimistic transactions. | `ReadValidation` / `readValidation` |
| `decisionDurability` | `bestEffort`, `durable` | `bestEffort` | Persistent modifications use durable-intent finalization under either value. With `durable`, ephemeral modifications aren't allowed. An ephemeral write command, such as `eset`, in a durable transaction aborts it. See [Durable Commit Decisions](/docs/architecture/distributed-transactions/#durable-commit-decisions). | `DecisionDurability` / `decisionDurability` |
| `asyncRelease` | `true`, `false` (also `yes`, `no`) | `false` | `true` releases acquired locks in the background for a faster response. `false` releases them before returning to the client. | `AsyncRelease` / `asyncRelease` |
| `autoCommit` | `true`, `false` (also `yes`, `no`) | `false` in a `begin` block. `true` for a script that doesn't have one. | `true` commits automatically if all operations succeed. `false` requires an explicit `commit`. | `AutoCommit` / `autoCommit` |

Unknown option names or values are script errors, and repeated options are also script errors. `snapshot` can't be combined with `readValidation="trackAndValidate"`. A historical view can't validate against later writes.

These two examples use options that change how the transaction behaves.

```kahuna
begin (locking="pessimistic", readValidation="trackAndValidate")
  let current = get `inventory/item-42`
  set `inventory/item-42` current - 1
  commit
end
```

```kahuna
begin (decisionDurability="durable")
  set `accounts/alice` "90"
  set `accounts/bob` "110"
  commit
end
```

### Snapshot Transactions

`snapshot=<timestamp>` serves all reads in the transaction as of one fixed timestamp. Use it for audits and historical queries where several reads must line up at the same past instant.

```kahuna
begin (snapshot=1718392012345)
  let old_config = get `config/feature-x`
  let old_services = get by bucket `services`
  commit
end
```

- The transaction is **read-only**. Writes aren't allowed.
- Reads use the snapshot automatically. A per-statement `as of <other timestamp>` overrides it for that statement.
- Snapshot reads are **historical views**. They aren't read-your-own-writes views.
- A key that existed at the snapshot time and was updated later returns the older visible value.
- Keys created after the snapshot time stay hidden.
- The `begin ... end` block requires an explicit `commit`, as usual.

For historical reads and their retention limits, see [Revisions](/docs/distributed-keyvalue-store/revisions/).

## Array Indexing

An array index must have an integer value. You can use integers and whole-number floats, or numeric strings. Fractional values and empty strings are script errors.

```kahuna
let items = ["a", "b", "c"]
return items["1"]
```

The script returns `b`.

## Prefix Scans

`scan by prefix` and `escan by prefix` execute only outside transaction blocks. In `begin ... end`, use `get by bucket` or `eget by bucket` for transactional prefix reads within one [partition](/docs/glossary/#partition).

```kahuna
begin
  let members = get by bucket `team/blue`
  commit
end
```

## User-Defined Functions

Deployments can add C# functions and call them like built-ins.

```kahuna
let checksum = acme_crc32(@payload)
set @checksum_key checksum
```

Built-in names are reserved. Unknown functions return `Errored`. User-defined functions can't appear in key position. For more information, see [User-Defined Functions](/docs/scripts/user-defined-functions/).

## Statement-Result Guards

These boolean expressions check the last completed operation of a particular kind. This operation isn't always the most recent statement.

| Guard | Operation it remembers | When it is true |
|---|---|---|
| `not found` | Last read of these kinds: `get`, `exists`, `get by bucket`, `scan by prefix`. Ephemeral forms are included. | The read did not find its key or returned an empty collection. Successful `exists` counts as found. |
| `not set` | Last write of these kinds: `set`, `delete`, `extend`. Ephemeral forms are included. | The write did not take effect: a condition failed or a delete/extend found no key. Successful deletes and extends count as writes that took effect. |
| `not deleted` | Last `delete` or `edelete`. | No key was deleted. |
| `not extended` | Last `extend` or `eextend`. | No key's expiry was changed. |

A `let` statement or an expression doesn't overwrite the remembered result. An operation of another kind doesn't overwrite it either. For example, this guard checks the read, even though a write executed after it.

```kahuna
let profile = get `users/42`
set `audit/last-lookup` "42"
if not found then
  return "profile missing"
end
return profile
```

A guard can distinguish a missing key from an existing one after a successful read. If the store couldn't execute the statement, the script stops before the guard and the transaction doesn't commit. For example, a historical read below retained history returns `SnapshotTooOld`. The script won't enter an `if not found` branch that assumes the key is missing.

The error identifies the statement and key. The script maps `WaitingForReplication` and a batch item's `NotApplied` to `MustRetry`, preserving the original result in the reason. You can retry the script after a pre-commit refusal like this. A lost reply after submission leaves the outcome uncertain.

A newer write of any kind changes `not set`. Only a delete changes `not deleted`, and only an extend changes `not extended`. If no earlier operation of the required kind executed, the guard is a script error. The guards describe the result of an operation. They don't show **whether the enclosing transaction committed**. You must also handle transaction aborts and unknown commit outcomes.

When leading writes are optimized into set-many or delete-many, the remembered result is that of the **last statement in script order**, regardless of response arrival order. A conditional set that fails contributes no modified key; it does not by itself prevent other successful writes in that batch from committing.

`not deleted` and `not extended` are compound tokens; `deleted` and `extended` alone remain valid names.

## Switch Comparisons

`switch` evaluates its subject once and compares case values in source order, with the same implementation as `==`. The body of the first match executes. Later alternatives and cases aren't evaluated.

```kahuna
switch 1
  case 1, 1 / 0 then return "matched"
  case 1 / 0 then return "unreachable"
end
```

This script returns `"matched"`, and the division by zero isn't evaluated. Numeric strings can compare with numbers, bytes compare with strings through UTF-8 encoding, and `null` matches only `null`. Incompatible comparisons are script errors: `switch 1 case "abc" then return true end` cannot parse `"abc"` as a number. String comparisons remain ordinal and case-sensitive. See [Switch/Case](/docs/scripts/control-structures/#switchcase) for syntax and locking behavior.

## Array JSON Encoding

`to_json` serializes arrays, including nested arrays. Numeric values must be finite; a non-finite value returned by an extension is rejected before JSON conversion. Top-level returned arrays become a list of result values, with any nested array represented by its JSON text.

:::note
The encoder is iterative. This means that deeply nested arrays don't depend on recursive serialization. Unpaired UTF-16 surrogates become U+FFFD. The encoder does not make a scalar arithmetic error valid or remove the array and depth limits.
:::
