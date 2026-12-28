import { contactSessionCurrent, selectedUif } from '../../../../../service/bullhornAuth';
import { currentMessagePage, messageKey, messageSession } from '../../../../../service/bullhornMessages';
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
  if (data.body.keys.some((k: string) => k === 'contactList')) {
    const match = data.body.page.formData.contactInfo?.find((c: UnknownRecord) => contactValue(c, platformName) === data.body.formData.contactList);
    if (!match) return;
    // Ensure isNewContact is not set for real contacts
    const selectedContact = { ...match };
    delete selectedContact.isNewContact;
    const binding = await messageSession();
    const current = async () => binding ? contactSessionCurrent(binding) : !await selectedUif();
    const { messageRenderId, contactPhoneNumber } = data.body.page.formData;
    if (binding && (messageRenderId !== data.body.formData.messageRenderId || contactPhoneNumber !== data.body.formData.contactPhoneNumber)) return;
    const cacheLogPageData = await currentMessagePage(binding, messageRenderId);
    if (!cacheLogPageData) return;
    const contactData = [...cacheLogPageData.contactInfo];
    if (!contactData.some((c: UnknownRecord) => sameContact(c, selectedContact, platformName))) {
      contactData.push(selectedContact);
    }
    if (contactData.length > 0) {
      const cachedSearchContactKey = messageKey(binding, 'rc-crm-search-contact-' + data.body.formData?.contactPhoneNumber);
      const storageObj = await chrome.storage.local.get(cachedSearchContactKey) as UnknownRecord;
      const contactArr = storageObj[cachedSearchContactKey] || [];
      if (!contactArr.some((c: UnknownRecord) => sameContact(c, selectedContact, platformName))) {
        contactArr.push(selectedContact);
      }
      if (binding && !await currentMessagePage(binding, messageRenderId)) return;
      await chrome.storage.local.set({ [cachedSearchContactKey]: contactArr });
    }
    if (!await current() || (binding && !await currentMessagePage(binding, messageRenderId))) return;
    const logContacts = platformName === 'bullhorn' ? contactData : contactData.map(withoutNewContact);
    const initialLogPage = logPage.getLogPageRender({ ...cacheLogPageData, contactInfo: logContacts });
    const cachedLogPage = logPage.getUpdatedLogPageRender({
      manifest,
      platformName,
      logType: platformName === 'bullhorn' ? 'Message' : 'Call',
      updateData: {
        page: initialLogPage,
        formData: {
          ...initialLogPage.formData,
          ...(binding && { messageRenderId, contactPhoneNumber }),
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
      type: 'rc-adapter-update-messages-log-page',
      page: cachedLogPage,
    });
    getWidgetFrameWindow().postMessage({
      type: 'rc-adapter-navigate-to',
      path: '/history',
    }, '*');
    getWidgetFrameWindow().postMessage({
      type: 'rc-adapter-navigate-to',
      path: `/log/messages/${cacheLogPageData.id}`, // page id
    }, '*');
  }
}

export default {
  onEvent,
};
