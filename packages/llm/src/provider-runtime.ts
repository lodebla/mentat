import {
  normalizeContext,
  type Api,
  type AssistantMessage,
  type FetchFunction,
  type AssistantMessageEvent,
  type Model,
  type Provider,
  type ProviderResponse,
  type ThinkingLevel,
  type Tool,
} from '@earendil-works/pi-ai';
import { ProviderUsageObserver, type ObservedUsage } from './provider-usage';

export interface PiAiInvocationInput {
  readonly provider: Provider;
  readonly model: Model<Api>;
  readonly input: string;
  readonly apiKey?: string;
  readonly silenceTimeoutMs: number;
  readonly signal?: AbortSignal;
  readonly systemPrompt?: string;
  readonly tools?: readonly Tool[];
  readonly reasoning?: ThinkingLevel;
  readonly onEvent?: (event: AssistantMessageEvent) => void;
  readonly onPayload?: (payload: unknown, model: Model<Api>) => unknown | undefined | Promise<unknown | undefined>;
  readonly fetch?: FetchFunction;
  readonly now?: () => Date;
}

export interface PiAiInvocationResult {
  readonly message: AssistantMessage;
  readonly observedUsage?: ObservedUsage;
  readonly providerReportedUsd?: number;
  readonly response?: ProviderResponse;
  readonly firstTokenMs?: number;
  readonly durationMs: number;
}

export class PiAiInvocationError extends Error {
  override readonly name = 'PiAiInvocationError';

  constructor(
    readonly kind: 'silence' | 'cancelled' | 'provider_error' | 'empty_response',
    message: string,
    readonly status?: number,
    readonly retryAfterMs?: number,
    readonly code?: string,
    readonly durationMs?: number,
    readonly firstTokenMs?: number,
    readonly observedUsage?: ObservedUsage,
    readonly providerReportedUsd?: number,
  ) {
    super(message);
  }
}

export function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  if ('code' in error && typeof error.code === 'string') return error.code;
  return 'cause' in error ? errorCode(error.cause) : undefined;
}

function errorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  if ('status' in error && typeof error.status === 'number' && Number.isInteger(error.status) && error.status >= 100 && error.status <= 599) {
    return error.status;
  }
  if ('statusCode' in error && typeof error.statusCode === 'number' && Number.isInteger(error.statusCode) && error.statusCode >= 100 && error.statusCode <= 599) {
    return error.statusCode;
  }
  if ('response' in error && error.response && typeof error.response === 'object' &&
      'status' in error.response && typeof error.response.status === 'number') {
    return error.response.status;
  }
  if ('cause' in error) {
    const causeStatus = errorStatus(error.cause);
    if (causeStatus !== undefined) return causeStatus;
  }
  const message = error instanceof Error
    ? error.message
    : 'message' in error && typeof error.message === 'string'
      ? error.message
      : 'errorMessage' in error && typeof error.errorMessage === 'string'
        ? error.errorMessage
        : undefined;
  if (message !== undefined) {
    const match = /^(?:HTTP[ ]+)?([0-9]{3}):/.exec(message);
    if (match) return Number(match[1]);
  }
  return undefined;
}

function assertUtf8(text: string): void {
  if (new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(text)) !== text) {
    throw new TypeError('Provider input must be valid UTF-8 text.');
  }
}

function retryAfterMilliseconds(response: ProviderResponse | undefined, now: Date): number | undefined {
  const value = response?.headers['retry-after'];
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now.getTime());
}

/** One pi-ai HTTP invocation, bounded by silence rather than a total request duration. */
export async function invokePiAi(input: PiAiInvocationInput): Promise<PiAiInvocationResult> {
  assertUtf8(input.input);
  if (!Number.isFinite(input.silenceTimeoutMs) || input.silenceTimeoutMs <= 0) {
    throw new RangeError('silenceTimeoutMs must be a positive finite number.');
  }
  if (input.signal?.aborted) {
    throw new PiAiInvocationError('cancelled', 'Provider invocation was cancelled.');
  }

  const started = performance.now();
  let firstTokenMs: number | undefined;
  let response: ProviderResponse | undefined;
  let message: AssistantMessage | undefined;
  const usageObserver = new ProviderUsageObserver();
  const controller = new AbortController();
  const abortFromParent = (): void => controller.abort(input.signal?.reason);
  input.signal?.addEventListener('abort', abortFromParent, { once: true });

  try {
    const providerFetch: FetchFunction = async (...args) => {
      const result = await (input.fetch ?? globalThis.fetch)(...args);
      response = { status: result.status, headers: Object.fromEntries(result.headers.entries()) };
      if (!result.body || !result.headers.get('content-type')?.includes('text/event-stream')) return result;
      const body = result.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, stream) {
          usageObserver.push(chunk);
          stream.enqueue(chunk);
        },
        flush() { usageObserver.finish(); },
      }));
      return new Response(body, { status: result.status, statusText: result.statusText, headers: result.headers });
    };
    const stream = input.provider.streamSimple(
      input.model,
      normalizeContext({
        ...(input.systemPrompt === undefined ? {} : { systemPrompt: input.systemPrompt }),
        messages: [{ role: 'user', content: [{ type: 'text', text: input.input }], timestamp: Date.now() }],
        ...(input.tools === undefined ? {} : { tools: [...input.tools] }),
      }),
      {
        ...(input.apiKey === undefined ? {} : { apiKey: input.apiKey }),
        fetch: providerFetch,
        signal: controller.signal,
        maxRetries: 0,
        timeoutMs: 2_147_483_647,
        ...(input.reasoning === undefined ? {} : { reasoning: input.reasoning }),
        onResponse: (value) => { response = value; },
        ...(input.onPayload ? { onPayload: input.onPayload } : {}),
      },
    );
    const iterator = stream[Symbol.asyncIterator]();
    while (true) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const nextEvent = iterator.next();
      const silence = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          controller.abort('silence');
          reject(new PiAiInvocationError('silence', 'Provider exceeded the silence limit.'));
        }, input.silenceTimeoutMs);
      });
      let item: IteratorResult<AssistantMessageEvent>;
      try {
        item = await Promise.race([nextEvent, silence]);
      } finally {
        if (timeout !== undefined) clearTimeout(timeout);
      }
      if (item.done) break;
      input.onEvent?.(item.value);
      if (['text_delta', 'thinking_delta', 'toolcall_delta'].includes(item.value.type) && firstTokenMs === undefined) {
        firstTokenMs = performance.now() - started;
      }
      if (item.value.type === 'done') {
        message = item.value.message;
      } else if (item.value.type === 'error') {
        throw new PiAiInvocationError(
          item.value.reason === 'aborted' ? 'cancelled' : 'provider_error',
          item.value.error.errorMessage ?? 'Provider invocation failed.',
          response?.status ?? errorStatus(item.value.error),
          retryAfterMilliseconds(response, input.now?.() ?? new Date()),
          errorCode(item.value.error),
        );
      }
    }
    if (!message) throw new PiAiInvocationError('empty_response', 'Provider returned no complete response.', response?.status, retryAfterMilliseconds(response, input.now?.() ?? new Date()));
    if (message.stopReason === 'error' || message.stopReason === 'aborted') {
      throw new PiAiInvocationError(
        message.stopReason === 'aborted' ? 'cancelled' : 'provider_error',
        message.errorMessage ?? 'Provider invocation failed.',
        response?.status ?? errorStatus(message),
        retryAfterMilliseconds(response, input.now?.() ?? new Date()),
      );
    }
    return {
      message,
      ...(usageObserver.value() ? { observedUsage: usageObserver.value() } : {}),
      ...(usageObserver.providerReportedUsd() === undefined ? {} : { providerReportedUsd: usageObserver.providerReportedUsd() }),
      ...(response === undefined ? {} : { response }),
      ...(firstTokenMs === undefined ? {} : { firstTokenMs }),
      durationMs: performance.now() - started,
    };
  } catch (error) {
    const durationMs = performance.now() - started;
    if (error instanceof PiAiInvocationError) {
      throw new PiAiInvocationError(error.kind, error.message, error.status, error.retryAfterMs, error.code, durationMs, firstTokenMs, usageObserver.value(), usageObserver.providerReportedUsd());
    }
    if (input.signal?.aborted) {
      throw new PiAiInvocationError(
        'cancelled',
        'Provider invocation was cancelled.',
        response?.status ?? errorStatus(error),
        retryAfterMilliseconds(response, input.now?.() ?? new Date()),
        undefined,
        durationMs,
        firstTokenMs,
        usageObserver.value(),
        usageObserver.providerReportedUsd(),
      );
    }
    const status = response?.status ?? errorStatus(error);
    throw new PiAiInvocationError(
      'provider_error',
      error instanceof Error ? error.message : 'Provider invocation failed.',
      status,
      retryAfterMilliseconds(response, input.now?.() ?? new Date()),
      errorCode(error),
      durationMs,
      firstTokenMs,
      usageObserver.value(),
      usageObserver.providerReportedUsd(),
    );
  } finally {
    input.signal?.removeEventListener('abort', abortFromParent);
  }
}
