
# Expressions

An expression is anything that produces a value, such as a literal or a function call. You use expressions to compute the values that a script stores and returns.

```kahuna
let my_var = 100 + 20.5
let is_active = true || false
let text = concat("my text", some_other_text_var)
```

Expressions can combine variables and literal values with operators. Parentheses control the evaluation order. Placeholders are also expressions.

```kahuna
let total = (price * quantity) + tax
```

Commands such as `get` and `set` are statements. They aren't expressions. This means that you can't nest them in an expression, and `to_int(get k)` is a syntax error. Read the value into a variable first with `let v = get k`, then use `to_int(v)`.

## Operators

### Arithmetic Operators

Kahuna Script has four arithmetic operators.

- `+` Addition
- `-` Subtraction
- `*` Multiplication
- `/` Division

This expression adds two numbers and multiplies the sum.

```kahuna
let result = (10 + 5) * 2
```

The value of `result` is `30`.

Dividing two integers gives an integer, truncated toward zero: `7 / 2` is `3` and `-7 / 2` is `-3`. Make one operand a float to keep the fraction: `7 / 2.0` is `3.5`.

Division by zero is a script error. So are int64 overflow and a float result that would be NaN or infinity. See [Numbers](/docs/scripts/semantics/#numbers) for exact bounds and failure behavior. Numeric equality is exact; use [`nearly_equals`](/docs/scripts/functions/math/) when a floating-point calculation should compare with a tolerance.

### Logical Operators

Logical operators combine boolean conditions.

- `&&`: Returns `true` if **both** expressions are true
- `||`: Returns `true` if **at least one** expression is true
- `!` or `not`: Inverts the boolean value of an expression

These examples combine conditions.

```kahuna
let is_valid = (age > 18) && (has_id == true)
let should_retry = (error != null) || (timeout_occurred)
let is_guest = !is_registered
```

Logical operators require boolean operands and short-circuit when the left side determines the result. This makes guard expressions safe.

```kahuna
let safe = divisor != 0 && total / divisor > 10
```

### Comparison Operators

Comparison operators compare two values.

- `==` Equal to (`=` also works in an expression)
- `!=` Not equal to (`<>` also works)
- `<` Less than
- `<=` Less than or equal to
- `>` Greater than
- `>=` Greater than or equal to

These examples compare values.

```kahuna
let is_adult = age >= 18
let has_access = role == "admin"
let is_different = score1 != score2
```

Comparison operators return `true` or `false`.

### Operator Precedence

Operators higher in this table bind tighter. Operators on the same row are evaluated left to right; unary `-` and `not` apply to the operand on their right.

| Precedence | Operators |
|------------|-----------|
| 1 (highest) | `[ ]` array index |
| 2 | `!`, `not` |
| 3 | unary `-` |
| 4 | `*`, `/` |
| 5 | `+`, `-` |
| 6 | `<`, `>`, `<=`, `>=` |
| 7 | `==`, `=`, `!=`, `<>` |
| 8 | `&&` |
| 9 | `\|\|` |
| 10 (lowest) | `..` range |

For example, `2 + 3 * 4` is `14`. `a || b && c` is `a || (b && c)`. A range has the lowest precedence, and `0..n + 1` is `0..(n + 1)`.

`not` binds tighter than a comparison, unlike in Python or SQL: `not x == 5` parses as `(not x) == 5`. When `x` is a number, that is a script error. `not` requires a boolean. Write `not (x == 5)` or `x != 5` instead.

### Range Operators

The range operator creates an array of integers from a minimum to a maximum.

```kahuna
let my_range = 1..10
```

This expression creates the array below.

```text
[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
```

Use ranges for iteration or indexing, or to generate value sets. Ranges include both bounds. A range with a start greater than its end is empty, and a single evaluated range is capped at `100000` elements.

For detailed edge-case behavior, see [Script Semantics](/docs/scripts/semantics/).

## Function Calls

Kahuna Script has built-in functions in five groups. Deployments can also add their own [user-defined functions](/docs/scripts/user-defined-functions/).

- [Strings](/docs/scripts/functions/string/), including `to_json`
- [Math](/docs/scripts/functions/math/)
- [Time](/docs/scripts/functions/time/)
- [Type checks and casts](/docs/scripts/functions/type/)
- [Values and collections](/docs/scripts/functions/values-and-collections/), such as `count` and `rev`

A function call has this syntax.

```kahuna
function_name(arg1, arg2, ...)
```

These calls use three built-in functions.

```kahuna
let name = upper("alice")
let a_number = round(10.55, 1)
let json_str = to_json([10, 42, 30])
```

`upper` returns `"ALICE"`. `round` returns `10.6`. `to_json` serializes the array to JSON.

## Statement-Result Guards

Each statement-result guard returns a boolean for the last completed operation of its kind. For example, `not found` checks the last read, and `not set` checks the last write. `not deleted` and `not extended` check the last delete and the last extend. The guards preserve that result across unrelated statements. They also require an earlier operation of the relevant kind. For the exact scope and batched statement order, see [Statement-Result Guards](/docs/scripts/semantics/#statement-result-guards).
