import { openAdminForm } from '../../../../../service/bullhornAdminForm';
import widgetSettingsPage from '../../../../../components/admin/generalSettings/widgetSettingsPage';

type UnknownRecord = Record<string, any>;

type EventOptions = {
  data: UnknownRecord;
  manifest?: UnknownRecord;
  platformInfo?: UnknownRecord;
  platformName?: string;
  platform?: UnknownRecord;
};

function getWidgetFrameWindow(): Window {
  return document.querySelector<HTMLIFrameElement>('#rc-widget-adapter-frame')!.contentWindow!;
}

export async function onEvent({ data, manifest, platformInfo, platformName, platform }: EventOptions): Promise<void> {
  void data;
  void manifest;
  void platformInfo;
  const { adminSettings, bindPage } = await openAdminForm(platformName, platform);
  const widgetSettingsPageRender = widgetSettingsPage.getWidgetSettingsPageRender({ adminUserSettings: adminSettings?.userSettings });
  getWidgetFrameWindow().postMessage({
    type: 'rc-adapter-register-customized-page',
    page: bindPage(widgetSettingsPageRender),
  });
  getWidgetFrameWindow().postMessage({
    type: 'rc-adapter-navigate-to',
    path: `/customized/${widgetSettingsPageRender.id}`, // page id
  }, '*');
}

export default {
  onEvent,
};
