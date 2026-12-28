import { callContext, callKey, current } from '../../../../../service/bullhornCalls';
import { contactValue, sameContact } from '../../../../../lib/contactIdentity';
import logPage from '../../../../../components/logPage';

type UnknownRecord = Record<string, any>;

type EventOptions = {
  data: UnknownRecord;
  manifest: UnknownRecord;
  platformInfo?: UnknownRecord;
  platformName?: string;
  platform?: UnknownRecord;
};

function getWidgetFrameWindow(): Window {
  return document.querySelector<HTMLIFrameElement>('#rc-widget-adapter-frame')!.contentWindow!;
}

function withoutNewContact(contact: UnknownRecord): UnknownRecord {
  return { ...contact, isNewContact: undefined };
}

export async function onEvent({ data, manifest, platformInfo, platformName, platform }: EventOptions): Promise<void> {
  void platformInfo;
  void platform;
  const match = data.body.page.formData.contactInfo?.find((c: UnknownRecord) => contactValue(c, platformName) === data.body.formData.contactList);
  if (!match) return;
  // Ensure isNewContact is not set for real contacts
  const selectedContact = { ...match };
  delete selectedContact.isNewContact;
  const ctx = await callContext();
  const key = callKey(ctx, 'cacheLogPageData');
  const cacheLogPageData = (await chrome.storage.local.get(key))[key] as UnknownRecord;
  if (!cacheLogPageData || !await current(ctx)) return;
  const contactData = cacheLogPageData.contactInfo;
  if (!contactData.some((c: UnknownRecord) => sameContact(c, selectedContact, platformName))) {
    contactData.push(selectedContact);
  }
  if (!ctx.callSession && contactData.length > 0) {
    const cachedSearchContactKey = `rc-crm-search-contact-${data.body.formData?.contactPhoneNumber}`;
    const storageObj = await chrome.storage.local.get(cachedSearchContactKey) as UnknownRecord;
    const contactArr = storageObj[cachedSearchContactKey] || [];
    if (!contactArr.some((c: UnknownRecord) => sameContact(c, selectedContact, platformName))) {
      contactArr.push(selectedContact);
    }
    await chrome.storage.local.set({ [cachedSearchContactKey]: contactArr });
  }
  // First get the initial log page
  const logContacts = platformName === 'bullhorn' ? contactData : contactData.map(withoutNewContact);
  const initialLogPage = logPage.getLogPageRender({
    ...cacheLogPageData,
    contactInfo: logContacts,
  });

  // Then update it with the selected contact
  const cachedLogPage = logPage.getUpdatedLogPageRender({
    manifest,
    platformName,
    logType: 'Call',
    updateData: {
      page: initialLogPage,
      formData: {
        ...initialLogPage.formData,
        contact: contactValue(selectedContact, platformName),
        contactType: selectedContact.type,
        contactName: selectedContact.name,
        contactInfo: logContacts,
        returnToHistoryPage: true,
      },
      keys: ['contact'],
    },
  });
  getWidgetFrameWindow().postMessage({
    type: 'rc-adapter-trigger-contact-match',
    phoneNumbers: [data.body.formData?.contactPhoneNumber],
  }, '*');
  getWidgetFrameWindow().postMessage({
    type: 'rc-adapter-update-call-log-page',
    page: cachedLogPage,
  });
  getWidgetFrameWindow().postMessage({
    type: 'rc-adapter-navigate-to',
    path: '/history',
  }, '*');
  getWidgetFrameWindow().postMessage({
    type: 'rc-adapter-navigate-to',
    path: `/log/call/${cacheLogPageData.id}`,
  }, '*');
}

export default {
  onEvent,
};
