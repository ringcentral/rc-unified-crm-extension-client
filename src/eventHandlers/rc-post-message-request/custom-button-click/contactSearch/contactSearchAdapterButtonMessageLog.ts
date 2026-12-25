import contactSearch from '../../../../core/customContactSearch';

type UnknownRecord = Record<string, any>;

type EventOptions = {
  data: UnknownRecord;
  manifest: UnknownRecord;
  platformInfo?: UnknownRecord;
  platformName?: string;
  platform: UnknownRecord;
};

function getWidgetFrameWindow(): Window {
  return document.querySelector<HTMLIFrameElement>('#rc-widget-adapter-frame')!.contentWindow!;
}

export async function onEvent({ data, manifest, platformInfo, platformName, platform }: EventOptions): Promise<void> {
  void platformInfo;
  window.postMessage({ type: 'rc-log-modal-loading-on' }, '*');
  try {
    const { contactNameToSearch, contactPhoneNumber } = data.body.button.formData;
    const page = await contactSearch.getCustomContactSearchData({
      serverUrl: manifest.serverUrl,
      platform,
      ...(platformName === 'bullhorn' && { platformName }),
      contactSearch: contactNameToSearch,
      pageId: 'contactSearchResultMessageLog',
      contactPhoneNumber,
    });
    if (!page?.id) return;
    getWidgetFrameWindow().postMessage({ type: 'rc-adapter-register-customized-page', page });
    getWidgetFrameWindow().postMessage({
      type: 'rc-adapter-navigate-to',
      path: `/customized/${page.id}`,
    }, '*');
  } finally {
    window.postMessage({ type: 'rc-log-modal-loading-off' }, '*');
  }
}

export default {
  onEvent,
};
