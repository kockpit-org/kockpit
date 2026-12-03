import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { gzipSync } from 'node:zlib';

export type AuditValue =
  | string
  | number
  | boolean
  | null
  | (AuditValue | undefined)[]
  | { [key: string]: AuditValue | undefined };
export type AuditEvent = Record<string, AuditValue | undefined>;
export interface AuditIndexedKeyValue {
  key: string;
  value: string;
  valueInteger?: number;
}
export interface AuditReport {
  id: string;
  domain: string;
  env: string;
  requestId: string;
  appId: string;
  hostname: string;
  version: string;
  artifact: string;
  /** Kockpit Instant: epoch seconds, NOT JavaScript milliseconds. */
  start: number;
  end: number;
  indexedKeyValues: AuditIndexedKeyValue[];
  audits: { type: string; events: AuditEvent[] }[];
}
export interface AuditRecord {
  id: string;
  /** Same partition key as the Java Kafka SDK: domain-env-appId. */
  key: string;
  value: Buffer;
}
interface QueuedAuditRecord {
  record: AuditRecord;
  runInContext: ReturnType<typeof AsyncLocalStorage.snapshot>;
}
interface EncodedAuditReport {
  json: Buffer;
  indexesDropped: boolean;
}
export interface AuditTransport {
  send(record: AuditRecord): Promise<void>;
  close?(): Promise<void>;
}
export interface AuditClientOptions {
  domain: string;
  env: string;
  appId: string;
  transport: AuditTransport;
  artifact?: string;
  /** Application build version, when available. */
  version?: string;
  hostname?: string;
  gzip?: boolean;
  maxQueueSize?: number;
  maxReportBytes?: number;
  maxEvents?: number;
  onDiagnostic?: (
    code:
      | 'queue_full'
      | 'client_closed'
      | 'report_rejected'
      | 'transport_failed'
      | 'invalid_request_id'
      | 'invalid_start_time'
      | 'invalid_index'
      | 'index_budget_exceeded'
      | 'truncation_summary_omitted',
  ) => void;
}
export interface AuditStart {
  requestId?: string;
  indexed?: Record<string, string | undefined>;
  /** Optional original start, in epoch milliseconds, for an already completed operation. */
  startTimeMs?: number;
}

const START_FIELD_DIAGNOSTICS = {
  requestId: 'invalid_request_id',
  indexed: 'invalid_index',
  startTimeMs: 'invalid_start_time',
} as const;

const MAX_AUDIT_TIME_MS = 8640000000000000;
const MIN_JAVA_INT = -2147483648;
const MAX_JAVA_INT = 2147483647;
const MAX_JSON_TIMESTAMP_BYTES = 24;

function isAuditTimestamp(milliseconds: number): boolean {
  return Number.isFinite(milliseconds) && milliseconds >= 0 && milliseconds <= MAX_AUDIT_TIME_MS;
}

function auditTimestamp(milliseconds: number): number {
  if (!isAuditTimestamp(milliseconds)) throw new Error('Invalid audit timestamp');
  return milliseconds;
}

function boundedInteger(value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max)
    throw new Error('Invalid audit limit');
  return value;
}
const TRACE_ID_INDEX = 'traceId';
const DURATION_INDEX = 'duration';
const HTTP_STATUS_INDEX = 'httpStatus';
const MAX_CUSTOM_AND_HTTP_INDEXES = 30; // Two of the 32 slots are reserved for system indexes.
const TRUNCATED_EVENT_TYPE = 'sdk.truncated';

function isSystemIndex(key: string): boolean {
  return key === TRACE_ID_INDEX || key === DURATION_INDEX;
}

function integerIndex(key: string, value: number): AuditIndexedKeyValue {
  return { key, value: String(value), valueInteger: value };
}

function durationIndex(durationMs: number): AuditIndexedKeyValue {
  const index: AuditIndexedKeyValue = { key: DURATION_INDEX, value: String(durationMs) };
  // The consumer stores the numeric field as a Java Integer.
  if (durationMs <= MAX_JAVA_INT) index.valueInteger = durationMs;
  return index;
}

function isValidText(value: unknown, limit = 1024): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= limit;
}
function text(value: string, limit = 1024): string {
  if (!isValidText(value, limit)) throw new Error('Invalid audit text');
  return value;
}
function eventCopy(event: AuditEvent): AuditEvent {
  if (!event || typeof event !== 'object' || Array.isArray(event))
    throw new Error('Audit events must be JSON objects');
  let nodes = 0,
    bytes = 0;
  const visit = (value: AuditValue | undefined, depth: number): AuditValue => {
    if (++nodes > 4096 || depth > 10) throw new Error('Audit structure too large');
    if (typeof value === 'string') {
      if (value.length > 32768) throw new Error('Audit value too long');
      bytes += Buffer.byteLength(value);
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new Error('Invalid audit number');
    } else if (Array.isArray(value)) {
      if (value.length > 100) throw new Error('Too many audit array items');
      return Array.from({ length: value.length }, (_, i) => visit(value[i] ?? null, depth + 1));
    } else if (value && typeof value === 'object') {
      if (
        Object.getPrototypeOf(value) !== Object.prototype &&
        Object.getPrototypeOf(value) !== null
      )
        throw new Error('Audit objects must be plain JSON');
      const entries = Object.entries(value).filter(([, item]) => item !== undefined);
      if (entries.length > 32) throw new Error('Too many audit event fields');
      return Object.fromEntries(
        entries.map(([key, item]) => {
          text(key, 128);
          bytes += Buffer.byteLength(key);
          if (bytes > 131072) throw new Error('Audit event too large');
          return [key, visit(item, depth + 1)];
        }),
      );
    } else if (value !== null && typeof value !== 'boolean')
      throw new Error('Audit values must be JSON');
    if (bytes > 131072) throw new Error('Audit event too large');
    return value;
  };
  return visit(event, 0) as AuditEvent;
}

export class AuditSpan {
  private readonly groups = new Map<string, AuditEvent[]>();
  private readonly indexed = new Map<string, string>();
  private httpIndexes?: AuditIndexedKeyValue[];
  private count = 0;
  private bytes = 0;
  private truncated = 0;
  private readonly droppedByType = new Map<string, number>();
  private reservedEvents = 0;
  private reservedBytes = 0;
  private regularCount = 0;
  private regularBytes = 0;
  private finished = false;
  readonly id = randomUUID();
  private startedAtMs: number;
  private readonly eventByteLimit: number;
  get start() {
    return this.startedAtMs / 1000;
  }
  constructor(
    private readonly client: AuditClient,
    readonly requestId: string,
    private readonly maxEvents: number,
    maxBytes: number,
    startTimeMs = Date.now(),
  ) {
    this.startedAtMs = auditTimestamp(startTimeMs);
    this.eventByteLimit = client.eventByteBudget(requestId, maxBytes);
  }
  /** Include an earlier correlated event before the report is finalized. */
  includeStart(startTimeMs: number): this {
    if (!this.finished)
      this.startedAtMs = Math.min(this.startedAtMs, auditTimestamp(startTimeMs));
    return this;
  }
  /** Ignore invalid or excess indexes so audit metadata cannot interrupt the caller. */
  index(key: string, value: string | undefined): this {
    if (this.finished) return this;
    if (
      isSystemIndex(key) ||
      !isValidText(key, 128) ||
      !isValidText(value) ||
      (!this.indexed.has(key) && this.indexed.size >= MAX_CUSTOM_AND_HTTP_INDEXES)
    ) {
      this.client.diagnostic('invalid_index');
      return this;
    }
    this.indexed.set(key, value);
    return this;
  }
  /** @internal Index the first incoming HTTP exchange seen by the helper. */
  indexIncomingHttp(path: string, method: string, status: number): void {
    if (this.finished || this.httpIndexes) return;
    const indexes: AuditIndexedKeyValue[] = [];
    if (isValidText(path)) indexes.push({ key: 'requestUri', value: path });
    if (isValidText(method)) indexes.push({ key: 'httpMethod', value: method });
    if (Number.isInteger(status) && status >= MIN_JAVA_INT && status <= MAX_JAVA_INT) {
      indexes.push(integerIndex(HTTP_STATUS_INDEX, status));
    }
    this.httpIndexes = indexes;
    if (indexes.length < 3) this.client.diagnostic('invalid_index');
  }
  private buildIndexes(durationMs: number) {
    const httpIndexes = this.httpIndexes ?? [];
    const custom = Array.from(this.indexed, ([key, value]) => ({ key, value }))
      .filter(({ key }) => !httpIndexes.some((index) => index.key === key));
    const remaining = MAX_CUSTOM_AND_HTTP_INDEXES - httpIndexes.length;
    return {
      indexedKeyValues: [
        ...httpIndexes,
        ...custom.slice(0, remaining),
        durationIndex(durationMs),
        { key: TRACE_ID_INDEX, value: this.requestId },
      ],
      limitExceeded: custom.length > remaining,
    };
  }
  /** Reserve capacity before adding events; essential admission still obeys the total limits. */
  reserveEssential(events: number, bytes: number): this {
    if (this.finished || this.count) throw new Error('Reserve audit capacity before events');
    this.reservedEvents = Math.min(boundedInteger(events, 0, 10000), this.maxEvents);
    this.reservedBytes = Math.min(boundedInteger(bytes, 0, 1048576), this.eventByteLimit);
    return this;
  }
  private drop(type: string): false {
    this.truncated++;
    const key = this.droppedByType.has(type) || this.droppedByType.size < 16 ? type : '_other';
    this.droppedByType.set(key, (this.droppedByType.get(key) ?? 0) + 1);
    return false;
  }
  event(type: string, event: AuditEvent): this {
    this.tryEvent(type, event);
    return this;
  }
  /** Returns false for invalid or oversized metadata without interrupting the caller. */
  tryEvent(type: string, event: AuditEvent, essential = false): boolean {
    return this.addEvent(type, event, essential, false);
  }
  /** Validate event metadata strictly, while retaining the usual capacity limits. */
  eventStrict(type: string, event: AuditEvent): this {
    this.addEvent(type, event, false, true);
    return this;
  }
  private eventCountLimitReached(essential: boolean): boolean {
    return (
      this.count >= this.maxEvents ||
      (!essential && this.regularCount >= this.maxEvents - this.reservedEvents)
    );
  }
  private addEvent(type: string, event: AuditEvent, essential: boolean, strict: boolean): boolean {
    if (this.finished) return false;
    let copy: AuditEvent;
    let size: number;
    try {
      text(type, 128);
      if (type === TRUNCATED_EVENT_TYPE) throw new Error('Reserved audit event type');
      if (this.eventCountLimitReached(essential)) return this.drop(type);
      copy = eventCopy(event);
      size = Buffer.byteLength(JSON.stringify(copy)) + Buffer.byteLength(JSON.stringify(type)) + 64;
    } catch (error) {
      if (strict) throw error;
      return this.finished ? false : this.drop('_invalid');
    }
    // Reading event data can invoke an accessor that changes the span during the copy.
    if (this.finished) return false;
    if (
      this.eventCountLimitReached(essential) ||
      this.bytes + size > this.eventByteLimit ||
      (!essential && this.regularBytes + size > this.eventByteLimit - this.reservedBytes)
    )
      return this.drop(type);
    const events = this.groups.get(type) ?? [];
    events.push(copy);
    this.groups.set(type, events);
    this.bytes += size;
    this.count++;
    if (!essential) {
      this.regularCount++;
      this.regularBytes += size;
    }
    return true;
  }
  /** Idempotent. Queues a snapshot without awaiting the transport. */
  finish(endTimeMs = Date.now()): boolean {
    if (this.finished) return false;
    const endMs = Math.max(this.startedAtMs, auditTimestamp(endTimeMs));
    const durationMs = Math.floor(endMs) - Math.floor(this.startedAtMs);
    this.finished = true;
    if (this.truncated)
      this.groups.set(TRUNCATED_EVENT_TYPE, [
        { droppedEvents: this.truncated, droppedByType: Object.fromEntries(this.droppedByType) },
      ]);
    const { indexedKeyValues, limitExceeded } = this.buildIndexes(durationMs);
    const accepted = this.client.submit({
      id: this.id,
      requestId: this.requestId,
      start: this.start,
      end: endMs / 1000,
      indexedKeyValues,
      audits: [...this.groups].map(([type, events]) => ({ type, events })),
    });
    if (limitExceeded) this.client.diagnostic('invalid_index');
    return accepted;
  }
}

/** Bounded, best-effort exporter. It never retries business operations. */
export class AuditClient {
  private readonly context = new AsyncLocalStorage<AuditSpan>();
  private readonly queue: QueuedAuditRecord[] = [];
  private readonly identity: Pick<
    AuditReport,
    'domain' | 'env' | 'appId' | 'hostname' | 'artifact' | 'version'
  >;
  private readonly maxQueueSize: number;
  private readonly maxReportBytes: number;
  private readonly maxEvents: number;
  private readonly reportEnvelopeBytes: number;
  private worker?: Promise<void>;
  private inFlight = false;
  private accepting = true;
  private closing?: Promise<void>;
  private counters = { accepted: 0, sent: 0, failed: 0, dropped: 0 };
  constructor(private readonly options: AuditClientOptions) {
    this.identity = {
      domain: text(options.domain, 128),
      env: text(options.env, 128),
      appId: text(options.appId, 128),
      hostname: text(options.hostname ?? hostname(), 256),
      artifact: text(options.artifact ?? options.appId, 256),
      version: options.version === undefined || options.version === '' ? '' : text(options.version),
    };
    this.maxQueueSize = boundedInteger(options.maxQueueSize ?? 100, 1, 10000);
    this.maxReportBytes = boundedInteger(options.maxReportBytes ?? 262144, 4096, 1048576);
    this.maxEvents = boundedInteger(options.maxEvents ?? 1000, 1, 10000);
    this.reportEnvelopeBytes = this.measureReportEnvelope();
  }
  start(input: AuditStart = {}): AuditSpan {
    const requestId = this.readStartField(input, 'requestId');
    const validRequestId =
      isValidText(requestId) && this.requiredReportBytes(requestId) <= this.maxReportBytes;
    if (requestId !== undefined && !validRequestId) this.diagnostic('invalid_request_id');
    const span = new AuditSpan(
      this,
      validRequestId ? requestId : randomUUID(),
      this.maxEvents,
      this.maxReportBytes,
      input.startTimeMs,
    );
    this.addStartIndexes(span, this.readStartField(input, 'indexed'));
    return span;
  }
  private readStartField<Key extends keyof AuditStart>(
    input: AuditStart,
    key: Key,
  ): AuditStart[Key] | undefined {
    try {
      return input[key];
    } catch {
      this.diagnostic(START_FIELD_DIAGNOSTICS[key]);
      return undefined;
    }
  }
  private addStartIndexes(span: AuditSpan, indexed: AuditStart['indexed']): void {
    if (!indexed) return;
    let keys: string[];
    try {
      keys = Object.keys(indexed);
    } catch {
      this.diagnostic('invalid_index');
      return;
    }
    for (const key of keys) {
      try {
        span.index(key, indexed[key]);
      } catch {
        this.diagnostic('invalid_index');
      }
    }
  }
  current(): AuditSpan | undefined {
    return this.context.getStore();
  }
  withSpan<T>(span: AuditSpan, work: () => Promise<T>): Promise<T> {
    return this.context.run(span, work);
  }
  async run<T>(input: AuditStart, work: (span: AuditSpan) => Promise<T>): Promise<T> {
    const requestId = this.readStartField(input, 'requestId');
    const startTimeMs = this.readStartField(input, 'startTimeMs');
    const validStart = startTimeMs === undefined || isAuditTimestamp(startTimeMs);
    if (!validStart) this.diagnostic('invalid_start_time');
    const span = this.start({
      requestId,
      indexed: this.readStartField(input, 'indexed'),
      startTimeMs: validStart ? startTimeMs : undefined,
    });
    return this.context.run(span, async () => {
      try {
        return await work(span);
      } catch (error) {
        // No exception message/stack: these can contain credentials or provider data.
        span.event('sdk.execution', { outcome: 'error' });
        throw error;
      } finally {
        span.finish();
      }
    });
  }
  stats() {
    return { ...this.counters, pending: this.queue.length + (this.inFlight ? 1 : 0) };
  }
  /** @internal Report an audit issue without interrupting the caller. */
  diagnostic(code: Parameters<NonNullable<AuditClientOptions['onDiagnostic']>>[0]) {
    try {
      void Promise.resolve(this.options.onDiagnostic?.(code)).catch(() => {});
    } catch {
      /* Export diagnostics must not break callers. */
    }
  }
  private measureReportEnvelope(): number {
    const envelope = {
      ...this.identity,
      id: '00000000-0000-0000-0000-000000000000',
      requestId: '',
      start: 0,
      end: 0,
      indexedKeyValues: [
        durationIndex(MAX_JAVA_INT),
        { key: TRACE_ID_INDEX, value: '' },
        // A span can record its incoming HTTP status after admitting other events.
        integerIndex(HTTP_STATUS_INDEX, MIN_JAVA_INT),
      ],
      audits: [],
    };
    // Allow the two timestamp placeholders to expand to the longest JSON numbers.
    return Buffer.byteLength(JSON.stringify(envelope)) + 2 * (MAX_JSON_TIMESTAMP_BYTES - 1);
  }
  private requiredReportBytes(requestId: string): number {
    // Replace two empty JSON strings with the encoded ID, including any escapes.
    const extraIdBytes = Buffer.byteLength(JSON.stringify(requestId)) - 2;
    return this.reportEnvelopeBytes + 2 * extraIdBytes;
  }
  /** @internal Reserve the encoded envelope before admitting any event. */
  eventByteBudget(requestId: string, maxBytes: number): number {
    const requiredBytes = this.requiredReportBytes(requestId);
    const reportLimit = Math.min(maxBytes, this.maxReportBytes);
    return Math.max(0, Math.min(reportLimit / 2, reportLimit - requiredBytes));
  }
  /** Internal submission used by AuditSpan. */
  submit(report: Omit<AuditReport, keyof AuditClient['identity']>): boolean {
    if (!this.accepting || this.queue.length + (this.inFlight ? 1 : 0) >= this.maxQueueSize) {
      this.counters.dropped++;
      this.diagnostic(this.accepting ? 'queue_full' : 'client_closed');
      return false;
    }
    try {
      const { id, requestId, start, end, indexedKeyValues, audits } = report;
      const { json, indexesDropped, summaryOmitted } = this.encodeReport({
        ...this.identity,
        id,
        requestId,
        start,
        end,
        indexedKeyValues,
        audits,
      });
      const record: AuditRecord = {
        id,
        key: `${this.identity.domain}-${this.identity.env}-${this.identity.appId}`,
        value: this.options.gzip ? gzipSync(json) : json,
      };
      // Keep the submitter's application context without retaining the SDK span.
      const runInContext = this.context.exit(() => AsyncLocalStorage.snapshot());
      this.queue.push({ record, runInContext });
      this.counters.accepted++;
      this.schedule();
      if (indexesDropped) this.diagnostic('index_budget_exceeded');
      if (summaryOmitted) this.diagnostic('truncation_summary_omitted');
      return true;
    } catch {
      this.counters.dropped++;
      this.diagnostic('report_rejected');
      return false;
    }
  }
  private encodeReport(report: AuditReport): EncodedAuditReport & { summaryOmitted: boolean } {
    const json = Buffer.from(JSON.stringify(report));
    if (json.length <= this.maxReportBytes) {
      return { json, indexesDropped: false, summaryOmitted: false };
    }

    const summaryIndex = report.audits.findIndex(({ type }) => type === TRUNCATED_EVENT_TYPE);
    if (summaryIndex < 0) {
      const encoded = this.fitIndexes(report, json);
      if (encoded) return { ...encoded, summaryOmitted: false };
    } else {
      const audits = [...report.audits];
      const { droppedEvents } = audits[summaryIndex].events[0] ?? {};
      if (typeof droppedEvents === 'number') {
        audits[summaryIndex] = { type: TRUNCATED_EVENT_TYPE, events: [{ droppedEvents }] };
        const compact = this.fitIndexes({ ...report, audits });
        if (compact) return { ...compact, summaryOmitted: false };
      }
      audits.splice(summaryIndex, 1);
      const withoutSummary = this.fitIndexes({ ...report, audits });
      if (withoutSummary) return { ...withoutSummary, summaryOmitted: true };
    }
    throw new Error('Report too large');
  }
  private fitIndexes(
    report: AuditReport,
    json = Buffer.from(JSON.stringify(report)),
  ): EncodedAuditReport | undefined {
    if (json.length <= this.maxReportBytes) return { json, indexesDropped: false };

    const indexes = [...report.indexedKeyValues];
    let remainingBytes = json.length;
    // Keep the system indexes and the numeric HTTP status. Removing an optional
    // tag also removes one comma unless it was the only element of the array.
    for (let i = indexes.length - 1; i >= 0 && remainingBytes > this.maxReportBytes; i--) {
      const tag = indexes[i];
      if (isSystemIndex(tag.key) || (tag.key === HTTP_STATUS_INDEX && tag.valueInteger !== undefined))
        continue;
      remainingBytes -= Buffer.byteLength(JSON.stringify(tag)) + (indexes.length > 1 ? 1 : 0);
      indexes.splice(i, 1);
    }
    if (remainingBytes > this.maxReportBytes) return undefined;
    const trimmed = Buffer.from(JSON.stringify({ ...report, indexedKeyValues: indexes }));
    if (trimmed.length > this.maxReportBytes) return undefined;
    return { json: trimmed, indexesDropped: true };
  }
  private schedule() {
    if (this.worker) return;
    // The same worker can export reports submitted by different requests.
    this.worker = this.context.exit(() =>
      Promise.resolve()
        .then(() => this.drain())
        .finally(() => {
          this.worker = undefined;
          // Submission can happen between drain resolving and this finally callback.
          if (this.queue.length) this.schedule();
        }),
    );
  }
  private async drain() {
    let queued: QueuedAuditRecord | undefined;
    while ((queued = this.queue.shift())) {
      const { record, runInContext } = queued;
      this.inFlight = true;
      try {
        await runInContext(async () => {
          try {
            await this.options.transport.send(record);
            this.counters.sent++;
          } catch {
            this.counters.failed++;
            this.diagnostic('transport_failed');
          }
        });
      } finally {
        this.inFlight = false;
      }
    }
  }
  private async within(task: Promise<unknown>, timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        task.then(
          () => true,
          () => false,
        ),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  async flush(timeoutMs = 5000): Promise<boolean> {
    boundedInteger(timeoutMs, 1, 60000);
    return this.within(this.waitAll(), timeoutMs);
  }
  private async waitAll() {
    while (this.worker) await this.worker;
  }
  /** A timeout does not cancel an in-flight transport call; configure transport timeouts too. */
  async close(timeoutMs = 5000): Promise<boolean> {
    boundedInteger(timeoutMs, 1, 60000);
    this.accepting = false;
    this.closing ??= this.context.exit(async () => {
      await this.waitAll();
      await this.options.transport.close?.();
    });
    return this.within(this.closing, timeoutMs);
  }
}

export { recordIncomingHttp, recordOutgoingHttp, type FilteredHttpExchange } from './http';
