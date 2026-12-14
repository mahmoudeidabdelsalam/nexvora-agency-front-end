const WP_GRAPHQL_URL = process.env.WORDPRESS_GRAPHQL_URL as string;

type GraphQLResponse<T> = {
  data?: T;
  errors?: Array<{ message: string; [key: string]: unknown }>;
};

// The static export renders hundreds of pages in parallel workers and almost
// every page asks for the same header, footer and site settings. Without limits
// that is a burst of requests that the CMS host (or a firewall in front of it)
// can throttle or drop, which fails the whole build.
const MAX_ATTEMPTS = 4;
const MAX_CONCURRENT_REQUESTS = 4;
const REQUEST_TIMEOUT_MS = 30_000;
const CACHE_TTL_MS = 5 * 60 * 1000;
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);

/** An error that retrying cannot fix (bad query, GraphQL errors, 4xx other than the above). */
class PermanentError extends Error {}

let activeRequests = 0;
const waiting: Array<() => void> = [];

async function acquireSlot(): Promise<void> {
  if (activeRequests < MAX_CONCURRENT_REQUESTS) {
    activeRequests += 1;
    return;
  }
  // The slot is handed over by releaseSlot(), so the counter stays as it is.
  await new Promise<void>((resolve) => waiting.push(resolve));
}

function releaseSlot(): void {
  const next = waiting.shift();
  if (next) next();
  else activeRequests -= 1;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function backoffMs(attempt: number, retryAfter: string | null): number {
  const seconds = retryAfter ? Number(retryAfter) : NaN;
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 30_000);
  return Math.min(1000 * 2 ** (attempt - 1), 15_000) + Math.random() * 500;
}

/** `fetch failed` hides the real reason in `error.cause` (ECONNRESET, ETIMEDOUT, ENOTFOUND...). */
function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as { cause?: { code?: string; message?: string } }).cause;
  const detail = cause?.code ?? cause?.message;
  return detail ? `${error.message} (${detail})` : error.message;
}

async function requestOnce<T>(
  query: string,
  variables: Record<string, unknown> | undefined,
  next: RequestInit["next"] | undefined
): Promise<{ data?: T; retryAfter?: string | null; error?: Error; retryable: boolean }> {
  await acquireSlot();
  try {
    const res = await fetch(WP_GRAPHQL_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      next,
    });
    const text = await res.text();

    if (!res.ok) {
      return {
        error: new Error(`GraphQL request failed with status ${res.status}: ${text.slice(0, 500)}`),
        retryAfter: res.headers.get("retry-after"),
        retryable: RETRYABLE_STATUS.has(res.status),
      };
    }

    let json: GraphQLResponse<T>;
    try {
      json = JSON.parse(text) as GraphQLResponse<T>;
    } catch {
      // A challenge or error page served with a 200 is worth another try.
      return { error: new Error(`Response was not JSON: ${text.slice(0, 200)}`), retryable: true };
    }

    if (json.errors && json.errors.length > 0) {
      return { error: new PermanentError(`GraphQL errors: ${JSON.stringify(json.errors)}`), retryable: false };
    }
    if (!json.data) {
      return { error: new PermanentError("GraphQL response contained no data."), retryable: false };
    }
    return { data: json.data, retryable: false };
  } catch (error) {
    // Network failure, DNS, TLS, reset or timeout.
    return { error: new Error(describeError(error)), retryable: true };
  } finally {
    releaseSlot();
  }
}

async function execute<T>(
  query: string,
  variables: Record<string, unknown> | undefined,
  next: RequestInit["next"] | undefined
): Promise<T> {
  let lastError: Error | undefined;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const result = await requestOnce<T>(query, variables, next);
    if (result.data !== undefined) return result.data;

    lastError = result.error;
    if (!result.retryable || attempt === MAX_ATTEMPTS) break;

    const wait = backoffMs(attempt, result.retryAfter ?? null);
    console.warn(
      `WP GraphQL attempt ${attempt}/${MAX_ATTEMPTS} failed (${lastError?.message}); retrying in ${Math.round(wait)}ms`
    );
    await sleep(wait);
  }

  throw lastError ?? new Error("Unknown WP GraphQL error");
}

// Identical queries (header, footer, settings) are fetched once per process and
// shared. Only in production builds, so `next dev` always shows fresh content.
const sharedRequests = new Map<string, { promise: Promise<unknown>; at: number }>();

/**
 * Fetch helper for WPGraphQL.
 * Retries transient failures with backoff, limits concurrent requests, and
 * throws on configuration, network or GraphQL errors so the build fails with
 * informative messages instead of silently returning null.
 */
export async function wordpressFetch<T>(
  query: string,
  variables?: Record<string, unknown>,
  next?: RequestInit["next"]
): Promise<T> {
  if (!WP_GRAPHQL_URL) {
    throw new Error("WORDPRESS_GRAPHQL_URL is not configured. Set WORDPRESS_GRAPHQL_URL in your environment.");
  }

  const run = () =>
    execute<T>(query, variables, next).catch((error: unknown) => {
      // Re-throw with clearer context for build-time failures (e.g. TLS errors)
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to fetch from WP GraphQL (${WP_GRAPHQL_URL}): ${message}`);
    });

  if (process.env.NODE_ENV !== "production") return run();

  const key = JSON.stringify([query, variables ?? null]);
  const cached = sharedRequests.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.promise as Promise<T>;

  const promise = run();
  sharedRequests.set(key, { promise, at: Date.now() });
  // A failed request must not be served to the next caller.
  promise.catch(() => {
    if (sharedRequests.get(key)?.promise === promise) sharedRequests.delete(key);
  });
  return promise;
}
