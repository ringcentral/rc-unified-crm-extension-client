import { callContext, current, type CallContext } from '../../../service/bullhornCalls';
import { createdContact } from '../contactCreation';
import { logContactId } from '../../../lib/contactIdentity';
import contactCore from '../../../core/contact';
import userCore from '../../../core/user';
import logCore from '../../../core/log';
import calldownPage from '../../../components/calldownPage';
import { createCallback, warnCallbackFailure } from '../../../service/bullhornCallbacks';
import { cacheCalldownContact, isObjectEmpty, showNotification } from '../../../lib/util';
import axios from 'axios';
import dispositionCore from '../../../core/disposition';
import logPage from '../../../components/logPage';
import { hasProvisionalCallSessionId } from '../../../lib/callLogReadiness';
import { t } from '../../../i18n';

type UnknownRecord = Record<string, any>;

type EventOptions = CallContext & {
    data: UnknownRecord;
    manifest: UnknownRecord;
    platformInfo?: UnknownRecord;
    platformName: string;
    platform: UnknownRecord;
    contactPhoneNumber: string;
};

function getWidgetFrameWindow(): Window {
    return document.querySelector<HTMLIFrameElement>('#rc-widget-adapter-frame')!.contentWindow!;
}

async function onEvent({ callSession, data, manifest, platformInfo, platformName, platform, contactPhoneNumber }: EventOptions) {
    const ctx = await callContext({ callSession });
    if (!await current(ctx)) return;
    void platformInfo;
    void platform;
    const { userSettings } = await chrome.storage.local.get('userSettings') as { userSettings: UnknownRecord };
    let additionalSubmission = {};
    const additionalFields = manifest.platforms[platformName].page?.callLog?.additionalFields ?? [];
    const newContactAdditionalFields = manifest.platforms[platformName].page?.newContact?.additionalFields ?? [];
    for (const f of additionalFields.concat(newContactAdditionalFields)) {
        if (data.body.formData[f.const] && data.body.formData[f.const] != "none") {
            additionalSubmission[f.const] = data.body.formData[f.const];
        }
    }
    const { implementedInterfaces } = await chrome.storage.local.get({ implementedInterfaces: null }) as { implementedInterfaces?: UnknownRecord | null };
    const supportDisposition = implementedInterfaces?.upsertCallDisposition;
    switch (data.body.formData.triggerType) {
        // Case 1.1: create log
        case 'createLog':
            if (hasProvisionalCallSessionId(data.body.call)) {
                showNotification({ level: 'warning', message: t('notifications.warning.provisionalCallSession'), ttl: 3000 });
                return;
            }
            let newContactInfo: UnknownRecord = {};
            if (data.body.formData.contact === 'createNewContact') {
                const createContactResult = await contactCore.createContact({
                    contactSession: ctx.callSession,
                    platformName,
                    serverUrl: manifest.serverUrl,
                    phoneNumber: contactPhoneNumber,
                    newContactName: data.body.formData.newContactName,
                    newContactType: data.body.formData.newContactType,
                    additionalSubmission
                }) as UnknownRecord;
                newContactInfo = createdContact(createContactResult);
                if (!newContactInfo || !await current(ctx)) return;
                if (userCore.getopenContactPageAfterCreationSetting(userSettings).value) {
                    await contactCore.openContactPage({ manifest, platformName, phoneNumber: contactPhoneNumber, contactId: newContactInfo.id, contactType: data.body.formData.newContactType });
                }
            }

            const contactId = newContactInfo?.id ?? logContactId(data.body.formData.contact, platformName);
            const saved = await logCore.addLog(
                {
                    serverUrl: manifest.serverUrl,
                    ...ctx,
                    logType: 'Call',
                    logInfo: data.body.call,
                    isMain: true,
                    note: data.body.formData.note ?? "",
                    aiNote: data.body.aiNote,
                    transcript: data.body.transcript,
                    subject: data.body.formData.activityTitle ?? "",
                    contactId,
                    contactType: data.body.formData.newContactType || data.body.formData.contactType,
                    contactName: data.body.formData.newContactName || data.body.formData.contactName,
                    additionalSubmission,
                    activityCompletionReady: data.body.activityCompletionReady ?? false
                });
            if ((ctx.callSession && !saved) || !await current(ctx)) return;
            // Optional: schedule callback into Call Back after successful log creation
            try {
                if (data.body.formData.scheduleCallback && data.body.formData.callbackDateTime) {
                    const schedulePayload = {
                        contactId,
                        contactType: data.body.formData.newContactType || data.body.formData.contactType,
                        contactName: data.body.formData.newContactName || data.body.formData.contactName,
                        phoneNumber: contactPhoneNumber,
                        scheduledAt: data.body.formData.callbackDateTime,
                        note: data.body.formData.note ?? ''
                    };
                    if (ctx.callSession) {
                        await createCallback(ctx.callSession, schedulePayload);
                        // UIF stores no name or phone, so the list reads them from here.
                        await cacheCalldownContact(schedulePayload);
                    } else {
                        const rcUserInfo = ((await chrome.storage.local.get('rcUserInfo')) as { rcUserInfo?: UnknownRecord }).rcUserInfo;
                        const rcAccountId = rcUserInfo?.rcAccountId ?? '';
                        await axios.post(`${manifest.serverUrl}/calldown?rcAccountId=${rcAccountId}`, schedulePayload);
                    }
                    // Refresh Call Back tab data and badge right after scheduling
                    try {
                        const calldownPageRender = await calldownPage.getCalldownPageWithRecords({ manifest, filterStatus: 'All', userSettings, ...(ctx.callSession && { callSession: ctx.callSession }) });
                        if (calldownPageRender) {
                            getWidgetFrameWindow().postMessage({
                                type: 'rc-adapter-register-customized-page',
                                page: calldownPageRender,
                            }, '*');
                        }
                    } catch (e) { /* ignore refresh errors */ }
                }
            } catch (e) {
                // Scheduling errors never block logging. UIF reports them; legacy stays silent.
                if (ctx.callSession) await warnCallbackFailure(ctx.callSession, 'Call logged, but the call back was not scheduled', e);
            }
            if (supportDisposition && !isObjectEmpty(additionalSubmission) && !userCore.getOneTimeLogSetting(userSettings).value) {
                await dispositionCore.upsertDisposition({
                    serverUrl: manifest.serverUrl,
                    ...ctx,
                    logType: 'Call',
                    sessionId: data.body.call.sessionId,
                    dispositions: { ...additionalSubmission, ...(ctx.callSession && { copyToContactComments: false }), note: data.body.formData.note ?? "" }
                });
                // update unlogged call page list
                let { unloggedCallPageDataCache } = await chrome.storage.local.get({ unloggedCallPageDataCache: null }) as { unloggedCallPageDataCache?: UnknownRecord[] | null };
                if (unloggedCallPageDataCache && await current(ctx)) {
                    unloggedCallPageDataCache = unloggedCallPageDataCache.filter(c => c.sessionId !== data.body.call.sessionId);
                    const unloggedCallPageRender = logPage.getUnloggedCallPageRender({ unloggedCalls: unloggedCallPageDataCache });
                    getWidgetFrameWindow().postMessage({
                        type: 'rc-adapter-register-customized-page',
                        page: unloggedCallPageRender
                    });
                    await chrome.storage.local.set({ unloggedCallPageDataCache });
                }
            }
            break;
        // Case 1.2: update log
        case 'editLog':
            const updated = await logCore.updateLog({
                serverUrl: manifest.serverUrl,
                ...ctx,
                logType: 'Call',
                telephonySessionId: data.body.call.telephonySessionId,
                sessionId: data.body.call.sessionId,
                call: data.body.call,
                subject: data.body.formData.activityTitle ?? "",
                note: data.body.formData.note ?? "",
                aiNote: data.body.aiNote,
                transcript: data.body.transcript,
                startTime: data.body.call.startTime,
                duration: data.body.call.duration,
                result: data.body.call.result,
                direction: data.body.call.direction,
                from: data.body.call.from,
                to: data.body.call.to,
                activityCompletionReady: data.body.activityCompletionReady ?? false,
                isShowNotification: true
            });
            if ((ctx.callSession && !updated) || !await current(ctx)) return;
            if (supportDisposition && !isObjectEmpty(additionalSubmission) && !userCore.getOneTimeLogSetting(userSettings).value) {
                await dispositionCore.upsertDisposition({
                    serverUrl: manifest.serverUrl,
                    ...ctx,
                    logType: 'Call',
                    sessionId: data.body.call.sessionId,
                    dispositions: { ...additionalSubmission, note: data.body.formData.note ?? "" }
                });
            }
            break;
    }
}

export { onEvent };
export default {
    onEvent,
};
