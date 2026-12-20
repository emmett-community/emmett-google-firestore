import path from 'node:path';
import { Firestore } from '@google-cloud/firestore';
import type { Event } from '@event-driven-io/emmett';
import { GenericContainer, Wait } from 'testcontainers';
import {
  getFirestoreEventStore,
  type BeforeCommitHook,
  type FirestoreEventStore,
  ExpectedVersionConflictError,
} from '../src';

jest.setTimeout(60000);

type UserRegistered = Event<
  'UserRegistered',
  { userId: string; email: string; name: string }
>;

type UserEmailChanged = Event<
  'UserEmailChanged',
  { userId: string; newEmail: string }
>;

type UserEvent = UserRegistered | UserEmailChanged;

const projectId = 'demo-project';

let firestore: Firestore;
let eventStore: FirestoreEventStore;
let emulator: import('testcontainers').StartedTestContainer | null = null;
let emulatorHost = '';
let emulatorPort = 0;

const emulatorUrl = () => `http://${emulatorHost}:${emulatorPort}`;

const startEmulator = async () => {
  const container = await new GenericContainer(
    'myfstartup/firebase-emulator-suite:15',
  )
    .withPlatform('linux/amd64')
    .withExposedPorts(4000, 8080)
    .withBindMounts([
      {
        source: path.join(
          process.cwd(),
          'test',
          'support',
          'firebase',
          'firebase.json',
        ),
        target: '/app/firebase.json',
        mode: 'ro' as const,
      },
      {
        source: path.join(
          process.cwd(),
          'test',
          'support',
          'firebase',
          '.firebaserc',
        ),
        target: '/app/.firebaserc',
        mode: 'ro' as const,
      },
    ])
    .withEnvironment({ PROJECT_ID: projectId })
    .withWaitStrategy(Wait.forHealthCheck())
    .start();

  emulatorHost = container.getHost();
  emulatorPort = container.getMappedPort(8080);

  process.env.FIRESTORE_EMULATOR_HOST = `${emulatorHost}:${emulatorPort}`;
  process.env.FIRESTORE_PROJECT_ID = projectId;
  process.env.GCLOUD_PROJECT = projectId;

  return container;
};

const resetEmulator = async () => {
  const res = await fetch(
    `${emulatorUrl()}/emulator/v1/projects/${projectId}/databases/(default)/documents`,
    { method: 'DELETE' },
  );

  if (!res.ok) {
    throw new Error(
      `Failed to reset Firestore emulator: ${res.status} ${res.statusText}`,
    );
  }
};

beforeAll(async () => {
  emulator = await startEmulator();

  firestore = new Firestore({
    projectId,
    host: `${emulatorHost}:${emulatorPort}`,
    ssl: false,
    customHeaders: {
      Authorization: 'Bearer owner',
    },
  });

  eventStore = getFirestoreEventStore(firestore);
});

afterAll(async () => {
  await firestore.terminate();
  if (emulator) {
    await emulator.stop();
  }
});

beforeEach(async () => {
  await resetEmulator();
});

describe('FirestoreEventStore E2E Tests', () => {
  describe('append to different streams', () => {
    it('should write only the documents of its own stream', async () => {
      await eventStore.appendToStream('User-A', [
        {
          type: 'UserRegistered',
          data: { userId: 'A', email: 'a@example.com', name: 'A' },
        } as UserEvent,
      ]);
      await eventStore.appendToStream('User-B', [
        {
          type: 'UserRegistered',
          data: { userId: 'B', email: 'b@example.com', name: 'B' },
        } as UserEvent,
      ]);

      const collections = await firestore.listCollections();
      expect(collections.map((collection) => collection.id)).toEqual([
        'streams',
      ]);
    });

    it('should append to many streams at once without aborted transactions', async () => {
      const appends = Array.from({ length: 50 }, (_, index) =>
        eventStore.appendToStream(`User-${index}`, [
          {
            type: 'UserRegistered',
            data: {
              userId: String(index),
              email: `${index}@example.com`,
              name: String(index),
            },
          } as UserEvent,
        ]),
      );

      const results = await Promise.allSettled(appends);

      expect(results.filter((result) => result.status === 'rejected')).toEqual(
        [],
      );
    });

    it('should return a messageId in the shape of a UUID when reading a stream', async () => {
      await eventStore.appendToStream('User-A', [
        {
          type: 'UserRegistered',
          data: { userId: 'A', email: 'a@example.com', name: 'A' },
        } as UserEvent,
      ]);

      const [event] = await eventStore.readStream<UserEvent>('User-A');

      expect(event.metadata.messageId).toMatch(/^[0-9a-f-]{36}$/);
    });
  });

  describe('readStream', () => {
    it('should read events with from option', async () => {
      const streamName = 'User-GHI';
      const events: UserEvent[] = [
        {
          type: 'UserRegistered',
          data: { userId: 'GHI', email: '1@example.com', name: '1' },
        },
        {
          type: 'UserEmailChanged',
          data: { userId: 'GHI', newEmail: '2@example.com' },
        },
        {
          type: 'UserEmailChanged',
          data: { userId: 'GHI', newEmail: '3@example.com' },
        },
      ];

      await eventStore.appendToStream(streamName, events);

      const readEvents = await eventStore.readStream<UserEvent>(streamName, {
        from: BigInt(1),
      });

      expect(readEvents).toHaveLength(2);
      expect(readEvents[0].metadata.streamVersion).toBe(BigInt(1));
      expect(readEvents[1].metadata.streamVersion).toBe(BigInt(2));
    });

    it('should read events with to option', async () => {
      const streamName = 'User-JKL';
      const events: UserEvent[] = [
        {
          type: 'UserRegistered',
          data: { userId: 'JKL', email: '1@example.com', name: '1' },
        },
        {
          type: 'UserEmailChanged',
          data: { userId: 'JKL', newEmail: '2@example.com' },
        },
        {
          type: 'UserEmailChanged',
          data: { userId: 'JKL', newEmail: '3@example.com' },
        },
      ];

      await eventStore.appendToStream(streamName, events);

      const readEvents = await eventStore.readStream<UserEvent>(streamName, {
        to: BigInt(1),
      });

      expect(readEvents).toHaveLength(2);
      expect(readEvents[0].metadata.streamVersion).toBe(BigInt(0));
      expect(readEvents[1].metadata.streamVersion).toBe(BigInt(1));
    });

    it('should read events with from and to range', async () => {
      const streamName = 'User-MNO';
      const events: UserEvent[] = [
        {
          type: 'UserRegistered',
          data: { userId: 'MNO', email: '0@example.com', name: '0' },
        },
        {
          type: 'UserEmailChanged',
          data: { userId: 'MNO', newEmail: '1@example.com' },
        },
        {
          type: 'UserEmailChanged',
          data: { userId: 'MNO', newEmail: '2@example.com' },
        },
        {
          type: 'UserEmailChanged',
          data: { userId: 'MNO', newEmail: '3@example.com' },
        },
      ];

      await eventStore.appendToStream(streamName, events);

      const readEvents = await eventStore.readStream<UserEvent>(streamName, {
        from: BigInt(1),
        to: BigInt(2),
      });

      expect(readEvents).toHaveLength(2);
      expect(readEvents[0].metadata.streamVersion).toBe(BigInt(1));
      expect(readEvents[1].metadata.streamVersion).toBe(BigInt(2));
    });

    it('should limit events with maxCount option', async () => {
      const streamName = 'User-PQR';
      const events: UserEvent[] = Array.from({ length: 10 }, (_, i) => ({
        type: 'UserEmailChanged',
        data: { userId: 'PQR', newEmail: `${i}@example.com` },
      })) as UserEvent[];

      await eventStore.appendToStream(streamName, events);

      const readEvents = await eventStore.readStream<UserEvent>(streamName, {
        from: BigInt(0),
        maxCount: 5,
      });

      expect(readEvents).toHaveLength(5);
    });
  });

  describe('aggregateStream', () => {
    type UserState = {
      status: 'Empty' | 'Registered' | 'Deleted';
      userId?: string;
      email?: string;
      name?: string;
    };

    const evolve = (state: UserState, event: UserEvent): UserState => {
      switch (event.type) {
        case 'UserRegistered':
          return {
            status: 'Registered',
            userId: event.data.userId,
            email: event.data.email,
            name: event.data.name,
          };
        case 'UserEmailChanged':
          return {
            ...state,
            email: event.data.newEmail,
          };
        default:
          return state;
      }
    };

    const initialState = (): UserState => ({ status: 'Empty' });

    it('should aggregate with range options', async () => {
      const streamName = 'User-YZ';
      await eventStore.appendToStream(streamName, [
        {
          type: 'UserRegistered',
          data: { userId: 'YZ', email: '1@example.com', name: 'YZ' },
        } as UserEvent,
        {
          type: 'UserEmailChanged',
          data: { userId: 'YZ', newEmail: '2@example.com' },
        } as UserEvent,
        {
          type: 'UserEmailChanged',
          data: { userId: 'YZ', newEmail: '3@example.com' },
        } as UserEvent,
      ]);

      const result = await eventStore.aggregateStream(streamName, {
        evolve,
        initialState,
        read: { to: BigInt(1) },
      });

      expect(result.state.email).toBe('2@example.com');
      expect(result.streamExists).toBe(true);
      expect(result.currentStreamVersion).toBe(BigInt(1));
    });

    it('should tell a stream without events from a stream with one event', async () => {
      await eventStore.appendToStream('User-E2E-ONE', [
        {
          type: 'UserRegistered',
          data: { userId: 'E2E', email: 'e@example.com', name: 'E2E' },
        } as UserEvent,
      ]);

      const empty = await eventStore.aggregateStream('User-E2E-NONE', {
        evolve,
        initialState,
      });
      const one = await eventStore.aggregateStream('User-E2E-ONE', {
        evolve,
        initialState,
      });

      expect(empty.currentStreamVersion).toBe(BigInt(-1));
      expect(one.currentStreamVersion).toBe(BigInt(0));
    });

    it('should fail the read when the stream has moved past the expected version', async () => {
      const { nextExpectedStreamVersion } = await eventStore.appendToStream(
        'User-E2E-MOVED',
        [
          {
            type: 'UserRegistered',
            data: { userId: 'M', email: 'm@example.com', name: 'M' },
          } as UserEvent,
        ],
      );
      await eventStore.appendToStream('User-E2E-MOVED', [
        {
          type: 'UserEmailChanged',
          data: { userId: 'M', newEmail: 'n@example.com' },
        } as UserEvent,
      ]);

      await expect(
        eventStore.aggregateStream('User-E2E-MOVED', {
          evolve,
          initialState,
          read: { expectedStreamVersion: nextExpectedStreamVersion },
        }),
      ).rejects.toBeInstanceOf(ExpectedVersionConflictError);

      const current = await eventStore.aggregateStream('User-E2E-MOVED', {
        evolve,
        initialState,
        read: { expectedStreamVersion: BigInt(1) },
      });
      expect(current.state.email).toBe('n@example.com');
    });
  });

  describe('append hooks', () => {
    const registered = (id: string): UserEvent => ({
      type: 'UserRegistered',
      data: { userId: id, email: `${id}@example.com`, name: id },
    });

    const extraIds = async () =>
      (await firestore.collection('extra').get()).docs
        .map((doc) => doc.id)
        .sort();

    const storeWithExtraDocs = () =>
      getFirestoreEventStore(firestore, {
        hooks: {
          beforeCommit: (transaction, events) => {
            for (const event of events) {
              transaction.set(
                firestore.collection('extra').doc(event.messageId),
                {
                  type: event.type,
                },
              );
            }
          },
        },
      });

    it('should commit the writes of the hook with the events and return the messageIds', async () => {
      const { messageIds } = await storeWithExtraDocs().appendToStream(
        'User-Hook',
        [registered('a'), registered('b')],
      );

      const stored = await eventStore.readStream<UserEvent>('User-Hook');
      expect(stored.map((e) => e.metadata.messageId)).toEqual(messageIds);
      expect(await extraIds()).toEqual([...messageIds].sort());
    });

    it('should store nothing when the hook throws', async () => {
      const store = getFirestoreEventStore(firestore, {
        hooks: {
          beforeCommit: (transaction) => {
            transaction.set(firestore.collection('extra').doc('never'), {
              written: true,
            });
            throw new Error('hook failed');
          },
        },
      });

      await expect(
        store.appendToStream('User-Hook', [registered('a')]),
      ).rejects.toThrow('hook failed');

      expect(await eventStore.readStream('User-Hook')).toEqual([]);
      expect(await extraIds()).toEqual([]);
    });

    it('should keep only the writes of the committed attempt when transactions retry', async () => {
      const store = storeWithExtraDocs();

      await Promise.allSettled(
        Array.from({ length: 5 }, (_, i) =>
          store.appendToStream('User-Contended', [registered(`${i}`)]),
        ),
      );

      const stored = await eventStore.readStream<UserEvent>('User-Contended');
      expect(stored.length).toBeGreaterThan(0);
      expect(await extraIds()).toEqual(
        stored.map((e) => e.metadata.messageId).sort(),
      );
    });

    describe('beforeCommit option of a call', () => {
      const claim =
        (key: string): BeforeCommitHook =>
        (transaction) => {
          transaction.create(firestore.collection('claims').doc(key), { key });
        };

      const claims = async () =>
        (await firestore.collection('claims').get()).size;

      it('should commit its writes with the events, after the hook of the store', async () => {
        const order: string[] = [];
        const store = getFirestoreEventStore(firestore, {
          hooks: {
            beforeCommit: () => {
              order.push('store');
            },
          },
        });

        const { messageIds } = await store.appendToStream(
          'User-Call',
          [registered('a')],
          {
            beforeCommit: (transaction, events) => {
              order.push('call');
              for (const event of events) {
                transaction.set(
                  firestore.collection('extra').doc(event.messageId),
                  {
                    type: event.type,
                  },
                );
              }
            },
          },
        );

        expect(order.slice(-2)).toEqual(['store', 'call']);
        expect(await extraIds()).toEqual(messageIds);
      });

      it('should store nothing when it creates a document that already exists', async () => {
        await eventStore.appendToStream('User-Call-1', [registered('a')], {
          beforeCommit: claim('message-1'),
        });

        const append = eventStore.appendToStream(
          'User-Call-2',
          [registered('b')],
          {
            beforeCommit: claim('message-1'),
          },
        );

        await expect(append).rejects.toMatchObject({ code: 6 });
        expect(await eventStore.readStream('User-Call-2')).toEqual([]);
        expect(await claims()).toBe(1);
      });

      it('should let only one of two concurrent appends create the same document', async () => {
        const results = await Promise.allSettled([
          eventStore.appendToStream('User-Call-1', [registered('a')], {
            beforeCommit: claim('message-1'),
          }),
          eventStore.appendToStream('User-Call-2', [registered('b')], {
            beforeCommit: claim('message-1'),
          }),
        ]);

        expect(
          results.filter((result) => result.status === 'fulfilled'),
        ).toHaveLength(1);
        const stored = [
          ...(await eventStore.readStream('User-Call-1')),
          ...(await eventStore.readStream('User-Call-2')),
        ];
        expect(stored).toHaveLength(1);
        expect(await claims()).toBe(1);
      });
    });
  });

  describe('concurrent operations', () => {
    it('should handle concurrent appends to different streams', async () => {
      const promises = Array.from({ length: 10 }, (_, i) =>
        eventStore.appendToStream(`User-Concurrent-${i}`, [
          {
            type: 'UserRegistered',
            data: {
              userId: `${i}`,
              email: `${i}@example.com`,
              name: `User${i}`,
            },
          } as UserEvent,
        ]),
      );

      const results = await Promise.all(promises);

      results.forEach((result) => {
        expect(result.nextExpectedStreamVersion).toBe(BigInt(0));
        expect(result.createdNewStream).toBe(true);
      });
    });

    it('should detect version conflicts in concurrent appends to same stream', async () => {
      const streamName = 'User-Conflict';

      await eventStore.appendToStream(streamName, [
        {
          type: 'UserRegistered',
          data: { userId: 'Conflict', email: 'test@example.com', name: 'Test' },
        } as UserEvent,
      ]);

      const promises = Array.from({ length: 5 }, () =>
        eventStore.appendToStream(
          streamName,
          [
            {
              type: 'UserEmailChanged',
              data: { userId: 'Conflict', newEmail: 'new@example.com' },
            } as UserEvent,
          ],
          { expectedStreamVersion: BigInt(0) },
        ),
      );

      const results = await Promise.allSettled(promises);

      const succeeded = results.filter((r) => r.status === 'fulfilled');
      const failed = results.filter((r) => r.status === 'rejected');

      expect(succeeded).toHaveLength(1);
      expect(failed).toHaveLength(4);

      failed.forEach((result) => {
        if (result.status === 'rejected') {
          expect(result.reason).toBeInstanceOf(ExpectedVersionConflictError);
        }
      });
    });
  });
});
