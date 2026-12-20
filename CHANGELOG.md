# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.11.1] - 2026-12-20

### Fixed

- A read that fails with an `ExpectedVersionConflictError` is logged as a warning (`Version conflict during read`), as the append already was, and no longer as an error (`Failed to read stream`). The version a caller holds being stale is not a failure of the store, and an alert on the error severity fired for every 412 that a client provoked. A unit test checks the warning and that no error is logged.

## [0.11.0] - 2026-12-20

### Added

- `expectedStreamVersion` in the read options: `readStream` and `aggregateStream` fail with an `ExpectedVersionConflictError` when the stream is not at the expected version, as the in-memory, PostgreSQL and EventStoreDB event stores of Emmett do. Emmett's command handler passes the version to the read to stop early, so a caller that holds a stale version (an `If-Match` header, for example) no longer decides on the new state. The check uses the version of the stream, not of the range read, and `NO_CONCURRENCY_CHECK` or no option checks nothing.
- `FirestoreEventStoreDefaultStreamVersion` (-1), the version of a stream with no events.
- `InMemoryFirestore`: `get` of a document reference.
- Tests: the expected version of a read, in the integration tests, in the end to end tests on the emulator and in a conformance suite that runs the same scenarios against the Firestore event store and the in-memory event store of Emmett.

### Changed

- `aggregateStream` and the `readStream` of `asEventStore` return the version -1, and no longer 0, for a stream with no events. The first event of a stream is version 0, so before this a stream with no events and a stream with one event had the same version.

## [0.10.0] - 2026-12-05

### Removed

- The global position and the counters document: an append writes only its own stream, so appends to different streams share no document and no longer contend. On a real Firestore a burst of 100 concurrent appends to 100 different streams aborted 50 of them with `cross-transaction contention`.
- `readByGlobalPosition`, its span `emmett.firestore.read_by_global_position`, the `ReadByGlobalPositionOptions` type, the `globalPosition` field of the stored event, of the read metadata and of `AppendedEvent`, and the `counters` collection option.
- `InMemoryFirestore`: `collectionGroup`, `parent` of a document reference and the `>` filter, which only `readByGlobalPosition` used.

### Changed

- `FirestoreReadEventMetadata` extends Emmett's `ReadEventMetadataWithoutGlobalPosition`.

### Added

- Tests: an append writes only the `streams` collection, and 50 concurrent appends to different streams finish with no aborted transaction.

## [0.9.0] - 2026-11-09

### Added

- Tests: the tracing context with an OpenTelemetry SDK registered (`@opentelemetry/sdk-trace-base` and `@opentelemetry/context-async-hooks` as development dependencies), and Emmett's command handler retrying a command after an `ExpectedVersionConflictError`.

### Changed

- The build and test workflow runs `lint` and `format:check`, and skips the build and tests, still reporting the check, when a pull request changes only documentation or examples.

### Fixed

- The spans `emmett.firestore.read_stream`, `emmett.firestore.read_by_global_position` and `emmett.firestore.append_to_stream` are active while the event store calls Firestore. Before, the spans of the Firestore client and of the `beforeCommit` hooks were siblings of the operation span instead of its children.

## [0.8.0] - 2026-11-07

### Added

- `beforeCommit` option of `appendToStream`: a hook for that append only, run in its transaction after `hooks.beforeCommit` of the store, with the same rules. It lets a caller keep a write atomic with one append, such as the record of an inbox.
- `BeforeCommitHook` type, shared by the store hook and the option.
- `InMemoryFirestore` transactions support `create` and `delete`. A commit whose `create` finds an existing document fails with `code` 6 (`ALREADY_EXISTS`), like Firestore, and applies none of its writes.

### Changed

- Linting runs again: the ESLint configuration moved to the flat format of ESLint 9 (`eslint.config.mjs`, with `tsconfig.eslint.json` so the tests are type checked), with the same rules. Sources and tests are formatted with Prettier, and the issues the linter found in the tests and in `InMemoryFirestore` are fixed, with no change of behavior.

## [0.7.0] - 2026-11-07

### Added

- `hooks.beforeCommit` option: runs inside the transaction of an append and receives the transaction and the appended events, so a caller can add writes that commit atomically with the events.
- `appendToStream` returns `messageIds`, the `messageId` stored on each event, in the order of the events given.

### Fixed

- `InMemoryFirestore` buffers the writes of a transaction and applies them on commit, like Firestore. They used to apply at once, so a transaction that failed left its writes behind.

## [0.6.0] - 2026-11-04

### Added

- `messageId` (a UUID) is stored on every appended event and returned in the read metadata. Events written before this release get a stable derived id (`<streamName>:<streamVersion>`).
- `readByGlobalPosition({ after, maxCount })` reads events of every stream in global order, backed by a collection group index on `events.globalPosition` (the index definition is in the README).
- `ExpectedVersionConflictError` carries `statusCode` and `errorCode` 412 so an HTTP layer can map it.
- `@emmett-community/emmett-google-firestore/testing` entry exporting `InMemoryFirestore`, now with `collectionGroup` support.

## [0.5.0] - 2026-01-15

### Added

- `asEventStore` helper to expose a `FirestoreEventStore` instance as an `@event-driven-io/emmett` `EventStore` so downstream helpers get the canonical interface.
- Updated shopping cart example and tests to build against the adaptor and demonstrate wiring through Emmett helpers (`examples/shopping-cart/src/index.ts`, `examples/shopping-cart/test/handlers.*.spec.ts`).

### Changed

- Re-aligned `ReadStreamOptions` with the existing public contract and kept the Firestore implementation compatible while normalizing bigint-friendly options for internal use, avoiding breaking changes for existing apps.
- Documented the new helper in the README and fixed the `maxCount` usage in the E2E test so tooling validates cleanly.

## [0.4.0] - 2025-12-31

### Changed

- Logger interface now uses `(context, message)` signature instead of `(message, data)`
- Logger contract is now formally defined and library-agnostic (compatible with Pino, Winston, etc.)
- Logger methods are now required (not optional)
- Error objects must use the `'err'` key (Pino compatibility)
- Added `normalizeContext` and `normalizeErrorContext` internal helpers
- Refactored `safeLog` to object pattern for ergonomic internal usage

### Added

- Comprehensive Logger contract tests (`logger-contract.unit.spec.ts`)
- JSDoc documentation with "DO NOT MODIFY" warning for ecosystem stability
- Winston adapter pattern example in documentation

## [0.3.0] - 2025-12-30

### Added

- Observability hooks: optional logging and OpenTelemetry tracing in the Firestore event store
- Exported `Logger` and `ObservabilityOptions` types
- Unit tests covering observability behavior

### Changed

- Added optional peer dependency on `@opentelemetry/api`
- Shopping cart example now uses `@emmett-community/emmett-expressjs-with-openapi@0.3.0`
- README expanded with observability documentation

## [0.2.0] - 2025-12-26

### Added

- GitHub Actions workflows for build/test and publish
- Firestore emulator E2E tests for the shopping cart example (Testcontainers)
- In-memory Firestore test utilities and fixtures

### Changed

- Reorganized unit, integration, and E2E tests across the package and example

### Removed

- Legacy emulator start/stop scripts

## [0.1.0] - 2025-12-14

### Added

- Initial implementation of Firestore event store
- Support for event appending with optimistic concurrency
- Support for event reading and stream aggregation
- TypeScript type definitions
- Unit, integration, and E2E tests
- Shopping cart example application
- Documentation

[0.5.0]: https://github.com/emmett-community/emmett-google-firestore/releases/tag/0.5.0
[0.4.0]: https://github.com/emmett-community/emmett-google-firestore/releases/tag/0.4.0
[0.3.0]: https://github.com/emmett-community/emmett-google-firestore/releases/tag/0.3.0
[0.2.0]: https://github.com/emmett-community/emmett-google-firestore/releases/tag/0.2.0
[0.1.0]: https://github.com/emmett-community/emmett-google-firestore/releases/tag/0.1.0
