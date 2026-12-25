import { sameContact } from '../lib/contactIdentity';
import axios from 'axios';
import analytics from '../lib/analytics';
import { showNotification } from '../lib/util';
import multiContactPopPromptPage from '../components/multiContactPopPromptPage';
import { t } from '../i18n';
import { getManifest } from '../service/manifestService';
import { createUifContact, matchUifContact, uifOrigin } from '../service/bullhornAuth';
import { isSafeHttpUrl, renderUrlTemplate } from '../lib/urlTemplate';
import { getPageAccountDataFields, getPlatformAccountDataKeys } from '../lib/accountData';
import adminCore from './admin';

// Bullhorn rewrote OpenWindow.cfm after the Oct 2026 security incident.
// New format is cluster-independent: https://app.bullhornstaffing.com/openwindow?entity=...&id=...
function getBullhornOpenWindowUrl({ entity, id }: { entity: unknown; id: unknown }) {
  return `https://app.bullhornstaffing.com/openwindow?entity=${encodeURIComponent(String(entity))}&id=${encodeURIComponent(String(id))}&view=Overview`;
}

type UnknownRecord = Record<string, any>;

let lastOpenedContactPageUrl: unknown = null;

export async function hydrateContactsWithAccountData({
  contacts,
  platform,
  serverUrl,
  forceRefresh = false,
}: UnknownRecord): Promise<UnknownRecord[]> {
  const fields = getPageAccountDataFields(platform);
  const keys = getPlatformAccountDataKeys({ ...platform, adminSettings: [] });
  if (!contacts?.length || keys.length === 0) {
    return contacts ?? [];
  }

  try {
    const accountData = await adminCore.getAccountData({ serverUrl, keys, forceRefresh });
    return contacts.map(contact => {
      const additionalInfo = { ...(contact.additionalInfo ?? {}) };
      for (const field of fields) {
        if (field.accountDataKey && !field.accountDataPropertyByContactType && accountData[field.accountDataKey] !== undefined) {
          const dataSource = accountData[field.accountDataKey];
          const fieldOptions = field.accountDataProperty ? dataSource?.[field.accountDataProperty] : dataSource;
          if (fieldOptions !== undefined) {
            additionalInfo[field.const] = fieldOptions;
          }
        }
        for (const [contactType, dataProperty] of Object.entries(field.accountDataPropertyByContactType ?? {})) {
          const fieldOptions = accountData[field.accountDataKey]?.[dataProperty as string];
          if (fieldOptions !== undefined) {
            additionalInfo[contactType] = {
              ...(additionalInfo[contactType] ?? {}),
              [field.const]: fieldOptions,
            };
          }
        }
        // Legacy contract where each contact type referenced a separate account data key.
        for (const [contactType, dataKey] of Object.entries(field.accountDataKeyByContactType ?? {})) {
          if (accountData[dataKey as string] !== undefined) {
            additionalInfo[contactType] = {
              ...(additionalInfo[contactType] ?? {}),
              [field.const]: accountData[dataKey as string],
            };
          }
        }
      }
      return { ...contact, additionalInfo };
    });
  }
  catch (_e) {
    // Backward compatibility: old servers do not expose /accountData, so retain
    // the legacy options embedded in contact.additionalInfo.
    return contacts;
  }
}

async function hydratePlatformContacts({ contacts, platformName, serverUrl, forceRefresh = false }: UnknownRecord): Promise<UnknownRecord[]> {
  if (!platformName) {
    return contacts ?? [];
  }
  const manifest = await getManifest() as UnknownRecord;
  return hydrateContactsWithAccountData({
    contacts,
    platform: manifest?.platforms?.[platformName],
    serverUrl,
    forceRefresh,
  });
}

function getWidgetFrameWindow(): Window & UnknownRecord {
  return document.querySelector<HTMLIFrameElement>('#rc-widget-adapter-frame')!.contentWindow! as Window & UnknownRecord;
}

export function getLocalCachedContact({ phoneNumber, platformName }: UnknownRecord): UnknownRecord[] {
  const allCachedContacts = getWidgetFrameWindow().phone.contactMatcher.data;
  const result = [];
  if (!allCachedContacts) {
    return result;
  }
  const contact = allCachedContacts[phoneNumber];
  if (!contact) {
    return result;
  }
  const contactUnderCRM = contact[platformName]?.data;
  if (!contactUnderCRM) {
    return result;
  }
  for (const c of contactUnderCRM) {
    result.push({
      id: c.id,
      name: c.name,
      type: c.contactType,
      phone: phoneNumber,
      isNewContact: c.isNewContact,
      createdDate: c.createdDate,
      mostRecentActivityDate: c.mostRecentActivityDate,
      additionalInfo: c.additionalInfo,
    });
  }
  return result;
}

async function shouldForceRefreshAccountData({ platformName, isFromManual, isForceRefreshAccountData }: UnknownRecord): Promise<boolean> {
  if (isFromManual || isForceRefreshAccountData) {
    return true;
  }
  if (!platformName) {
    return false;
  }
  const manifest = await getManifest() as UnknownRecord;
  return manifest?.platforms?.[platformName]?.page?.disableContactCache ?? false;
}

export async function getContact({
  serverUrl,
  phoneNumber,
  platformName,
  isFromManual = false,
  isExtensionNumber = false,
  isForceRefresh = false,
  isForceRefreshAccountData = false,
  isToTriggerContactMatch = true,
  widgetMatch = false,
  contactSession,
}: UnknownRecord): Promise<UnknownRecord> {
  const bullhorn = platformName === 'bullhorn' && process.env.BULLHORN_UIF_ORIGIN
    ? (await getManifest() as UnknownRecord)?.platforms?.bullhorn : undefined;
  const origin = uifOrigin(platformName, bullhorn);
  if (contactSession && contactSession.origin !== origin) return contactFailure({});
  if (!origin && !isForceRefresh) {
    const cachedContact = getLocalCachedContact({ phoneNumber, platformName });
    if (cachedContact.length > 0) {
      return {
        matched: true,
        returnMessage: null,
        contactInfo: await hydratePlatformContacts({
          contacts: cachedContact,
          platformName,
          serverUrl,
          forceRefresh: isForceRefreshAccountData,
        }),
      };
    }
  }
  const overridingFormats = [];
  const { userSettings } = await chrome.storage.local.get('userSettings') as UnknownRecord;
  if (userSettings?.overridingPhoneNumberFormat?.value) {
    overridingFormats.push(userSettings.overridingPhoneNumberFormat.value);
  }
  if (userSettings?.overridingPhoneNumberFormat2?.value) {
    overridingFormats.push(userSettings.overridingPhoneNumberFormat2.value);
  }
  if (userSettings?.overridingPhoneNumberFormat3?.value) {
    overridingFormats.push(userSettings.overridingPhoneNumberFormat3.value);
  }
  if (origin) {
    const force = isFromManual === true || isForceRefreshAccountData === true || bullhorn.page?.disableContactCache === true;
    const params = new URLSearchParams({
      phoneNumber,
      overridingFormat: overridingFormats.join(','),
      isExtension: String(isExtensionNumber === true),
      isForceRefreshAccountData: String(force),
    });
    const result = await matchUifContact(origin, params, isToTriggerContactMatch, widgetMatch, contactSession);
    if (!result.successful) {
      return contactFailure(result);
    }
    if (isToTriggerContactMatch) {
      getWidgetFrameWindow().postMessage({
        type: 'rc-adapter-trigger-contact-match',
        phoneNumbers: [phoneNumber],
      }, '*');
    }
    return { matched: true, contactInfo: result.contact, returnMessage: result.returnMessage };
  }
  const { rcUnifiedCrmExtJwt } = await chrome.storage.local.get('rcUnifiedCrmExtJwt') as UnknownRecord;
  const forceRefreshAccountData = await shouldForceRefreshAccountData({ platformName, isFromManual, isForceRefreshAccountData });
  if (rcUnifiedCrmExtJwt) {
    const contactRes = await axios.get(`${serverUrl}/contact?phoneNumber=${encodeURIComponent(phoneNumber)}&overridingFormat=${encodeURIComponent(overridingFormats.toString())}&isExtension=${isExtensionNumber}&isForceRefreshAccountData=${forceRefreshAccountData ? 'true' : 'false'}`);
    if (contactRes.data?.successful === false || !Array.isArray(contactRes.data?.contact)) {
      return {
        matched: false,
        returnMessage: contactRes.data?.returnMessage ?? {
          message: t('notifications.warning.noContactFound'),
          messageType: 'warning',
          ttl: 3000,
        },
        contactInfo: null,
      };
    }
    contactRes.data.contact = await hydratePlatformContacts({
      contacts: contactRes.data.contact,
      platformName,
      serverUrl,
      forceRefresh: forceRefreshAccountData,
    });
    if (isToTriggerContactMatch) {
      const tempContactMatchTask: UnknownRecord = {};
      tempContactMatchTask[`tempContactMatchTask-${phoneNumber}`] = [...contactRes.data.contact.filter((c: UnknownRecord) => !c.isNewContact)];
      await chrome.storage.local.set({ ...tempContactMatchTask });
      // force trigger contact matcher
      getWidgetFrameWindow().postMessage({
        type: 'rc-adapter-trigger-contact-match',
        phoneNumbers: [phoneNumber],
      }, '*');
    }
    const cachedSearchContactKey = `rc-crm-search-contact-${phoneNumber}`;
    const storageObj = await chrome.storage.local.get(cachedSearchContactKey) as UnknownRecord;
    const cachedContacts = storageObj[cachedSearchContactKey] || [];
    for (const cachedContact of cachedContacts) {
      if (!cachedContact.isNewContact && !contactRes.data.contact.some((c: UnknownRecord) => sameContact(c, cachedContact, platformName))) {
        contactRes.data.contact.unshift(cachedContact);
      }
    }
    return {
      matched: contactRes.data.successful ?? true,
      returnMessage: contactRes.data.returnMessage,
      contactInfo: contactRes.data.contact,
    };
  }
  else {
    return {
      matched: false,
      returnMessage:
      {
        message: t('notifications.warning.connectToCrm'),
        messageType: 'warning',
        ttl: 3000,
      },
      contactInfo: null,
    };
  }
}

function contactFailure(result: UnknownRecord): UnknownRecord {
  const { rejected, errorCode, returnMessage } = result;
  const reconnect = rejected || errorCode === 'CRM_SESSION_INVALID' || errorCode === 'CRM_SESSION_REVOKED';
  return {
    matched: false,
    contactInfo: null,
    ...(errorCode && { errorCode }),
    returnMessage: returnMessage?.message ? returnMessage : {
      message: t(reconnect ? 'notifications.warning.connectToCrm' : 'settings.appearance.error'),
      messageType: 'warning',
      ttl: 3000,
    },
  };
}

export async function createContact({ contactSession, platformName, serverUrl, phoneNumber, newContactName, newContactType, additionalSubmission }: UnknownRecord): Promise<UnknownRecord> {
  if (process.env.BULLHORN_UIF_ORIGIN && platformName) {
    const info = (await chrome.storage.local.get('platform-info'))['platform-info'] as UnknownRecord;
    if (info?.platformName && info.platformName !== platformName) return contactFailure({});
    const platform = platformName === 'bullhorn' ? (await getManifest() as UnknownRecord)?.platforms?.bullhorn : undefined;
    const origin = uifOrigin(platformName, platform);
    if (contactSession && contactSession.origin !== origin) return contactFailure({});
    if (origin) {
      if (typeof phoneNumber !== 'string' || typeof newContactName !== 'string'
        || !['Lead', 'Candidate', 'Contact'].includes(newContactType)) return contactFailure({});
      const result = await createUifContact(origin, {
        phoneNumber, newContactName, newContactType, additionalSubmission: { status: additionalSubmission?.status },
      }, contactSession);
      if (!result.successful) return contactFailure(result);
      getWidgetFrameWindow().postMessage({ type: 'rc-adapter-trigger-contact-match', phoneNumbers: [phoneNumber] }, '*');
      analytics.createNewContact();
      return { matched: true, contactInfo: result.contact[0], returnMessage: result.returnMessage };
    }
  }
  const { rcUnifiedCrmExtJwt } = await chrome.storage.local.get('rcUnifiedCrmExtJwt') as UnknownRecord;
  if (rcUnifiedCrmExtJwt) {
    const contactRes = await axios.post(
      `${serverUrl}/contact`,
      {
        phoneNumber,
        newContactName,
        newContactType,
        additionalSubmission,
      },
    );
    if (contactRes.data?.successful === false || !contactRes.data?.contact?.id) {
      return contactFailure(contactRes.data ?? {});
    }
    const tempContactMatchTask: UnknownRecord = {};
    tempContactMatchTask[`tempContactMatchTask-${phoneNumber}`] = [
      {
        id: contactRes.data.contact.id,
        phone: phoneNumber,
        name: newContactName,
        type: newContactType,
        additionalInfo: contactRes.data.contact.additionalInfo ?? null,
      }];
    await chrome.storage.local.set({ ...tempContactMatchTask });
    // force trigger contact matcher
    getWidgetFrameWindow().postMessage({
      type: 'rc-adapter-trigger-contact-match',
      phoneNumbers: [phoneNumber],
    }, '*');
    analytics.createNewContact();
    return {
      matched: contactRes.data.successful,
      contactInfo: contactRes.data.contact,
      returnMessage: contactRes.data.returnMessage,
    };
  }
  else {
    return {
      matched: false,
      returnMessage: {
        message: t('notifications.warning.connectToCrm'),
        messageType: 'warning',
        ttl: 3000,
      },
      contactInfo: null,
    };
  }
}

function renderContactPageUrl({ manifest, platformName, hostname, contactId, contactType, fromCallPop, userSettings }: UnknownRecord): unknown {
  let targetUrlTemplate = manifest.platforms[platformName].contactPageUrl;
  if (fromCallPop && !!manifest.platforms[platformName].callPopUrl) {
    targetUrlTemplate = manifest.platforms[platformName].callPopUrl;
  }
  return renderUrlTemplate({
    template: targetUrlTemplate,
    values: {
      hostname,
      contactId,
      contactType,
    },
    userSettings,
  }).url;
}

function openFallbackContactPage({ manifest, platformName, hostname, fromCallPop, userSettings }: UnknownRecord): boolean {
  const platform = manifest?.platforms?.[platformName];
  if (
    !fromCallPop ||
    !platform?.enableFallbackContactPageUrl ||
    typeof platform?.fallbackContactPageUrl !== 'string' ||
    !platform.fallbackContactPageUrl
  ) {
    return false;
  }
  const fallbackContactPageUrl = renderUrlTemplate({
    template: platform.fallbackContactPageUrl,
    values: {
      hostname,
    },
    userSettings,
  }).url;
  if (!isSafeHttpUrl(fallbackContactPageUrl)) {
    return false;
  }
  showNotification({ level: 'success', message: t('notifications.success.openingContactPage'), ttl: 5000 });
  window.open(fallbackContactPageUrl);
  return true;
}

export async function openContactPage({
  manifest,
  platformName,
  phoneNumber,
  contactId,
  contactType,
  multiContactMatchBehavior,
  fromCallPop = false,
}: UnknownRecord): Promise<void> {
  const platformInfo = await chrome.storage.local.get('platform-info') as UnknownRecord;
  const { userSettings } = await chrome.storage.local.get({ userSettings: {} }) as UnknownRecord;
  if (platformInfo['platform-info'].hostname === 'temp') {
    const hostnameRes = await axios.get(`${manifest.serverUrl}/hostname`);
    platformInfo['platform-info'].hostname = hostnameRes.data;
    await chrome.storage.local.set(platformInfo);
  }
  analytics.contactPop();
  const hostname = platformInfo['platform-info'].hostname;
  const isContactIdProvidedDirectly = !!contactId;
  let cachedContacts = [];
  let contactIdInUse = contactId;
  let contactTypeInUse = contactType;
  if (!contactIdInUse) {
    cachedContacts = getLocalCachedContact({ phoneNumber, platformName });
    if (cachedContacts.length > 0) {
      contactIdInUse = cachedContacts[0].id;
      contactTypeInUse = cachedContacts[0].type;
    }
  }
  // case: single contact with id
  if (isContactIdProvidedDirectly || (cachedContacts.length == 1 && !!contactIdInUse)) {
    showNotification({ level: 'success', message: t('notifications.success.openingContactPage'), ttl: 5000 });
    // Unique: Bullhorn
    if (platformName === 'bullhorn') {
      const newTab = window.open(getBullhornOpenWindowUrl({ entity: contactTypeInUse, id: contactIdInUse }), '_blank', 'popup')!;
      newTab.blur();
      window.focus();
      return;
    }
    else {
      const contactPageUrl = renderContactPageUrl({ manifest, platformName, hostname, contactId: contactIdInUse, contactType: contactTypeInUse, fromCallPop, userSettings });
      if (lastOpenedContactPageUrl === contactPageUrl) {
        return;
      }
      lastOpenedContactPageUrl = contactPageUrl;
      // timer to set lastOpenedContactPageUrl to null after 10 seconds
      setTimeout(() => {
        lastOpenedContactPageUrl = null;
      }, 10000);
      window.open(contactPageUrl as string);
      return;
    }
  }
  // case: unknown contact OR multi matches
  else {
    const { matched: contactMatched, contactInfo } = await getContact({ serverUrl: manifest.serverUrl, phoneNumber, platformName });
    if (!contactMatched) {
      openFallbackContactPage({ manifest, platformName, hostname, fromCallPop, userSettings });
      return;
    }
    const existingContacts = (contactInfo || []).filter((c: UnknownRecord) => !c.isNewContact);
    if (existingContacts.length === 0) {
      openFallbackContactPage({ manifest, platformName, hostname, fromCallPop, userSettings });
      return;
    }
    // case: multi contacts
    const isMultipleContact = existingContacts.length > 1;
    if (isMultipleContact) {
      if (!multiContactMatchBehavior) {
        return;
      }
      switch (multiContactMatchBehavior) {
        case 'disabled':
          // do nothing
          return;
        case 'openAllMatches':
          // proceed and open all matches
          // Unique: Bullhorn
          if (platformName === 'bullhorn') {
            for (const c of existingContacts) {
              const newTab = window.open(getBullhornOpenWindowUrl({ entity: c.type, id: c.id }), '_blank', 'popup')!;
              newTab.blur();
              window.focus();
            }
          }
          else {
            for (const c of existingContacts) {
              const hostname = platformInfo['platform-info'].hostname;
              const contactPageUrl = renderContactPageUrl({ manifest, platformName, hostname, contactId: c.id, contactType: c.type, fromCallPop: false, userSettings });
              window.open(contactPageUrl as string);
            }
          }
          break;
        case 'promptToSelect':
          {
            // open prompt page
            const multiContactPopPromptPageRender = multiContactPopPromptPage.getMultiContactPopPromptPageRender({ contactInfo: existingContacts, ...(platformName === 'bullhorn' && { platformName }) });
            getWidgetFrameWindow().postMessage({
              type: 'rc-adapter-register-customized-page',
              page: multiContactPopPromptPageRender,
            });
            getWidgetFrameWindow().postMessage({
              type: 'rc-adapter-navigate-to',
              path: `/customized/${multiContactPopPromptPageRender.id}`, // '/meeting', '/dialer', '//history', '/settings'
            }, '*');
            // minimize inbound call modal if in Ringing state if exist
            getWidgetFrameWindow().postMessage({
              type: 'rc-adapter-control-call',
              callAction: 'toggleRingingDialog',
            }, '*');
          }
          break;
      }
    }
    //This is the case where there is only one contact and it is not a new contact
    if (existingContacts.length == 1) {
      if (platformName === 'bullhorn') {
        for (const c of existingContacts) {
          const newTab = window.open(getBullhornOpenWindowUrl({ entity: c.type, id: c.id }), '_blank', 'popup')!;
          newTab.blur();
          window.focus();
        }
      }
      else {
        for (const c of existingContacts) {
          const hostname = platformInfo['platform-info'].hostname;
          const contactPageUrl = renderContactPageUrl({ manifest, platformName, hostname, contactId: c.id, contactType: c.type, fromCallPop: false, userSettings });
          if (lastOpenedContactPageUrl === contactPageUrl) {
            return;
          }
          lastOpenedContactPageUrl = contactPageUrl;
          // timer to set lastOpenedContactPageUrl to null after 10 seconds
          setTimeout(() => {
            lastOpenedContactPageUrl = null;
          }, 10000);
          window.open(contactPageUrl as string);
        }
      }
    }
    showNotification({ level: 'success', message: t('notifications.success.openingContactPage'), ttl: 5000 });
  }
}

export function refreshContactPromptPage({ contactInfo, searchWord, platformName }: UnknownRecord): void {
  // refresh prompt page
  const multiContactPopPromptPageRender = multiContactPopPromptPage.getMultiContactPopPromptPageRender({ contactInfo, searchWord, ...(platformName === 'bullhorn' && { platformName }) });
  getWidgetFrameWindow().postMessage({
    type: 'rc-adapter-register-customized-page',
    page: multiContactPopPromptPageRender,
  });
  getWidgetFrameWindow().postMessage({
    type: 'rc-adapter-navigate-to',
    path: `/customized/${multiContactPopPromptPageRender.id}`, // '/meeting', '/dialer', '//history', '/settings'
  }, '*');
}

const contactCore = {
  getContact,
  createContact,
  openContactPage,
  refreshContactPromptPage,
  getLocalCachedContact,
};

export default contactCore;
