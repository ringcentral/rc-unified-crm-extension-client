import { captureContactSession, contactSessionCurrent, uifOrigin, type ContactSession } from './bullhornAuth';
import { readPolicy } from './bullhornSettings';

type Fields = Record<string, any>;
type Snapshot = { binding: ContactSession; pageId: string; initial: Fields };
const forms = new Map<string, Snapshot>();
const marker = '__uifPolicyForm';

// Only the opaque handle crosses the frame boundary. Abandoned pages eventually expire.
export async function openAdminForm(platformName?: string, platform: Fields = {}) {
  const origin = uifOrigin(platformName ?? platform.name, platform);
  const binding = origin ? await captureContactSession(origin) : undefined;
  const { adminSettings } = await chrome.storage.local.get('adminSettings') as { adminSettings?: Fields };
  function bindPage(page: Fields | null) {
    if (!binding || !page) return page;
    const handle = crypto.randomUUID();
    if (binding.id && adminSettings?.userSettings) {
      if (forms.size >= 32) forms.delete(forms.keys().next().value!);
      forms.set(handle, { binding, pageId: page.id, initial: page.id === 'serverSideLoggingSetting' ? {} : structuredClone(page.formData) });
    }
    return {
      ...page,
      schema: { ...page.schema, properties: { ...page.schema.properties, [marker]: { type: 'string' } } },
      uiSchema: { ...page.uiSchema, [marker]: { 'ui:widget': 'hidden' } },
      formData: { ...page.formData, [marker]: handle },
    };
  }
  if (!binding || !adminSettings?.userSettings) return { binding, adminSettings, bindPage };
  // Only explicit permission unlocks an existing UIF entry. Leave absent fields to the page defaults.
  const userSettings = Object.fromEntries(Object.entries<Fields>(adminSettings.userSettings)
    .map(([id, entry]) => [id, { ...entry, customizable: entry.customizable === true }]));
  return { binding, adminSettings: { ...adminSettings, userSettings }, bindPage };
}

export function isPolicyForm(form: Fields) {
  return Object.hasOwn(form, marker);
}

export async function resolvePolicyForm(origin: string, id: string, form: Fields) {
  const snapshot = forms.get(form[marker]);
  if (!snapshot || snapshot.pageId !== id || snapshot.binding.origin !== origin
    || !await contactSessionCurrent(snapshot.binding)) return;
  return snapshot;
}

// UIF replaces the full account map. Compare against what this page displayed,
// then patch only changed properties into a fresh copy of the server policy.
export async function savePolicyForm(snapshot: Snapshot, form: Fields,
  upload: (options: { binding: ContactSession; adminSettings: Fields }) => Promise<unknown>) {
  const { binding, initial, pageId } = snapshot;
  await navigator.locks.request('bullhorn-admin-policy-save', async () => {
    const { userSettings } = await readPolicy(binding);
    const policy = { ...userSettings };
    for (const id of Object.keys(initial)) {
      if (!Object.hasOwn(form, id)) continue;
      const submitted = form[id];
      if (pageId === 'customSettingsPage' && /^overridingNumberFormat(Customizable|[123])$/.test(id)) {
        if (submitted === initial[id] || submitted === undefined) continue;
        const key = id === 'overridingNumberFormatCustomizable' ? 'customizable' : 'numberFormatter' + id.slice(-1);
        policy.overridingNumberFormat = { ...policy.overridingNumberFormat, [key]: submitted };
        continue;
      }
      for (const key of ['customizable', 'value']) {
        if (!Object.hasOwn(initial[id], key) || submitted?.[key] === undefined
          || JSON.stringify(submitted[key]) === JSON.stringify(initial[id][key])) continue;
        const { options: _options, ...defaults } = initial[id];
        policy[id] = { ...(policy[id] ?? defaults), [key]: submitted[key] };
      }
    }
    await upload({ binding, adminSettings: { userSettings: policy } });
    forms.delete(form[marker]);
  });
}
