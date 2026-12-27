const tokenKey = (scope = 'customer') => `dellivery_token_${scope}`;
const userKey = (scope = 'customer') => `dellivery_user_${scope}`;

export function getSession(scope = 'customer') {
  try {
    const token = sessionStorage.getItem(tokenKey(scope));
    const userRaw = sessionStorage.getItem(userKey(scope));
    return token && userRaw ? { token, user: JSON.parse(userRaw) } : null;
  } catch {
    return null;
  }
}

export function setSession(scope, token, user) {
  sessionStorage.setItem(tokenKey(scope), token);
  sessionStorage.setItem(userKey(scope), JSON.stringify(user));
}

export function clearSession(scope = 'customer') {
  sessionStorage.removeItem(tokenKey(scope));
  sessionStorage.removeItem(userKey(scope));
}

export async function apiFetch(path, { method = 'GET', body, scope } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (scope) {
    const sess = getSession(scope);
    if (sess?.token) headers.Authorization = `Bearer ${sess.token}`;
  }
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  const res = await fetch(`/api${cleanPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || 'Request failed. Please try again.');
    err.status = res.status;
    throw err;
  }
  return data;
}

// Keep backward-compatible helper used by AuthModal
export async function api(path, body) {
  return apiFetch(path, { method: 'POST', body });
}

export function formatIstTime(iso) {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return String(iso);
  }
}

export function formatAge(iso) {
  if (!iso) return '—';
  const mins = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60000));
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `${hrs}h ${mins % 60}m ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}
