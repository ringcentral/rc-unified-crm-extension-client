import contactCore from '../../../../core/contact';
import { contactSessionCurrent } from '../../../../service/bullhornAuth';
import { callbackSession } from '../../../../service/bullhornCallbacks';

type UnknownRecord = Record<string, any>;

type EventOptions = {
  data: UnknownRecord;
  manifest: UnknownRecord;
  platformInfo?: UnknownRecord;
  platformName?: string;
  platform?: UnknownRecord;
  listButtonItemId?: unknown;
};

export async function onEvent({ data, manifest, platformInfo, platformName, platform, listButtonItemId }: EventOptions): Promise<void> {
  void platformInfo;
  void platform;
  window.postMessage({ type: 'rc-log-modal-loading-on' }, '*');
  const binding = await callbackSession();
  const btn = data.body.button || {};
  const { calldownListCache } = await chrome.storage.local.get({ calldownListCache: [] }) as { calldownListCache?: UnknownRecord[] };
  const rowId = (btn.formData && (btn.formData.recordId || btn.formData.records)) || listButtonItemId || btn?.additionalInfo?.recordId || btn?.listItem?.const || btn?.value || '';
  const item = (calldownListCache || []).find(i => i.id === rowId) || { contactId: btn?.additionalInfo?.contactId, contactType: btn?.additionalInfo?.contactType, phoneNumber: btn?.additionalInfo?.phoneNumber };
  // Null: the Bullhorn session ended during the lookup, so nothing may be opened from it.
  const lookUp = async (): Promise<UnknownRecord | null> => {
    const result = await contactCore.getContact({
      serverUrl: manifest.serverUrl,
      phoneNumber: item.phoneNumber,
      platformName,
      isForceRefresh: true,
      isToTriggerContactMatch: false,
      ...(binding && { contactSession: binding }),
    });
    return !binding || await contactSessionCurrent(binding) ? result : null;
  };
  // Prefer resolving by phone to get a reliable contact type, then select the specific contactId
  if (item?.contactId && item?.phoneNumber) {
    const found = await lookUp();
    if (found?.matched) {
      const realContacts = (found.contactInfo || []).filter((c: UnknownRecord) => !c.isNewContact);
      const exact = realContacts.find((c: UnknownRecord) => c.id == item.contactId);
      if (exact) {
        await contactCore.openContactPage({ manifest, platformName, contactId: exact.id, contactType: exact.type });
      }
    }
    // Fallback if not found from phone match
    else if (found && item.contactType) {
      await contactCore.openContactPage({ manifest, platformName, contactId: item.contactId, contactType: item.contactType });
    }
  }
  else if (item?.phoneNumber) {
    // Resolve by phone; open the first non-new matched contact directly
    const found = await lookUp();
    if (found?.matched) {
      const realContacts = (found.contactInfo || []).filter((c: UnknownRecord) => !c.isNewContact);
      // If we still have a target contactId, prefer that contact from the list
      const preferred = item?.contactId ? realContacts.find((c: UnknownRecord) => c.id == item.contactId) : null;
      const chosen = preferred || realContacts[0];
      if (chosen) {
        await contactCore.openContactPage({ manifest, platformName, contactId: chosen.id, contactType: chosen.type });
      } else {
        await contactCore.openContactPage({ manifest, platformName, phoneNumber: item.phoneNumber, multiContactMatchBehavior: 'disabled' });
      }
    } else if (found) {
      await contactCore.openContactPage({ manifest, platformName, phoneNumber: item.phoneNumber, multiContactMatchBehavior: 'disabled' });
    }
  }
  window.postMessage({ type: 'rc-log-modal-loading-off' }, '*');
}

export default {
  onEvent,
};
