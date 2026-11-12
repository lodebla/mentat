export type ObservedUsage = Partial<Record<'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'reasoning', number>>;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Parse only measurements actually present on the wire, never pi-ai's synthetic defaults. */
export class ProviderUsageObserver {
  private readonly decoder = new TextDecoder();
  private buffer = '';
  private observed: ObservedUsage = {};
  private reportedUsd: number | undefined;

  push(chunk: Uint8Array): void {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() ?? '';
    for (const line of lines) this.line(line);
  }

  finish(): void {
    this.buffer += this.decoder.decode();
    if (this.buffer) this.line(this.buffer);
    this.buffer = '';
  }

  value(): ObservedUsage | undefined {
    return Object.keys(this.observed).length ? this.observed : undefined;
  }
  providerReportedUsd(): number | undefined {
    return this.reportedUsd;
  }


  private line(line: string): void {
    if (!line.startsWith('data:')) return;
    let event: Record<string, unknown> | undefined;
    try { event = record(JSON.parse(line.slice(5).trim())); } catch { return; }
    const usage = record(event?.usage) ?? record(record(event?.message)?.usage) ?? record(record(event?.response)?.usage);
    if (!usage) return;
    const prompt = count(usage.prompt_tokens);
    const reported = usage.cost_usd ?? (usage.cost_currency === 'USD' ? usage.cost : undefined);
    if (typeof reported === 'number' && Number.isFinite(reported) && reported >= 0) this.reportedUsd = reported;
    const input = count(usage.input_tokens);
    const output = count(usage.completion_tokens) ?? count(usage.output_tokens);
    const promptDetails = record(usage.prompt_tokens_details) ?? record(usage.input_tokens_details);
    const cacheRead = count(promptDetails?.cached_tokens) ?? count(usage.prompt_cache_hit_tokens) ?? count(usage.cached_tokens) ?? count(usage.cache_read_input_tokens);
    const cacheWrite = count(promptDetails?.cache_write_tokens) ?? count(usage.cache_creation_input_tokens);
    const reasoning = count(record(usage.completion_tokens_details)?.reasoning_tokens) ?? count(record(usage.output_tokens_details)?.reasoning_tokens);
    if (prompt !== undefined) this.observed.input = Math.max(0, prompt - (cacheRead ?? 0) - (cacheWrite ?? 0));
    else if (input !== undefined) this.observed.input = promptDetails ? Math.max(0, input - (cacheRead ?? 0) - (cacheWrite ?? 0)) : input;
    if (output !== undefined) this.observed.output = output;
    if (cacheRead !== undefined) this.observed.cacheRead = cacheRead;
    if (cacheWrite !== undefined) this.observed.cacheWrite = cacheWrite;
    if (reasoning !== undefined) this.observed.reasoning = reasoning;
  }
}
