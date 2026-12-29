import { refreshBullhornInterfaces } from './implementedInterfacesService';
import { registerBullhornAppointments } from '../components/appointmentsPage/appointmentsPage';
import { getManifest } from './manifestService';
import { showNotification } from '../lib/util';
import adminCore from '../core/admin';
import userCore from '../core/user';
import embeddableServices from './embeddableServices';
import { captureContactSession, selectedUif } from './bullhornAuth';

// Policy is optional for non-admins. A failed settings read must not undo OAuth.
export async function syncBullhorn(origin: string, connected: boolean, attempt?: string) {
  if (!origin) return;
  try {
    if (!connected) {
      const preload = await userCore.preloadUserSettingsFromAdmin({ origin });
      if (preload?.attempt) {
        const service = await embeddableServices.getServiceManifest();
        const { bullhornPreload } = await chrome.storage.local.get('bullhornPreload') as { bullhornPreload?: { attempt: string } };
        if (origin !== await selectedUif() || bullhornPreload?.attempt !== preload.attempt) return;
        document.querySelector<HTMLIFrameElement>('#rc-widget-adapter-frame')?.contentWindow?.postMessage({
          type: 'rc-adapter-register-third-party-service', service,
        }, '*');
      }
      return;
    }
    const binding = await captureContactSession(origin);
    if (!binding.id || (attempt && attempt !== binding.id)) return;
    const manifest = await getManifest() as Record<string, any>;
    if (manifest?.platforms?.bullhorn?.page?.appointment?.supported) {
      await refreshBullhornInterfaces(binding);
    }
    try {
      await adminCore.refreshAdminSettings(binding);
    } catch {
      // A denied policy read does not deny personal settings.
    }
    let userSettings;
    try {
      userSettings = await userCore.refreshUserSettings({ binding });
    } finally {
      try {
        const settings = userSettings ?? (await chrome.storage.local.get('userSettings')).userSettings;
        await registerBullhornAppointments(binding, manifest, settings);
      } catch {
        // Optional tab registration must not interrupt logging setup.
      }
      // A failed settings refresh stops before its own Call Back registration.
      if (!userSettings) {
        try {
          const cached = (await chrome.storage.local.get('userSettings')).userSettings;
          await userCore.registerUifCalldownTab(binding, manifest, cached);
        } catch {
          // Optional, as above.
        }
      }
    }
    if (userSettings?.serverSideLogging?.enable) {
      const platform = (await getManifest() as Record<string, any>)?.platforms?.bullhorn;
      if (platform?.serverSideLogging) await userCore.updateSSCLToken({ binding, platform }).catch(() => {
        showNotification({ level: 'warning', message: 'Could not refresh Bullhorn logging credentials.' });
      });
    }
  } catch {
    console.warn('Could not synchronize Bullhorn settings.');
  }
}
