// Supabase Edge Runtime global: keeps the worker alive until the promise
// settles, after the response has already been sent.
declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void } | undefined;

/**
 * Run work the caller shouldn't wait for (push notifications etc.) after the
 * response is sent. Failures are logged, never thrown.
 */
export function runInBackground(label: string, task: () => Promise<unknown>): void {
  const promise = task().catch((e) => console.error(`[background] ${label} failed:`, e));
  if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(promise);
}
