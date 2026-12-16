const KEY = 'session';

export const loadSession = () => JSON.parse(localStorage.getItem(KEY) || 'null');
export const saveSession = (session) =>
  session ? localStorage.setItem(KEY, JSON.stringify(session)) : localStorage.removeItem(KEY);

export async function api(path, body) {
  const token = loadSession()?.token;
  const reply = await fetch(`/api${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      ...(body && { 'Content-Type': 'application/json' }),
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    body: body && JSON.stringify(body),
  });
  const data = await reply.json().catch(() => null);
  if (reply.status === 401 && token) {
    // The login has expired: start again at the login page.
    saveSession(null);
    window.location.reload();
  }
  if (!reply.ok) throw new Error(data?.error || `Request failed (${reply.status})`);
  return data;
}
