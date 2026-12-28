import { request, uifOrigin } from './bullhornAuth';
import axios from 'axios';

type GetImplementedInterfacesOptions = {
  manifest: Record<string, any>;
  platformName: string;
};

export async function getImplementedInterfaces({
  manifest,
  platformName,
}: GetImplementedInterfacesOptions): Promise<void> {
  const origin = uifOrigin(platformName, manifest.platforms?.[platformName]);
  if (origin) {
    // Never retain optional call flags from an earlier connector if discovery fails.
    await chrome.storage.local.remove('implementedInterfaces');
    const response = await request(origin + '/implementedInterfaces?platform=bullhorn', {});
    const capabilities = await response.json();
    if (response.status !== 200 || capabilities?.successful === false
      || !['findContact', 'findContactWithName', 'createContact'].every(key => capabilities?.[key] === true)) {
      throw new Error('Invalid Bullhorn capabilities');
    }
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
