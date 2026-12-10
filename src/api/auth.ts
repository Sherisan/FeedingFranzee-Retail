import { API_BASE } from './base';
import { EGM_WS_URL } from '../net/egmSocket';

// Retail: the game runs on a cabinet and plays off that EGM's credit meter. The EGM's own WebSocket says which
//   cabinet this is (session_initialized — net/egmSocket); the id is then swapped for a session token
//   (POST /api/retail/session). Nothing that needs the token starts before that. An id in the URL (/?egmid=EGM1)
//   is used only when the cabinet socket is turned off (VITE_WEBSOCKET_URL set to an empty value).
// Online: WSB platform launches the game as /?token=<jwt>.
// Dev: `npm run dev` without ?token / ?egmid uses GET /api/dev-token, which mints a random demo player. A deployed
//   build does that only with ?demo — on a cabinet a demo player would show demo credits instead of the machine's.
const params = new URLSearchParams(window.location.search);

/** A query parameter by any of these names, ignoring case (?egmid=, ?egmId=, ?EGM_ID= …). */
function param(...names: string[]): string | null {
  for (const [key, value] of params) if (names.includes(key.toLowerCase()) && value.trim()) return value.trim();
  return null;
}

const urlEgmId = param('egmid', 'egm_id', 'egm');
const urlToken = param('token');
const demoAsked = params.has('demo');

/** The game runs on a cabinet: the EGM id is in the URL, or the EGM's WebSocket will say it. */
export const isRetailLaunch =
  !!urlEgmId || (!urlToken && !demoAsked && !import.meta.env.DEV && !!EGM_WS_URL);

// With the cabinet socket on, only session_initialized names the cabinet.
let egmId: string | null = EGM_WS_URL ? null : urlEgmId;
const egmIdWaiters: ((id: string) => void)[] = [];

/** The cabinet this game runs on (null for an online launch, and on a cabinet until the EGM has said who it is). */
export function getEgmId(): string | null {
  return egmId;
}

/** The EGM's WebSocket named the cabinet. The first id wins. */
export function setEgmIdFromFeed(id: string): void {
  if (egmId || !isRetailLaunch) return;
  egmId = id;
  for (const resolve of egmIdWaiters.splice(0)) resolve(id);
}

function waitForEgmId(): Promise<string> {
  return egmId ? Promise.resolve(egmId) : new Promise((resolve) => egmIdWaiters.push(resolve));
}

// Session tokens last 4 hours; a cabinet runs all day, so a retail token is renewed hourly
// (SignalR asks for a token again on every reconnect).
const RETAIL_REFRESH_MS = 60 * 60 * 1000;
const RETAIL_MAX_AGE_MS = 3.5 * 60 * 60 * 1000;

let cached: string | null = null;
let cachedAt = 0;

async function retailToken(): Promise<string> {
  const age = Date.now() - cachedAt;
  if (cached && age < RETAIL_REFRESH_MS) return cached;
  // A cabinet launch has nothing to play on until the EGM's WebSocket names the machine.
  const id = await waitForEgmId();
  try {
    const res = await fetch(`${API_BASE}/api/retail/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ egmId: id }),
    });
    const body = (await res.json().catch(() => ({}))) as { token?: string; message?: string };
    if (!res.ok || !body.token) throw new Error(body.message ?? `EGM session failed (${res.status})`);
    cached = body.token;
    cachedAt = Date.now();
    return cached;
  } catch (err) {
    // A blip while renewing: keep playing on the current token while it is still valid.
    if (cached && age < RETAIL_MAX_AGE_MS) return cached;
    throw err;
  }
}

export async function getToken(): Promise<string> {
  // Never fall back to a demo player on a cabinet: a failed EGM session must stop play, not hand out credits.
  if (isRetailLaunch) return retailToken();
  if (cached) return cached;

  const fromUrl = urlToken;
  if (fromUrl) {
    cached = fromUrl;
    return fromUrl;
  }

  const res = await fetch(`${API_BASE}/api/dev-token`);
  if (!res.ok) {
    throw new Error('No session token. Launch with ?token=<jwt> or ?egmid=<EGM id>, or run the API in Development mode.');
  }
  const body = (await res.json()) as { token: string };
  cached = body.token;
  return cached;
}