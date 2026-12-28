import { messageKey } from '../../../service/bullhornMessages';
import { captureContactSession, contactSessionCurrent, selectedUif, uifOrigin } from '../../../service/bullhornAuth';
import { conflictPolicyUnchanged, createdContact, placeholderFields } from '../contactCreation';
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

function isConversationAutoLogEnabled(conversation: UnknownRecord, settings: UnknownRecord): boolean {
  const direction = conversation.messages?.[0]?.direction;
  switch (conversation.type) {
    case 'SMS':
      return settings?.autoLogSMS?.value === true;
    case 'VoiceMail':
      return settings?.autoLogVoicemail?.value === true;
    case 'Fax':
      return (direction === 'Inbound' && settings?.autoLogInboundFax?.value === true)
        || (direction === 'Outbound' && settings?.autoLogOutboundFax?.value === true);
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

// Reject submissions from a page opened before a reconnect or backend switch.
const renders = new Map<string, { scope: string; id: string }>();

function sectionKeys(form: UnknownRecord) {
  return Object.keys(form ?? {}).filter(key => /^section_\d+$/.test(key));
}

function validForm(bucket: string, scope: string, form: UnknownRecord) {
  const render = renders.get(bucket);
  const rows = form?.contact ? [form] : sectionKeys(form).map(key => form[key]);
  if (scope === 'legacy') return rows.every(row => row?.messageRenderId === undefined);
  return render?.scope === scope && rows.length > 0 && rows.every(row => row?.messageRenderId === render.id);
}

async function onEvent({ data, manifest, platformInfo, platformName, platform }: EventOptions) {
  void platformInfo;
  const origin = uifOrigin(platformName, manifest.platforms?.[platformName] ?? platform);
  const contactSession = origin ? await captureContactSession(origin) : undefined;
  const bucket = data.body.conversation.conversationLogId ?? data.body.conversation.conversationId;
  const scope = contactSession ? messageKey(contactSession, 'form') : 'legacy';
  const context = process.env.BULLHORN_UIF_ORIGIN ? { messageSession: contactSession ?? null } : {};
  const current = async () => contactSession ? contactSessionCurrent(contactSession) : !await selectedUif();
  const acknowledge = () => responseMessage(data.requestId, { data: 'ok' });
  if (!await current() || (data.body.triggerType === 'logForm' && !validForm(bucket, scope, data.body.formData))) {
    return acknowledge();
  }
  const selection = data.body.selectedMessageIds ?? data.body.formData?.selectedMessageIds;
  const submission = data.body.triggerType !== 'auto' && contactSession && selection != null ? { ...context, selectedMessageIds: selection } : context;
  const correspondents = data.body.conversation.correspondents ?? [];
  const { userSettings } = await chrome.storage.local.get('userSettings') as { userSettings: UnknownRecord };
  if (!await current()) return acknowledge();
  // Case: when auto log and auto pop turned ON, we need to know which event is for the conversation that user is looking at
  if (!contactSession && !(await chrome.storage.local.get('autoPopupMainConverastionId')).autoPopupMainConverastionId) {
    await chrome.storage.local.set({ autoPopupMainConverastionId: data.body.conversation.conversationId });
  }
  if (correspondents[0]?.extensionNumber && !(data.body.triggerType === 'auto' && correspondents.length > 1)) {
    showNotification({ level: 'warning', message: 'Extension numbers cannot be logged', ttl: 3000 });
    return acknowledge();
  }
  const messageAutoPopup = userCore.getSMSPopSetting(userSettings).value;
  let getContactMatchResult: any = null;
  // Case: auto log
  if (data.body.triggerType === 'auto' && !messageAutoPopup) {
    const logInfo = { ...data.body.conversation };
    delete logInfo.selectedMessageIds;
    const eligibleSettings = async () => {
      const latest = await chrome.storage.local.get('userSettings');
      return await current() && isConversationAutoLogEnabled(data.body.conversation, latest.userSettings)
        && !userCore.getSMSPopSetting(latest.userSettings).value ? latest.userSettings : null;
    };
    const conflictFor = (contactInfo: UnknownRecord[]) => getLogConflictInfo({
      platform,
      isAutoLog: true,
      contactInfo,
      logType: 'messageLog',
      direction: '',
      isVoicemail: data.body.conversation.type === 'VoiceMail',
      isFax: data.body.conversation.type === 'Fax'
    });
    // Case: group SMS
    if (correspondents.length > 1) {
      // Group auto-log is only supported for SMS conversations
      if (data.body.conversation.type !== 'SMS') {
        showNotification({ level: 'warning', message: 'Group messages of this type are not supported for auto log. Please log manually.', ttl: 3000 });
        return acknowledge();
      }
      if (isConversationAutoLogEnabled(data.body.conversation, userSettings)) {
        // Resolve every correspondent independently. Ambiguous (multiple matches) or unmatched
        // (unknown contact) members are handled per the beta auto-log preferences instead of
        // blocking the whole group. Members that can't be resolved are skipped (default) and
        // reported afterwards so the resolvable members still get logged.
        let groupRequireManualDisposition = false;
        let skippedMemberCount = 0;
        let missingCreatedDateCount = 0;
        for (const correspondent of correspondents) {
          if (!await eligibleSettings()) return acknowledge();
          if (correspondent.extensionNumber) {
            skippedMemberCount++;
            continue;
          }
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
          let conflictInfo = await conflictFor(contactInfo);
          const { conflictType } = conflictInfo;
          const resolutionSettings = await eligibleSettings();
          if (!resolutionSettings) return acknowledge();
          const existingContacts = contactInfo.filter(c => !c.isNewContact && c.id !== 'createNewContact');
          let defaultingContact = existingContacts.find(c => c.toNumberEntity) ?? existingContacts[0];
          // Sub-case: no matching contact for this member
          if (conflictInfo.conflictType === CONSTANTS.UNKNOWN_CONTACT_CONFLICT_TYPE) {
            if (userCore.getUnknownContactPreferenceSetting(resolutionSettings).value === 'createNewPlaceholderContact') {
              defaultingContact = await createAutoLogPlaceholderContact({
                contactSession,
                platformName,
                manifest,
                platform,
                userSettings: resolutionSettings,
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
              preference: userCore.getMultipleContactsPreferenceSetting(resolutionSettings).value,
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
          if (contactSession && conflictInfo.hasConflict && defaultingContact?.additionalInfo) {
            conflictInfo = await conflictFor([defaultingContact]);
          }
          if (conflictInfo.requireManualDisposition) {
            groupRequireManualDisposition = true;
          }
          const latest = await eligibleSettings();
          if (!latest) return acknowledge();
          if (!conflictPolicyUnchanged(conflictType, resolutionSettings, latest)) {
            skippedMemberCount++;
            continue;
          }
          await logCore.addLog({
            ...submission,
            serverUrl: manifest.serverUrl,
            logType: 'Message',
            logInfo,
            isMain: true,
            note: '',
            additionalSubmission: conflictInfo.autoSelectAdditionalSubmission,
            contactId: defaultingContact?.id,
            contactType: defaultingContact?.type,
            contactName: defaultingContact?.name,
            contactPhoneNumber: correspondent.phoneNumber
          });
        }
        if (!await eligibleSettings()) return acknowledge();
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
      return acknowledge();
    }
    if (!isConversationAutoLogEnabled(data.body.conversation, userSettings)) return acknowledge();
    const messageLogPrefId = messageKey(contactSession ?? null, 'rc-crm-conversation-pref-' + data.body.conversation.conversationLogId);
    const existingConversationLogPref = await chrome.storage.local.get(messageLogPrefId) as UnknownRecord;
    if (!await eligibleSettings()) return acknowledge();
    const saved = existingConversationLogPref[messageLogPrefId];
    if (saved?.contact?.id && saved.contact.id !== 'createNewContact') {
      await logCore.addLog({
        ...submission,
        serverUrl: manifest.serverUrl,
        logType: 'Message',
        logInfo,
        isMain: true,
        note: '',
        additionalSubmission: saved.additionalSubmission,
        contactId: saved.contact.id,
        contactType: saved.contact.type,
        contactName: saved.contact.name,
      });
      return acknowledge();
    }
    else {
      const correspondent = correspondents[0] ?? {};
      const match = await contactCore.getContact({
        contactSession,
        serverUrl: manifest.serverUrl,
        phoneNumber: correspondent.phoneNumber,
        platformName
      });
      if (match.matched === false) {
        return acknowledge();
      }
      getContactMatchResult = match.contactInfo;
      const matchedContacts = Array.isArray(getContactMatchResult) ? getContactMatchResult : [];
      let { hasConflict, conflictType, autoSelectAdditionalSubmission, requireManualDisposition } = await conflictFor(getContactMatchResult);
      let defaultingContact = contactSession ? matchedContacts.find(c => !c.isNewContact && c.id !== 'createNewContact') : matchedContacts[0] ?? null;
      let autoLogSkipMessage: string | null = null;
      const resolutionSettings = await eligibleSettings();
      if (!resolutionSettings) return acknowledge();
      if (hasConflict) {
        if (conflictType === CONSTANTS.UNKNOWN_CONTACT_CONFLICT_TYPE && userCore.getUnknownContactPreferenceSetting(resolutionSettings).value === 'createNewPlaceholderContact') {
          defaultingContact = await createAutoLogPlaceholderContact({
            contactSession,
            platformName,
            manifest,
            platform,
            userSettings: resolutionSettings,
            phoneNumber: correspondent.phoneNumber,
            correspondentName: correspondent.name,
            contactInfo: matchedContacts,
          });
          if (!defaultingContact) {
            return acknowledge();
          }
          hasConflict = false;
        }
        else if (conflictType === CONSTANTS.MULTIPLE_CONTACTS_CONFLICT_TYPE) {
          const resolution = resolveMultipleContactsByPreference({
            contactInfo: matchedContacts,
            preference: userCore.getMultipleContactsPreferenceSetting(resolutionSettings).value,
          });
          if (resolution.missingCreatedDate) {
            autoLogSkipMessage = earliestCreatedMissingFieldMessage(unresolvedMessageLabel(data.body.conversation.type));
          }
          else if (resolution.resolved && resolution.contact) {
            defaultingContact = resolution.contact;
            hasConflict = false;
          }
        }
        if (contactSession && !hasConflict && defaultingContact?.additionalInfo) {
          ({ autoSelectAdditionalSubmission, requireManualDisposition } = await conflictFor([defaultingContact]));
        }
      }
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
        const latest = await eligibleSettings();
        if (!latest || !conflictPolicyUnchanged(conflictType, resolutionSettings, latest)) return acknowledge();
        await logCore.addLog({
          ...submission,
          serverUrl: manifest.serverUrl,
          logType: 'Message',
          logInfo,
          isMain: true,
          note: '',
          additionalSubmission: autoSelectAdditionalSubmission,
          contactId: defaultingContact?.id,
          contactType: defaultingContact?.type,
          contactName: defaultingContact?.name,
        });
      }
      if (!await eligibleSettings()) return acknowledge();
      if (requireManualDisposition) {
        showNotification({ level: 'warning', message: 'Manual disposition might be needed. Please edit logged message to disposition.', ttl: 5000 });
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
          contactSession,
          platformName,
          serverUrl: manifest.serverUrl,
          phoneNumber: correspondents[0]?.phoneNumber,
          newContactName: data.body.formData.newContactName,
          newContactType: data.body.formData.newContactType,
          additionalSubmission
        }) as UnknownRecord;
        newContactInfo = createdContact(newContactResp);
        if (!newContactInfo) {
          return acknowledge();
        }
        if (!await current()) return acknowledge();
        if (userCore.getopenContactPageAfterCreationSetting(userSettings).value) {
          await contactCore.openContactPage({ manifest, platformName, phoneNumber: correspondents[0]?.phoneNumber, contactId: newContactInfo.id, contactType: data.body.formData.newContactType });
        }
      }
      if (!await current()) return acknowledge();
      await logCore.addLog({
        ...submission,
        serverUrl: manifest.serverUrl,
        logType: 'Message',
        logInfo: data.body.conversation,
        isMain: true,
        note: '',
        additionalSubmission,
        contactId: newContactInfo?.id ?? logContactId(data.body.formData.contact, platformName),
        contactType: data.body.formData.newContactType || data.body.formData.contactType,
        contactName: data.body.formData.newContactName || data.body.formData.contactName,
      });
    }
    // Case: group form
    else {
      for (const form of sectionKeys(data.body.formData)) {
        if (!await current()) return acknowledge();
        const formData = data.body.formData[form];
        const additionalSubmission = contactSession ? { ...formData.additionalSubmission } : {};
        const additionalFields = manifest.platforms[platformName].page?.messageLog?.additionalFields ?? [];
        const newContactAdditionalFields = manifest.platforms[platformName].page?.newContact?.additionalFields ?? [];
        for (const f of additionalFields.concat(newContactAdditionalFields)) {
          if (formData[f.const] != "none" && (!contactSession || formData[f.const] !== undefined)) {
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
          if (!await current()) return acknowledge();
          if (userCore.getopenContactPageAfterCreationSetting(userSettings).value) {
            await contactCore.openContactPage({ manifest, platformName, phoneNumber: formData.contactPhoneNumber, contactId: newContactInfo.id, contactType: formData.newContactType });
          }
        }
        if (!await current()) return acknowledge();
        await logCore.addLog({
          ...submission,
          serverUrl: manifest.serverUrl,
          logType: 'Message',
          logInfo: data.body.conversation,
          isMain: true,
          note: '',
          additionalSubmission,
          contactId: newContactInfo?.id ?? logContactId(formData.contact, platformName),
          contactType: formData.newContactType || formData.contactType,
          contactName: formData.newContactName || formData.contactName,
          contactPhoneNumber: formData.contactPhoneNumber
        });
      }
    }
  }
  // Case: Open page OR auto pop up log page
  else {
    if (data.body.redirect || messageAutoPopup) {
      getContactMatchResult = {};
      for (const correspondent of correspondents) {
        if (!await current()) return acknowledge();
        const singleContactMatchResult = await contactCore.getContact({
          contactSession,
          serverUrl: manifest.serverUrl,
          phoneNumber: correspondent.phoneNumber,
          platformName
        });
        const cachedSearchContactKey = messageKey(contactSession ?? null, 'rc-crm-search-contact-' + correspondent.phoneNumber);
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
      if (!await current()) return acknowledge();
      const messageRenderId = contactSession ? crypto.randomUUID() : undefined;
      await cacheLogPageData({
        ...(messageRenderId && { messageRenderId }),
        ...(contactSession && { messageCacheKey: messageKey(contactSession, 'cacheLogPageData') }),
        id: data.body.conversation.conversationId,
        manifest,
        logType: 'Message',
        triggerType: data.body.triggerType,
        platformName,
        direction: '',
        contactInfo: platformName === 'bullhorn' && correspondents.length === 1
          ? getContactMatchResult[correspondents[0]?.phoneNumber] ?? []
          : getContactMatchResult.contactInfo ?? [],
        getContactMatchResult
      });
      const { implementedInterfaces } = await chrome.storage.local.get({ implementedInterfaces: null }) as { implementedInterfaces?: UnknownRecord | null };
      const useContactSearch = implementedInterfaces?.findContactWithName;
      let messagePage = null;
      if (correspondents.length > 1) {
        messagePage = groupLogPage.getGroupLogPageRender({
          id: data.body.conversation.conversationId,
          manifest,
          platformName,
          correspondentsData: getContactMatchResult,
          useContactSearch
        });
      }
      else {
        const contactInfo = getContactMatchResult[correspondents[0]?.phoneNumber];
        messagePage = logPage.getLogPageRender({
          id: data.body.conversation.conversationId,
          manifest,
          logType: 'Message',
          triggerType: data.body.triggerType,
          platformName,
          direction: '',
          contactInfo: contactInfo ?? [],
          contactPhoneNumber: correspondents[0]?.phoneNumber,
          useContactSearch
        });
      }
      const sections = correspondents.length > 1 ? sectionKeys(messagePage.formData) : undefined;
      const caseTypes = new Map([
        ['SMS', 'message'], ['Thread', 'message'], ['Fax', 'fax'], ['VoiceMail', 'voicemail'],
      ]);
      const caseType = caseTypes.get(data.body.conversation.type);
      if (caseType) {
        messagePage = await logPageFormDataDefaulting({
          platform, targetPage: messagePage, caseType, logType: 'messageLog', sections,
        });
      }

      if (!await current()) return acknowledge();
      if (messageRenderId) {
        const rows = sections?.map(key => messagePage.formData[key]) ?? [messagePage.formData];
        for (const row of rows) row.messageRenderId = messageRenderId;
        renders.set(bucket, { scope, id: messageRenderId });
      } else {
        renders.delete(bucket);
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
  acknowledge();
}

export { onEvent };
export default {
  onEvent,
};
