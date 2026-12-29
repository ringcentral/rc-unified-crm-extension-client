import { request, uifOrigin, withCurrentSession, type ContactSession } from './bullhornAuth';
import axios from 'axios';

type GetImplementedInterfacesOptions = {
  manifest: Record<string, any>;
  platformName: string;
};

async function discoverBullhorn(origin: string) {
  const response = await request(origin + '/implementedInterfaces?platform=bullhorn', {});
  const capabilities = await response.json();
  if (response.status !== 200 || capabilities?.successful === false
    || !['findContact', 'findContactWithName', 'createContact'].every(key => capabilities?.[key] === true)) {
    throw new Error('Invalid Bullhorn capabilities');
  }
  return capabilities;
}

export async function refreshBullhornInterfaces(binding: ContactSession) {
  const capabilities = await discoverBullhorn(binding.origin).catch(() => undefined);
  await withCurrentSession(binding, async () => {
    if (capabilities) {
      await chrome.storage.local.set({ implementedInterfaces: capabilities });
      return;
    }
    // Discovery outages must not disable unrelated features or authorize stale appointment actions.
    const { implementedInterfaces } = await chrome.storage.local.get('implementedInterfaces');
    const retained = { ...(implementedInterfaces as Record<string, unknown>) };
    for (const key of ['listAppointments', 'createAppointment', 'updateAppointment', 'refreshAppointment',
      'cancelAppointment', 'confirmAppointment']) delete retained[key];
    await chrome.storage.local.set({ implementedInterfaces: retained });
  });
}

export async function getImplementedInterfaces({
  manifest,
  platformName,
}: GetImplementedInterfacesOptions): Promise<void> {
  const origin = uifOrigin(platformName, manifest.platforms?.[platformName]);
  if (origin) {
    // Never retain optional call flags from an earlier connector if discovery fails.
    await chrome.storage.local.remove('implementedInterfaces');
    const capabilities = await discoverBullhorn(origin);
    // Selection persists platform-info after this discovery request.
    await chrome.storage.local.set({ implementedInterfaces: capabilities });
    return;
  }
  const response = await axios.get(`${manifest.serverUrl}/implementedInterfaces?platform=${platformName}`);
  if (response.data) {
    await chrome.storage.local.set({ implementedInterfaces: response.data });
  }
}

export default {
  getImplementedInterfaces,
};
