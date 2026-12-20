---
name: concurrency
purpose: Races, deadlocks and leaked workers in Go, Java and Rust.
paths: **/*.go, **/*.java, **/*.rs
---
Concurrency (Go, Java and Rust):
- Shared state: a map, slice, collection or field written from more than one goroutine or thread without a lock, an atomic or a channel. A check-then-act sequence (look up, then insert) that another thread can interleave with.
- Locks: a lock that is not released on every path (an early return, an error, a panic); locks taken in different orders on different paths; a lock held across I/O, a network call or a channel send. In Rust, a lock guard held across an .await, and .lock().unwrap() where a poisoned lock should be handled.
- Workers: a goroutine, thread or task that never ends because nothing closes its channel, cancels its context or joins it. A send on an unbuffered channel nobody reads. A loop variable captured by a goroutine or closure that runs later.
- Java: a non-thread-safe class (HashMap, ArrayList, SimpleDateFormat) shared between threads; a collection changed while it is iterated; double-checked locking without volatile.
