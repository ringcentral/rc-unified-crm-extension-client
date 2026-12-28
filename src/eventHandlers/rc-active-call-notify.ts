import { callContext, current } from '../service/bullhornCalls';
import userCore from '../core/user';
import contactCore from '../core/contact';
import { getManifest } from '../service/manifestService';
import { getPlatformInfo } from '../service/platformService';
import logCore from '../core/log';
import logPage from '../components/logPage';
import { logPageFormDataDefaulting, cacheLogPageData } from '../lib/logUtil';
import { responseMessage } from '../lib/util';
import { resolveCallLogReadiness } from '../lib/callLogReadiness';

type UnknownRecord = Record<string, any>;

type EventOptions = {
  data: UnknownRecord;
  popupContext: UnknownRecord;
};

function getWidgetFrameWindow(): Window {
  return document.querySelector<HTMLIFrameElement>('#rc-widget-adapter-frame')!.contentWindow!;
}

export async function onEvent({ data, popupContext }: EventOptions): Promise<void> {
  const ctx = await callContext();
  const manifest = await getManifest() as UnknownRecord;
  const platformInfo = await getPlatformInfo();
  if (!platformInfo) {
    return;
  }
  const platformName = platformInfo?.platformName ?? '';
  const platform = manifest?.platforms[platformName];
  if (data.call.queueCall) {
    await chrome.storage.local.set({
      [`is-call-queue-${data.call.sessionId}`]: {
        isQueue: true,
        expiry: new Date().getTime() + 60000 * 60 * 24 * 30, // 30 days
      },
    });
  }
  const { userSettings } = await chrome.storage.local.get('userSettings') as { userSettings: UnknownRecord };
  let isExtensionNumber = data.call.direction === 'Inbound' ?
    ((!!data.call.from.extensionNumber && !data.call.from.phoneNumber) || (data.call.from.phoneNumber && data.call.from.phoneNumber.length <= 6)) :
    ((!!data.call.to.extensionNumber && !data.call.to.phoneNumber) || (data.call.to.phoneNumber && data.call.to.phoneNumber.length <= 6));
  const allowExtensionNumberLogging = userSettings?.allowExtensionNumberLogging?.value ?? false;
  if (allowExtensionNumberLogging) {
    isExtensionNumber = false;
  }
  const contactPhoneNumber = data.call.direction === 'Inbound' ?
    (data.call.from.phoneNumber ?? data.call.from.extensionNumber) :
    (data.call.to.phoneNumber ?? data.call.to.extensionNumber);
  // A disconnected CRM cannot supply caller details, but RC still owns the call lifecycle.
  const contact = await current(ctx) ? await contactCore.getContact({
    ...(ctx.callSession && { contactSession: ctx.callSession }),
    serverUrl: manifest.serverUrl, phoneNumber: contactPhoneNumber, platformName, isExtensionNumber,
  }).catch(() => undefined) : undefined;
  const crmAvailable = await current(ctx);
  const callMatchedContact = crmAvailable ? contact?.contactInfo ?? [] : [];
  const inbound = data.call.direction === 'Inbound';
  const bullhornCaller = inbound && platformName === 'bullhorn';
  const candidates = bullhornCaller
    ? callMatchedContact.filter((contact: UnknownRecord) => !contact.isNewContact && contact.id !== 'createNewContact')
    : callMatchedContact;
  const callerName = bullhornCaller && candidates.length !== 1 ? undefined : candidates[0]?.name;
  const callLogSubject = inbound
    ? (bullhornCaller && !callerName ? 'Inbound Call' : `Inbound Call from ${callerName ?? ''}`)
    : `Outbound Call to ${callerName ?? ''}`;
  const incomingCallMessagePayload = {
    callId: data.call.telephonySessionId ?? data.call.sessionId,
    telephonySessionId: data.call.telephonySessionId,
    sessionId: data.call.sessionId,
    phoneNumber: contactPhoneNumber,
    callerName,
  };
  switch (data.call.telephonyStatus) {
    case 'CallConnected':
      window.postMessage({ type: 'rc-expandable-call-note-open', sessionId: data.call.sessionId }, '*');
      switch (data.call.direction) {
        case 'Inbound':
          chrome.runtime.sendMessage({
            type: 'incomingCallResolved',
            ...incomingCallMessagePayload,
          });
          chrome.runtime.sendMessage({
            type: 'openPopupWindow',
          });
          if (crmAvailable && userCore.getIncomingCallPop(userSettings).value === 'onAnswer') {
            if (popupContext.transferOnHold === data.call.telephonySessionId) {
              // eslint-disable-next-line no-param-reassign
              popupContext.transferOnHold = '';
              break;
            }
            await contactCore.openContactPage({ manifest, platformName, phoneNumber: data.call.from.phoneNumber, multiContactMatchBehavior: userCore.getCallPopMultiMatchBehavior(userSettings).value, fromCallPop: true });
          }
          break;
        case 'Outbound':
          break;
      }
      if (!crmAvailable || !await current(ctx)) return;
      await cacheLogPageData({ ...ctx,
        id: data.call.sessionId,
        manifest,
        logType: 'Call',
        triggerType: 'createLog',
        platformName,
        direction: data.call.direction,
        contactInfo: callMatchedContact ?? [],
        logInfo: {
          subject: callLogSubject,
          note: '',
        },
      });
      break;
    case 'NoCall':
      if (data.call.terminationType === 'final') {
        if (data.call.direction === 'Inbound') {
          chrome.runtime.sendMessage({
            type: 'incomingCallResolved',
            ...incomingCallMessagePayload,
          });
        }
        window.postMessage({ type: 'rc-expandable-call-note-terminate' }, '*');
        const readinessKey = `call-log-data-ready-${data.call.sessionId}`;
        const existingReadiness = await chrome.storage.local.get(readinessKey) as UnknownRecord;
        const readiness = resolveCallLogReadiness({
          call: data.call,
          previousState: existingReadiness[readinessKey],
          explicitlyFinal: false,
          existingAutoDataReady: false,
        });
        await chrome.storage.local.set({ [readinessKey]: readiness });
        if (!crmAvailable || !await current(ctx)) return;
        const { implementedInterfaces } = await chrome.storage.local.get({ implementedInterfaces: null }) as {
          implementedInterfaces: UnknownRecord | null;
        };
        if (implementedInterfaces?.cacheCallNote) {
          try {
            await logCore.uploadCacheNote({ ...ctx, serverUrl: manifest.serverUrl, sessionId: data.call.sessionId,
              ...(ctx.callSession && { telephonySessionId: data.call.telephonySessionId }) });
          } catch {
            // Draft caching is best effort. Finish readiness and widget updates.
          }
          if (!await current(ctx)) return;
        }
        const callAutoPopup = userCore.getCallPopSetting(userSettings).value;
        if (callAutoPopup) {
          if (isExtensionNumber && !allowExtensionNumberLogging) {
            responseMessage(data.requestId, { data: 'ok' });
            return;
          }

          const note = await logCore.getCachedNote({ ...ctx, sessionId: data.call.sessionId,
            ...(ctx.callSession && { telephonySessionId: data.call.telephonySessionId }) });
          const logInfo = {
            note,
            subject: callLogSubject,
          };
          await cacheLogPageData({ ...ctx,
            id: data.call.sessionId,
            manifest,
            logType: 'Call',
            triggerType: 'createLog',
            platformName,
            direction: data.call.direction,
            contactInfo: callMatchedContact ?? [],
            logInfo,
            loggedContactId: null,
            isUnresolved: undefined,
          });
          const useContactSearch = implementedInterfaces?.findContactWithName;
          let callPage = logPage.getLogPageRender({ id: data.call.sessionId, manifest, logType: 'Call', triggerType: 'createLog', platformName, direction: data.call.direction, contactInfo: callMatchedContact ?? [], logInfo, loggedContactId: null, contactPhoneNumber, useContactSearch });
          // default form value from user settings
          if (data.call.direction === 'Inbound') {
            callPage = await logPageFormDataDefaulting({
              platform,
              targetPage: callPage,
              caseType: 'inboundCall',
              logType: 'callLog',
            });
          }
          if (data.call.direction === 'Outbound') {
            callPage = await logPageFormDataDefaulting({
              platform,
              targetPage: callPage,
              caseType: 'outboundCall',
              logType: 'callLog',
            });
          }
          if (!await current(ctx)) return;
          getWidgetFrameWindow().postMessage({
            type: 'rc-adapter-update-call-log-page',
            page: callPage,
          }, '*');

          // navigate to call log page
          getWidgetFrameWindow().postMessage({
            type: 'rc-adapter-navigate-to',
            path: `/log/call/${data.call.sessionId}`,
          }, '*');
        }

        if (!await current(ctx)) return;
        getWidgetFrameWindow().postMessage({
          type: 'rc-adapter-trigger-call-logger-match',
          sessionIds: [data.call.sessionId],
        }, '*');
      }
      break;
    case 'Ringing':
      await chrome.storage.local.set({ hasOngoingCall: true });
      switch (data.call.direction) {
        case 'Inbound':
          chrome.runtime.sendMessage({
            type: 'incomingCallRinging',
            ...incomingCallMessagePayload,
          });
          if (crmAvailable && await current(ctx) && userCore.getIncomingCallPop(userSettings).value === 'onFirstRing') {
            await contactCore.openContactPage({ manifest, platformName, phoneNumber: data.call.from.phoneNumber, multiContactMatchBehavior: userCore.getCallPopMultiMatchBehavior(userSettings).value, fromCallPop: true });
          }
          break;
        case 'Outbound':
          if (crmAvailable && await current(ctx) && userCore.getOutgoingCallPop(userSettings).value === 'onFirstRing') {
            await contactCore.openContactPage({ manifest, platformName, phoneNumber: data.call.to.phoneNumber, multiContactMatchBehavior: userCore.getCallPopMultiMatchBehavior(userSettings).value, fromCallPop: true });
          }
          break;
      }
      break;
  }
}

export default {
  onEvent,
};
