const fetchImpl: typeof globalThis.fetch = globalThis.fetch;

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36';
const DEFAULT_RETRY = 4;
const REQUEST_TIMEOUT_MS = 15000;
const MAX_RETRY_WAIT_MS = 30000;
const RETRY_SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'TRACE', 'PUT', 'DELETE']);

/**
 * Whether a body-read failure for this method is safe to retry. Body-read
 * failures happen *after* the server has received (and may have committed) the
 * request, so retrying is only safe for idempotent methods.
 */
function isRetrySafeMethod(method: string | undefined): boolean {
  return RETRY_SAFE_METHODS.has((method ?? 'GET').toUpperCase());
}

class HttpError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

/**
 * Optional TLS fingerprint (JA3/JA4 impersonation) passed through to Bun's
 * native `fetch(url, { tls })`. Only supported when running under Bun >= 1.4.1;
 * it is ignored on other runtimes.
 */
export interface BunTlsFingerprint {
  ja3?: string;
  grease?: boolean;
  permuteExtensions?: boolean;
  certificateCompression?: string[];
}

interface FetchURLOptions {
  customHeaders?: Record<string, string>;
  returnText?: boolean;
  userAgent?: string;
  method?: string;
  skipBody?: boolean;
  body?: string;
  retry?: number;
  captureResponse?: (response: Response) => void;
  tls?: BunTlsFingerprint;
  retryableStatus?: (status: number) => boolean;
  retryNonIdempotentBodyFailures?: boolean;
}

/**
 * Default retry policy. Retries responses that indicate a temporary condition
 * (request timeout, rate limiting, and most 5xx) and fails fast on responses
 * that indicate a persistent failure (most 4xx, 501, 505).
 */
export function isTransientStatus(status: number): boolean {
  if (status === 408 || status === 425 || status === 429) return true;
  if (status === 501 || status === 505) return false;
  return status >= 500 && status <= 599;
}

function getRetryAfterMs(response: Response): number | null {
  const header = response.headers.get('retry-after');
  if (!header) return null;
  const trimmed = header.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(trimmed);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return null;
}

function nextDelayMs(attempt: number, response?: Response): number {
  if (response) {
    const retryAfter = getRetryAfterMs(response);
    if (retryAfter !== null) return retryAfter;
  }
  return Math.pow(2, attempt) * 1000;
}

function isTimeoutError(err: unknown): boolean {
  return err instanceof DOMException && (err.name === 'AbortError' || err.name === 'TimeoutError');
}

/**
 * True when the current runtime supports Bun's native `fetch` TLS fingerprint
 * options (`tls.ja3`, `grease`, `permuteExtensions`, ...). These landed in
 * Bun 1.4.1, so versions below that (or non-Bun runtimes) are not supported.
 */
export function supportsBunTlsFingerprint(): boolean {
  if (typeof Bun === 'undefined' || typeof Bun.version !== 'string') return false;
  const parts = Bun.version.split('.').map((n) => parseInt(n, 10) || 0);
  if (parts[0] > 1) return true;
  if (parts[0] < 1) return false;
  if (parts[1] > 4) return true;
  if (parts[1] < 4) return false;
  return parts[2] >= 1;
}

/**
 * Sleeps for `delayMs`, unless that exceeds `MAX_RETRY_WAIT_MS`, in which case
 * it invokes `onExceeded` instead. Callers pass a `() => never` callback so the
 * control flow (and TS narrowing) knows an over-budget wait is fatal.
 */
async function boundedWait(delayMs: number, onExceeded: () => never): Promise<void> {
  if (delayMs > MAX_RETRY_WAIT_MS) {
    onExceeded();
  }
  await new Promise((resolve) => setTimeout(resolve, delayMs));
}

/**
 * Converts a transport error into the error we surface: a timeout gets a clear
 * message, anything else is rethrown as-is. Always throws.
 */
function rethrowFetchError(err: unknown, url: string): never {
  if (isTimeoutError(err)) {
    throw new Error(`Request timed out after ${REQUEST_TIMEOUT_MS}ms: ${url}`);
  }
  throw err;
}

/* eslint-disable preserve-caught-error */
export async function fetchURL(
  url: string,
  options: FetchURLOptions = { method: 'GET', retry: DEFAULT_RETRY },
): Promise<string | unknown> {
  const maxAttempts = (options.retry ?? DEFAULT_RETRY) + 1;
  const isRetryable = options.retryableStatus ?? isTransientStatus;
  const retryBodyFailures =
    options.retryNonIdempotentBodyFailures ?? isRetrySafeMethod(options.method);

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let responseReceived = false;
    try {
      const headers: Record<string, string> = {
        'User-Agent': options.userAgent || DEFAULT_USER_AGENT,
        ...options.customHeaders,
      };

      const init: RequestInit & Record<string, unknown> = {
        method: options.method,
        headers,
        body: options.body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        keepalive: false,
      };

      // Bun-specific TLS fingerprint (only applies under Bun >= 1.4.1).
      if (options.tls && supportsBunTlsFingerprint()) {
        init.tls = options.tls;
      }

      const response = await fetchImpl(url, init as RequestInit);

      options.captureResponse?.(response);

      if (!response.ok) {
        const transient = isRetryable(response.status);
        const hasAttemptsLeft = attempt < maxAttempts - 1;

        if (transient && hasAttemptsLeft) {
          const delay = nextDelayMs(attempt, response);
          await response.body?.cancel().catch(() => {});
          await boundedWait(delay, () => {
            throw new HttpError(
              `Retry wait ${delay}ms exceeds budget ${MAX_RETRY_WAIT_MS}ms for ${url}`,
              response.status,
            );
          });
          continue;
        }

        await response.body?.cancel().catch(() => {});
        throw new HttpError(`Failed to fetchURL ${url}: ${response.status}`, response.status);
      }

      responseReceived = true;

      if (options?.skipBody) {
        await response.body?.cancel().catch(() => {});
        return response;
      }

      if (options?.returnText === false) {
        return await response.json();
      }

      return await response.text();
    } catch (err) {
      if (err instanceof HttpError) {
        throw err;
      }

      // A malformed JSON payload is a persistent failure of this response, not
      // a transient transport problem; don't burn retries on it.
      if (err instanceof SyntaxError) {
        throw err;
      }

      if (responseReceived && !retryBodyFailures) {
        rethrowFetchError(err, url);
      }

      if (attempt === maxAttempts - 1) {
        rethrowFetchError(err, url);
      }

      const delay = nextDelayMs(attempt);
      await boundedWait(delay, () => rethrowFetchError(err, url));
    }
  }

  throw new Error(`Failed to fetch ${url} after ${maxAttempts} attempts`);
}

export class ReaderStream {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private decoder = new TextDecoder();

  constructor(reader: ReadableStreamDefaultReader<Uint8Array>) {
    this.reader = reader;
  }

  async readChunk(): Promise<{ done: boolean; value: string }> {
    const result = await this.reader.read();
    if (result.done) {
      const remaining = this.decoder.decode();
      return { done: true, value: remaining };
    }
    return { done: false, value: this.decoder.decode(result.value, { stream: true }) };
  }

  async cancel(): Promise<void> {
    await this.reader.cancel().catch(() => {});
  }
}

export async function fetchURLStream(
  url: string,
  options: {
    customHeaders?: Record<string, string>;
    userAgent?: string;
    method?: string;
    body?: string;
    retry?: number;
    tls?: BunTlsFingerprint;
    retryableStatus?: (status: number) => boolean;
    retryNonIdempotentBodyFailures?: boolean;
  } = { method: 'GET', retry: 0 },
): Promise<ReaderStream> {
  const maxAttempts = (options.retry ?? 0) + 1;
  const isRetryable = options.retryableStatus ?? isTransientStatus;
  const retryBodyFailures =
    options.retryNonIdempotentBodyFailures ?? isRetrySafeMethod(options.method);

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let responseReceived = false;
    try {
      const headers: Record<string, string> = {
        'User-Agent': options.userAgent || DEFAULT_USER_AGENT,
        ...options.customHeaders,
      };

      const init: RequestInit & Record<string, unknown> = {
        method: options.method,
        headers,
        body: options.body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        keepalive: false,
      };

      // Bun-specific TLS fingerprint (only applies under Bun >= 1.4.1).
      if (options.tls && supportsBunTlsFingerprint()) {
        init.tls = options.tls;
      }

      const response = await fetchImpl(url, init as RequestInit);

      if (!response.ok) {
        const transient = isRetryable(response.status);
        const hasAttemptsLeft = attempt < maxAttempts - 1;

        if (transient && hasAttemptsLeft) {
          const delay = nextDelayMs(attempt, response);
          await response.body?.cancel().catch(() => {});
          await boundedWait(delay, () => {
            throw new HttpError(
              `Retry wait ${delay}ms exceeds budget ${MAX_RETRY_WAIT_MS}ms for ${url}`,
              response.status,
            );
          });
          continue;
        }

        await response.body?.cancel().catch(() => {});
        throw new HttpError(`Failed to fetchStream ${url}: ${response.status}`, response.status);
      }

      responseReceived = true;

      if (!response.body) {
        throw new HttpError(`No response body for ${url}`, response.status);
      }

      return new ReaderStream(response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>);
    } catch (err) {
      if (err instanceof HttpError) {
        throw err;
      }

      if (responseReceived && !retryBodyFailures) {
        rethrowFetchError(err, url);
      }

      if (attempt === maxAttempts - 1) {
        rethrowFetchError(err, url);
      }

      const delay = nextDelayMs(attempt);
      await boundedWait(delay, () => rethrowFetchError(err, url));
    }
  }

  throw new Error(`Failed to fetch ${url} after ${maxAttempts} attempts`);
}
