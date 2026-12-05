# Roadmap

Work planned for this library. Status was checked against the code of version 0.10.0.

Legend: Done, Partial, Open.

| Item | Status | Evidence and note |
|---|---|---|
| Set `messageId` (a UUID) on every appended event and return it in the read metadata | Done | Written by `appendToStreamInTransaction` and returned by `readStream`; events written earlier get the derived id `<streamName>:<streamVersion>` (0.6.0) |
| Store the event `metadata` as given | Done | The append stores `metadata` when present and the read spreads it into the read metadata (`src/eventstore/firestoreeventstore.ts`) |
| Version conflict error is a proper concurrency error with a status code | Done | `ExpectedVersionConflictError` has `statusCode` and `errorCode` 412 (`src/eventstore/types.ts`). It extends `Error`, not Emmett's own concurrency error, but Emmett's `isExpectedVersionConflictError` recognizes it by the error code, so the command handler with `retry: { onVersionConflict: true }` decides the command again (test `version-conflict-retry.int.spec.ts`, 0.8.1) |
| Collection name configurable per service | Done | `CollectionConfig` (`streams`) through `FirestoreEventStoreOptions.collections` |
| `/testing` entry with the in-memory Firestore fake | Done | `InMemoryFirestore` in `src/testing`, exported as `/testing` (0.6.0) |
| Hook inside the transaction of an append, and `messageId` returned by the append | Done | `hooks.beforeCommit` and `messageIds` (0.7.0). Generic: it lets a caller keep writes atomic with the events, such as a transactional outbox |
| Hook for one append only | Done | `beforeCommit` option of `appendToStream`, run after the store hook (0.8.0). Generic: it lets a caller keep a write atomic with one append, such as the record of an inbox. The in-memory fake gains `create` and `delete` in transactions, with the `ALREADY_EXISTS` failure of `create` |
| No shared document between appends to different streams | Done | Before 0.10.0 every append wrote one counters document that assigned a global position. On a real Firestore a burst of 100 concurrent appends to 100 different streams gave `ABORTED: Aborted due to cross-transaction contention`, 50 failed appends, 25 nacks of the messages that triggered them, 732 deliveries for 100 messages and 260 s to finish, with every message still having its effect once. The emulator showed it too when the appends were truly concurrent: 100 concurrent appends from one process aborted 97 with the counter and none without it. 0.10.0 removes the counters document, the global position and `readByGlobalPosition`: an append writes only its own stream. Tests: the append writes only the `streams` collection, and 50 concurrent appends to different streams finish with no aborted transaction (e2e on the emulator) |
| Concurrent appends to different streams on a real Firestore | Open | Problem: the burst above was measured on a real Firestore with the counter and on the emulator without it; no run on a real Firestore without the counter. Done when: a burst of concurrent appends to different streams runs on a real Firestore and the number of aborted appends is recorded. Dependency: a real environment |
| Lint and format check in CI | Done | `build_and_test` runs `npm run lint` and `npm run format:check` before the build (0.8.1) |
| Spans of the Firestore client under the event store spans | Done | The operation span is active while the store calls Firestore (0.8.1), covered by unit tests with an OpenTelemetry SDK registered |
