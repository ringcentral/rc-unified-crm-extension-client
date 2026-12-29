import { captureContactSession, completeUif, contactSessionCurrent, request, selectedUif, withCurrentSession, type ContactSession } from './bullhornAuth';
import { showNotification } from '../lib/util';
import { t } from '../i18n';

// The UIF Call Back list. UIF stores the contact reference, status and times only:
// names, phones and notes stay in the extension.
type Data = Record<string, any>;
export type CallbackFields = { contactId?: unknown; contactType?: unknown; status?: string; scheduledAt?: unknown; lastCallAt?: unknown };

const authorizeMessage = 'Please go to Settings and authorize CRM platform';

export class CallbackFailure extends Error {}

// Undefined leaves the legacy backend in charge. An empty id is UIF without a usable session.
export async function callbackSession(): Promise<ContactSession | undefined> {
  const origin = await selectedUif();
  return origin ? captureContactSession(origin) : undefined;
}

// UIF reads a date-time without an offset as UTC, so send an explicit instant.
function instant(value: unknown) {
  const date = new Date(value as string);
  return value && !Number.isNaN(date.getTime()) ? date.toISOString() : value;
}

function serialize({ contactId, contactType, status, scheduledAt, lastCallAt }: CallbackFields) {
  return JSON.stringify({ contactId, contactType, status, scheduledAt: instant(scheduledAt), lastCallAt: instant(lastCallAt) });
}

// A request is sent at most once: there is no idempotency key, so nothing here retries.
async function send(binding: ContactSession, method: string, path: string, fields?: CallbackFields): Promise<Data> {
  const { sent, pending } = await withCurrentSession(binding, async ({ token }) => ({
    sent: token!,
    pending: request(binding.origin + path, {
      Authorization: 'Bearer ' + token, ...(fields ? { 'Content-Type': 'application/json' } : {}),
    }, method, fields && serialize(fields)),
  }));
  const response = await pending;
  const text = await response.text();
  // Every UIF failure is a 400. Only this plain-text answer means the session has ended.
  const expired = response.status === 400 && text.trim() === authorizeMessage;
  let data: Data | undefined;
  try {
    data = JSON.parse(text);
  } catch {
    data = undefined;
  }
  if (!expired && response.status !== 200) throw new CallbackFailure(typeof data?.error === 'string' ? data.error : '');
  return completeUif(binding, sent, response, expired, () => {
    if (data?.successful !== true) throw new CallbackFailure();
    return data;
  });
}

function entryPath(id: unknown) {
  const value = String(id ?? '');
  // An empty or dot segment would address a different route.
  if (!value || value === '.' || value === '..') throw new CallbackFailure('Not found');
  return '/calldown/' + encodeURIComponent(value);
}

export async function listCallbacks(binding: ContactSession, status: string): Promise<Data[]> {
  const { items } = await send(binding, 'GET', '/calldown?' + new URLSearchParams({ status }));
  if (!Array.isArray(items)) throw new CallbackFailure();
  return items;
}

export async function createCallback(binding: ContactSession, fields: CallbackFields): Promise<void> {
  await send(binding, 'POST', '/calldown', fields);
}

export async function updateCallback(binding: ContactSession, id: unknown, fields: CallbackFields): Promise<void> {
  await send(binding, 'PATCH', entryPath(id), fields);
}

export async function deleteCallback(binding: ContactSession, id: unknown): Promise<void> {
  await send(binding, 'DELETE', entryPath(id));
}

// A session that ended while a request was running reports itself; say nothing more about it.
export async function warnCallbackFailure(binding: ContactSession, message: string, error?: unknown): Promise<void> {
  if (!binding.id) {
    showNotification({ level: 'warning', message: t('notifications.warning.connectToCrm'), ttl: 5000 });
    return;
  }
  if (!await contactSessionCurrent(binding)) return;
  const reason = error instanceof CallbackFailure && error.message;
  showNotification({ level: 'warning', message: reason ? `${message}: ${reason}` : message, ttl: 5000 });
}
