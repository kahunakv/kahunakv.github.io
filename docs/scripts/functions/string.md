
# Functions: String

Use these functions to build keys and parse values in Kahuna Script.

| Function | Description | Example |
|----------|-------------|---------|
| `len(str)` | Returns the length of `str`. | `len("hello")` returns `5` |
| `length(str)` | Alias for `len(str)`. | `length("hello")` returns `5` |
| `lower(str)` | Converts `str` to lowercase. | `lower("HELLO")` returns `"hello"` |
| `upper(str)` | Converts `str` to uppercase. | `upper("hello")` returns `"HELLO"` |
| `concat(left, right)` | Concatenates two strings. | `concat("hello ", "world")` returns `"hello world"` |
| `substring(str, start)` | Returns the rest of `str` from `start`. | `substring("hello", 1)` returns `"ello"` |
| `substring(str, start, length)` | Returns `length` characters from `start`. | `substring("hello", 1, 3)` returns `"ell"` |
| `starts_with(str, prefix)` | Returns `true` when `str` starts with `prefix`. | `starts_with("orders/42", "orders/")` |
| `ends_with(str, suffix)` | Returns `true` when `str` ends with `suffix`. | `ends_with("file.json", ".json")` |
| `index_of(str, needle)` | Returns the first zero-based index of `needle`, or `-1`. | `index_of("a:b", ":")` returns `1` |
| `split(str, separator)` | Returns an array of the parts between separators. | `split("a:b:", ":")` returns `["a", "b", ""]` |
| `trim(str)` | Removes leading and trailing whitespace. | `trim(" hello ")` returns `"hello"` |
| `to_json(value)` | Serializes a value to JSON. | `to_json([1, 2])` returns `"[1,2]"` |

The result of `to_json` depends on the type of the value, and on whether the value is in an array.

| Value | Passed directly | In an array |
|-------|-----------------|-------------|
| Integer or float | JSON number | JSON number |
| String | JSON string | JSON string |
| Array | JSON array | Nested JSON array |
| Boolean or `null` | Script error | `true`, `false`, or `null` |
| Byte value | Script error | JSON string, decoded as UTF-8 |

For example, `to_json(["a", true, null, [1]])` returns `"[\"a\",true,null,[1]]"`. However, `to_json(true)` and `to_json(null)` are script errors.

`len` and `length` work on strings only. For an array, use [`count`](/docs/scripts/functions/values-and-collections/). `concat` takes exactly two strings. To join more parts, nest the calls, as in `concat(concat(a, ":"), b)`. Convert numbers first with [`to_str`](/docs/scripts/functions/type/). The `+` operator doesn't join strings.

String comparisons are ordinal and culture-invariant. The arguments to the string-specific functions must be strings.

Positions are zero-based. A `substring` start can be equal to the string length, and the result is an empty string. A position before the start or after the end of the string is a script error. Positions must also be whole numbers.

`split` returns empty parts too. This means that the position of a field doesn't change when an earlier field is empty. In this example, `parts` is `["tenant", "", "orders", ""]`.

```kahuna
let parts = split("tenant::orders:", ":")
return count(parts)
```

The script returns `4`.

An empty separator is a script error.
