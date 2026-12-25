import { captureContactSession, contactSessionCurrent, uifOrigin } from '../../../service/bullhornAuth';
import { createdContact, placeholderFields } from '../contactCreation';
import { logContactId, sameContact } from '../../../lib/contactIdentity';
import userCore from '../../../core/user';
import { showNotification, responseMessage } from '../../../lib/util';
import logCore from '../../../core/log';
import contactCore from '../../../core/contact';
import { getLogConflictInfo, logPageFormDataDefaulting, cacheLogPageData, resolveMultipleContactsByPreference } from '../../../lib/logUtil';
import moment from 'moment';
import logPage from '../../../components/logPage';
import groupLogPage from '../../../components/groupLogPage';
import { CONSTANTS } from '../../../misc/constant';

type UnknownRecord = Record<string, any>;

type EventOptions = {
  data: UnknownRecord;
  manifest: UnknownRecord;
  platformInfo?: UnknownRecord;
  platformName: string;
  platform: UnknownRecord;
};

function getWidgetFrameWindow(): Window {
  return document.querySelector<HTMLIFrameElement>('#rc-widget-adapter-frame')!.contentWindow!;
}

function unresolvedMessageLabel(conversationType: string): string {
  switch (conversationType) {
    case 'VoiceMail':
      return 'Voicemail';
    case 'Fax':
      return 'Fax';
    default:
      return 'Message';
  }
}

function earliestCreatedMissingFieldMessage(activityLabel: string): string {
  return `${activityLabel} not logged. The earliest-created contact resolver requires every matched contact to include a created date. Contact your App Connect developer to add createdDate to the connector findContact response.`;
}

function isConversationAutoLogEnabled({
  conversation,
  isAutoLogSMS,
  isAutoLogVoicemail,
  isAutoLogInboundFax,
  isAutoLogOutboundFax,
}: UnknownRecord): boolean {
  const direction = conversation.messages?.[0]?.direction;
  switch (conversation.type) {
    case 'SMS':
      return isAutoLogSMS;
    case 'VoiceMail':
      return isAutoLogVoicemail;
    case 'Fax':
      return (direction === 'Inbound' && isAutoLogInboundFax) || (direction === 'Outbound' && isAutoLogOutboundFax);
    default:
      return false;
  }
}

async function createAutoLogPlaceholderContact({
  contactSession,
  platformName,
  manifest,
  platform,
  userSettings,
  phoneNumber,
  correspondentName,
  contactInfo,
}: UnknownRecord): Promise<UnknownRecord> {
  const newContactType = userCore.getNewContactTypeSetting(userSettings, platform.contactTypes).value;
  const newContactName = userCore.getNewContactNamePrefixSetting(userSettings).value + (correspondentName ? `${correspondentName} ` : '') + phoneNumber;
  const additionalSubmission = platform.page?.newContact?.additionalFields
    ? placeholderFields(contactInfo?.[0]?.additionalInfo?.[newContactType]) : {};
  const newContactResp = await contactCore.createContact({
    contactSession,
    platformName,
    serverUrl: manifest.serverUrl,
    phoneNumber,
    newContactName,
    newContactType,
    additionalSubmission,
  }) as UnknownRecord;
  return createdContact(newContactResp);
}

async function onEvent({ data, manifest, platformInfo, platformName, platform }: EventOptions) {
  void platformInfo;
  const bindSession = data.body.triggerType === 'auto'
    || (data.body.triggerType === 'logForm' && !data.body.formData.contact);
  const origin = bindSession && uifOrigin(platformName, manifest.platforms?.[platformName] ?? platform);
  const contactSession = origin ? await captureContactSession(origin) : undefined;
  async function groupChanged() {
    if (await contactSessionCurrent(contactSession)) return false;
    showNotification({ level: 'warning', message: 'Bullhorn session changed. Reconnect and review the remaining group messages.', ttl: 5000 });
    return true;
  }
  const { userSettings } = await chrome.storage.local.get('userSettings') as { userSettings: UnknownRecord };
  console.log('message log request for', data.body.conversation.conversationLogId, data.body.triggerType);
  // Case: when auto log and auto pop turned ON, we need to know which event is for the conversation that user is looking at
  const { autoPopupMainConverastionId } = await chrome.storage.local.get({ autoPopupMainConverastionId: null }) as { autoPopupMainConverastionId?: string | null };
  if (!autoPopupMainConverastionId) {
    await chrome.storage.local.set({ autoPopupMainConverastionId: data.body.conversation.conversationId });
  }
  if (data?.body?.conversation?.correspondents[0]?.extensionNumber) {
    showNotification({ level: 'warning', message: 'Extension numbers cannot be logged', ttl: 3000 });
    responseMessage(data.requestId, { data: 'ok' });
    return;
  }
  const isAutoLogSMS = userSettings?.autoLogSMS?.value ?? false;
  const isAutoLogVoicemail = userSettings?.autoLogVoicemail?.value ?? false;
  const isAutoLogInboundFax = userSettings?.autoLogInboundFax?.value ?? false;
  const isAutoLogOutboundFax = userSettings?.autoLogOutboundFax?.value ?? false;

  const messageAutoPopup = userCore.getSMSPopSetting(userSettings).value;
  const messageLogPrefId = `rc-crm-conversation-pref-${data.body.conversation.conversationLogId}`;
  const existingConversationLogPref = await chrome.storage.local.get(messageLogPrefId) as UnknownRecord;
  let getContactMatchResult: any = null;
  // Case: auto log
  if (data.body.triggerType === 'auto' && !messageAutoPopup) {
    // Case: group SMS
    if (data.body.conversation.correspondents.length > 1) {
      // Group auto-log is only supported for SMS conversations
      if (data.body.conversation.type !== 'SMS') {
        showNotification({ level: 'warning', message: 'Group messages of this type are not supported for auto log. Please log manually.', ttl: 3000 });
        responseMessage(data.requestId, { data: 'ok' });
        return;
      }
      if (isAutoLogSMS) {
        // Resolve every correspondent independently. Ambiguous (multiple matches) or unmatched
        // (unknown contact) members are handled per the beta auto-log preferences instead of
        // blocking the whole group. Members that can't be resolved are skipped (default) and
        // reported afterwards so the resolvable members still get logged.
        const unknownContactPreference = userCore.getUnknownContactPreferenceSetting(userSettings).value;
        const multipleContactsPreference = userCore.getMultipleContactsPreferenceSetting(userSettings).value;
        let groupRequireManualDisposition = false;
        let skippedMemberCount = 0;
        let missingCreatedDateCount = 0;
        for (const correspondent of data.body.conversation.correspondents) {
          if (contactSession && await groupChanged()) break;
          const match = await contactCore.getContact({
            contactSession,
            serverUrl: manifest.serverUrl,
            phoneNumber: correspondent.phoneNumber,
            platformName
          });
          if (match.matched === false) {
            skippedMemberCount++;
            continue;
          }
          const contactInfo = match.contactInfo ?? [];
          const conflictInfo = await getLogConflictInfo({
            platform,
            isAutoLog: isAutoLogSMS,
            contactInfo,
            logType: 'messageLog',
            direction: '',
            isVoicemail: false,
            isFax: false
          });
          const existingContacts = contactInfo.filter(c => !c.isNewContact);
          let defaultingContact = existingContacts.find(c => c.toNumberEntity) ?? existingContacts[0];
          // Sub-case: no matching contact for this member
          if (conflictInfo.conflictType === CONSTANTS.UNKNOWN_CONTACT_CONFLICT_TYPE) {
            if (unknownContactPreference === 'createNewPlaceholderContact') {
              defaultingContact = await createAutoLogPlaceholderContact({
                contactSession,
                platformName,
                manifest,
                platform,
                userSettings,
                phoneNumber: correspondent.phoneNumber,
                correspondentName: correspondent.name,
                contactInfo,
              });
              if (!defaultingContact) continue;
            }
            else {
              // Default: skip logging for this member
              skippedMemberCount++;
              continue;
            }
          }
          // Sub-case: multiple contacts matched for this member
          else if (conflictInfo.conflictType === CONSTANTS.MULTIPLE_CONTACTS_CONFLICT_TYPE) {
            const resolution = resolveMultipleContactsByPreference({
              contactInfo,
              preference: multipleContactsPreference,
            });
            if (resolution.missingCreatedDate) {
              missingCreatedDateCount++;
              continue;
            }
            if (!resolution.resolved || !resolution.contact) {
              skippedMemberCount++;
              continue;
            }
            defaultingContact = resolution.contact;
          }
          if (contactSession && await groupChanged()) break;
          if (conflictInfo.requireManualDisposition) {
            groupRequireManualDisposition = true;
          }
          await logCore.addLog({
            serverUrl: manifest.serverUrl,
            logType: 'Message',
            logInfo: data.body.conversation,
            isMain: true,
            note: '',
            additionalSubmission: conflictInfo.autoSelectAdditionalSubmission,
            contactId: defaultingContact?.id,
            contactType: defaultingContact?.type,
            contactName: defaultingContact?.name,
            contactPhoneNumber: correspondent.phoneNumber
          });
        }
        if (missingCreatedDateCount > 0) {
          showNotification({ level: 'warning', message: earliestCreatedMissingFieldMessage('Group message'), ttl: 5000 });
        }
        if (skippedMemberCount > 0) {
          showNotification({ level: 'warning', message: `${skippedMemberCount} group member(s) could not be auto-logged (no match or multiple matches). Please log them manually.`, ttl: 5000 });
        }
        if (groupRequireManualDisposition) {
          showNotification({ level: 'warning', message: 'Manual disposition might be needed. Please edit logged message to disposition.', ttl: 5000 });
        }
      }
      responseMessage(data.requestId, { data: 'ok' });
      return;
    }
    // Sub-case: has existing pref setup, log directly
    if (existingConversationLogPref[messageLogPrefId]) {
      // auto log - has existing pref
      await logCore.addLog({
        serverUrl: manifest.serverUrl,
        logType: 'Message',
        logInfo: data.body.conversation,
        isMain: true,
        note: '',
        additionalSubmission: existingConversationLogPref[messageLogPrefId].additionalSubmission,
        contactId: existingConversationLogPref[messageLogPrefId].contact.id,
        contactType: existingConversationLogPref[messageLogPrefId].contact.type,
        contactName: existingConversationLogPref[messageLogPrefId].contact.name,
      });
      responseMessage(data.requestId, { data: 'ok' });
      return;
    }
    else {
      const correspondent = data.body.conversation.correspondents[0];
      const shouldAutoLog = isConversationAutoLogEnabled({
        conversation: data.body.conversation,
        isAutoLogSMS,
        isAutoLogVoicemail,
        isAutoLogInboundFax,
        isAutoLogOutboundFax,
      });
      const match = await contactCore.getContact({
        contactSession,
        serverUrl: manifest.serverUrl,
        phoneNumber: correspondent.phoneNumber,
        platformName
      });
      if (match.matched === false) {
        responseMessage(data.requestId, { data: 'ok' });
        return;
      }
      getContactMatchResult = match.contactInfo;
      const matchedContacts = Array.isArray(getContactMatchResult) ? getContactMatchResult : [];
      const getLogConflictInfoResult = await getLogConflictInfo({
        platform,
        isAutoLog: shouldAutoLog,
        contactInfo: getContactMatchResult,
        logType: 'messageLog',
        direction: '',
        isVoicemail: data.body.conversation.type === 'VoiceMail',
        isFax: data.body.conversation.type === 'Fax'
      });
      let hasConflict = getLogConflictInfoResult.hasConflict;
      const autoSelectAdditionalSubmission = getLogConflictInfoResult.autoSelectAdditionalSubmission;
      const requireManualDisposition = getLogConflictInfoResult.requireManualDisposition;
      let defaultingContact = matchedContacts[0] ?? null;
      let autoLogSkipMessage: string | null = null;
      if (shouldAutoLog && hasConflict) {
        if (getLogConflictInfoResult.conflictType === CONSTANTS.UNKNOWN_CONTACT_CONFLICT_TYPE && userCore.getUnknownContactPreferenceSetting(userSettings).value === 'createNewPlaceholderContact') {
          defaultingContact = await createAutoLogPlaceholderContact({
            contactSession,
            platformName,
            manifest,
            platform,
            userSettings,
            phoneNumber: correspondent.phoneNumber,
            correspondentName: correspondent.name,
            contactInfo: matchedContacts,
          });
          if (!defaultingContact) {
            responseMessage(data.requestId, { data: 'ok' });
            return;
          }
          hasConflict = false;
        }
        else if (getLogConflictInfoResult.conflictType === CONSTANTS.MULTIPLE_CONTACTS_CONFLICT_TYPE) {
          const resolution = resolveMultipleContactsByPreference({
            contactInfo: matchedContacts,
            preference: userCore.getMultipleContactsPreferenceSetting(userSettings).value,
          });
          if (resolution.missingCreatedDate) {
            autoLogSkipMessage = earliestCreatedMissingFieldMessage(unresolvedMessageLabel(data.body.conversation.type));
          }
          else if (resolution.resolved && resolution.contact) {
            defaultingContact = resolution.contact;
            hasConflict = false;
          }
        }
      }
      if (shouldAutoLog) {
        if (hasConflict) {
          if (autoLogSkipMessage) {
            showNotification({ level: 'warning', message: autoLogSkipMessage, ttl: 5000 });
          }
          else {
            const conflictLog = {
              type: 'Message',
              id: data.body.conversation.conversationId,
              direction: '',
              contactInfo: getContactMatchResult ?? [],
              date: moment(data.body.conversation.messages[0].creationTime).format('MM/DD/YYYY')
            };
            const conflictContent = logCore.getConflictContentFromUnresolvedLog(conflictLog);
            showNotification({ level: 'warning', message: `${unresolvedMessageLabel(data.body.conversation.type)} not logged. ${conflictContent.description}.`, ttl: 5000 });
          }
        }
        else {
          await logCore.addLog({
            serverUrl: manifest.serverUrl,
            logType: 'Message',
            logInfo: data.body.conversation,
            isMain: true,
            note: '',
            additionalSubmission: autoSelectAdditionalSubmission,
            contactId: defaultingContact?.id,
            contactType: defaultingContact?.type,
            contactName: defaultingContact?.name,
          });
        }
        if (requireManualDisposition) {
          showNotification({ level: 'warning', message: 'Manual disposition might be needed. Please edit logged message to disposition.', ttl: 5000 });
        }
      }
    }
  }
  // Case: manual log, submit
  else if (data.body.triggerType === 'logForm') {
    // user manaully submit message log form
    // Case: single form
    if (data.body.formData.contact) {
      let additionalSubmission = {};
      const additionalFields = manifest.platforms[platformName].page?.messageLog?.additionalFields ?? [];
      const newContactAdditionalFields = manifest.platforms[platformName].page?.newContact?.additionalFields ?? [];
      for (const f of additionalFields.concat(newContactAdditionalFields)) {
        if (data.body.formData[f.const] != "none") {
          additionalSubmission[f.const] = data.body.formData[f.const];
        }
      }
      let newContactInfo: UnknownRecord = {};
      if (data.body.formData.contact === 'createNewContact' && data.body.redirect) {
        const newContactResp = await contactCore.createContact({
          platformName,
          serverUrl: manifest.serverUrl,
          phoneNumber: data.body.conversation.correspondents[0].phoneNumber,
          newContactName: data.body.formData.newContactName,
          newContactType: data.body.formData.newContactType,
          additionalSubmission
        }) as UnknownRecord;
        newContactInfo = createdContact(newContactResp);
        if (!newContactInfo) {
          responseMessage(data.requestId, { data: 'ok' });
          return;
        }
        if (userCore.getopenContactPageAfterCreationSetting(userSettings).value) {
          await contactCore.openContactPage({ manifest, platformName, phoneNumber: data.body.conversation.correspondents[0].phoneNumber, contactId: newContactInfo.id, contactType: data.body.formData.newContactType });
        }
      }
      await logCore.addLog({
        serverUrl: manifest.serverUrl,
        logType: 'Message',
        logInfo: data.body.conversation,
        isMain: true,
        note: '',
        additionalSubmission,
        contactId: newContactInfo?.id ?? logContactId(data.body.formData.contact, platformName),
        contactType: data.body.formData.newContactType === '' ? data.body.formData.contactType : data.body.formData.newContactType,
        contactName: data.body.formData.newContactName === '' ? data.body.formData.contactName : data.body.formData.newContactName,
      });
    }
    // Case: group form
    else {
      for (const form in data.body.formData) {
        if (contactSession && await groupChanged()) break;
        const formData = data.body.formData[form];
        let additionalSubmission = {};
        const additionalFields = manifest.platforms[platformName].page?.messageLog?.additionalFields ?? [];
        const newContactAdditionalFields = manifest.platforms[platformName].page?.newContact?.additionalFields ?? [];
        for (const f of additionalFields.concat(newContactAdditionalFields)) {
          if (formData[f.const] != "none") {
            additionalSubmission[f.const] = formData[f.const];
          }
        }
        let newContactInfo: UnknownRecord = {};
        if (formData.contact === 'createNewContact' && data.body.redirect) {
          const newContactResp = await contactCore.createContact({
            contactSession,
            platformName,
            serverUrl: manifest.serverUrl,
            phoneNumber: formData.contactPhoneNumber,
            newContactName: formData.newContactName,
            newContactType: formData.newContactType,
            additionalSubmission
          }) as UnknownRecord;
          newContactInfo = createdContact(newContactResp);
          if (!newContactInfo) continue;
          if (userCore.getopenContactPageAfterCreationSetting(userSettings).value) {
            await contactCore.openContactPage({ manifest, platformName, phoneNumber: formData.contactPhoneNumber, contactId: newContactInfo.id, contactType: formData.newContactType });
          }
        }
        if (contactSession && await groupChanged()) break;
        await logCore.addLog({
          serverUrl: manifest.serverUrl,
          logType: 'Message',
          logInfo: data.body.conversation,
          isMain: true,
          note: '',
          additionalSubmission,
          contactId: newContactInfo?.id ?? logContactId(formData.contact, platformName),
          contactType: formData.newContactType === '' ? formData.contactType : formData.newContactType,
          contactName: formData.newContactName === '' ? formData.contactName : formData.newContactName,
          contactPhoneNumber: formData.contactPhoneNumber
        });
      }
    }
  }
  // Case: Open page OR auto pop up log page
  else {
    if (data.body.redirect || messageAutoPopup) {
      getContactMatchResult = {};
      for (const correspondent of data.body.conversation.correspondents) {
        const singleContactMatchResult = await contactCore.getContact({
          serverUrl: manifest.serverUrl,
          phoneNumber: correspondent.phoneNumber,
          platformName
        });
        const cachedSearchContactKey = `rc-crm-search-contact-${correspondent.phoneNumber}`;
        const storageObj = await chrome.storage.local.get(cachedSearchContactKey) as UnknownRecord;
        const cachedContacts = (storageObj[cachedSearchContactKey] || []) as UnknownRecord[];

        for (const cachedContact of cachedContacts) {
          if (!singleContactMatchResult?.contactInfo?.some(c => sameContact(c, cachedContact, platformName))) {
            singleContactMatchResult?.contactInfo?.unshift(cachedContact);
          }
        }

        if (singleContactMatchResult?.contactInfo) {
          getContactMatchResult[correspondent.phoneNumber] = singleContactMatchResult?.contactInfo;
        }
      }
      // add your codes here to log call to your service
      await cacheLogPageData({
        id: data.body.conversation.conversationId,
        manifest,
        logType: 'Message',
        triggerType: data.body.triggerType,
        platformName,
        direction: '',
        contactInfo: platformName === 'bullhorn' && data.body.conversation.correspondents.length === 1
          ? getContactMatchResult[data.body.conversation.correspondents[0].phoneNumber] ?? []
          : getContactMatchResult.contactInfo ?? [],
        getContactMatchResult
      });
      const { implementedInterfaces } = await chrome.storage.local.get({ implementedInterfaces: null }) as { implementedInterfaces?: UnknownRecord | null };
      const useContactSearch = implementedInterfaces?.findContactWithName;
      let messagePage = null;
      if (data.body.conversation.correspondents.length > 1) {
        messagePage = groupLogPage.getGroupLogPageRender({
          id: data.body.conversation.conversationId,
          manifest,
          platformName,
          correspondentsData: getContactMatchResult,
          useContactSearch
        });
      }
      else {
        const contactInfo = getContactMatchResult[data.body.conversation.correspondents[0].phoneNumber];
        messagePage = logPage.getLogPageRender({
          id: data.body.conversation.conversationId,
          manifest,
          logType: 'Message',
          triggerType: data.body.triggerType,
          platformName,
          direction: '',
          contactInfo: contactInfo ?? [],
          contactPhoneNumber: data.body?.conversation?.correspondents[0]?.phoneNumber,
          useContactSearch
        });
      }
      switch (data.body.conversation.type) {
        case 'SMS':
        case 'Thread':
          messagePage = await logPageFormDataDefaulting({
            platform,
            targetPage: messagePage,
            caseType: 'message',
            logType: 'messageLog'
          });
          break;
        case 'Fax':
          messagePage = await logPageFormDataDefaulting({
            platform,
            targetPage: messagePage,
            caseType: 'fax',
            logType: 'messageLog'
          });
          break;
        case 'VoiceMail':
          messagePage = await logPageFormDataDefaulting({
            platform,
            targetPage: messagePage,
            caseType: 'voicemail',
            logType: 'messageLog'
          });
          break;
      }

      getWidgetFrameWindow().postMessage({
        type: 'rc-adapter-update-messages-log-page',
        page: messagePage
      }, '*');

      // navigate to message log page
      getWidgetFrameWindow().postMessage({
        type: 'rc-adapter-navigate-to',
        path: `/log/messages/${data.body.conversation.conversationId}`, // conversation id that you received from message logger event
      }, '*');
    }
  }
  // response to widget
  responseMessage(data.requestId, { data: 'ok' });
}

export { onEvent };
export default {
  onEvent,
};
