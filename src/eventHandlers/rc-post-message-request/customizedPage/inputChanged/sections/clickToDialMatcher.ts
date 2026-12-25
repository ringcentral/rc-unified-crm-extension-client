import { openAdminForm } from '../../../../../service/bullhornAdminForm';
import clickToDialMatcherSettingPage from '../../../../../components/admin/generalSettings/clickToDialMatcherSettingPage';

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
  const clickToDialMatcherSettingPageRender = clickToDialMatcherSettingPage.getClickToDialMatcherSettingPageRender({ adminUserSettings: adminSettings?.userSettings });
  getWidgetFrameWindow().postMessage({
    type: 'rc-adapter-register-customized-page',
    page: bindPage(clickToDialMatcherSettingPageRender),
  });
  getWidgetFrameWindow().postMessage({
    type: 'rc-adapter-navigate-to',
    path: `/customized/${clickToDialMatcherSettingPageRender.id}`, // page id
  }, '*');
}

export default {
  onEvent,
};
