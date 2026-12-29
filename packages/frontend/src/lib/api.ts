export function getDaemonToken(): string {
  const raw = import.meta.env.VITE_DAEMON_API_TOKEN;
  return typeof raw === 'string' ? raw.trim() : '';
}

export function wsUrl(path = '/ws'): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = new URL(`${proto}//${window.location.host}${path}`);
  const token = getDaemonToken();
  if (token) url.searchParams.set('token', token);
  return url.toString();
}

export function apiFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const token = getDaemonToken();
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  return fetch(input, { ...init, headers });
}
