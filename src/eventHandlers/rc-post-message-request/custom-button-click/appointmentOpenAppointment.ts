import { contactSessionCurrent } from '../../../service/bullhornAuth';
import { appointmentEvent, type AppointmentContext } from '../../../service/bullhornAppointments';
import { showNotification } from '../../../lib/util';
import axios from 'axios';
import { renderUrlTemplate } from '../../../lib/urlTemplate';

type UnknownRecord = Record<string, any>;

type EventOptions = {
  data: UnknownRecord;
  manifest: UnknownRecord;
  platformName?: string;
  listButtonItemId?: unknown;
};

async function handle({ data, manifest, platformName, listButtonItemId }: EventOptions, context?: AppointmentContext): Promise<void> {
  const btn = data.body.button || {};
  const thirdPartyAppointmentId =
    listButtonItemId ||
    btn?.additionalInfo?.thirdPartyAppointmentId ||
    btn?.formData?.thirdPartyAppointmentId ||
    '';

  // Preferred: use manifest appointment page template when configured.
  const apptCfg = manifest?.platforms?.[platformName as string]?.page?.appointment;
  const canOpen = !!apptCfg?.canOpenAppointmentPage;
  const template = apptCfg?.appointmentPageUrl;
  if (canOpen && template) {
    const tpl = String(template);
    const values: UnknownRecord = {};

    if (tpl.includes('{hostname}')) {
      const { rcUnifiedCrmExtJwt } = context ? {} : await chrome.storage.local.get('rcUnifiedCrmExtJwt') as { rcUnifiedCrmExtJwt?: string };
      const platformInfo = await chrome.storage.local.get('platform-info') as UnknownRecord;
      if (platformInfo?.['platform-info']?.hostname === 'temp' && !context && rcUnifiedCrmExtJwt) {
        const hostnameRes = await axios.get(`${manifest.serverUrl}/hostname`, {
          headers: {
            Authorization: `Bearer ${rcUnifiedCrmExtJwt}`,
          },
        });
        platformInfo['platform-info'].hostname = hostnameRes.data;
        await chrome.storage.local.set(platformInfo);
      }
      values.hostname = platformInfo?.['platform-info']?.hostname ?? '';
    }

    // {atsUrl} resolves to the Bullhorn user's cluster-specific ATS base URL,
    // Use this instead of hardcoding a cluster domain (e.g. cls91) in the manifest.
    if (tpl.includes('{atsUrl}')) {
      const { crm_extension_bullhorn_user_urls } = await chrome.storage.local.get({ crm_extension_bullhorn_user_urls: null }) as { crm_extension_bullhorn_user_urls?: UnknownRecord | null };
      const atsUrl = crm_extension_bullhorn_user_urls?.atsUrl ?? '';
      values.atsUrl = String(atsUrl).startsWith('https://') ? String(atsUrl).slice('https://'.length) : atsUrl;
    }

    if (thirdPartyAppointmentId) {
      values.thirdPartyAppointmentId = encodeURIComponent(String(thirdPartyAppointmentId));
    }
    const { userSettings } = await chrome.storage.local.get({ userSettings: {} }) as { userSettings?: UnknownRecord };

    if (context && !await contactSessionCurrent(context.binding)) return;
    window.open(String(renderUrlTemplate({ template: tpl, values, userSettings }).url), '_blank');
    return;
  }

  // Fallback: use appointmentUrl from list/cache if provided by server
  const url = btn?.additionalInfo?.appointmentUrl || btn?.formData?.appointmentUrl || '';
  if (url) {
    window.open(url, '_blank');
    return;
  }
  showNotification({ level: 'warning', message: 'No appointment link available.', ttl: 3000 });
}

export const onEvent = appointmentEvent('listAppointments', handle);

export default {
  onEvent,
};
