---
name: typescript-javascript
purpose: Null and undefined handling and async errors in TypeScript and JavaScript.
paths: **/*.ts, **/*.tsx, **/*.mts, **/*.cts, **/*.js, **/*.jsx, **/*.mjs, **/*.cjs
---
TypeScript and JavaScript:
- Null and undefined: a value that can be missing (an optional field, a Map or array lookup, find(), a parsed JSON field, a DOM query, an environment variable) used without a check. A non-null assertion (!) or a type cast that hides a real gap rather than one the code rules out. || where ?? is meant, so 0, an empty string or false falls back by mistake.
- Async errors: a promise that is neither awaited nor returned, so its rejection is lost or the caller moves on before the work is done. An async callback passed to forEach, or to map without Promise.all. A try/catch that does not cover the awaited call it is meant to guard. Promise.all where one failure should not abort the others.
- An empty catch, or a catch that rethrows a new error without the original as its cause, so the real failure disappears.
