import { getRcAccessToken, showNotification } from '../lib/util';
import { assertLatestRead, type SettingsRead, completeUif, preloadUif, removedSettingIds, request, withCurrentSession, type ContactSession } from './bullhornAuth';
import { getManifest } from './manifestService';
import { accountId, logging, LoggingAuthorizationError } from './bullhornLogging';

type Settings = Record<string, Record<string, any>>;
type Mapping = { crmUserId: string; rcExtensionId: string[]; rcxAgentId: string[] };
type Policy = { userSettings: Settings; userMappings?: Mapping[] };
const invalid = () => new Error('Invalid Bullhorn response');

function record(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function settings(value: unknown): Settings {
  if (!record(value) || !Object.values(value).every(record) || 'userSettings' in value
    || 'error' in value || 'returnMessage' in value) throw invalid();
  return value;
}

function envelope(value: unknown): Policy {
  if (!record(value) || value.successful === false || value.error != null) throw invalid();
  const policy: Policy = { userSettings: settings(value.userSettings) };
  if (value.userMappings != null) {
    if (!Array.isArray(value.userMappings)) throw invalid();
    policy.userMappings = value.userMappings.map(({ crmUserId, rcExtensionId, rcxAgentId = [] }) => {
      if (!crmUserId || !Array.isArray(rcExtensionId) || !Array.isArray(rcxAgentId)) throw invalid();
      return { crmUserId: String(crmUserId), rcExtensionId: rcExtensionId.map(String), rcxAgentId: rcxAgentId.map(String) };
    });
  }
  return policy;
}

export function preloadSettings(origin: string) {
  return preloadUif(origin, body => {
    const data = JSON.parse(body);
    if (record(data) && (Object.keys(data).length === 0
      || (Object.keys(data).length === 1 && data.userSettings === null))) return {};
    return normalizeLocks(envelope(data).userSettings);
  });
}

class PreferenceDenied extends Error {}

async function send<T>(binding: ContactSession, path: string, decode: (text: string, response: Response) => T,
  body?: object, apply?: (value: T) => Record<string, unknown>, readMarker?: SettingsRead, projectionId?: string): Promise<T> {
  const admin = path.startsWith('/admin/');
  const { pending, sent } = await withCurrentSession(binding, async session => {
    if (projectionId) {
      const { bullhornProjection } = await chrome.storage.local.get('bullhornProjection');
      if (!record(bullhornProjection) || bullhornProjection.id !== projectionId) throw new Error('Bullhorn settings changed');
    }
    const headers: Record<string, string> = {};
    const sent = path === '/admin/settings' && body ? '' : session.token;
    if (sent) headers.Authorization = 'Bearer ' + sent;
    if (admin) {
      const rc = getRcAccessToken();
      if (!rc?.trim()) throw new Error('RingCentral login required');
      headers['X-RC-Access-Token'] = rc;
    }
    if (body) headers['Content-Type'] = 'application/json';
    // Mark dispatch under the session lock so another window can supersede an in-flight restore.
    if (readMarker) await chrome.storage.local.set({ [readMarker.key]: readMarker.id });
    return { sent, pending: request(binding.origin + path, headers, body ? 'POST' : 'GET', JSON.stringify(body)) };
  });
  const response = await pending;
  const text = await response.text();
  if (body && path === '/user/settings' && response.status === 403) throw new PreferenceDenied();
  if (admin && response.status === 403) {
    await withCurrentSession(binding, async () => {
      await assertLatestRead(readMarker);
      await chrome.storage.local.set({ isAdmin: false, adminSettings: null, bullhornPolicyRead: null });
      document.querySelector<HTMLIFrameElement>('#rc-widget-adapter-frame')?.contentWindow?.postMessage({
        type: 'rc-adapter-register-customized-page', page: { id: 'adminPage', type: 'tab', hidden: true },
      }, '*');
    });
  }
  const errorCode = text.trim().startsWith('{') ? JSON.parse(text)?.errorCode : undefined;
  const revoked = !!sent && ((response.status === 400 && text.trim() === 'Please go to Settings and authorize CRM platform')
    || (response.status === 401 && errorCode === 'CRM_SESSION_REVOKED')
    || (response.status === 200 && ['CRM_SESSION_INVALID', 'SESSION_INVALID'].includes(errorCode)));
  return completeUif(binding, sent, response, revoked, () => {
    if (revoked) throw invalid();
    return decode(text, response);
  }, apply, readMarker);
}

export function readPolicy(binding: ContactSession) {
  return send(binding, '/admin/settings', text => envelope(JSON.parse(text)), undefined,
    adminSettings => ({ adminSettings, isAdmin: true }), { key: 'bullhornPolicyRead', id: crypto.randomUUID() });
}

export async function savePolicy(binding: ContactSession, userSettings: Settings, userMappings?: Mapping[]) {
  await send(binding, '/admin/settings', text => {
    if (text.trim() !== 'Admin settings updated') throw invalid();
  }, { adminSettings: { userSettings: settings(userSettings), userMappings } });
  return readPolicy(binding);
}

export function loggingCredentials(binding: ContactSession, account: string, form?: Record<string, any>) {
  const path = '/admin/serverLoggingSettings?' + new URLSearchParams({ rcAccountId: account });
  const body = form && { additionalFieldValues: { apiUsername: form.apiUsername ?? '', apiPassword: form.apiPassword ?? '' } };
  return send(binding, path, text => {
    const result = JSON.parse(text);
    if (!form) {
      if (result?.successful === false || typeof result?.apiUsername !== 'string' || typeof result.apiPassword !== 'string') throw invalid();
      return { apiUsername: result.apiUsername, apiPassword: result.apiPassword };
    }
    const notice = result?.returnMessage;
    if (result?.successful !== true || !notice?.message || notice.messageType !== 'success') {
      if (notice?.message) showNotification({ level: 'warning', message: notice.message, ttl: notice.ttl });
      throw invalid();
    }
  }, body);
}

export function mappingRows(binding: ContactSession, rcExtensionList: object[], reset: boolean) {
  return send(binding, reset ? '/admin/reinitializeUserMapping' : '/admin/userMapping', text => {
    const rows = JSON.parse(text);
    if (!Array.isArray(rows) || rows.some(row => !row?.crmUser?.id || !Array.isArray(row.rcUser)
      || row.rcUser.some(user => !user?.extensionId))) throw invalid();
    return rows as Record<string, any>[];
  }, { rcExtensionList });
}

export function readOptions(binding: ContactSession, keys: string[], forceRefresh: boolean) {
  const names = keys.map(key => key.trim()).filter(Boolean);
  if (!names.length || names.some(name => name !== 'bullhornData')) throw new Error('Invalid Bullhorn metadata key');
  return send(binding, '/accountData?keys=bullhornData&forceRefresh=' + (forceRefresh === true), text => {
    const result = JSON.parse(text);
    const options = result?.data?.bullhornData;
    if (result?.successful !== true || result.error != null || !record(options)) throw invalid();
    for (const name of ['commentActionList', 'leadStatuses', 'candidateStatuses', 'contactStatuses']) {
      const list = options[name];
      if (name in options && (!Array.isArray(list)
        || !list.every(item => record(item) && 'const' in item && 'title' in item))) throw invalid();
    }
    return { bullhornData: options };
  });
}

function locked(entry?: Settings[string]) {
  return !!entry && ('isCustomizable' in entry || 'customizable' in entry) && entry.customizable !== true;
}

// A non-admin sees only the effective map. isCustomizable alone never grants permission.
function normalizeLocks(settingsMap: Settings): Settings {
  return Object.fromEntries(Object.entries(settingsMap).map(([id, entry]) =>
    [id, locked(entry) ? { ...entry, customizable: false } : entry]));
}

function mirrorFormats(settingsMap: Settings, removed: string[]) {
  const userSettings = normalizeLocks(settingsMap);
  const format = userSettings.overridingNumberFormat;
  if (format) {
    for (const index of [1, 2, 3]) {
      const id = 'overridingPhoneNumberFormat' + (index === 1 ? '' : index);
      if (removed.includes(id) || locked(userSettings[id])) continue;
      userSettings[id] = {
        customizable: format.customizable ?? true, value: format['numberFormatter' + index] ?? '',
      };
    }
  }
  return userSettings;
}

export async function rememberTrialCoverage(binding: ContactSession, account: string, confirmed: boolean) {
  await withCurrentSession(binding, async session => {
    if ((session.account ?? session.logging?.account) !== account || account !== await accountId(binding)) throw invalid();
    const { bullhornProjection } = await chrome.storage.local.get('bullhornProjection');
    const projection = record(bullhornProjection) ? bullhornProjection : { id: null, removedIds: [] };
    const { id, owner, origin } = binding;
    // Supersede reads started before reconciliation, even if the following policy write fails.
    await chrome.storage.local.set({
      bullhornPreferenceRead: null,
      bullhornProjection: { ...projection, trial: { id, owner, origin, account, confirmed, unresolved: false } },
    });
  });
}

async function trialCoverage(binding: ContactSession, marker: SettingsRead) {
  // Admin editing permission can be denied independently of an active subscription.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const platform = (await getManifest() as Record<string, any>)?.platforms?.bullhorn;
      if (!platform?.serverSideLogging) throw invalid();
      const status = await logging(binding, platform, 'subscription');
      return status.subscribed && !status.subscribedByOtherAdmin && status.subscriptionLevel === 'User';
    } catch (error) {
      await withCurrentSession(binding, async () => assertLatestRead(marker));
      if (!attempt) showNotification({ level: 'warning', message: 'Could not verify Bullhorn trial coverage. Check logging settings if this persists.' });
      // A logging 401 has already exhausted the one permitted reauthorization.
      if (attempt || error instanceof LoggingAuthorizationError) break;
      await new Promise(resolve => setTimeout(resolve, 250));
      await withCurrentSession(binding, async () => assertLatestRead(marker));
    }
  }
  return undefined;
}

export async function syncPreferences(binding: ContactSession, changed: Settings = {}, remove: string[] = [],
  derived: (userSettings: Settings, updates: Settings) => object = () => ({}), preferenceRead: string = crypto.randomUUID(),
  onSave?: (saved: boolean) => void) {
  const state = await chrome.storage.local.get(['userSettings', 'adminSettings', 'selectedRegion', 'bullhornProjection']) as Record<string, any>;
  const projection = state.bullhornProjection;
  const previous = state.userSettings ?? {};
  const editable = (id: string) => {
    const policy = state.adminSettings?.userSettings?.[id];
    return !!projection?.id && !projection.removedIds.includes(id)
      && !locked(previous[id]) && (!policy || (policy.customizable === true && !policy.isRemoved));
  };
  const updates = Object.fromEntries(Object.entries(changed).filter(([id, entry]) =>
    editable(id) && entry.customizable !== false && entry.value !== undefined
    && JSON.stringify(previous[id]?.value) !== JSON.stringify(entry.value)));
  const formats = ['overridingPhoneNumberFormat', 'overridingPhoneNumberFormat2', 'overridingPhoneNumberFormat3'];
  if (formats.some(id => updates[id]) && editable('overridingNumberFormat')) {
    updates.overridingNumberFormat = Object.fromEntries(formats.map((id, index) =>
      ['numberFormatter' + (index + 1), (updates[id] ?? previous[id])?.value ?? '']));
  }
  if (Object.keys(updates).length && state.selectedRegion != null && editable('selectedRegion')
    && previous.selectedRegion?.value !== state.selectedRegion) updates.selectedRegion = { value: state.selectedRegion };
  const settingKeysToRemove = remove.filter(editable);
  let posted = false;
  if (Object.keys(updates).length || settingKeysToRemove.length) {
    try {
      await send(binding, '/user/settings', text => envelope(JSON.parse(text)),
        { userSettings: updates, settingKeysToRemove }, undefined, undefined, projection.id);
      posted = true;
    } catch (error) {
      if (!(error instanceof PreferenceDenied)) throw error;
      // Reload current policy after a stale personal submission. Never retry the POST.
    }
  }
  const marker = { key: 'bullhornPreferenceRead', id: preferenceRead } as const;
  const trial = (map: Settings) => map.serverSideLogging?.enable && map.serverSideLogging.loggingLevel === 'User';
  const projectionChanges = (result: { userSettings: Settings }) => ({
    ...result, ...derived(result.userSettings, posted ? updates : {}),
  });
  const snapshot = await send(binding, '/user/settings', (text, response) => {
    const map = settings(JSON.parse(text));
    const removedIds = removedSettingIds(response, map);
    return { userSettings: mirrorFormats(map, removedIds), bullhornProjection: { removedIds, id: preferenceRead } };
  }, undefined, result => trial(result.userSettings) ? {} : projectionChanges(result), marker)
    .catch(async error => {
      // Keep the previous display together but disable writes until a valid read.
      await withCurrentSession(binding, async () => {
        await assertLatestRead(marker);
        const { bullhornProjection } = await chrome.storage.local.get('bullhornProjection');
        if (record(bullhornProjection)) await chrome.storage.local.set({ bullhornProjection: { ...bullhornProjection, id: null } });
      });
      throw error;
    });
  const { userSettings, bullhornProjection } = snapshot;
  if (trial(userSettings)) {
    // Shared policy has no subscriber ID. Project coverage locally for every auto-log consumer.
    const covered = await trialCoverage(binding, marker);
    await withCurrentSession(binding, async session => {
      await assertLatestRead(marker);
      const account = session.account ?? session.logging?.account;
      if (account && account !== await accountId(binding)) throw invalid();
      const latest = await chrome.storage.local.get('bullhornProjection') as Record<string, any>;
      const prior = latest.bullhornProjection?.trial;
      const sameSession = prior?.id === binding.id && prior.owner === binding.owner
        && prior.origin === binding.origin && prior.account === account;
      const confirmed = covered ?? (sameSession ? prior.confirmed : undefined);
      userSettings.serverSideLogging.enable = confirmed === true;
      // Local only. Shared policy retains the aggregate without caller-specific fields.
      userSettings.serverSideLogging.bullhornTrialCovered = confirmed === true;
      const { id, owner, origin } = binding;
      const trial = { id, owner, origin, account, confirmed, unresolved: covered === undefined };
      await chrome.storage.local.set({ ...projectionChanges(snapshot), bullhornProjection: { ...bullhornProjection, trial } });
    });
  }
  const confirmed = (id: string) => editable(id) && !bullhornProjection.removedIds.includes(id) && !locked(userSettings[id]);
  onSave?.(posted && remove.every(confirmed) && Object.entries(changed).every(([id, entry]) =>
    confirmed(id) && (remove.includes(id) || JSON.stringify(entry.value) === JSON.stringify(userSettings[id]?.value))));
  return userSettings;
}
