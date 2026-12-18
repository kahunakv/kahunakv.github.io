
# Basic Syntax

Kahuna Script borrows its syntax from languages such as **Lua** and **PL/pgSQL**. If you have written a Redis Lua script or a database stored procedure, most of it will look familiar.

The smallest script returns a value.

```kahuna
return 'Hello World'
```

This script reads a key in a transaction. If the key doesn't exist, the script sets it. Otherwise, it throws an error.

```kahuna
begin
 let current_leader = get `election/leader`
 if not found then
   set `election/leader` "node-A"
 else
   throw "election failed"
 end
 commit
end
```

## Variables

Variables are local to the script and exist until the script ends. Use them to hold the values that you read from the key/value store and the new values that you write back. This script decrements a counter.

```kahuna
let current_limits = get "user:123:limits"
let current_limits = current_limits - 1
set "user:123:limits" current_limits
```

This read-modify-write pattern is common in Kahuna Script. The client sends the pattern as one request, and each step doesn't need a separate round trip.

## Reserved Words and Escaping Identifiers

You can't use these reserved words as bare variable or key names.

```text
as       at       begin    bucket   by       case     cmp      cmprev
commit   del      delete   do       edel     edelete  eexists  eextend
eget     else     end      escan    eset     ex       exists   extend
false    for      found    get      if       in       let      norev
not      null     nx       of       prefix   return   rollback scan
set      sleep    switch   then     throw    true     xx
```

Keywords are case-insensitive. For example, `LET` and `let` are the same keyword, and `Prefix` is reserved too. The two-word guards `not deleted` and `not extended` are keywords. However, `deleted` and `extended` alone aren't reserved, and `let deleted = 1` is valid. Built-in function names such as `count` or `len` aren't reserved either.

To avoid a conflict, escape a key name with backticks (`` ` ``) or quotes. These three lines write the same key.

```kahuna
set election_leader "node-A"
set `election_leader` "node-A"
set "election_leader" "node-A"
```

Escaped keys can contain characters that aren't allowed in bare names, such as symbols and emojis. They can also be reserved words such as `end`. This helps when key names come from external systems or user-generated IDs.

```kahuna
set `end` "some value"
set `user@domain.com` "active"
set "config:env/prod#1" true
set "🔥special-key$" 123
```

Backtick identifiers must be on one line. Quoted strings can span lines. For more information, see [Strings and Escapes](/docs/scripts/semantics/#strings-and-escapes).

Put at most one backtick identifier on each line. A backtick identifier currently ends at the **last** backtick on its line. For example, ``set `a` 1 set `b` 2`` on one line writes a single key named ``a` 1 set `b``. Double-quoted and single-quoted strings don't have this problem.

## Parameters

A placeholder such as `@user_key` is a parameter. Your client sends its value with the script, as the [.NET client](/docs/dotnet-client/) and [TypeScript client](/docs/typescript-client/) pages show. You should pass each value that comes from outside the script as a parameter. Don't build it into the script text. A parameter value isn't parsed as script code. This means that input can't change what the script does.

```kahuna
let stock_value = get @inventory_key
let requested = to_int(@requested_amount)
```

- A placeholder name is `@` followed by ASCII letters, digits, and underscores. Names are case-sensitive.
- Parameter values arrive as **strings**. Arithmetic and comparisons convert numeric strings, and `@amount + 1` works. However, functions such as `min` don't convert them. Cast the value with [`to_int` or `to_double`](/docs/scripts/functions/type/) first.
- A placeholder that the client didn't send is a script error (`Undefined parameter`).

Some operands take only an integer literal. A placeholder in one of these operands is a syntax error.

| Statement | Literal-only operand |
|-----------|---------------------|
| `extend <key> <ms>`, `eextend <key> <ms>` | `<ms>` |
| `get`, `eget`, `exists`, `eexists` with `at <revision>` | `<revision>` |
| `sleep <ms>` | `<ms>` |

`ex` on `set` and `eset` takes an expression, but the value must be an integer. Convert the parameter, as in `ex to_int(@ttl_ms)`. `ex @ttl_ms` causes the error `Invalid SET EX expression`.

A placeholder in the `begin (...)` options is parsed, but it is read as literal text. For example, `begin (timeout=@timeout)` causes the error `Invalid timeout option`. Write option values as literals.

## Comments

Kahuna Script doesn't support comments. A `#` outside a string or an escaped identifier is a syntax error. Put explanations in the code that sends the script, or in its documentation.

## Whitespace and Line Endings

Outside strings, whitespace and line breaks generally don't matter. This one-line script is the same as the formatted script after it.

```kahuna
let my_range = 1..10 for i in my_range do if i == 5 then return i end end throw "needle wasn't found"
```

```kahuna
let my_range = 1..10
for i in my_range do
    if i == 5 then
        return i
    end
end

throw "needle wasn't found"
```
