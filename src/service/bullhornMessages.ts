import { captureContactSession, completeUif, contactSessionCurrent, request, selectedUif, withCurrentSession, type ContactSession } from './bullhornAuth';
import { publicField } from './bullhornPayload';
import { logContactId } from '../lib/contactIdentity';
import { showNotification } from '../lib/util';
import { trackSyncMessageLog } from '../lib/analytics';
import { t } from '../i18n';

type Fields = Record<string, any>;

export async function messageSession(binding?: ContactSession | null) {
  if (binding !== undefined) return binding;
  const origin = await selectedUif();
  return origin ? captureContactSession(origin) : null;
}

export function messageKey(binding: ContactSession | null, key: string) {
  return binding ? JSON.stringify(['bullhornMessage', binding.origin, binding.owner, binding.id, key]) : key;
}

export async function currentMessagePage(binding: ContactSession | null, renderId: unknown) {
  const key = messageKey(binding, 'cacheLogPageData');
  const page = (await chrome.storage.local.get(key))[key] as Fields | undefined;
  if (!page || page.messageRenderId !== renderId) return;
  if (binding ? !!renderId && await contactSessionCurrent(binding) : renderId === undefined && !await selectedUif()) return page;
}

function messageField(key: string, value: unknown) {
  if (/download|jwt|credential|api[_-]key|cookie|^uri$|content[_-]uri|binary/i.test(key)) return;
  if (key === 'attachments' && Array.isArray(value)) {
    return value.map(item => ({ type: item?.type, link: ['AudioRecording', 'RenderedDocument'].includes(item?.type) ? item.link : undefined }));
  }
  if (key === 'link' && (typeof value !== 'string' || !/^https:\/\//i.test(value))) return;
  return publicField(key, value);
}

function id(value: unknown) {
  return typeof value === 'string' && !!value.trim() && value !== '__pending__';
}

function mapping(value: unknown): value is Record<string, string> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(id);
}

function validNotice(notice: Fields) {
  return typeof notice.message === 'string' && !!notice.message.trim()
    && ['success', 'warning'].includes(notice.messageType)
    && (notice.ttl == null || (Number.isFinite(notice.ttl) && notice.ttl >= 0))
    && (notice.details == null || (Array.isArray(notice.details) && notice.details.every((detail: Fields) =>
      typeof detail?.title === 'string' && Array.isArray(detail.items) && detail.items.every((item: Fields) =>
        (id(item?.id) || Number.isSafeInteger(item?.id)) && item.type === 'text' && typeof item.text === 'string'))));
}

function warn(notice?: Fields) {
  showNotification({ level: 'warning', message: notice?.message || 'Message logging failed.',
    ttl: notice?.ttl ?? 5000, details: notice?.details });
}

async function post(binding: ContactSession, path: string, body: Fields, notify: boolean,
  validate: (data: Fields) => boolean, apply?: (data: Fields) => Fields): Promise<Fields | undefined> {
  try {
    const { sent, pending } = await withCurrentSession(binding, async ({ token }) => ({
      sent: token,
      pending: request(binding.origin + path, { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        'POST', JSON.stringify(body, messageField)),
    }));
    const response = await pending;
    const text = await response.text();
    const unauthorized = response.status === 400 && ['Please go to Settings and authorize CRM platform', 'Invalid JWT token'].includes(text.trim());
    const data = unauthorized ? {} : JSON.parse(text);
    const revoked = unauthorized || (response.status === 401 && data?.errorCode === 'CRM_SESSION_REVOKED')
      || (response.status === 200 && data?.successful === false && data.errorCode === 'CRM_SESSION_INVALID');
    return await completeUif(binding, sent, response, revoked, () => {
      if (revoked) throw new Error('Expired session');
      const notice = data?.returnMessage;
      const malformed = notice != null && !validNotice(notice);
      if (data?.successful !== true || !validate(data) || malformed) {
        if (notify) warn(!malformed && notice?.messageType === 'warning' ? notice : undefined);
        return;
      }
      return data;
    }, result => result && apply ? apply(result) : {});
  } catch {
    if (notify && await contactSessionCurrent(binding)) warn();
  }
}

export async function writeMessage(binding: ContactSession, input: Fields, fields: Fields, overridingFormat: string[]) {
  const { logInfo, isMain, selectedMessageIds, isShowNotification = true } = input;
  const contactType = input.contactType ?? '';
  const contactName = input.contactName ?? '';
  const contactId = logContactId(input.contactId, 'bullhorn');
  const selection = selectedMessageIds ?? logInfo.selectedMessageIds;
  const selected = selection != null && (!Array.isArray(selection) || selection.length > 0);
  const additionalSubmission = { ...fields, noteActions: fields.noteActions ?? '' };
  const body = { logInfo: { ...logInfo, correspondents: logInfo.correspondents ?? [] },
    contactId, contactType, contactName, additionalSubmission, overridingFormat, selectedMessageIds };
  const result = await post(binding, '/messageLog', body, isShowNotification, data => {
    if (!Array.isArray(data.logIds) || !data.logIds.every((value: unknown) => id(value) || (Number.isSafeInteger(value) && Number(value) > 0))) return false;
    if (selected || data.messageLogs !== undefined) {
      if (!mapping(data.messageLogs)) return false;
      if (selected && JSON.stringify(Object.values(data.messageLogs).sort()) !== JSON.stringify(data.logIds.map(String).sort())) return false;
    }
    return true;
  }, data => {
    const changes: Fields = {};
    const bucket = logInfo.conversationLogId;
    const added = data.logIds.length > 0;
    if (!selected && bucket != null && String(bucket).trim()) {
      changes[messageKey(binding, 'rc-crm-conversation-log-' + bucket)] = { logged: true };
      if (isMain && added) {
        changes[messageKey(binding, 'rc-crm-conversation-pref-' + bucket)] = JSON.parse(JSON.stringify({
          contact: { id: contactId, type: contactType, name: contactName }, additionalSubmission,
        }, messageField));
        trackSyncMessageLog();
      }
    }
    const notice = data.returnMessage;
    if (isShowNotification && notice?.messageType === 'warning') warn(notice);
    else if (isShowNotification && (added || notice)) {
      showNotification({ level: 'success', message: notice?.message ?? t('notifications.success.messageLogAdded'),
        ttl: notice?.ttl ?? 3000, details: notice?.details });
    }
    return changes;
  });
  return !!result;
}

export async function matchMessages(binding: ContactSession, conversationId: string | number, messageIds: unknown[]) {
  const ids = messageIds.map(value => typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '').filter(Boolean);
  if (!ids.length || !String(conversationId).trim()) return;
  const logs: Fields[] = [];
  for (let offset = 0; offset < ids.length; offset += 100) {
    const chunk = ids.slice(offset, offset + 100);
    const result = await post(binding, '/messageLog/match', { conversationId: String(conversationId), messageIds: chunk }, false, data =>
      mapping(data.messageLogs) && Array.isArray(data.logs) && data.logs.length === chunk.length &&
      data.logs.every((row: Fields, index: number) => row?.messageId === chunk[index]
        && (row.contactId == null || typeof row.contactId === 'string')
        && (row.matched === true ? id(row.logId) && row.logId === data.messageLogs[row.messageId]
          : row.matched === false && row.logId === undefined && !Object.hasOwn(data.messageLogs, row.messageId))));
    if (!result) return;
    logs.push(...result.logs);
  }
  return { successful: true, logs, messageLogs: Object.fromEntries(logs.filter(row => row.matched).map(row => [row.messageId, row.logId])) };
}
