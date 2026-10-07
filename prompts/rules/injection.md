---
name: injection
purpose: SQL and command injection in code that builds queries or runs commands.
paths: **/*.ts, **/*.tsx, **/*.js, **/*.jsx, **/*.mjs, **/*.cjs, **/*.py, **/*.rb, **/*.php, **/*.go, **/*.java, **/*.kt, **/*.scala, **/*.cs, **/*.rs, **/*.c, **/*.cc, **/*.cpp, **/*.ex, **/*.exs
content: \b(select\s.+\sfrom|insert\s+into|delete\s+from|update\s+\S+\s+set)\b|\.(query|queryrow|raw|execute|executemany|executequery|executeupdate|preparestatement|createquery)\s*\(|\b(db|tx|conn)\.exec\s*\(|child_process|(?<![.\w])(exec|execsync|execfile|execfilesync|spawn|spawnsync|popen|system|shell_exec|passthru|proc_open)\s*\(|\bsubprocess\.|\bos\.system|\bexec\.command|runtime\.getruntime|\bprocessbuilder|\bcommand::new
---
Injection (this change builds a query or runs a command):
- SQL: a query assembled with string concatenation, interpolation or formatting from a value a caller, request or file can influence. Ask for bound parameters or the query builder's placeholders. A table name, a column name or a sort direction cannot be bound, so it must come from an allow-list, never straight from input.
- Commands: a shell command line built from a value that is not a constant, or a call that goes through a shell (shell: true, sh -c, system(), backticks) when it could pass an argument list. Each argument is its own list item, and a value that could start with "-" is put after "--" so it cannot become an option.
- Name the input that reaches the query or command, and the path it takes, so the finding shows how it would be exploited.
