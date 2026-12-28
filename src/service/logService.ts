import { callContext, current, type CallContext } from './bullhornCalls';
import userCore from '../core/user';
import logCore from '../core/log';
import dispositionCore from '../core/disposition';
import contactCore from '../core/contact';
import { showNotification, isObjectEmpty, getRcAccessToken } from '../lib/util';
import logUtil from '../lib/logUtil';
import { resolveVoicemailRecording } from '../lib/voicemail';
import { hasProvisionalCallSessionId, isCallDataComplete } from '../lib/callLogReadiness';

type UnknownRecord = Record<string, unknown>;

interface ManifestLike {
  serverUrl: string;
  [key: string]: unknown;
}

interface RetroAutoCallLogOptions extends CallContext {
  manifest: ManifestLike;
  platformName: string;
  platform: UnknownRecord;
}

interface PhoneParty {
  phoneNumber: string;
  [key: string]: unknown;
}

interface UnloggedCall extends UnknownRecord {
  sessionId: string;
  telephonySessionId?: string;
  direction: string;
  from: PhoneParty;
  to: PhoneParty;
  aiNote?: unknown;
  transcript?: unknown;
  message?: LinkedMessage;
  legs?: Array<{ message?: LinkedMessage }>;
}

interface LinkedMessage {
  id?: string | number;
  type?: string;
  uri?: string;
}

interface UnloggedCallsResponse {
  calls: UnloggedCall[];
  hasMore: boolean;
}

interface SyncCallDataOptions extends CallContext {
  serverUrl: string;
  dataBody: {
    call: UnloggedCall & {
      recording?: {
        link?: string;
        contentUri?: string;
      };
      startTime?: unknown;
      duration?: unknown;
      result?: unknown;
    };
    aiNote?: unknown;
    transcript?: unknown;
  };
}

function getWidgetFrameWindow(): Window {
  return document.querySelector<HTMLIFrameElement>('#rc-widget-adapter-frame')!.contentWindow!;
}

export async function retroAutoCallLog({
  manifest,
  platformName,
  platform,
  callSession,
}: RetroAutoCallLogOptions): Promise<void> {
  const ctx = await callContext({ callSession });
  const eligibleSettings = async (): Promise<Record<string, any> | null> => {
    const { userSettings, isAdmin } = await chrome.storage.local.get({ userSettings: {}, isAdmin: false });
    return await current(ctx) && userCore.getEnableRetroCallLogSync(userSettings).value
      && userCore.getAutoLogCallSetting(userSettings, isAdmin).value ? userSettings : null;
  };
  if (!await eligibleSettings()) return;
  const { rcAdditionalSubmission } = await chrome.storage.local.get({ rcAdditionalSubmission: {} }) as { rcAdditionalSubmission: UnknownRecord };
  let retroLoggedCount = 0;
  const effectiveTotal = 10;
  const itemsPerPage = 50;
  const pageNumber = 1;
  const { calls } = await RCAdapter.getUnloggedCalls(itemsPerPage, pageNumber) as UnloggedCallsResponse;
  for (const c of calls.slice(0, itemsPerPage)) {
    if (retroLoggedCount >= effectiveTotal) break;
    const settings = await eligibleSettings();
    if (!settings) return;
    if (hasProvisionalCallSessionId(c)) {
      continue;
    }
    const party = c.direction === 'Inbound' ? c.from : c.to;
    const contactPhoneNumber = party?.phoneNumber || String(party?.extensionNumber ?? '');
    const isExtensionNumber = !party?.phoneNumber || contactPhoneNumber.length <= 6;
    if (ctx.callSession) {
      if (!contactPhoneNumber || (isExtensionNumber && !settings.allowExtensionNumberLogging?.value)
        || (userCore.getOneTimeLogSetting(settings).value && !isCallDataComplete(c))
        || (c.delegationType === 'QueueForwarding' && c.result === 'Answered Elsewhere')
        || (c.queueCall && (c.result === 'Ringing' || (c.telephonyStatus === 'Ringing' && c.result === 'Disconnected')))) continue;
      if (c.result === 'Missed') {
        const key = 'is-call-queue-' + c.sessionId;
        const queue = await chrome.storage.local.get(key) as UnknownRecord;
        if (c.queueCall || (queue[key] as { isQueue?: boolean })?.isQueue) continue;
      }
    }
    const { matched: callContactMatched, contactInfo: callMatchedContact } = await contactCore.getContact({
      ...(ctx.callSession && { contactSession: ctx.callSession, isExtensionNumber }),
      serverUrl: manifest.serverUrl,
      phoneNumber: contactPhoneNumber,
      platformName,
    });
    if (!await current(ctx)) return;
    if (!callContactMatched) {
      continue;
    }
    const { hasConflict, autoSelectAdditionalSubmission } = await logUtil.getLogConflictInfo({
      platform,
      isAutoLog: true,
      contactInfo: callMatchedContact,
      logType: 'callLog',
      direction: c.direction,
      isVoicemail: false,
    });
    if (!hasConflict) {
      const contact = ctx.callSession
        ? callMatchedContact.find(row => !row.isNewContact && row.id !== 'createNewContact')
        : callMatchedContact[0];
      if (ctx.callSession && !contact) continue;
      const callLogSubject = c.direction === 'Inbound' ?
        `Inbound Call from ${contact?.name ?? ''}` :
        `Outbound Call to ${contact?.name ?? ''}`;
      const note = await logCore.getCachedNote({ ...ctx, sessionId: c.sessionId, telephonySessionId: c.telephonySessionId });
      const existingLog = await logCore.getLog({
        ...ctx,
        serverUrl: manifest.serverUrl,
        logType: 'Call',
        sessionIds: c.sessionId,
        requireDetails: false,
      });
      const userSettings = await eligibleSettings();
      if (!userSettings) return;
      if (ctx.callSession && ((isExtensionNumber && !userSettings.allowExtensionNumberLogging?.value)
        || (userCore.getOneTimeLogSetting(userSettings).value && !isCallDataComplete(c)))) continue;
      if (!existingLog?.callLogs?.length || existingLog.successful === false) continue;
      if (existingLog.callLogs[0].matched === false) {
        const saved = await logCore.addLog(
          {
            ...ctx,
            serverUrl: manifest.serverUrl,
            logType: 'Call',
            logInfo: c,
            isMain: true,
            note,
            aiNote: c.aiNote,
            transcript: c.transcript,
            subject: callLogSubject,
            additionalSubmission: autoSelectAdditionalSubmission,
            contactId: contact?.id,
            contactType: contact?.type,
            contactName: contact?.name,
            isShowNotification: false,
          });
        if (!await current(ctx)) return;
        if (ctx.callSession && !saved) continue;
        const { implementedInterfaces } = await chrome.storage.local.get({ implementedInterfaces: null }) as {
          implementedInterfaces: { upsertCallDisposition?: boolean } | null;
        };
        const supportDisposition = implementedInterfaces?.upsertCallDisposition;
        if (supportDisposition && !isObjectEmpty(autoSelectAdditionalSubmission) && !userCore.getOneTimeLogSetting(userSettings).value) {
          await dispositionCore.upsertDisposition({
            ...ctx,
            serverUrl: manifest.serverUrl,
            logType: 'Call',
            sessionId: c.sessionId,
            dispositions: { ...autoSelectAdditionalSubmission, ...(ctx.callSession && { copyToContactComments: false }), note },
            rcAdditionalSubmission,
          });
        }
        retroLoggedCount++;
      }
      else {
        // force call log matcher check
        getWidgetFrameWindow().postMessage({
          type: 'rc-adapter-trigger-call-logger-match',
          sessionIds: [existingLog.callLogs[0].sessionId],
        }, '*');
      }
    }
  }
  if (retroLoggedCount > 0 && await current(ctx)) {
    showNotification({ level: 'success', message: `Historical call syncing finished. ${retroLoggedCount} call(s) synced.`, ttl: 5000 });
  }
}

export async function forceCallLogMatcherCheck(): Promise<void> {
  const { crmAuthed } = await chrome.storage.local.get({ crmAuthed: false }) as { crmAuthed: boolean };
  const { userSettings } = await chrome.storage.local.get({ userSettings: {} }) as { userSettings: { serverSideLogging?: { enable?: boolean } } };
  if (!!userSettings?.serverSideLogging?.enable && crmAuthed) {
    // To help with performance, we only check the first 10 calls
    const { calls, hasMore } = await RCAdapter.getUnloggedCalls(10, 1) as UnloggedCallsResponse;
    void hasMore;
    const sessionIds = calls.map(c => c.sessionId);
    getWidgetFrameWindow().postMessage({
      type: 'rc-adapter-trigger-call-logger-match',
      sessionIds: sessionIds,
    }, '*');
  }
}

export async function syncCallData({
  serverUrl,
  dataBody,
  callSession,
}: SyncCallDataOptions): Promise<boolean | void> {
  const ctx = await callContext({ callSession });
  if (ctx.callSession) {
    const { call, aiNote, transcript } = dataBody;
    return logCore.updateLog({
      serverUrl, logType: 'Call', ...ctx, call, aiNote, transcript,
      sessionId: call.sessionId, telephonySessionId: call.telephonySessionId,
      recordingLink: call.recording?.link, startTime: call.startTime, duration: call.duration,
      result: call.result, direction: call.direction, from: call.from, to: call.to,
    });
  }
  const { rcAdditionalSubmission } = await chrome.storage.local.get({ rcAdditionalSubmission: {} }) as { rcAdditionalSubmission: UnknownRecord };
  const rcAccessToken = getRcAccessToken();
  const recordingLink = dataBody?.call?.recording?.link;
  const voicemailRecording = await resolveVoicemailRecording(dataBody.call);

  // Get the cached note for this call
  const note = await logCore.getCachedNote({ ...ctx, sessionId: dataBody.call.sessionId, telephonySessionId: dataBody.call.telephonySessionId });

  // case: with recording link ready, definitely recorded, update with link
  if (recordingLink) {
    console.log('call recording updating...');
    await logCore.updateLog(
      {
        ...ctx,
        serverUrl,
        logType: 'Call',
        rcAdditionalSubmission,
        telephonySessionId: dataBody.call.telephonySessionId,
        sessionId: dataBody.call.sessionId,
        recordingLink: dataBody.call.recording.link,
        recordingDownloadLink: `${dataBody.call.recording.contentUri}?accessToken=${rcAccessToken}`,
        ...voicemailRecording,
        note,
        aiNote: dataBody.aiNote,
        transcript: dataBody.transcript,
        startTime: dataBody.call.startTime,
        duration: dataBody.call.duration,
        result: dataBody.call.result,
        direction: dataBody.call.direction,
        from: dataBody.call.from,
        to: dataBody.call.to,
      });
  }
  // case: no recording link
  else {
    await logCore.updateLog(
      {
        ...ctx,
        serverUrl,
        logType: 'Call',
        rcAdditionalSubmission,
        sessionId: dataBody.call.sessionId,
        ...voicemailRecording,
        note,
        aiNote: dataBody.aiNote,
        transcript: dataBody.transcript,
        startTime: dataBody.call.startTime,
        duration: dataBody.call.duration,
        result: dataBody.call.result,
        direction: dataBody.call.direction,
        from: dataBody.call.from,
        to: dataBody.call.to,
      });
  }
}

const logService = {
  retroAutoCallLog,
  forceCallLogMatcherCheck,
  syncCallData,
};

export default logService;
