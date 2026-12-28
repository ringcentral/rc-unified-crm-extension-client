import { replaceSubscription } from '../../../../service/bullhornLogging';
import { isPolicyForm, resolvePolicyForm, savePolicyForm } from '../../../../service/bullhornAdminForm';
import { uifOrigin } from '../../../../service/bullhornAuth';
import adminCore from '../../../../core/admin';
import userCore from '../../../../core/user';
import { showNotification } from '../../../../lib/util';

type UnknownRecord = Record<string, any>;

type EventOptions = {
  data: UnknownRecord;
  manifest: UnknownRecord;
  platformInfo?: UnknownRecord;
  platformName?: string;
  platform: UnknownRecord;
  responseMessage: (requestId: unknown, response: unknown) => void;
};

function getWidgetFrameWindow(): Window {
  return document.querySelector<HTMLIFrameElement>('#rc-widget-adapter-frame')!.contentWindow!;
}

export async function onEvent({ data, manifest, platformInfo, platformName, platform, responseMessage }: EventOptions): Promise<void> {
  void platformInfo;
  const origin = uifOrigin(platformName ?? platform?.name, platform);
  const { id, formData } = data.body.button;
  const snapshot = origin ? await resolvePolicyForm(origin, id, formData) : undefined;
  const binding = snapshot?.binding;
  window.postMessage({ type: 'rc-log-modal-loading-on' }, '*');
  const { adminSettings } = await chrome.storage.local.get('adminSettings') as { adminSettings: UnknownRecord };
  if ((origin || isPolicyForm(formData)) && (!snapshot || !adminSettings?.userSettings)) {
    showNotification({ level: 'error', message: 'Reload administrator settings before saving.' });
    window.postMessage({ type: 'rc-log-modal-loading-off' }, '*');
    responseMessage(data.requestId, { data: 'error' });
    return;
  }
  if (!adminSettings.userSettings) {
    adminSettings.userSettings = {};
  }
  if (!binding) Object.assign(adminSettings.userSettings, formData);

  // Map custom settings override format fields back into overridingNumberFormat object
  if (!binding && id === 'customSettingsPage') {
    const f = data.body.button.formData;
    if (f.overridingNumberFormatCustomizable !== undefined || f.overridingNumberFormat1 || f.overridingNumberFormat2 || f.overridingNumberFormat3) {
      adminSettings.userSettings.overridingNumberFormat = {
        customizable: f.overridingNumberFormatCustomizable ?? adminSettings.userSettings?.overridingNumberFormat?.customizable ?? true,
        numberFormatter1: f.overridingNumberFormat1 ?? adminSettings.userSettings?.overridingNumberFormat?.numberFormatter1 ?? '',
        numberFormatter2: f.overridingNumberFormat2 ?? adminSettings.userSettings?.overridingNumberFormat?.numberFormatter2 ?? '',
        numberFormatter3: f.overridingNumberFormat3 ?? adminSettings.userSettings?.overridingNumberFormat?.numberFormatter3 ?? '',
      };
      delete adminSettings.userSettings.overridingNumberFormatCustomizable;
      delete adminSettings.userSettings.overridingNumberFormat1;
      delete adminSettings.userSettings.overridingNumberFormat2;
      delete adminSettings.userSettings.overridingNumberFormat3;
      delete adminSettings.userSettings.overridingNumberFormatTitle;
      delete adminSettings.userSettings.overridingNumberFormatWarning;
    }
  }

  try {
    if (snapshot && binding) {
      await savePolicyForm(snapshot, formData, adminCore.uploadAdminSettings);
      await userCore.refreshUserSettings({ binding });
      if (id === 'callLogDetailsSettingPage' && platform.serverSideLogging && adminSettings.userSettings.serverSideLogging?.enable) {
        try {
          await replaceSubscription(binding, platform);
        } finally {
          await userCore.refreshUserSettings({ binding });
        }
      }
      responseMessage(data.requestId, { data: 'ok' });
    } else {
      await chrome.storage.local.set({ adminSettings });
      await adminCore.uploadAdminSettings({ serverUrl: manifest.serverUrl, adminSettings });
      await userCore.refreshUserSettings({});
    }
  } catch (error) {
    if (binding) responseMessage(data.requestId, { data: 'error' });
    else console.error('Error uploading admin settings:', error);
    showNotification({ level: 'error', message: 'Failed to save settings. Please try again.', ttl: 3000 });
    window.postMessage({ type: 'rc-log-modal-loading-off' }, '*');
    return;
  }
  const serverSideLoggingEnabled = adminSettings?.userSettings?.serverSideLogging?.enable ?? false;
  if (!binding && data.body.button.id === 'callLogDetailsSettingPage' && serverSideLoggingEnabled) {
    // Response to widget to avoid timeout error
    responseMessage(data.requestId, { data: 'ok' });
    let serverSideLoggingSubscribed = false;
    let serverSideLogging: UnknownRecord | undefined;
    try {
      serverSideLogging = await adminCore.getServerSideLogging({ platform });
      serverSideLoggingSubscribed = serverSideLogging?.subscribed ?? false;
    } catch (error) {
      console.error('Error getting server side logging:', error);
    }
    // if server side logging is subscribed, refresh subscription level
    if (serverSideLoggingSubscribed) {
      const useAdminAssignedUserToken = platform.serverSideLogging?.useAdminAssignedUserToken;
      await adminCore.enableServerSideLogging({
        serverUrl: manifest.serverUrl,
        platform,
        subscriptionLevel: serverSideLogging!.subscriptionLevel,
        loggingByAdmin: useAdminAssignedUserToken ? !serverSideLogging!.loggingWithUserAssigned : serverSideLogging!.loggingByAdmin,
        sources: serverSideLogging!.sources,
        silence: true,
      });
    }
  }
  showNotification({ level: 'success', message: 'Settings saved.', ttl: 3000 });
  window.postMessage({ type: 'rc-log-modal-loading-off' }, '*');
  getWidgetFrameWindow().postMessage({
    type: 'rc-adapter-navigate-to',
    path: 'goBack',
  }, '*');
}

export default {
  onEvent,
};
