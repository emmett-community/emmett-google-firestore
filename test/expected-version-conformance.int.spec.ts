import type { Firestore } from '@google-cloud/firestore';
import {
  NO_CONCURRENCY_CHECK,
  STREAM_DOES_NOT_EXIST,
  STREAM_EXISTS,
  getInMemoryEventStore,
  type Event,
  type EventStore,
  type ExpectedStreamVersion,
} from '@event-driven-io/emmett';
import { asEventStore, getFirestoreEventStore } from '../src';
import { InMemoryFirestore } from './support/inMemoryFirestore';

/**
 * The expected version of a read must behave in the Firestore event store as it does in the
 * in-memory event store of Emmett, which is the reference. The numbers of the versions differ
 * between stores, so every scenario takes its versions from the results of the append.
 */

type Registered = Event<'Registered', { id: string }>;

const stores: Array<[string, () => EventStore]> = [
  ['the in-memory event store of Emmett', () => getInMemoryEventStore()],
  [
    'the Firestore event store',
    () =>
      asEventStore(
        getFirestoreEventStore(new InMemoryFirestore() as unknown as Firestore),
      ) as unknown as EventStore,
  ],
];

const evolve = (state: number) => state + 1;
const initialState = () => 0;

describe.each(stores)('Expected version of a read, %s', (_name, create) => {
  let eventStore: EventStore;

  const event = (id: string): Registered => ({
    type: 'Registered',
    data: { id },
  });

  /** Appends and returns the version of the stream after the append. */
  const append = async (
    streamName: string,
    ...events: Registered[]
  ): Promise<bigint> => {
    const result = (await eventStore.appendToStream(streamName, events)) as {
      nextExpectedStreamVersion: bigint;
    };
    return result.nextExpectedStreamVersion;
  };

  const read = (
    streamName: string,
    expectedStreamVersion: ExpectedStreamVersion,
  ) =>
    eventStore.aggregateStream<number, Registered>(streamName, {
      evolve,
      initialState,
      read: { expectedStreamVersion },
    });

  beforeEach(() => {
    eventStore = create();
  });

  it('reads a stream at the version of its last append', async () => {
    const version = await append('S-1', event('a'), event('b'));

    const result = await read('S-1', version);

    expect(result.state).toBe(2);
  });

  it('fails the read of a stream that has moved on', async () => {
    const first = await append('S-2', event('a'));
    await append('S-2', event('b'));

    await expect(read('S-2', first)).rejects.toThrow();
  });

  it('fails the read of a stream that has not reached the version', async () => {
    const version = await append('S-3', event('a'));

    await expect(read('S-3', version + BigInt(1))).rejects.toThrow();
  });

  it('fails when a version is expected of a stream that does not exist', async () => {
    await expect(read('S-4', BigInt(1))).rejects.toThrow();
  });

  it('honours STREAM_DOES_NOT_EXIST', async () => {
    await append('S-5', event('a'));

    await expect(read('S-5', STREAM_DOES_NOT_EXIST)).rejects.toThrow();
    await expect(read('S-6', STREAM_DOES_NOT_EXIST)).resolves.toMatchObject({
      streamExists: false,
    });
  });

  it('honours STREAM_EXISTS', async () => {
    await append('S-7', event('a'));

    await expect(read('S-7', STREAM_EXISTS)).resolves.toMatchObject({
      streamExists: true,
    });
    await expect(read('S-8', STREAM_EXISTS)).rejects.toThrow();
  });

  it('checks nothing with NO_CONCURRENCY_CHECK', async () => {
    await append('S-9', event('a'));

    await expect(read('S-9', NO_CONCURRENCY_CHECK)).resolves.toMatchObject({
      streamExists: true,
    });
  });

  it('gives a stream without events another version than a stream with one event', async () => {
    const version = await append('S-10', event('a'));

    const empty = await eventStore.aggregateStream<number, Registered>('S-11', {
      evolve,
      initialState,
    });

    expect(empty.currentStreamVersion).not.toBe(version);
  });
});
