import { randomUUID } from 'node:crypto';
import type {
  Firestore,
  Transaction,
  Timestamp,
} from '@google-cloud/firestore';
import type {
  AggregateStreamOptions,
  AggregateStreamResult,
  Event,
  EventStore,
  ReadStreamOptions as EmmettReadStreamOptions,
  ReadStreamResult,
} from '@event-driven-io/emmett';
import { context, trace, SpanStatusCode, type Span } from '@opentelemetry/api';
import type {
  AppendToStreamOptions,
  AppendToStreamResult,
  AppendedEvent,
  BeforeCommitHook,
  CollectionConfig,
  EventDocument,
  ExpectedStreamVersion,
  FirestoreEventStore,
  FirestoreEventStoreHooks,
  FirestoreEventStoreOptions,
  FirestoreReadEvent,
  FirestoreReadEventMetadata,
  Logger,
  ReadStreamOptions,
  StreamMetadata,
} from './types';
import {
  NO_CONCURRENCY_CHECK,
  STREAM_DOES_NOT_EXIST,
  ExpectedVersionConflictError,
  FirestoreEventStoreDefaultStreamVersion,
} from './types';
import {
  assertExpectedVersionMatchesCurrent,
  getCurrentStreamVersion,
  padVersion,
  timestampToDate,
} from './utils';

const tracer = trace.getTracer('@emmett-community/emmett-google-firestore');

/**
 * @internal - NOT part of public API
 * Runs a Firestore call with the operation span active, so the spans of the Firestore client
 * are its children.
 */
function withinSpan<T>(span: Span, call: () => Promise<T>): Promise<T> {
  return context.with(trace.setSpan(context.active(), span), call);
}

/**
 * @internal - NOT part of public API
 * Normalizes data to a context object for the Logger contract.
 */
function normalizeContext(data: unknown): Record<string, unknown> {
  if (data === undefined || data === null) return {};
  if (typeof data === 'object' && !Array.isArray(data)) {
    return { ...(data as Record<string, unknown>) };
  }
  return { data };
}

/**
 * @internal - NOT part of public API
 * Normalizes error data to a context object for the Logger contract.
 * Uses 'err' key for Error instances (Pino compatibility).
 */
function normalizeErrorContext(error: unknown): Record<string, unknown> {
  if (error === undefined || error === null) return {};
  if (error instanceof Error) {
    return { err: error };
  }
  if (typeof error === 'object' && !Array.isArray(error)) {
    return { ...(error as Record<string, unknown>) };
  }
  return { err: error };
}

/**
 * @internal - NOT part of public API
 *
 * Internal helper for ergonomic logging within this package.
 * Translates internal (msg, data) calls to canonical (context, message) contract.
 *
 * This is the ONLY point where translation from internal format to contract format occurs.
 */
const safeLog = {
  debug: (logger: Logger | undefined, msg: string, data?: unknown): void => {
    if (!logger) return;
    logger.debug(normalizeContext(data), msg);
  },
  info: (logger: Logger | undefined, msg: string, data?: unknown): void => {
    if (!logger) return;
    logger.info(normalizeContext(data), msg);
  },
  warn: (logger: Logger | undefined, msg: string, data?: unknown): void => {
    if (!logger) return;
    logger.warn(normalizeContext(data), msg);
  },
  error: (logger: Logger | undefined, msg: string, error?: unknown): void => {
    if (!logger) return;
    logger.error(normalizeErrorContext(error), msg);
  },
};

/**
 * @internal - NOT part of public API
 * Maps a stored event document to a read event. Events written before `messageId` existed
 * get a stable id derived from stream name and version, so consumers can still deduplicate.
 */
function toReadEvent<EventType extends Event>(
  streamName: string,
  data: EventDocument,
): FirestoreReadEvent<EventType> {
  return {
    type: data.type,
    data: data.data,
    metadata: {
      ...data.metadata,
      messageId: data.messageId ?? `${streamName}:${data.streamVersion}`,
      streamName,
      streamVersion: BigInt(data.streamVersion),
      streamPosition: BigInt(data.streamVersion),
      timestamp: timestampToDate(data.timestamp),
    },
  } as FirestoreReadEvent<EventType>;
}

const DEFAULT_COLLECTIONS: CollectionConfig = {
  streams: 'streams',
};

/**
 * Firestore Event Store Implementation
 *
 * Stores events in Firestore using a subcollection pattern:
 * - /streams/{streamName} - Stream metadata (version, timestamps)
 * - /streams/{streamName}/events/{version} - Individual events
 *
 * An append writes only its own stream, and the store keeps no global order.
 */
export class FirestoreEventStoreImpl implements FirestoreEventStore {
  public readonly collections: CollectionConfig;
  private readonly logger: Logger | undefined;
  private readonly hooks: FirestoreEventStoreHooks;

  constructor(
    public readonly firestore: Firestore,
    options: FirestoreEventStoreOptions = {},
  ) {
    this.hooks = options.hooks ?? {};
    this.collections = {
      ...DEFAULT_COLLECTIONS,
      ...options.collections,
    };
    this.logger = options.observability?.logger;

    safeLog.info(this.logger, 'FirestoreEventStore initialized');
  }

  /**
   * Read events from a stream
   */
  async readStream<EventType extends Event>(
    streamName: string,
    options?: ReadStreamOptions,
  ): Promise<FirestoreReadEvent<EventType>[]> {
    const span = tracer.startSpan('emmett.firestore.read_stream', {
      attributes: { 'emmett.stream_name': streamName },
    });

    try {
      const from = options && 'from' in options ? options.from : undefined;
      const to = options && 'to' in options ? options.to : undefined;
      const maxCountLimit =
        options && 'maxCount' in options && options.maxCount !== undefined
          ? Number(options.maxCount)
          : undefined;
      const expectedStreamVersion = options?.expectedStreamVersion;

      safeLog.debug(this.logger, 'Reading stream', {
        streamName,
        from: from?.toString(),
        to: to?.toString(),
        maxCount: maxCountLimit,
      });

      const streamRef = this.firestore
        .collection(this.collections.streams)
        .doc(streamName);

      // Fail before reading the events when the caller holds a version the stream has left. The
      // version is the one of the stream, not of the range read
      if (
        expectedStreamVersion !== undefined &&
        expectedStreamVersion !== NO_CONCURRENCY_CHECK
      ) {
        const streamDoc = await withinSpan(span, () => streamRef.get());
        assertExpectedVersionMatchesCurrent(
          streamName,
          expectedStreamVersion,
          getCurrentStreamVersion(
            streamDoc.exists,
            (streamDoc.data() as StreamMetadata | undefined)?.version,
          ),
        );
      }

      // Reference to events subcollection
      let query = streamRef
        .collection('events')
        .orderBy('streamVersion', 'asc');

      // Apply range filters
      if (from !== undefined) {
        query = query.where('streamVersion', '>=', Number(from));
      }
      if (to !== undefined) {
        query = query.where('streamVersion', '<=', Number(to));
      }
      if (maxCountLimit !== undefined && maxCountLimit > 0) {
        query = query.limit(maxCountLimit);
      }

      // Execute query
      const snapshot = await withinSpan(span, () => query.get());

      // Transform Firestore documents to events
      const events = snapshot.docs.map((doc) =>
        toReadEvent<EventType>(streamName, doc.data() as EventDocument),
      );

      span.setAttribute('emmett.event_count', events.length);
      span.setStatus({ code: SpanStatusCode.OK });

      safeLog.debug(this.logger, 'Stream read completed', {
        streamName,
        eventCount: events.length,
      });

      return events;
    } catch (error) {
      span.recordException(error as Error);
      span.setStatus({ code: SpanStatusCode.ERROR });

      // A stale version of the caller is not a failure of the store: it is logged as a warning, as the
      // append does, so an alert on the error severity does not fire for it
      if (error instanceof ExpectedVersionConflictError) {
        safeLog.warn(this.logger, 'Version conflict during read', {
          streamName,
          expected: String(error.expected),
          actual: String(error.actual),
        });
      } else {
        safeLog.error(this.logger, 'Failed to read stream', {
          streamName,
          error,
        });
      }

      throw error;
    } finally {
      span.end();
    }
  }

  /**
   * Aggregate stream by applying events to state
   */
  async aggregateStream<State, EventType extends Event>(
    streamName: string,
    options: {
      evolve: (state: State, event: FirestoreReadEvent<EventType>) => State;
      initialState: () => State;
      read?: ReadStreamOptions;
    },
  ): Promise<{
    state: State;
    currentStreamVersion: bigint;
    streamExists: boolean;
  }> {
    const { evolve, initialState, read } = options;
    const events = await this.readStream<EventType>(streamName, read);

    const streamExists = events.length > 0;
    const state = events.reduce(evolve, initialState());
    const currentStreamVersion = streamExists
      ? events[events.length - 1].metadata.streamVersion
      : FirestoreEventStoreDefaultStreamVersion;

    return {
      state,
      currentStreamVersion,
      streamExists,
    };
  }

  /**
   * Append events to a stream with optimistic concurrency control
   */
  async appendToStream<EventType extends Event>(
    streamName: string,
    events: EventType[],
    options: AppendToStreamOptions = {},
  ): Promise<AppendToStreamResult> {
    const span = tracer.startSpan('emmett.firestore.append_to_stream', {
      attributes: {
        'emmett.stream_name': streamName,
        'emmett.event_count': events.length,
      },
    });

    try {
      if (events.length === 0) {
        throw new Error('Cannot append empty event array');
      }

      const { expectedStreamVersion = NO_CONCURRENCY_CHECK, beforeCommit } =
        options;

      safeLog.debug(this.logger, 'Appending to stream', {
        streamName,
        eventCount: events.length,
        eventTypes: events.map((e) => e.type),
        expectedVersion: String(expectedStreamVersion),
      });

      // Execute in transaction for atomicity
      const result = await withinSpan(span, () =>
        this.firestore.runTransaction(async (transaction) => {
          return await this.appendToStreamInTransaction(
            transaction,
            streamName,
            events,
            expectedStreamVersion,
            beforeCommit,
          );
        }),
      );

      span.setAttribute(
        'emmett.new_version',
        Number(result.nextExpectedStreamVersion),
      );
      span.setAttribute('emmett.created_new_stream', result.createdNewStream);
      span.setStatus({ code: SpanStatusCode.OK });

      safeLog.debug(this.logger, 'Append completed', {
        streamName,
        newVersion: result.nextExpectedStreamVersion.toString(),
        createdNewStream: result.createdNewStream,
      });

      return result;
    } catch (error) {
      span.recordException(error as Error);
      span.setStatus({ code: SpanStatusCode.ERROR });

      if (error instanceof ExpectedVersionConflictError) {
        safeLog.warn(this.logger, 'Version conflict during append', {
          streamName,
          expected: String(error.expected),
          actual: String(error.actual),
        });
      } else {
        safeLog.error(this.logger, 'Failed to append to stream', {
          streamName,
          error,
        });
      }

      throw error;
    } finally {
      span.end();
    }
  }

  /**
   * Internal method to append events within a transaction
   *
   * Note: No separate span here - this method runs inside appendToStream's span,
   * and Firestore transaction operations are atomic. The parent span captures
   * the full transaction duration.
   */
  private async appendToStreamInTransaction<EventType extends Event>(
    transaction: Transaction,
    streamName: string,
    events: EventType[],
    expectedStreamVersion: ExpectedStreamVersion,
    beforeCommit?: BeforeCommitHook,
  ): Promise<AppendToStreamResult> {
    // 1. Get stream metadata reference
    const streamRef = this.firestore
      .collection(this.collections.streams)
      .doc(streamName);

    const streamDoc = await transaction.get(streamRef);
    const streamExists = streamDoc.exists;
    const streamData = streamDoc.data() as StreamMetadata | undefined;

    // 2. Get current version and validate expected version
    const currentVersion = getCurrentStreamVersion(
      streamExists,
      streamData?.version,
    );

    safeLog.debug(this.logger, 'Read stream metadata', {
      streamName,
      exists: streamExists,
      currentVersion:
        currentVersion === STREAM_DOES_NOT_EXIST
          ? 'none'
          : currentVersion.toString(),
    });

    assertExpectedVersionMatchesCurrent(
      streamName,
      expectedStreamVersion,
      currentVersion,
    );

    // 3. Calculate starting version for new events
    const baseVersion =
      currentVersion === STREAM_DOES_NOT_EXIST ? -1 : Number(currentVersion);

    // 4. Append events to subcollection
    const TimestampClass = this.firestore.constructor as unknown as {
      Timestamp: typeof Timestamp;
    };
    const now = TimestampClass.Timestamp.now();
    const appendedEvents: AppendedEvent[] = [];

    events.forEach((event, index) => {
      const eventVersion = baseVersion + 1 + index;
      const eventRef = streamRef
        .collection('events')
        .doc(padVersion(eventVersion));

      const metadata = (event as { metadata?: Record<string, unknown> })
        .metadata;
      const messageId = randomUUID();
      const eventDocument: EventDocument = {
        type: event.type,
        data: event.data,
        ...(metadata && { metadata }),
        timestamp: now,
        streamVersion: eventVersion,
        messageId,
      };

      transaction.set(eventRef, eventDocument);
      appendedEvents.push({
        type: eventDocument.type,
        data: eventDocument.data,
        ...(metadata && { metadata }),
        messageId,
        streamName,
        streamVersion: eventVersion,
        timestamp: now,
      });
    });

    // 5. Update stream metadata
    const newVersion = baseVersion + events.length;
    const updatedMetadata: StreamMetadata = {
      version: newVersion,
      createdAt: streamData?.createdAt ?? now,
      updatedAt: now,
    };

    transaction.set(streamRef, updatedMetadata);

    safeLog.debug(this.logger, 'Events written to transaction', {
      streamName,
      count: events.length,
      newVersion,
    });

    // 6. Let the hooks add their own writes to this transaction: the store one, then the call one
    await this.hooks.beforeCommit?.(transaction, appendedEvents);
    await beforeCommit?.(transaction, appendedEvents);

    // 7. Return result
    return {
      nextExpectedStreamVersion: BigInt(newVersion),
      createdNewStream: !streamExists,
      messageIds: appendedEvents.map((event) => event.messageId),
    };
  }
}

/**
 * Creates an Emmett-compatible `EventStore` wrapper around a Firestore event store.
 */
function normalizeReadOptions(
  options?: EmmettReadStreamOptions<bigint>,
): ReadStreamOptions | undefined {
  if (!options) return undefined;

  const result: ReadStreamOptions = {};

  if ('from' in options) {
    result.from = options.from;
    if ('maxCount' in options && options.maxCount !== undefined) {
      result.maxCount = Number(options.maxCount);
    }
  }

  if ('to' in options) {
    result.to = options.to;
  }

  if (options.expectedStreamVersion !== undefined) {
    result.expectedStreamVersion = options.expectedStreamVersion;
  }

  return result;
}

export function asEventStore(
  store: FirestoreEventStore,
): EventStore<FirestoreReadEventMetadata> {
  async function readStream<EventType extends Event>(
    streamName: string,
    options?: EmmettReadStreamOptions<bigint>,
  ): Promise<ReadStreamResult<EventType, FirestoreReadEventMetadata>> {
    const events = await store.readStream<EventType>(
      streamName,
      normalizeReadOptions(options),
    );
    const streamExists = events.length > 0;
    const currentStreamVersion = streamExists
      ? events[events.length - 1].metadata.streamVersion
      : FirestoreEventStoreDefaultStreamVersion;

    return {
      currentStreamVersion,
      events,
      streamExists,
    };
  }

  function aggregateStream<State, EventType extends Event>(
    streamName: string,
    options: AggregateStreamOptions<
      State,
      EventType,
      FirestoreReadEventMetadata
    >,
  ): Promise<AggregateStreamResult<State, bigint>> {
    return store.aggregateStream(streamName, {
      evolve: options.evolve,
      initialState: options.initialState,
      read: normalizeReadOptions(options.read),
    });
  }

  function appendToStream<EventType extends Event>(
    streamName: string,
    events: EventType[],
    options?: AppendToStreamOptions,
  ): Promise<AppendToStreamResult> {
    return store.appendToStream(streamName, events, options);
  }

  return {
    readStream,
    aggregateStream,
    appendToStream,
  };
}

/**
 * Factory function to create a Firestore event store
 *
 * @param firestore - Firestore instance
 * @param options - Optional configuration
 * @returns Firestore event store instance
 *
 * @example
 * ```typescript
 * import { Firestore } from '@google-cloud/firestore';
 * import { getFirestoreEventStore } from '@emmett-community/emmett-google-firestore';
 *
 * const firestore = new Firestore({ projectId: 'my-project' });
 * const eventStore = getFirestoreEventStore(firestore);
 * ```
 */
export function getFirestoreEventStore(
  firestore: Firestore,
  options?: FirestoreEventStoreOptions,
): FirestoreEventStore {
  return new FirestoreEventStoreImpl(firestore, options);
}
