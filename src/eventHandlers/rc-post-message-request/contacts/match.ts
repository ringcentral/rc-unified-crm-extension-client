import { sameContact } from '../../../lib/contactIdentity';
import { t } from '../../../i18n';
import contactCore from '../../../core/contact';
import { selectedUif } from '../../../service/bullhornAuth';
import { showNotification, responseMessage } from '../../../lib/util';

type UnknownRecord = Record<string, any>;

type EventOptions = {
    data: UnknownRecord;
    manifest: UnknownRecord;
    platformInfo?: UnknownRecord;
    platformName: string;
    platform?: UnknownRecord;
};

function getWidgetFrameWindow(): Window & UnknownRecord {
    return document.querySelector<HTMLIFrameElement>('#rc-widget-adapter-frame')!.contentWindow! as Window & UnknownRecord;
}

async function onEvent({ data, manifest, platformInfo, platformName, platform }: EventOptions) {
    void platformInfo;
    void platform;
    console.log(`start contact matching for ${data.body.phoneNumbers.length} numbers...`);
    const { userSettings } = await chrome.storage.local.get('userSettings') as { userSettings: UnknownRecord };
    let matchedContacts: UnknownRecord = {};
    // Case: this is a follow-up contact match event triggered by other functions so to register the matched contacts
    const phoneNumber = data.body.phoneNumbers[0];
    const taskKey = `tempContactMatchTask-${phoneNumber}`;
    const task = ((await chrome.storage.local.get(taskKey)) as UnknownRecord)[taskKey] as UnknownRecord[];
    const discardTask = Array.isArray(task) && platformName === 'bullhorn' && await selectedUif();
    if (discardTask) await chrome.storage.local.remove(taskKey);
    if (!discardTask && data.body.phoneNumbers.length === 1 && Array.isArray(task)) {
        const contacts = task.filter(c => !c.isNewContact);
        const cachedSearchContactKey = `rc-crm-search-contact-${phoneNumber}`;
        const storageObj = await chrome.storage.local.get(cachedSearchContactKey) as UnknownRecord;
        for (const cached of storageObj[cachedSearchContactKey] ?? []) {
            if (!cached.isNewContact && !contacts.some(c => sameContact(c, cached, platformName))) {
                contacts.unshift(cached);
            }
        }
        matchedContacts[phoneNumber] = contacts.map(c => ({
            id: c.id,
            type: platformName,
            name: c.name,
            phoneNumbers: [{ phoneNumber: c.phone ?? phoneNumber, phoneType: 'direct' }],
            entityType: platformName,
            contactType: c.type,
            createdDate: c.createdDate,
            mostRecentActivityDate: c.mostRecentActivityDate,
            additionalInfo: c.additionalInfo
        }));
        await chrome.storage.local.remove(taskKey);
        console.log('contact match task done.')
    }
    // Case: this is a contact match event triggered as contact match event itself
    else {
        // Segment an array of phone numbers into one at a time. 
        // This is to prevent fetching too many contacts at once and causing timeout.
        const contactPhoneNumber = data.body.phoneNumbers[0];
        const allowExtensionNumberLogging = userSettings?.allowExtensionNumberLogging?.value ?? false;
        // If it's direct number (starting with +), go ahead
        // If not a direct number, but allow extension number logging, go ahead as well
        if (contactPhoneNumber.startsWith('+') || allowExtensionNumberLogging) {
            // query on 3rd party API to get the matched contact info and return
            let result: UnknownRecord;
            try {
                result = await contactCore.getContact({
                    serverUrl: manifest.serverUrl, phoneNumber: contactPhoneNumber, platformName,
                    isFromManual: data.body.triggerFrom === 'manual', isExtensionNumber: !contactPhoneNumber.startsWith('+'),
                    isForceRefresh: true, isToTriggerContactMatch: false, widgetMatch: true
                });
            } catch (error) {
                // Keep the widget queue moving while the popup handles session recovery.
                const response = (error as UnknownRecord)?.response;
                const warning = response?.data?.returnMessage;
                const authError = response?.status === 400 || response?.status === 401;
                result = {
                    matched: false,
                    returnMessage: {
                        messageType: warning?.messageType ?? 'warning',
                        message: warning?.message || t(authError ? 'notifications.warning.connectToCrm' : 'settings.appearance.error'),
                        ttl: warning?.ttl ?? 3000,
                        details: warning?.details
                    }
                };
            }
            const { matched: contactMatched, returnMessage: contactMatchReturnMessage, contactInfo } = result;
            if (contactMatched) {
                if (!matchedContacts[contactPhoneNumber]) {
                    matchedContacts[contactPhoneNumber] = [];
                }
                if (contactInfo.some(c => !c.isNewContact)) {
                    for (const contactInfoItem of contactInfo) {
                        if (contactInfoItem.isNewContact) {
                            continue;
                        }
                        matchedContacts[contactPhoneNumber].push({
                            id: contactInfoItem.id,
                            type: platformName,
                            name: contactInfoItem.name,
                            phoneNumbers: [
                                {
                                    phoneNumber: contactPhoneNumber,
                                    phoneType: 'direct'
                                }
                            ],
                            entityType: platformName,
                            contactType: contactInfoItem.type,
                            createdDate: contactInfoItem.createdDate,
                            additionalInfo: contactInfoItem.additionalInfo,
                            mostRecentActivityDate: contactInfoItem.mostRecentActivityDate
                        });
                    }
                }
                if (matchedContacts[contactPhoneNumber].length > 0) {
                    console.log(`contact matched for ${contactPhoneNumber}`);
                }
                else {
                    if (data.body.triggerFrom === 'manual') {
                        showNotification({ level: contactMatchReturnMessage?.messageType, message: contactMatchReturnMessage?.message, ttl: contactMatchReturnMessage?.ttl, details: contactMatchReturnMessage?.details });
                    }
                    console.log(`contact not matched for ${contactPhoneNumber}`);
                }
            }
            else {
                if (data.body.triggerFrom === 'manual') {
                    showNotification({ level: contactMatchReturnMessage?.messageType, message: contactMatchReturnMessage?.message, ttl: contactMatchReturnMessage?.ttl, details: contactMatchReturnMessage?.details });
                }
                console.log(`contact not matched for ${contactPhoneNumber}`);
            }
        }
        // After match task done above, re-organize the request so to make it ready for next round
        if (data.body.phoneNumbers.length > 1) {
            const remainingPhoneNumbers = data.body.phoneNumbers.slice(1);
            // Do another contact match with remaining phone numbers
            getWidgetFrameWindow().postMessage({
                type: 'rc-adapter-trigger-contact-match',
                phoneNumbers: remainingPhoneNumbers,
            }, '*');
        }
    }
    // return matched contact object with phone number as key
    responseMessage(
        data.requestId,
        {
            data: matchedContacts
        }
    );
}

export { onEvent };
export default {
    onEvent,
};
