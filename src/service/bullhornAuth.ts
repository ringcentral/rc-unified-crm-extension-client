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

// Serialize storage changes across extension windows. Never await network I/O under the lock.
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
function request(url: string, headers: Record<string, string>, method = 'GET', body?: string) {
  return fetch(url, { method, headers, body, credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(30000) });
}

type ContactSession = Pick<Session, 'origin' | 'owner' | 'id'>;

export async function captureContactSession(origin: string): Promise<ContactSession> {
  const initialOwner = owner();
  const session = await read();
  return { origin, owner: initialOwner, id: session && usableSession(session, origin) ? session.id : '' };
}

function matchesBinding(binding: ContactSession, session: Session): boolean {
  return !!binding.id && binding.id === session?.id && binding.owner === session.owner && usableSession(session, binding.origin);
}

export async function contactSessionCurrent(binding: ContactSession): Promise<boolean> {
  return binding.origin === await selectedUif() && matchesBinding(binding, await read());
}

type ContactResult = {
  successful: boolean;
  contact?: Platform[];
  returnMessage?: Platform;
  errorCode?: string;
  rejected?: boolean;
};

// Keep the widget follow-up local to this window and OAuth attempt. The shared
// legacy phone caches have no owner or session information.
type ContactTask = { active: number; queued?: { created: boolean; id: string; result: ContactResult } };
const contactTasks = new Map<string, ContactTask>();

export async function matchUifContact(origin: string, params: URLSearchParams, triggerWidget: boolean,
  widgetMatch = false, binding?: ContactSession): Promise<ContactResult> {
  const phone = params.get('phoneNumber');
  // A refresh supersedes outstanding lookups for this phone. Concurrent
  // automatic lookups can still complete independently.
  const force = params.get('isForceRefreshAccountData') === 'true';
  const previous = contactTasks.get(phone);
  const preserveCreation = !triggerWidget && previous?.queued?.created;
  const task: ContactTask = previous && (!force || preserveCreation) ? previous : { active: 0 };
  task.active++;
  contactTasks.set(phone, task);
  try {
    return await contactRequest(origin, phone, triggerWidget, { params, task, widgetMatch }, binding);
  } catch {
    // Network, timeout and decoding failures do not invalidate OAuth.
    return { successful: false };
  } finally {
    task.active--;
    if (!task.active && !task.queued && contactTasks.get(phone) === task) contactTasks.delete(phone);
  }
}

type Creation = { phoneNumber: string; newContactName: string; newContactType: string; additionalSubmission: { status?: unknown } };

export async function createUifContact(origin: string, creation: Creation, binding?: ContactSession): Promise<ContactResult> {
  try {
    return await contactRequest(origin, creation.phoneNumber, true, { creation }, binding);
  } catch {
    // A failed response may follow a committed write. Never replay it.
    return { successful: false };
  }
}

function usableSession(session: Session, origin: string): boolean {
  return session.origin === origin && !!session.owner?.trim() && session.owner === owner()
    && !session.exchanging && typeof session.token === 'string' && !!session.token.trim();
}

async function contactRequest(origin: string, phone: string, triggerWidget: boolean,
  input: { params: URLSearchParams; task: ContactTask; widgetMatch: boolean } | { creation: Creation }, binding?: ContactSession): Promise<ContactResult> {
  const task = 'task' in input ? input.task : undefined;
  const attempt = binding ? binding.id : (await read())?.id;
  if (typeof attempt !== 'string' || !attempt.trim() || (task && origin !== await selectedUif())) {
    return { successful: false, rejected: true };
  }
  // Selection can overlap logout or reauthorization. Validate and use the
  // current token in one critical section, releasing the lock before waiting.
  const dispatch = await locked(async () => {
    if ('creation' in input && origin !== await selectedUif()) return { successful: false };
    const session = await read();
    if (session?.id !== attempt || !usableSession(session, origin) || (binding && !matchesBinding(binding, session))) {
      return { successful: false, rejected: true };
    }
    const headers = { Authorization: 'Bearer ' + session.token };
    if ('creation' in input) {
      return { session, pending: request(origin + '/contact', {
        ...headers, 'Content-Type': 'application/json',
      }, 'POST', JSON.stringify(input.creation)) };
    }
    if (contactTasks.get(phone) !== task) return { successful: false };
    if (input.widgetMatch && !triggerWidget && task.queued?.id === session.id) {
      const { result } = task.queued;
      delete task.queued;
      return result;
    }
    return { session, pending: request(origin + '/contact?' + input.params, headers) };
  });
  if (!('pending' in dispatch)) return dispatch;

  const { session, pending } = dispatch;
  const response = await pending;
  const body = await response.text();
  let result: ContactResult;
  if (response.status === 400 && body.trim() === 'Please go to Settings and authorize CRM platform') {
    result = { successful: false, rejected: true };
  } else {
    const data = JSON.parse(body);
    let contact: Platform[] | undefined;
    if (response.status === 200 && data?.successful === true) {
      if ('creation' in input) {
        const { id, name, additionalInfo } = data.contact ?? {};
        const validId = typeof id === 'number' ? Number.isSafeInteger(id) && id > 0
          : typeof id === 'string' && !!id.trim() && id !== 'createNewContact';
        if (validId && typeof name === 'string' && !Array.isArray(data.contact)) {
          contact = [{ id, name, additionalInfo: additionalInfo ?? null, type: input.creation.newContactType, phone }];
        }
      } else if (Array.isArray(data.contact) && data.contact.every(row => row?.id != null)) {
        contact = data.contact;
      }
    }
    result = {
      successful: !!contact,
      contact,
      returnMessage: 'creation' in input && !contact && data?.successful !== false ? undefined : data?.returnMessage,
      errorCode: data?.errorCode,
    };
  }
  return locked(async () => {
    const current = await read();
    if (origin !== await selectedUif() || (task && contactTasks.get(phone) !== task)
      || current?.id !== session.id || current.owner !== session.owner || !usableSession(current, origin)) {
      return { successful: false };
    }
    if (result.successful) {
      const token = response.headers.get('x-refreshed-jwt-token');
      if (token?.trim() && current.token === session.token) await storage.set({ [key]: { ...current, token } });
      if (task && contactTasks.get(phone) !== task) return { successful: false };
      if (triggerWidget) {
        // A committed creation supersedes all older lookups, including in-flight GETs.
        const target = task ?? { active: 0 };
        contactTasks.set(phone, target);
        target.queued = { created: !task, id: session.id, result: structuredClone(result) };
        setTimeout(() => {
          if (!target.active && contactTasks.get(phone) === target) contactTasks.delete(phone);
        }, 30000);
      }
    }
    return result;
  });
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
