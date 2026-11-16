import { diagnosticMeasurement, type DiagnosticMeasurement } from '../../engine/src/diagnostics';
import { TECHNICAL_RETENTION_MS } from '../../engine/src/technical-retention';

export const DIAGNOSTICS_LIMITS = Object.freeze({ capacity: 256, batchSize: 32, measurementsPerRecord: 16, intervalMs: 1_000, timeoutMs: 2_000, sampleRate: 1 });
interface DiagnosticRecord {
  readonly sourceId: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly measurements: readonly DiagnosticMeasurement[];
}
interface DiagnosticsOptions {
  readonly destination: string | null;
  readonly now: () => Date;
  readonly authorize: (sourceId: string) => Promise<boolean>;
}

/** Fixed-size, best-effort copies; source references are never serialized. */
export class DiagnosticsExporter {
  private readonly records: DiagnosticRecord[] = [];
  private readonly destination: string | null;
  private activeTurns = 0;
  private running = false;
  private closed = false;
  private timer?: NodeJS.Timeout;
  private controller?: AbortController;
  private dropped = 0;
  private failedBatches = 0;

  constructor(private readonly options: DiagnosticsOptions) {
    if (options.destination) {
      const url = new URL(options.destination);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) throw new Error('Diagnostics requires a credential-free HTTP(S) destination.');
      if (url.pathname === '/') url.pathname = '/v1/metrics';
      this.destination = url.href;
    } else this.destination = null;
  }

  get statistics() { return { buffered: this.records.length, dropped: this.dropped, failedBatches: this.failedBatches }; }

  start(): void {
    if (this.timer || this.closed || !this.destination) return;
    this.timer = setInterval(() => { void this.flush(); }, DIAGNOSTICS_LIMITS.intervalMs);
    this.timer.unref();
  }

  enterTurn(): void {
    this.activeTurns++;
    this.controller?.abort();
  }
  leaveTurn(): void { this.activeTurns = Math.max(0, this.activeTurns - 1); }

  enqueue(sourceId: string, input: readonly unknown[], createdAt = this.options.now()): void {
    if (this.closed || !this.destination) return;
    if (this.records.length >= DIAGNOSTICS_LIMITS.capacity) { this.dropped++; return; }
    if (!/^[0-9a-f-]{36}$/i.test(sourceId) || !input.length || input.length > DIAGNOSTICS_LIMITS.measurementsPerRecord) return;
    const measurements: DiagnosticMeasurement[] = [];
    for (const value of input) {
      const measurement = diagnosticMeasurement(value);
      if (!measurement) return;
      measurements.push(measurement);
    }
    const timestamp = createdAt.getTime();
    if (!Number.isFinite(timestamp) || timestamp > this.options.now().getTime()) return;
    this.records.push({ sourceId, createdAt: timestamp, expiresAt: timestamp + TECHNICAL_RETENTION_MS, measurements });
  }

  async flush(): Promise<void> {
    if (this.closed || this.running || this.activeTurns || !this.destination || !this.records.length) return;
    this.running = true;
    const controller = new AbortController();
    this.controller = controller;
    try {
      const batch = this.records.slice(0, DIAGNOSTICS_LIMITS.batchSize);
      const authorized: DiagnosticRecord[] = [];
      for (const record of batch) {
        const allowed = record.expiresAt > this.options.now().getTime() && await this.options.authorize(record.sourceId);
        if (controller.signal.aborted) return;
        if (!allowed) {
          this.records.splice(this.records.indexOf(record), 1);
          continue;
        }
        authorized.push(record);
      }
      if (!authorized.length || this.closed || this.activeTurns || controller.signal.aborted) return;
      const metrics = authorized.flatMap((record) => record.measurements.map((measurement) => ({
        name: `mentat.${measurement.metric}`,
        gauge: { dataPoints: [{
          timeUnixNano: `${record.createdAt}000000`, asDouble: measurement.value,
          attributes: [{ key: 'mentat.expires_at_unix_nano', value: { stringValue: `${record.expiresAt}000000` } }],
        }] },
      })));
      const timeout = setTimeout(() => { controller.abort(); }, DIAGNOSTICS_LIMITS.timeoutMs);
      timeout.unref();
      try {
        const response = await fetch(this.destination, {
          method: 'POST', redirect: 'error', signal: controller.signal,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ resourceMetrics: [{ scopeMetrics: [{ scope: { name: 'mentat.diagnostics', version: '1' }, metrics }] }] }),
        });
        await response.body?.cancel();
        if (!response.ok) throw new Error('Collector rejected batch.');
        if (controller.signal.aborted) return;
        for (const record of authorized) this.records.splice(this.records.indexOf(record), 1);
      } finally { clearTimeout(timeout); }
    } catch {
      this.failedBatches++;
    } finally {
      this.controller = undefined;
      this.running = false;
    }
  }
  clear(): void {
    this.controller?.abort();
    this.records.length = 0;
  }

  close(): void {
    this.closed = true;
    clearInterval(this.timer);
    this.controller?.abort();
    this.records.length = 0;
  }
}
