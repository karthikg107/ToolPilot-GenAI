export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
export async function api<T>(path: string, data?: unknown): Promise<T> {
  const response = await fetch(path, {
    method: data === undefined ? 'GET' : 'POST', credentials: 'same-origin',
    headers: data === undefined ? {} : { 'content-type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw new ApiError(response.status, result.message ?? `Request failed (${response.status}).`);
  return result as T;
}
export const message = (error: unknown) => error instanceof Error ? error.message : 'The request failed. Please try again.';
export const money = (usd: number) => `$${usd.toFixed(5)}`;
export const duration = (ms: number) => ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
export const date = (value: string) => new Date(value).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** A failed network response can be retried without creating a second task. */
export function requestKey(scope: string): string {
  const storageKey = `toolpilot-request:${scope}`;
  let key = sessionStorage.getItem(storageKey);
  if (!key) { key = crypto.randomUUID(); sessionStorage.setItem(storageKey, key); }
  return key;
}
export function clearRequestKey(scope: string) { sessionStorage.removeItem(`toolpilot-request:${scope}`); }
