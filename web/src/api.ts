export interface User {
  id: string;
  username: string;
  name: string;
  role: 'CENTRE' | 'DISTRICT_OFFICER' | 'QUALITY' | 'STATE';
  centreId?: string;
  centreName?: string;
  districtId?: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export const session = {
  get token() {
    return localStorage.getItem('sp_token');
  },
  get user(): User | null {
    const u = localStorage.getItem('sp_user');
    return u ? (JSON.parse(u) as User) : null;
  },
  set(token: string, user: User) {
    localStorage.setItem('sp_token', token);
    localStorage.setItem('sp_user', JSON.stringify(user));
  },
  clear() {
    localStorage.removeItem('sp_token');
    localStorage.removeItem('sp_user');
  },
};

export async function api<T = any>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
  if (session.token) headers.authorization = `Bearer ${session.token}`;
  let body = init.body;
  if (init.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(init.json);
  }
  const res = await fetch(`/api/${path}`, { ...init, headers, body });
  const text = await res.text();
  const data = text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : undefined;
  if (!res.ok) {
    if (res.status === 401 && session.token && !path.startsWith('identity/auth/login')) {
      session.clear();
      location.href = '/login';
    }
    const e = (data as any)?.error ?? {};
    throw new ApiError(res.status, e.code ?? 'ERROR', e.message ?? `Request failed (${res.status})`, e.details);
  }
  return data as T;
}

export const fmt = (d?: string | null) => (d ? new Date(d).toLocaleString() : '—');
