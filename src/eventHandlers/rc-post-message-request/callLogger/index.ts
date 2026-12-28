import { disconnectedUif } from '../../../service/bullhornAuth';
import { callContext, callKey, current, type CallContext } from '../../../service/bullhornCalls';
import { responseMessage, isObjectEmpty, showNotification } from '../../../lib/util';
import logCore from '../../../core/log';
import userCore from '../../../core/user';
import tempLogNotePage from '../../../components/tempLogNotePage';
import {
    extractCallRecord,
    hasProvisionalCallSessionId,
    isCallDataComplete,
    resolveCallLogReadiness,
} from '../../../lib/callLogReadiness';

import logFormHandler from './logForm';
import callLogSyncHandler from './callLogSync';
import viewLogHandler from './viewLog';
import createLogHandler from './createLog';

type UnknownRecord = Record<string, any>;

type EventOptions = CallContext & {
    data: UnknownRecord;
    manifest: UnknownRecord;
    platformInfo?: UnknownRecord;
    platformName: string;
    platform: UnknownRecord;
};

const pendingCallLookups = new Map<string, symbol>();
const callLookupDelays = [0, 1000, 3000, 7000, 15000];

function getWidgetFrameWindow(): Window {
    return document.querySelector<HTMLIFrameElement>('#rc-widget-adapter-frame')!.contentWindow!;
}

async function getFinalCall(telephonySessionId: string): Promise<UnknownRecord | null> {
    if (typeof RCAdapter.getCallLog !== 'function') return null;
    const call = extractCallRecord(await RCAdapter.getCallLog({ telephonySessionId }));
    return call?.telephonySessionId === telephonySessionId && call.source !== 'ringcx'
        && call.action !== undefined && isCallDataComplete(call)
        ? call
        : null;
}

async function recoverProvisionalCall(options: EventOptions): Promise<void> {
    const { data } = options;
    const { telephonySessionId } = data.body.call;
    const key = callKey(options, telephonySessionId);
    if (pendingCallLookups.has(key) || typeof RCAdapter.getCallLog !== 'function') return;

    const lookup = Symbol();
    pendingCallLookups.set(key, lookup);
    try {
        // The widget's history event can miss a call whose live session key
        // differs from the history key. Recover it through the shared telephony ID.
        for (const delay of callLookupDelays) {
            if (delay) await new Promise(resolve => setTimeout(resolve, delay));
            if (pendingCallLookups.get(key) !== lookup || !await current(options)) return;
            let call;
            try {
                call = await getFinalCall(telephonySessionId);
            } catch {
                continue;
            }
            if (call && pendingCallLookups.get(key) === lookup) {
                await onEvent({
                    ...options,
                    data: {
                        ...data,
                        requestId: undefined,
                        body: {
                            ...data.body,
                            redirect: false,
                            triggerType: 'callLogSync',
                            call: { ...data.body.call, ...call },
                            aiNote: call.aiNote ?? data.body.aiNote,
                            transcript: call.transcript ?? data.body.transcript,
                        },
                    },
                });
                return;
            }
        }
    } finally {
        if (pendingCallLookups.get(key) === lookup) pendingCallLookups.delete(key);
    }
}

async function openTemporaryNotePage(sessionId: string, ctx: CallContext): Promise<void> {
    showNotification({ level: 'warning', message: 'Call data is not yet ready. Please input your custom note while it is preparing data.', ttl: 3000 });
    const cachedNote = await logCore.getCachedNote({ ...ctx, sessionId });
    if (!await current(ctx)) return;
    const page = tempLogNotePage.getTempLogNotePageRender({ sessionId, cachedNote });
    getWidgetFrameWindow().postMessage({ type: 'rc-adapter-register-customized-page', page }, '*');
    getWidgetFrameWindow().postMessage({ type: 'rc-adapter-navigate-to', path: `/customized/${page.id}` }, '*');
}

async function onEvent(options: EventOptions) {
    const { manifest, platformInfo, platformName, platform } = options;
    const ctx = await callContext(options);
    let { data } = options;
    const respond = (response: UnknownRecord) => {
        if (data.requestId !== undefined) responseMessage(data.requestId, response);
    };
    if (options.callSession !== undefined && !await current(ctx)) return;
    if (data.body.triggerType === 'callLogSync' && data.body.call.action !== undefined && isCallDataComplete(data.body.call)) {
        pendingCallLookups.delete(callKey(ctx, data.body.call.telephonySessionId));
    }
    if (data.body?.call?.action) {
        const isQueue = await chrome.storage.local.get(`is-call-queue-${data.body.call.sessionId}`) as UnknownRecord;
        if (!await current(ctx)) return;
        const queueCall = data.body.call.queueCall || isQueue[`is-call-queue-${data.body.call.sessionId}`]?.isQueue;
        if ((data.body.call.result === 'Missed' && queueCall) || (data.body.call.delegationType === 'QueueForwarding' && data.body.call.result === 'Answered Elsewhere')) {
            getWidgetFrameWindow().postMessage({
                type: 'rc-adapter-trigger-call-logger-match',
                sessionIds: [data.body.call.sessionId]
            }, '*');
            await chrome.storage.local.set({
                [`is-call-queue-${data.body.call.sessionId}`]: {
                    isQueue: true,
                    warning: 'Answered by someone else',
                    expiry: new Date().getTime() + 60000 * 60 * 24 * 30 // 30 days 
                }
            });
            respond({ data: 'ok' });
            if (data.body.redirect) {
                showNotification({ level: 'warning', message: 'Cannot log this call. It is answered by someone else.', ttl: 3000 });
            }
            return;
        }
    }
    if (data.body.call.queueCall) {
        await chrome.storage.local.set({
            [`is-call-queue-${data.body.call.sessionId}`]: {
                isQueue: true,
                expiry: new Date().getTime() + 60000 * 60 * 24 * 30 // 30 days 
            }
        });
        if (data.body?.call?.result === 'Ringing') {
            respond({ data: 'ok' });
            return;
        }
        if (data.body?.call?.telephonyStatus === 'Ringing' && data.body?.call?.result === 'Disconnected') {
            getWidgetFrameWindow().postMessage({
                type: 'rc-adapter-trigger-call-logger-match',
                sessionIds: [data.body.call.sessionId]
            }, '*');
            await chrome.storage.local.set({
                [`is-call-queue-${data.body.call.sessionId}`]: {
                    isQueue: true,
                    warning: 'Answered by someone else',
                    expiry: new Date().getTime() + 60000 * 60 * 24 * 30 // 30 days 
                }
            });
            respond({ data: 'ok' });
            if (data.body.redirect) {
                showNotification({ level: 'warning', message: 'Cannot log this call. It is answered by someone else.', ttl: 3000 });
            }
            return;
        }
    }
    if (hasProvisionalCallSessionId(data.body.call) && ['presenceUpdate', 'callLogSync'].includes(data.body.triggerType)) {
        respond({ data: 'ok' });
        if (data.body.triggerType === 'callLogSync' || ['Disconnected', 'CallConnected'].includes(data.body.call.result)) {
            void recoverProvisionalCall({ ...options, ...ctx }).catch(error => console.error('Failed to recover final RingEX call', error));
        }
        return;
    }
    const readinessKey = `call-log-data-ready-${data.body.call.sessionId}`;
    const recordingKey = `rec-link-${data.body.call.sessionId}`;
    const storedData = await chrome.storage.local.get([
        'userSettings',
        readinessKey,
        recordingKey,
    ]) as UnknownRecord;
    let userSettings = storedData.userSettings as UnknownRecord;

    // Live calls have no final record to recover. Opening the manual form (or
    // temporary note page) must not wait for the widget's record/AI lookups.
    const isLiveCall = data.body.call.action === undefined
        && ['CallConnected', 'OnHold'].includes(data.body.call.result ?? data.body.call.telephonyStatus);
    if (data.body.redirect && !isLiveCall && !isCallDataComplete(data.body.call) && typeof RCAdapter.getCallLog === 'function') {
        try {
            const recoveredCall = hasProvisionalCallSessionId(data.body.call)
                ? await getFinalCall(data.body.call.telephonySessionId)
                : extractCallRecord(await RCAdapter.getCallLog({ sessionId: data.body.call.sessionId }));
            if (isCallDataComplete(recoveredCall)) {
                data = {
                    ...data,
                    body: {
                        ...data.body,
                        call: { ...data.body.call, ...recoveredCall },
                    },
                };
            }
        }
        catch {
            // Keep the existing preparing-data behavior when recovery is unavailable.
        }
    }

    const isFinalDataResult = data.body.call.action !== undefined;
    const isRecorded = !isObjectEmpty(storedData[recordingKey] ?? {});
    const hasRecording = !!data.body.call.recording?.link;
    const readiness = resolveCallLogReadiness({
        call: data.body.call,
        previousState: storedData[readinessKey],
        explicitlyFinal: isFinalDataResult,
        existingAutoDataReady: isRecorded || !hasRecording,
    });
    if (!await current(ctx)) return;
    await chrome.storage.local.set({
        [readinessKey]: readiness,
    });
    data = {
        ...data,
        body: {
            ...data.body,
            activityCompletionReady: userCore.isAutoActivityCompletionEnabled(userSettings, platform) && readiness.autoReady,
        },
    };
    if (userCore.shouldWaitForCompleteCallData(userSettings, platform)) {
        const readyForCurrentRequest = data.body.redirect
            ? readiness.autoReady || isCallDataComplete(data.body.call)
            : readiness.autoReady;
        if (!readyForCurrentRequest) {
            if (data.body.redirect) await openTemporaryNotePage(data.body.call.sessionId, ctx);
            respond({ data: 'ok' });
            return;
        }
    }
    let isAutoLog = false;

    // extensions numbers should NOT be logged unless explicitly allowed
    const allowExtensionNumberLogging = userSettings?.allowExtensionNumberLogging?.value ?? false;
    const isExtensionNumber = data.body.call.direction === 'Inbound' ?
        ((!!data.body.call.from.extensionNumber && !data.body.call.from.phoneNumber) || (data.body.call.from.phoneNumber && data.body.call.from.phoneNumber.length <= 6)) :
        ((!!data.body.call.to.extensionNumber && !data.body.call.to.phoneNumber) || (data.body.call.to.phoneNumber && data.body.call.to.phoneNumber.length <= 6));
    if (!allowExtensionNumberLogging) {
        if (isExtensionNumber) {
            showNotification({ level: 'warning', message: 'Extension numbers cannot be logged', ttl: 3000 });
            respond({ data: 'ok' });
            return;
        }
    }

    const contactPhoneNumber = data.body.call.direction === 'Inbound' ?
        (data.body.call.from.phoneNumber ?? data.body.call.from.extensionNumber) :
        (data.body.call.to.phoneNumber ?? data.body.call.to.extensionNumber);

    const finishDisconnected = async () => {
        if (ctx.callSession && await disconnectedUif(ctx.callSession)) {
            respond({ data: 'ok' });
            if (data.body.redirect) window.postMessage({ type: 'rc-log-modal-loading-off' }, '*');
        }
    };

    // If user click, show loading animation
    if (data.body.redirect) {
        window.postMessage({ type: 'rc-log-modal-loading-on' }, '*');
    }

    let { successful, callLogs: existingCalls } = await logCore.getLog({ ...ctx,
        serverUrl: manifest.serverUrl,
        logType: 'Call',
        sessionIds: data.body.call.sessionId,
        requireDetails: false
    }) as { successful?: boolean; callLogs?: UnknownRecord[] };
    if (!await current(ctx)) return finishDisconnected();
    if (ctx.callSession && (!successful || !existingCalls?.length
        || (data.body.triggerType === 'viewLog' && !existingCalls[0].matched)
        || (data.body.triggerType === 'logForm' && data.body.formData.triggerType === 'createLog' && existingCalls[0].matched))) {
        respond({ data: 'ok' });
        window.postMessage({ type: 'rc-log-modal-loading-off' }, '*');
        return;
    }

    let triggerTypeInUse = data.body.triggerType;
    const presence = data.body.triggerType === 'presenceUpdate';
    const sync = data.body.triggerType === 'callLogSync';
    if (presence || sync) {
        // Preferences can change while waiting for call history or a CRM match.
        const latest = await chrome.storage.local.get({ userSettings: {}, isAdmin: false });
        if (!await current(ctx)) return finishDisconnected();
        userSettings = latest.userSettings;
        const matched = existingCalls?.[0]?.matched;
        const oneTime = userCore.getOneTimeLogSetting(userSettings).value;
        if ((isExtensionNumber && !userSettings?.allowExtensionNumberLogging?.value)
            || (oneTime && (matched || !readiness.autoReady))
            || (presence && !['Disconnected', 'CallConnected'].includes(data.body.call.result))) {
            return respond({ data: 'ok' });
        }
        if (presence || !matched) {
            if (!userCore.getAutoLogCallSetting(userSettings, latest.isAdmin).value) {
                return respond({ data: 'ok' });
            }
            triggerTypeInUse = 'createLog';
            isAutoLog = true;
        }
    }
    const isCallAutoPopup = userCore.getCallPopSetting(userSettings).value;

    // Translate: If want to create, but find log already exist, then change to edit
    if (data.body.triggerType === 'createLog' && !!existingCalls && existingCalls.find(l => l.sessionId == data.body.call.sessionId)?.matched) {
        triggerTypeInUse = 'editLog';
    }
    // Cases that don't need to get contact info
    // Case 1: manual log
    // Case 2: call log sync 
    // Case 3: view log
    // Case 4: open log form
    switch (triggerTypeInUse) {
        // Case 1: User manual log via form
        case 'logForm':
            await logFormHandler.onEvent({ ...ctx, data, manifest, platformInfo, platformName, platform, contactPhoneNumber });
            break;
        // Case 2: call log sync
        case 'callLogSync':
            await (callLogSyncHandler as UnknownRecord).onEvent({ ...ctx, data, manifest, platformInfo, platformName, platform, existingCalls });
            break;
        // Case 3: view log page
        case 'viewLog':
            await viewLogHandler.onEvent({ ...ctx, data, manifest, platformInfo, platformName, platform, existingCalls, contactPhoneNumber, userSettings });
            break;
        // Case 4&5: open create&edit form (both share the same form)
        case 'editLog':
            existingCalls = (await logCore.getLog({ ...ctx,
                serverUrl: manifest.serverUrl,
                logType: 'Call',
                sessionIds: data.body.call.sessionId,
                requireDetails: true
            }) as { callLogs?: UnknownRecord[] }).callLogs;
            if (!await current(ctx) || (ctx.callSession && !existingCalls?.[0]?.matched)) break;
            await createLogHandler.onEvent({ ...ctx, data, triggerTypeInUse, manifest, platformInfo, platformName, platform, contactPhoneNumber, userSettings, existingCalls, isAutoLog, isCallAutoPopup, isExtensionNumber });
            break;
        case 'createLog':
            if (hasProvisionalCallSessionId(data.body.call)) {
                if (data.body.redirect) await openTemporaryNotePage(data.body.call.sessionId, ctx);
                break;
            }
            await createLogHandler.onEvent({ ...ctx, data, triggerTypeInUse, manifest, platformInfo, platformName, platform, contactPhoneNumber, userSettings, existingCalls, isAutoLog, isCallAutoPopup, isExtensionNumber });
            break;
    }
    if (!await current(ctx)) return finishDisconnected();
    respond({ data: 'ok' });
    window.postMessage({ type: 'rc-log-modal-loading-off' }, '*');
}

export { onEvent };
export default {
    onEvent,
};
