import { captureContactSession, completeUif, contactSessionCurrent, request, selectedUif, withCurrentSession, type ContactSession } from './bullhornAuth';
import { syncPreferences } from './bullhornSettings';
import { getRcCallLogIdentity, showNotification } from '../lib/util';
import { resolveVoicemailRecording } from '../lib/voicemail';
import { trackSyncCallLog } from '../lib/analytics';
import { t } from '../i18n';

type Fields = Record<string, any>;
export type CallContext = { callSession?: ContactSession | null };

// Null pins legacy calls in builds that can switch to UIF.
export async function callContext({ callSession }: CallContext = {}): Promise<CallContext> {
  if (callSession !== undefined) return { callSession };
  if (!process.env.BULLHORN_UIF_ORIGIN) return {};
  const origin = await selectedUif();
  return origin ? { callSession: await captureContactSession(origin) } : { callSession: null };
}

export function callKey({ callSession }: CallContext, key: string) {
  return callSession ? JSON.stringify(['bullhornCall', callSession.origin, callSession.owner, callSession.id, key]) : key;
}

export function draftKey(ctx: CallContext, sessionId: string) {
  return ctx.callSession ? callKey(ctx, 'draft-' + sessionId) : sessionId;
}

export async function current({ callSession }: CallContext) {
  return callSession ? contactSessionCurrent(callSession) : !await selectedUif();
}

async function identity() {
  const { extensionNumber, hashedExtensionId } = await getRcCallLogIdentity();
  return { extensionNumber: String(extensionNumber ?? ''), hashedExtensionId: String(hashedExtensionId ?? '') };
}

function validId(id: unknown) {
  return typeof id === 'string' ? !!id.trim() && id !== '0' : typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
}

// Widget records may include RC download URLs and nested media credentials.
function publicField(key: string, value: unknown) {
  if (/token|secret|password|authorization|downloadurl|contenturi|recordingdownloadlink|apikey/i.test(key)) return;
  if (typeof value !== 'string') return value;
  if (/link|uri|url/i.test(key)) return sensitiveUrl(value) ? undefined : value;
  return value.replace(/https?(?::|%(?:25)*3a)[^\s<>"']+/gi, url => sensitiveUrl(url) ? '' : url);
}

function sensitiveUrl(value: string) {
  let url = value;
  for (let i = 0; i < 3; i++) {
    if (/(?:token|authorization|api[_-]?key|signature|password|secret|jwt|sig)=|https?:\/\/[^/\s]+@/i.test(url)) return true;
    if (!/%[0-9a-f]{2}/i.test(url)) return false;
    try { url = decodeURIComponent(url); } catch { return true; }
  }
  return true;
}

async function send(binding: ContactSession, method: string, path: string, body?: Fields,
  validate: (data: Fields) => boolean = () => true, notifySuccess = false): Promise<Fields | undefined> {
  try {
    const { sent, pending } = await withCurrentSession(binding, async session => {
      const sent = session.token;
      const headers: Record<string, string> = { Authorization: 'Bearer ' + sent };
      if (body) headers['Content-Type'] = 'application/json';
      return { sent, pending: request(binding.origin + path, headers, method, JSON.stringify(body, publicField)) };
    });
    const response = await pending;
    const text = await response.text();
    const unauthorized = response.status === 400 && ['Please go to Settings and authorize CRM platform', 'Invalid JWT token'].includes(text.trim());
    const data = unauthorized ? {} : JSON.parse(text);
    const revoked = unauthorized || (response.status === 401 && data?.errorCode === 'CRM_SESSION_REVOKED')
      || (response.status === 200 && data?.successful === false && data.errorCode === 'CRM_SESSION_INVALID');
    return await completeUif(binding, sent, response, revoked, () => {
      if (revoked) throw new Error('Expired session');
      const ok = data?.successful === true && validate(data);
      const notice = data?.returnMessage;
      if (notice?.message && (ok || notice.messageType === 'warning')) {
        showNotification({ level: notice.messageType ?? (ok ? 'success' : 'warning'), message: notice.message,
          ttl: notice.ttl ?? 3000, details: notice.details });
      } else if (data?.successful === false) {
        showNotification({ level: 'warning', message: t('notifications.warning.callLogFailed'), ttl: 5000 });
      } else if (!ok) {
        throw new Error('Invalid call response');
      } else if (notifySuccess) {
        showNotification({ level: 'success', message: t(method === 'PATCH' ? 'notifications.success.callLogUpdated' : 'notifications.success.callLogAdded'), ttl: 3000 });
      }
      return ok ? data : undefined;
    });
  } catch {
    if (await contactSessionCurrent(binding)) {
      showNotification({ level: 'warning', message: t(method === 'PATCH' ? 'notifications.warning.callLogUpdateFailed' : 'notifications.warning.callLogFailed'), ttl: 5000 });
    }
  }
}

export async function readCalls(binding: ContactSession, sessionIds: string | string[], details: boolean) {
  const ids = String(sessionIds ?? '').split(',');
  const callLogs: Fields[] = [];
  const failed = { successful: false, callLogs: [] };
  if (ids.some(id => !id.trim())) return failed;
  const fields = await identity();
  for (let i = 0; i < ids.length; i += 5) {
    const batch = ids.slice(i, i + 5);
    const query = new URLSearchParams({ sessionIds: batch.join(','), requireDetails: String(details === true), ...fields });
    const result = await send(binding, 'GET', '/callLog?' + query, undefined, data =>
      Array.isArray(data.logs) && data.logs.length === batch.length && data.logs.every((row, index) =>
        row?.sessionId === batch[index] && (row.matched === false || (row.matched === true && validId(row.logId)
          && (!details || (row.logData && typeof row.logData === 'object' && !Array.isArray(row.logData)))))));
    if (!result) return failed;
    callLogs.push(...result.logs);
  }
  return { successful: true, callLogs };
}

function submission(fields: Fields = {}) {
  const { noteActions, copyToContactComments, isAssignedToUser, adminAssignedUserRcId, adminAssignedUserRcxAgentId } = fields;
  return { noteActions, copyToContactComments, isAssignedToUser, adminAssignedUserRcId, adminAssignedUserRcxAgentId };
}

export async function createCall(binding: ContactSession, input: Fields) {
  const { logInfo: call, contactId, contactName, contactType, subject, note, aiNote, transcript, activityCompletionReady } = input;
  if (!validId(contactId) || contactId === 'createNewContact' || !validId(call?.sessionId) || !(validId(call.telephonySessionId) || validId(call.id))) {
    if (await contactSessionCurrent(binding)) showNotification({ level: 'warning', message: t('notifications.warning.callLogFailed'), ttl: 5000 });
    return false;
  }
  const key = 'rec-link-' + call.sessionId;
  const state = await chrome.storage.local.get([key, 'userSettings', 'rcAdditionalSubmission']) as Fields;
  const overridingFormat = ['', '2', '3'].map(suffix => state.userSettings?.['overridingPhoneNumberFormat' + suffix]?.value).filter(Boolean);
  const { id, telephonySessionId, source, isConferenceCall, action, direction, from, to, startTime, duration,
    result, voicemail, accountId, legs, ringcx } = call;
  const sessionId = String(call.sessionId);
  const link = call.recording?.link ?? state[key]?.link;
  const resolved = await resolveVoicemailRecording(call);
  const logInfo = { id, sessionId, telephonySessionId, source, isConferenceCall, action, direction, from, to, startTime, duration,
    result, customSubject: subject || call.customSubject, recording: link ? { link } : undefined, voicemail, accountId, legs, ringcx };
  const saved = await send(binding, 'POST', '/callLog', {
    logInfo, contactId, contactName, contactType, note, aiNote, transcript, activityCompletionReady, overridingFormat,
    additionalSubmission: submission({ ...state.rcAdditionalSubmission, ...input.additionalSubmission }),
    voicemailLink: input.voicemailLink ?? resolved.voicemailLink,
    voicemailMessageId: input.voicemailMessageId ?? resolved.voicemailMessageId, ...await identity(),
  }, data => validId(data.logId), input.isShowNotification !== false);
  if (!await contactSessionCurrent(binding)) return false;
  if (saved) {
    await chrome.storage.local.set({ [callKey({ callSession: binding }, 'rc-crm-call-log-' + sessionId)]:
      { contact: { id: contactId }, logId: saved.logId } });
    if (!await contactSessionCurrent(binding)) return false;
    trackSyncCallLog({ hasNote: note !== '' });
  }
  document.querySelector<HTMLIFrameElement>('#rc-widget-adapter-frame')?.contentWindow?.postMessage({
    type: 'rc-adapter-trigger-call-logger-match', sessionIds: [sessionId],
  }, '*');
  return !!saved;
}

export async function editCall(binding: ContactSession, input: Fields) {
  const { userSettings } = await chrome.storage.local.get('userSettings') as Fields;
  if (userSettings?.oneTimeLog?.value) return false;
  const { call, sessionId, telephonySessionId, subject, note, startTime, duration, result, direction, from, to,
    voicemailLink, voicemailMessageId, aiNote, transcript, activityCompletionReady } = input;
  if (!validId(sessionId)) return false;
  const saved = await send(binding, 'PATCH', '/callLog', {
    sessionId: String(sessionId), telephonySessionId, subject, note, startTime, duration, result, direction, from, to,
    recordingLink: input.recordingLink ?? call?.recording?.link, aiNote, transcript, activityCompletionReady,
    legs: input.legs ?? call?.legs, ringcx: input.ringcx ?? call?.ringcx, accountId: input.accountId ?? call?.accountId,
    ...(!voicemailLink && call ? await resolveVoicemailRecording(call) : { voicemailLink, voicemailMessageId }),
    ...await identity(),
  }, data => validId(data.logId), input.isShowNotification);
  if (saved?.returnMessage?.messageType === 'warning') {
    // A permission denial returns the original Note with successful=true.
    await syncPreferences(binding).catch(() => undefined);
    return false;
  }
  return !!saved;
}

export async function saveDisposition(binding: ContactSession, sessionId: string, fields: Fields) {
  const { implementedInterfaces, userSettings, rcAdditionalSubmission } = await chrome.storage.local.get(
    ['implementedInterfaces', 'userSettings', 'rcAdditionalSubmission']) as Fields;
  const { noteActions, copyToContactComments, note } = fields;
  const hasAction = typeof noteActions === 'string' && !!noteActions.trim() && noteActions !== 'none';
  if (implementedInterfaces?.upsertCallDisposition !== true || userSettings?.oneTimeLog?.value
    || (!hasAction && !(copyToContactComments === true && note?.trim()))) return;
  await send(binding, 'PUT', '/callDisposition', { sessionId: String(sessionId), dispositions: { noteActions: hasAction ? noteActions : undefined, copyToContactComments, note },
    additionalSubmission: submission(rcAdditionalSubmission), ...await identity() });
}

export async function uploadDraft(binding: ContactSession, sessionId: string, note: string) {
  const { implementedInterfaces } = await chrome.storage.local.get('implementedInterfaces') as Fields;
  if (implementedInterfaces?.cacheCallNote === true && sessionId && note?.trim()) {
    await send(binding, 'POST', '/callLog/cacheNote', { sessionId: String(sessionId), note });
  }
}
