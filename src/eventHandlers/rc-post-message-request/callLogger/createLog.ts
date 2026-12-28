import { callContext, current, callKey, type CallContext } from '../../../service/bullhornCalls';
import { conflictPolicyUnchanged, createdContact, placeholderFields } from '../contactCreation';
import { sameContact } from '../../../lib/contactIdentity';
import contactCore from '../../../core/contact';
import { showNotification, responseMessage, isObjectEmpty } from '../../../lib/util';
import logCore from '../../../core/log';
import userCore from '../../../core/user';
import moment from 'moment';
import logPage from '../../../components/logPage';
import dispositionCore from '../../../core/disposition';
import { getLogConflictInfo, logPageFormDataDefaulting, cacheLogPageData, getExistingContacts, resolveEarliestCreatedContact, resolveMostRecentActivityContact } from '../../../lib/logUtil';
import { CONSTANTS } from '../../../misc/constant';
import { t } from '../../../i18n';

type UnknownRecord = Record<string, any>;

type EventOptions = CallContext & {
    data: UnknownRecord;
    triggerTypeInUse: string;
    manifest: UnknownRecord;
    platformInfo?: UnknownRecord;
    platformName: string;
    platform: UnknownRecord;
    contactPhoneNumber: string;
    userSettings: UnknownRecord;
    existingCalls?: UnknownRecord[];
    isAutoLog: boolean;
    isCallAutoPopup: boolean;
    isExtensionNumber: boolean;
};

function getWidgetFrameWindow(): Window {
    return document.querySelector<HTMLIFrameElement>('#rc-widget-adapter-frame')!.contentWindow!;
}

async function onEvent({ callSession, data, triggerTypeInUse, manifest, platformInfo, platformName, platform, contactPhoneNumber, userSettings, existingCalls, isAutoLog, isCallAutoPopup, isExtensionNumber }: EventOptions) {
    void platformInfo;
    const ctx = await callContext({ callSession });
    const contactSession = ctx.callSession;
    const { matched: callContactMatched, returnMessage: callLogContactMatchMessage, contactInfo: callMatchedContact } = await contactCore.getContact({ contactSession, serverUrl: manifest.serverUrl, phoneNumber: contactPhoneNumber, platformName, isExtensionNumber });
    if (!await current(ctx)) return;
    const cachedSearchContactKey = `rc-crm-search-contact-${contactPhoneNumber}`;
    const storageObj = await chrome.storage.local.get(cachedSearchContactKey) as UnknownRecord;
    const cachedContacts = contactSession ? [] : (storageObj[cachedSearchContactKey] || []) as UnknownRecord[];
    if (!callContactMatched) {
        window.postMessage({ type: 'rc-log-modal-loading-off' }, '*');
        // Unique: Google Sheets
        if (platformName === 'googleSheets') {
            showNotification({ level: callLogContactMatchMessage?.messageType, message: callLogContactMatchMessage?.message, ttl: callLogContactMatchMessage?.ttl, details: callLogContactMatchMessage?.details });
        }
        if (data.requestId !== undefined) responseMessage(data.requestId, { data: 'ok' });
        return;
    }
    for (const cachedContact of cachedContacts) {
        if (!callMatchedContact.some(c => sameContact(c, cachedContact, platformName))) {
            callMatchedContact.unshift(cachedContact);
        }
    }
    let defaultingContact = contactSession && isAutoLog ? getExistingContacts(callMatchedContact)[0] : callMatchedContact?.[0] ?? null;
    if (data.body.call.toNumberEntity) {
        if (callMatchedContact.some(c => c.id == data.body.call.toNumberEntity)) {
            const toNumberEntityContact = callMatchedContact.find(c => c.id == data.body.call.toNumberEntity);
            toNumberEntityContact.toNumberEntity = true;
            defaultingContact = toNumberEntityContact;
        }
    }
    let logInfo = {
        note: '',
        subject: ''
    }
    if (existingCalls && existingCalls.find(l => l.sessionId == data.body.call.sessionId)?.logData) {
        logInfo = existingCalls.find(l => l.sessionId == data.body.call.sessionId).logData;
    }
    else {
        logInfo.note = await logCore.getCachedNote({ ...ctx,
            sessionId: data.body.call.sessionId,
            telephonySessionId: data.body.call.telephonySessionId,
        }) ?? "";
    }
    const conflictFor = (contactInfo: UnknownRecord[]) => getLogConflictInfo({
        platform,
        isAutoLog,
        contactInfo,
        logType: 'callLog',
        direction: data.body.call.direction,
        isVoicemail: false
    });
    let { hasConflict, autoSelectAdditionalSubmission, requireManualDisposition, conflictType } = await conflictFor(callMatchedContact);

    if (!await current(ctx)) return;
    if (isAutoLog && !isCallAutoPopup) {
        const eligibleSettings = async () => {
            if (!contactSession) return await current(ctx) ? userSettings : null;
            const latest = await chrome.storage.local.get({ userSettings: {}, isAdmin: false }) as { userSettings: UnknownRecord; isAdmin: boolean };
            return await current(ctx) && userCore.getAutoLogCallSetting(latest.userSettings, latest.isAdmin).value
                && (!isExtensionNumber || latest.userSettings?.allowExtensionNumberLogging?.value)
                && !userCore.getCallPopSetting(latest.userSettings).value
                && userCore.getOneTimeLogSetting(latest.userSettings).value === userCore.getOneTimeLogSetting(userSettings).value
                ? latest.userSettings : null;
        };
        const resolutionSettings = await eligibleSettings();
        if (!resolutionSettings) return;
        const stillEligible = async () => {
            const latest = await eligibleSettings();
            return latest && (!contactSession || conflictPolicyUnchanged(conflictType, resolutionSettings, latest));
        };
        let autoLogConflictWarningMessage = null;
        // Case: auto log but encountering multiple selection that needs user input, so shown as conflicts
        if (hasConflict) {
            // Sub-case: Unknown contact
            if (conflictType === CONSTANTS.UNKNOWN_CONTACT_CONFLICT_TYPE) {
                if (userCore.getUnknownContactPreferenceSetting(resolutionSettings).value === 'createNewPlaceholderContact') {
                    const callerId = data.body.call.direction === 'Inbound' ? data.body.call.from.name : data.body.call.to.name;
                    let newContactName = (callerId ? callerId : '') + ' ' + (data.body.call.direction === 'Inbound' ? data.body.call.from.phoneNumber : data.body.call.to.phoneNumber);
                    newContactName = userCore.getNewContactNamePrefixSetting(resolutionSettings).value + newContactName;
                    const newContactType = userCore.getNewContactTypeSetting(resolutionSettings, platform.contactTypes).value;
                    const additionalSubmission = platform.page?.newContact?.additionalFields
                        ? placeholderFields(callMatchedContact[0]?.additionalInfo?.[newContactType]) : {};
                    const newContactInfo = await contactCore.createContact({
                        contactSession,
                        platformName,
                        serverUrl: manifest.serverUrl,
                        phoneNumber: contactPhoneNumber,
                        newContactName,
                        newContactType,
                        additionalSubmission
                    }) as UnknownRecord;
                    defaultingContact = createdContact(newContactInfo);
                    if (!defaultingContact || !await current(ctx)) return;
                    if (defaultingContact?.id && userCore.getopenContactPageAfterCreationSetting(resolutionSettings).value) {
                        await contactCore.openContactPage({
                            manifest,
                            platformName,
                            phoneNumber: contactPhoneNumber,
                            contactId: defaultingContact.id,
                            contactType: defaultingContact.type ?? newContactType,
                        });
                    }
                    hasConflict = false;
                }
            }
            else if (conflictType === CONSTANTS.MULTIPLE_CONTACTS_CONFLICT_TYPE) {
                const multipleContactPreference = userCore.getMultipleContactsPreferenceSetting(resolutionSettings).value;
                const existingMatchedContacts = getExistingContacts(callMatchedContact);
                switch (multipleContactPreference) {
                    case 'skipLogging':
                        break;
                    case 'firstAlphabetical':
                        defaultingContact = [...existingMatchedContacts].sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))[0];
                        hasConflict = false;
                        break;
                    case 'mostRecentActivity':
                        defaultingContact = resolveMostRecentActivityContact(callMatchedContact);
                        hasConflict = !defaultingContact;
                        break;
                    case 'earliestCreated':
                        {
                            const { contact, missingCreatedDate } = resolveEarliestCreatedContact(callMatchedContact);
                            if (missingCreatedDate) {
                                autoLogConflictWarningMessage = t('notifications.warning.earliestCreatedResolverMissingField');
                                break;
                            }
                            defaultingContact = contact;
                            hasConflict = !defaultingContact;
                        }
                        break;
                }
            }
            if (contactSession && !hasConflict && defaultingContact?.additionalInfo) {
                ({ autoSelectAdditionalSubmission, requireManualDisposition } = await conflictFor([defaultingContact]));
                if (!await current(ctx)) return;
            }
            window.postMessage({ type: 'rc-log-modal-loading-off' }, '*');
            if (hasConflict) {
                if (autoLogConflictWarningMessage) {
                    showNotification({ level: 'warning', message: autoLogConflictWarningMessage, ttl: 5000 });
                }
                else {
                    const conflictLog = {
                        type: 'Call',
                        id: data.body.call.sessionId,
                        phoneNumber: contactPhoneNumber,
                        direction: data.body.call.direction,
                        contactInfo: callMatchedContact ?? [],
                        subject: logInfo.subject,
                        note: logInfo.note,
                        date: moment(data.body.call.startTime).format('MM/DD/YYYY')
                    };
                    const conflictContent = logCore.getConflictContentFromUnresolvedLog(conflictLog);
                    showNotification({ level: 'warning', message: `Call not logged. ${conflictContent.description}. Please log it manually on call history page`, ttl: 5000 });
                }
            }
        }

        // Case: auto log and no conflict, log directly
        if (!hasConflict) {
            logInfo.subject = data.body.call.direction === 'Inbound' ?
                `Inbound Call from ${defaultingContact?.name ?? ''}` :
                `Outbound Call to ${defaultingContact?.name ?? ''}`;
            if (existingCalls?.length > 0 && existingCalls[0]?.matched) {
                // Ensure we get the most recent cached note
                const cachedNote = await logCore.getCachedNote({ ...ctx,
                    sessionId: data.body.call.sessionId,
                    telephonySessionId: data.body.call.telephonySessionId,
                });
                const noteToUse = cachedNote || logInfo.note || (contactSession ? undefined : '');

                if (!await stillEligible()) return;
                await logCore.updateLog({
                    serverUrl: manifest.serverUrl,
                    ...ctx,
                    logType: 'Call',
                    telephonySessionId: data.body.call.telephonySessionId,
                    sessionId: data.body.call.sessionId,
                    call: data.body.call,
                    subject: logInfo.subject,
                    note: noteToUse,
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
            }
            else {
                if (!await stillEligible()) return;
                const saved = await logCore.addLog(
                    {
                        serverUrl: manifest.serverUrl,
                        ...ctx,
                        logType: 'Call',
                        logInfo: data.body.call,
                        isMain: true,
                        note: logInfo.note,
                        aiNote: data.body.aiNote,
                        transcript: data.body.transcript,
                        subject: logInfo.subject,
                        additionalSubmission: autoSelectAdditionalSubmission,
                        contactId: defaultingContact?.id,
                        contactType: defaultingContact?.type,
                        contactName: defaultingContact?.name,
                        activityCompletionReady: data.body.activityCompletionReady ?? false
                    });
                if ((contactSession && !saved) || !await current(ctx)) return;
                const { implementedInterfaces } = await chrome.storage.local.get({ implementedInterfaces: null }) as { implementedInterfaces?: UnknownRecord | null };
                const supportDisposition = implementedInterfaces?.upsertCallDisposition;
                if (supportDisposition && !isObjectEmpty(autoSelectAdditionalSubmission) && !userCore.getOneTimeLogSetting(userSettings).value) {
                    await dispositionCore.upsertDisposition({
                        serverUrl: manifest.serverUrl,
                        ...ctx,
                        logType: 'Call',
                        sessionId: data.body.call.sessionId,
                        dispositions: { ...autoSelectAdditionalSubmission, ...(contactSession && { copyToContactComments: false }), note: logInfo.note ?? "" }
                    });
                }
            }
        }
        if (requireManualDisposition && await current(ctx)) {
            showNotification({ level: 'warning', message: 'Manual disposition might be needed. Please edit logged call to disposition.', ttl: 5000 });
        }
    }
    // Case: auto log OFF and manual -> open log page
    else if (data.body.redirect) {
        let loggedContactId = null;
        const key = callKey(ctx, `rc-crm-call-log-${data.body.call.sessionId}`);
        const existingCallLogRecord = await chrome.storage.local.get(key) as UnknownRecord;
        if (existingCallLogRecord[key]) {
            loggedContactId = existingCallLogRecord[key].contact?.id ?? null;
        }
        await cacheLogPageData({
            id: data.body.call.sessionId,
            manifest,
            ...ctx,
            logType: 'Call',
            triggerType: triggerTypeInUse,
            platformName,
            direction: data.body.call.direction,
            contactInfo: callMatchedContact ?? [],
            logInfo,
            loggedContactId
        });
        const { implementedInterfaces } = await chrome.storage.local.get({ implementedInterfaces: null }) as { implementedInterfaces?: UnknownRecord | null };
        const useContactSearch = implementedInterfaces?.findContactWithName;
        // add your codes here to log call to your service
        let callPage = logPage.getLogPageRender({
            id: data.body.call.sessionId,
            manifest,
            logType: 'Call',
            triggerType: triggerTypeInUse,
            platformName,
            direction: data.body.call.direction,
            contactInfo: callMatchedContact ?? [],
            logInfo,
            loggedContactId,
            contactPhoneNumber,
            useContactSearch
        });

        // create log page defaulting
        if (triggerTypeInUse === 'createLog') {
            // default form value from user settings
            if (data.body.call.direction === 'Inbound') {
                callPage = await logPageFormDataDefaulting({
                    platform,
                    targetPage: callPage,
                    caseType: 'inboundCall',
                    logType: 'callLog'
                });
            }
            if (data.body.call.direction === 'Outbound') {
                callPage = await logPageFormDataDefaulting({
                    platform,
                    targetPage: callPage,
                    caseType: 'outboundCall',
                    logType: 'callLog'
                });
            }
        }
        if (!await current(ctx)) return;
        getWidgetFrameWindow().postMessage({
            type: 'rc-adapter-update-call-log-page',
            page: callPage,
        }, '*');

        // navigate to call log page
        getWidgetFrameWindow().postMessage({
            type: 'rc-adapter-navigate-to',
            path: `/log/call/${data.body.call.sessionId}`,
        }, '*');
    }
}

export { onEvent };
export default {
    onEvent,
};
