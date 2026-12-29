import { uifOrigin } from '../../../../service/bullhornAuth';
import contactCore from '../../../../core/contact';
import { showNotification, cacheCalldownContact } from '../../../../lib/util';
import axios from 'axios';
import calldownPage from '../../../../components/calldownPage';
import { callbackSession, createCallback, updateCallback, warnCallbackFailure } from '../../../../service/bullhornCallbacks';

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

export async function onEvent({ data, manifest, platformInfo, platformName, platform }: EventOptions): Promise<void> {
  void platformInfo;
  void platform;
  const btn = data.body.button || {};
  const { phone, callbackDateTime, note, contact, newContactName, editingRecordId, calldownAttempt } = btn.formData || {};
  if (!callbackDateTime || !phone) {
    return;
  }

  const isEditMode = !!editingRecordId;
  // show spinner while scheduling
  window.postMessage({ type: 'rc-log-modal-loading-on' }, '*');
  // One Bullhorn session from the opening of the form to the saved entry.
  const binding = await callbackSession();
  const disconnected = !!binding && !binding.id;
  if (disconnected || (calldownAttempt ?? '') !== (binding?.id ?? '')) {
    if (disconnected) await warnCallbackFailure(binding!, 'Could not save the call back');
    else showNotification({ level: 'warning', message: 'Your CRM connection changed. Close this page and try again.', ttl: 5000 });
    window.postMessage({ type: 'rc-log-modal-loading-off' }, '*');
    return;
  }
  const rcUserInfo = (await chrome.storage.local.get('rcUserInfo') as { rcUserInfo?: UnknownRecord }).rcUserInfo;
  const rcAccountId = rcUserInfo?.rcAccountId ?? '';
  // False: a UIF write failed and has been reported. Legacy errors keep reaching the popup.
  const save = async (contactId: unknown, contactType: string): Promise<boolean> => {
    if (binding) {
      const fields = { contactId: contactId === 'newContact' ? null : contactId, contactType, scheduledAt: callbackDateTime };
      try {
        if (isEditMode) await updateCallback(binding, editingRecordId, fields);
        else await createCallback(binding, fields);
        return true;
      } catch (e) {
        await warnCallbackFailure(binding, 'Could not save the call back', e);
        return false;
      }
    }
    const body = { phoneNumber: phone, scheduledAt: callbackDateTime, contactId, contactType, note };
    if (isEditMode) await axios.patch(`${manifest.serverUrl}/calldown/${editingRecordId}?rcAccountId=${rcAccountId}`, body);
    else await axios.post(`${manifest.serverUrl}/calldown?rcAccountId=${rcAccountId}`, body);
    return true;
  };
  // Register the list only while it still belongs to this session.
  const showList = async () => {
    const { userSettings } = await chrome.storage.local.get('userSettings') as { userSettings?: UnknownRecord };
    const calldownPageRender = await calldownPage.getCalldownPageWithRecords({ manifest, filterStatus: 'All', userSettings, ...(binding && { callSession: binding }) });
    if (calldownPageRender) getWidgetFrameWindow().postMessage({ type: 'rc-adapter-register-customized-page', page: calldownPageRender }, '*');
    getWidgetFrameWindow().postMessage({ type: 'rc-adapter-navigate-to', path: 'goBack' }, '*');
  };
  let contactIdToUse = contact;
  if (contact === 'newContact' && newContactName && newContactName.trim() !== '') {
    const ct = manifest.platforms[platformName as string]?.contactTypes || [];
    const selectedType = (btn.formData && btn.formData.newContactType) || (ct[0]?.value || '');
    const created = await contactCore.createContact({ ...(binding && { contactSession: binding }), platformName, serverUrl: manifest.serverUrl, phoneNumber: phone, newContactName, newContactType: selectedType, additionalSubmission: {} });
    if (created?.contactInfo?.id) {
      contactIdToUse = created.contactInfo.id;
      showNotification({ level: 'success', message: 'Contact created', ttl: 3000 });

      if (!await save(contactIdToUse, selectedType)) {
        window.postMessage({ type: 'rc-log-modal-loading-off' }, '*');
        return;
      }

      // Cache contact information for call back list display
      await cacheCalldownContact({
        contactId: contactIdToUse,
        contactName: newContactName,
        phoneNumber: phone,
        contactType: selectedType,
      });

      showNotification({ level: 'success', message: isEditMode ? 'Schedule updated successfully' : 'Added to Call Back list', ttl: 3000 });
      // The UIF creation already triggered its single queued widget match.
      if (!uifOrigin(platformName, manifest.platforms[platformName])) {
        getWidgetFrameWindow().postMessage({
          type: 'rc-adapter-trigger-contact-match',
          phoneNumbers: [phone],
        }, '*');
      }

      await showList();
    } else {
      const warning = created?.returnMessage;
      showNotification({ level: 'warning', message: warning?.message ?? 'Contact creation failed', ttl: warning?.ttl ?? 3000, details: warning?.details });
    }
  }
  else {
    // Get contact info from CRM to get contactType
    let contactType = 'Contact'; // default
    let selectedContact: UnknownRecord | null = null;
    if (contactIdToUse && contactIdToUse !== 'newContact') {
      const { matched, contactInfo } = await contactCore.getContact({
        ...(binding && { contactSession: binding }),
        serverUrl: manifest.serverUrl,
        phoneNumber: phone,
        platformName,
        isForceRefresh: false,
        isToTriggerContactMatch: false,
      });

      if (matched && contactInfo && contactInfo.length > 0) {
        // Find the specific contact by ID
        selectedContact = contactInfo.find((c: UnknownRecord) => c.id === contactIdToUse) ?? null;
        if (selectedContact) {
          contactType = selectedContact.type || 'Contact';
        }
      }
    }

    if (!await save(contactIdToUse, contactType)) {
      window.postMessage({ type: 'rc-log-modal-loading-off' }, '*');
      return;
    }

    // Cache contact information for existing contact
    if (contactIdToUse && contactIdToUse !== 'newContact') {
      await cacheCalldownContact({
        contactId: contactIdToUse,
        contactName: selectedContact?.name || '',
        phoneNumber: phone,
        contactType,
      });

      // Notify user on success
      showNotification({ level: 'success', message: isEditMode ? 'Schedule updated successfully' : 'Added to Call Back list', ttl: 3000 });
    }
    await showList();
  }
  window.postMessage({ type: 'rc-log-modal-loading-off' }, '*');
}

export default {
  onEvent,
};
