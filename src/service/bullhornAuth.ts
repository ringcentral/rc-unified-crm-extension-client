import { getManifest } from './manifestService';
import { getRcAccessToken, getRcInfo, showNotification } from '../lib/util';

type Platform = Record<string, any>;
type Session = {
  origin: string;
  owner: string;
  id: string;
  token?: string;
  exchanging?: boolean;
  username?: string;
  tokenUrl?: string;
  apiUrl?: string;
};

const key = 'bullhornUifSession';
const sharedKeys = ['rcUnifiedCrmExtJwt', 'crmUserInfo', 'crmAuthed', 'isAdmin', 'serverSideLoggingToken'];
const discoveryKeys = ['crm_extension_bullhornUsername', 'crm_extension_bullhorn_user_urls'];
const storage = chrome.storage.local;

// Only the build can extend the RC credential trust boundary.
export function uifOrigin(name: string, platform: Platform): string {
  const origin = process.env.BULLHORN_UIF_ORIGIN;
  if (!origin || name !== 'bullhorn' || platform?.auth?.type !== 'oauth'
    || platform.auth.oauth?.adminManaged?.enabled === true) return '';
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' && url.origin === origin ? origin : '';
  } catch {
    return '';
  }
}

function owner(): string {
  return String(JSON.parse(localStorage.getItem('sdk-rc-widgetplatform') ?? '{}')?.owner_id ?? '');
}

async function read(): Promise<Session | undefined> {
  return (await storage.get(key))[key] as Session | undefined;
}

// Serialize storage changes across extension windows. Network requests run outside the lock.
function locked<T>(action: () => Promise<T>): Promise<T> {
  return navigator.locks.request(key, action);
}

export async function resetUif(): Promise<void> {
  if (await read()) await locked(() => storage.remove([key, ...sharedKeys, ...discoveryKeys]));
}

export async function selectedUif(): Promise<string> {
  if (!process.env.BULLHORN_UIF_ORIGIN) return '';
  const info = (await storage.get('platform-info'))['platform-info'] as Platform;
  const manifest = info?.platformName === 'bullhorn' ? await getManifest() as Platform : null;
  return uifOrigin(info?.platformName, manifest?.platforms?.bullhorn);
}

// null means the legacy backend owns authorization. Never restore a session across a switch.
export async function restoreUif(extensionId?: string): Promise<boolean | null> {
  const origin = await selectedUif();
  if (!origin && !await read()) return null;
  return locked(async () => {
    const session = await read();
    if (session && (session.origin !== origin || (owner() && session.owner !== owner())
      || (extensionId != null && session.owner !== String(extensionId)))) {
      await storage.remove([key, ...sharedKeys, ...discoveryKeys]);
      return origin ? false : null;
    }
    if (!origin) return null;
    if (!session) {
      const legacy = await storage.get(sharedKeys);
      if (Object.keys(legacy).length) await storage.remove(sharedKeys);
      return false;
    }
    const connected = !!session.token && session.owner === owner();
    const { crmAuthed } = await storage.get('crmAuthed');
    if (connected !== !!crmAuthed) await storage.set({ crmAuthed: connected });
    return connected;
  });
}

export async function beginUif(origin: string, oauthUrl: string, apiUrl: string): Promise<string> {
  const { crm_extension_bullhornUsername: username } = await storage.get('crm_extension_bullhornUsername');
  if (!owner() || !username || !apiUrl || !/^https:\/\/auth(?:-[a-z0-9]+)*\.bullhornstaffing\.com\/oauth$/.test(oauthUrl)) {
    showNotification({ level: 'warning', message: 'Refresh the Bullhorn page and connect again.' });
    return '';
  }
  const id = crypto.randomUUID();
  await locked(async () => {
    await storage.remove(sharedKeys);
    await storage.set({ [key]: { id, origin, owner: owner(), username, tokenUrl: oauthUrl + '/token', apiUrl } });
  });
  return id;
}

// Bypass shared Axios JWT injection, analytics, response logging and refresh handling.
function request(url: string, headers: Record<string, string>, method = 'GET') {
  return fetch(url, { method, headers, credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(30000) });
}

function notify(message: Platform) {
  showNotification({ level: message.messageType, message: message.message, ttl: message.ttl ?? 3000, details: message.details });
}

export async function finishUif(origin: string, id: string, callbackUri: string, hostname?: string): Promise<boolean> {
  const callback = new URL(callbackUri);
  const extension = (await getRcInfo())?.value?.cachedData?.extensionInfo;
  const pending = await locked(async () => {
    const session = await read();
    if (!origin || origin !== await selectedUif() || !id || session?.id !== id || session.origin !== origin || session.owner !== owner()
      || session.exchanging || session.token || (extension?.id != null && String(extension.id) !== session.owner)
      || callback.origin + callback.pathname !== 'https://ringcentral.github.io/ringcentral-embeddable/redirect.html'
      || !callback.searchParams.get('code') || callback.searchParams.get('state') !== 'platform=bullhorn') {
      throw new Error('Invalid Bullhorn authorization');
    }
    await storage.set({ [key]: { ...session, exchanging: true } });
    return session;
  });
  const { username, tokenUrl, apiUrl } = pending;
  const params = new URLSearchParams({ callbackUri, username, tokenUrl, apiUrl });
  if (hostname) params.set('hostname', hostname);
  if (extension?.account?.id != null) params.set('rcAccountId', extension.account.id);
  if (extension?.id != null) params.set('rcExtensionId', extension.id);
  const token = getRcAccessToken();
  const response = await request(origin + '/oauth-callback?' + params, token ? { 'X-RC-Access-Token': token } : {});
  const data = await response.json();
  return locked(async () => {
    if ((await read())?.id !== id || pending.owner !== owner() || origin !== await selectedUif()) return false;
    if (!response.ok || data.successful !== true || typeof data.jwtToken !== 'string' || !data.jwtToken.trim()) {
      await storage.remove(key);
      notify(data.returnMessage ?? { messageType: 'warning', message: data.error || 'Failed to authorize Bullhorn.' });
      return false;
    }
    await storage.set({
      [key]: { origin, id, owner: pending.owner, token: data.jwtToken },
      crmUserInfo: { name: data.name }, crmAuthed: true,
    });
    if (data.returnMessage) notify(data.returnMessage);
    return true;
  });
}

// Only the window that invalidates the current token should start a reconnect.
export async function disconnectIfUifInvalid(origin: string): Promise<boolean> {
  const session = await read();
  if (!session?.token || session.origin !== origin || session.owner !== owner() || origin !== await selectedUif()) return false;
  let response: Response;
  let success: boolean;
  try {
    response = await request(origin + '/authValidation', { Authorization: 'Bearer ' + session.token });
    if (!response.ok && ![400, 401].includes(response.status)) return false;
    success = response.ok && (await response.json()).successful;
  } catch {
    return false;
  }
  return locked(async () => {
    const current = await read();
    if (current?.id !== session.id || current.token !== session.token || current.owner !== owner()
      || origin !== await selectedUif()) return false;
    if (success === false) {
      await storage.remove([key, ...sharedKeys]);
      return true;
    }
    const token = response.headers.get('x-refreshed-jwt-token');
    if (success === true && token?.trim()) await storage.set({ [key]: { ...current, token } });
    return false;
  });
}

export async function logoutUif(origin: string, show: boolean): Promise<void> {
  const session = await locked(async () => {
    const current = await read();
    await storage.remove([key, ...sharedKeys, ...discoveryKeys]);
    return current;
  });
  if (!session?.token || session.origin !== origin || session.owner !== owner() || origin !== await selectedUif()) return;
  try {
    const response = await request(origin + '/unAuthorize', { Authorization: 'Bearer ' + session.token }, 'POST');
    const data = await response.json();
    if (!response.ok) throw new Error();
    if (show) notify(data.returnMessage ?? data);
  } catch {
    if (show) showNotification({ level: 'warning', message: 'Disconnected locally. Bullhorn logout failed.' });
  }
}
