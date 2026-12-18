
# Functions: Values and Collections

A value that a script reads from a key carries more than its data: it also carries the key's [revision](/docs/glossary/#revision) and expiration. Use these functions to read that metadata, for example to build a compare-and-set update with `cmprev rev(x)` or to check how long a lease has left, and to count the elements of an array, such as the keys a bucket read returned.

| **Function** | **Description** | **Example** |
|--------------|-----------------|-------------|
| `count(array)` | Returns the number of elements in an array. | `count([1, 2, 3])` → `3` |
| `rev(x)` / `revision(x)` | Returns the revision of the key that `x` was read from, or `-1`. | `rev(config)` → `4` |
| `expires(x)` | Returns the expiration of the key that `x` was read from, in [HLC](/docs/glossary/#hybrid-logical-clock-hlc) milliseconds. Returns `0` if the key doesn't expire. | `expires(lease) - hlc()` → `29951` |

To check whether a value is an array, use [`is_array`](/docs/scripts/functions/type/). To serialize an array to JSON, use [`to_json`](/docs/scripts/functions/string/).

## Compare and Set With `rev`

This script reads the key and computes the new value. It writes the value only if nobody changed the key in between.

```kahuna
let config = get @config_key
set @config_key @new_value cmprev rev(config)
if not set then
  throw "config changed concurrently, retry"
end
return rev(config)
```

## Time Left on a Lease

`expires` uses the same clock as [`hlc()`](/docs/scripts/functions/time/). This means that the difference is the time left in milliseconds.

```kahuna
let lease = eget `leases/report-job`
if is_null(lease) then
  return 0
end
return expires(lease) - hlc()
```

## Behavior

- `count` works on arrays only. Any other value is a script error, for example a string or `null`. To get the length of a string, use [`len`](/docs/scripts/functions/string/).
- `rev` and `expires` return `-1` and `0` when the key does not exist. A missing key reads as `null`, and `null` carries no revision.
- On a key that didn't exist before, `cmprev -1` matches. This means that the compare-and-set example above also creates the key. On a key that was deleted or expired, `rev` also returns `-1`. However, the key has its last revision, and `cmprev -1` is refused. Use `nx` to create such a key again.
- When you copy a value (`let copy = config`), its metadata is copied with it. Each element of a [`get by bucket`](/docs/scripts/commands/get-by-bucket/) result also has its metadata. A literal has revision `-1` and expiration `0`. A value computed from another value, such as `concat(config, "x")`, also has revision `-1` and expiration `0`.
- `expires` returns `0` if the key doesn't expire.
- Each function takes exactly one argument.
