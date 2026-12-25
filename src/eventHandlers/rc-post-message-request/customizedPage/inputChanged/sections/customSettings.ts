import { openAdminForm } from '../../../../../service/bullhornAdminForm';
import { uifOrigin } from '../../../../../service/bullhornAuth';
import customSettingsPage from '../../../../../components/admin/managedSettings/customSettingsPage';

type UnknownRecord = Record<string, any>;

type EventOptions = {
  data: UnknownRecord;
  manifest?: UnknownRecord;
  platformInfo?: UnknownRecord;
  platformName?: string;
  platform: UnknownRecord;
};

function getWidgetFrameWindow(): Window {
  return document.querySelector<HTMLIFrameElement>('#rc-widget-adapter-frame')!.contentWindow!;
}

export async function onEvent({ data, manifest, platformInfo, platformName, platform }: EventOptions): Promise<void> {
  void data;
  void manifest;
  void platformInfo;
  const uif = !!uifOrigin(platformName ?? platform.name, platform);
  const { adminSettings, bindPage } = await openAdminForm(platformName, platform);
  const { userSettings } = await chrome.storage.local.get('userSettings') as { userSettings?: UnknownRecord };
  const customSettingsPageRender = customSettingsPage.getCustomSettingsPageRender({ crmManifest: platform, adminUserSettings: adminSettings?.userSettings, userSettings, uif });
  getWidgetFrameWindow().postMessage({
    type: 'rc-adapter-register-customized-page',
    page: bindPage(customSettingsPageRender),
  });
  getWidgetFrameWindow().postMessage({
    type: 'rc-adapter-navigate-to',
    path: `/customized/${customSettingsPageRender.id}`, // page id
  }, '*');
}

export default {
  onEvent,
};
