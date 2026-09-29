# Testing

quellbot's tests use `node:test` and need no external services, so the whole suite runs in seconds on a laptop. This page covers how the tests are organized, the in-memory fakes for GitHub and the database, how to write a test that asserts behaviour rather than internals, and the optional Postgres integration test.
