import { createClient } from '@supabase/supabase-js';

// Supabase project configuration (replace with your project's URL & anon key if needed)
export const SUPABASE_URL = 'https://qoaxujrwqcvshxitbyni.supabase.co';
export const SUPABASE_ANON_KEY = 'sb_publishable_9wRjh1hl29rChCc1yFCU7w_ri9UD-kK';

const SUPABASE_REQUEST_TIMEOUT_MS = 8000;
const SUPABASE_UPLOAD_TIMEOUT_MS = 30000;

const getRequestTimeoutMs = (input: RequestInfo | URL, init?: RequestInit): number => {
  const url =
    typeof input === 'string'
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;
  const method = (init?.method || 'GET').toUpperCase();
  const bodyLength = typeof init?.body === 'string' ? init.body.length : 0;

  if (
    bodyLength > 32768 ||
    (url.includes('/rest/v1/field_records') &&
      (method === 'POST' || method === 'PATCH' || method === 'PUT'))
  ) {
    return SUPABASE_UPLOAD_TIMEOUT_MS;
  }

  return SUPABASE_REQUEST_TIMEOUT_MS;
};

/**
 * Validates that real Supabase credentials are configured and non-empty.
 */
export const isSupabaseConfigured = (): boolean => {
  const url = SUPABASE_URL.trim();
  const key = SUPABASE_ANON_KEY.trim();

  return (
    url.startsWith('https://') &&
    url.length > 'https://'.length &&
    !url.includes('YOUR_PROJECT_ID') &&
    key.length > 0 &&
    !key.includes('YOUR_SUPABASE_ANON_PUBLIC_KEY')
  );
};

/**
 * Classifies network, DNS, and timeout errors returned by fetch or Supabase
 * across React Native (Android/iOS) and Web runtimes.
 */
export const isSupabaseNetworkError = (errorLike: unknown): boolean => {
  if (!errorLike) return false;

  const rawMessage =
    typeof errorLike === 'string'
      ? errorLike
      : (errorLike as { message?: string; name?: string })?.message ||
        (errorLike as { name?: string })?.name ||
        '';

  const msg = rawMessage.toLowerCase();
  return (
    msg.includes('network') ||
    msg.includes('fetch') ||
    msg.includes('abort') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('econnrefused') ||
    msg.includes('enotfound') ||
    msg.includes('offline') ||
    msg.includes('internet')
  );
};

/**
 * Wraps fetch with an AbortController timeout so offline or flaky rural networks
 * fail fast and trigger local fallback instead of hanging indefinitely.
 */
const fetchWithTimeout: typeof fetch = async (input, init) => {
  const controller = new AbortController();
  const externalSignal = init?.signal;
  const onExternalAbort = () => controller.abort();

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timeoutMs = getRequestTimeoutMs(input, init);
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(input, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeoutId);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
};

export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
  },
  global: {
    fetch: fetchWithTimeout,
  },
});

export interface BackendHealthStatus {
  reachable: boolean;
  latencyMs?: number;
  error?: string;
}

/**
 * Lightweight connectivity check against the Supabase `app_users` endpoint.
 */
export const checkBackendHealth = async (): Promise<BackendHealthStatus> => {
  if (!isSupabaseConfigured()) {
    return { reachable: false, error: 'Supabase credentials are not configured.' };
  }

  const start = Date.now();
  try {
    const { error } = await supabase.from('app_users').select('id').limit(1);
    const latencyMs = Date.now() - start;

    if (error) {
      return { reachable: false, latencyMs, error: error.message };
    }
    return { reachable: true, latencyMs };
  } catch (err: any) {
    return {
      reachable: false,
      latencyMs: Date.now() - start,
      error: err?.message || 'Unable to reach Supabase backend.',
    };
  }
};
