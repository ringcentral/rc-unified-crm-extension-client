import { getRcAccessToken } from '../../src/lib/util';
import { resetUif, restoreUif } from '../../src/service/bullhornAuth';
import { preloadSettings, readOptions, readPolicy, savePolicy, syncPreferences } from '../../src/service/bullhornSettings';
import { getImplementedInterfaces } from '../../src/service/implementedInterfacesService';
import { getPlatformAccountDataKeys } from '../../src/lib/accountData';
import { readStorage, seedStorage } from '../setup/storageHelpers';

vi.mock('../../src/lib/util', () => ({ getRcAccessToken: vi.fn(), showNotification: vi.fn() }));
vi.mock('../../src/service/manifestService', () => ({ getManifest: () => manifest, getPluginList: vi.fn(async () => []) }));

function projection(data: unknown, removed: string[] = []) {
  return Response.json(data, { headers: { 'X-Bullhorn-Removed-Setting-Ids': JSON.stringify(removed) } });
}

const platform = { name: 'bullhorn', auth: { type: 'oauth' } };
const manifest = { serverUrl: 'https://legacy.example', platforms: { bullhorn: platform } };
const origin = 'https://cae.example';
const binding = { origin, owner: '123', id: 'attempt' };
const session = { ...binding, token: 'app' };
const http = vi.fn<typeof fetch>();
const rotated = { headers: { 'x-refreshed-jwt-token': 'next' } };
const stored = { oneTimeLog: { value: true }, locked: { value: false, customizable: false } };

beforeEach(() => {
  vi.stubGlobal('fetch', http.mockReset());
  vi.stubGlobal('navigator', { locks: { request: (_, run) => run() } });
  vi.stubEnv('BULLHORN_UIF_ORIGIN', origin);
  localStorage.setItem('sdk-rc-widgetplatform', JSON.stringify({ owner_id: binding.owner }));
  seedStorage({ 'platform-info': { platformName: 'bullhorn' }, bullhornUifSession: session, bullhornProjection: { id: 'initial', removedIds: [] }, userSettings: stored });
  vi.mocked(getRcAccessToken).mockReturnValue('rc');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('discovers public capabilities and resolves Bullhorn metadata without a field key', async () => {
  await chrome.storage.local.remove('platform-info');
  const capabilities = { findContact: true, findContactWithName: true, createContact: true, extra: true,
    cacheCallNote: true, upsertCallDisposition: true };
  http.mockResolvedValueOnce(Response.json(capabilities));
  await getImplementedInterfaces({ platformName: 'bullhorn', manifest });
  expect(http).toHaveBeenCalledWith(origin + '/implementedInterfaces?platform=bullhorn', expect.objectContaining({ headers: {} }));
  expect(readStorage().implementedInterfaces).toEqual(capabilities);
  expect(getPlatformAccountDataKeys(platform)).toEqual(['bullhornData']);
});

it.each([{}, { userSettings: null }, { userSettings: stored }])('preloads provisional policy with RC only', async data => {
  await resetUif();
  http.mockResolvedValueOnce(projection(data));
  await preloadSettings(origin);
  expect(http).toHaveBeenCalledExactlyOnceWith(origin + '/user/preloadSettings', expect.objectContaining({
    method: 'GET', headers: { 'X-RC-Access-Token': 'rc' }, credentials: 'omit', redirect: 'error',
  }));
  expect(await restoreUif()).toBe(false);
  expect(readStorage().userSettings).toEqual('userSettings' in data ? data.userSettings ?? {} : {});
});

it('posts editable changes and removals then displays only the renewed effective map', async () => {
  const changed = { bullhornInboundCallNoteAction: { value: 'Call' }, zero: { value: 0 }, clear: { value: '' } };
  const effective = { ...stored, clear: { value: '' } };
  http.mockResolvedValueOnce(Response.json({ userSettings: changed }, rotated)).mockResolvedValueOnce(projection(effective));
  await syncPreferences(binding, { ...changed, locked: { value: true }, oneTimeLog: { value: true } }, ['zero', 'locked']);
  expect(http).toHaveBeenNthCalledWith(1, origin + '/user/settings', expect.objectContaining({
    method: 'POST', headers: { Authorization: 'Bearer app', 'Content-Type': 'application/json' },
    body: JSON.stringify({ userSettings: changed, settingKeysToRemove: ['zero'] }),
  }));
  expect(http).toHaveBeenNthCalledWith(2, origin + '/user/settings', expect.objectContaining({
    method: 'GET', headers: { Authorization: 'Bearer next' },
  }));
  expect(readStorage().userSettings).toEqual(effective);
});

it.each([{}, { successful: false }, { userSettings: [] }, { userSettings: { key: false } }])('rejects invalid save envelopes without retry or renewal', async data => {
  http.mockResolvedValueOnce(Response.json(data, rotated));
  await expect(syncPreferences(binding, { field: { value: false } })).rejects.toThrow();
  expect(http).toHaveBeenCalledTimes(1);
  expect(readStorage()).toMatchObject({ userSettings: stored, bullhornUifSession: session });
});

it('writes only policy with RC, reads it with both credentials and clears admin state on denial', async () => {
  http.mockResolvedValueOnce(new Response('Admin settings updated'))
    .mockResolvedValueOnce(Response.json({ userSettings: stored, credential: 'ignored' }))
    .mockResolvedValueOnce(new Response('', { status: 403 }));
  await savePolicy(binding, stored);
  expect(http.mock.calls[0]).toEqual([origin + '/admin/settings', expect.objectContaining({
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-RC-Access-Token': 'rc' },
    body: JSON.stringify({ adminSettings: { userSettings: stored } }),
  })]);
  expect(http.mock.calls[1][1]?.headers).toEqual({ Authorization: 'Bearer app', 'X-RC-Access-Token': 'rc' });
  expect(readStorage().adminSettings).toEqual({ userSettings: stored });
  await expect(readPolicy(binding)).rejects.toThrow();
  expect(readStorage()).toMatchObject({ isAdmin: false, adminSettings: null, bullhornUifSession: session });
});

it('keeps non-admin overrides through edits and removals until unlock', async () => {
  const { getCustomSetting } = await import('../../src/core/user');
  const id = 'bullhornInboundCallNoteAction';
  const managed = { [id]: { value: 'Managed', isCustomizable: true } };
  const unlocked = { [id]: { value: 'Personal', customizable: true } };
  http.mockResolvedValueOnce(new Response('', { status: 403 }))
    .mockResolvedValueOnce(projection(managed))
    .mockResolvedValueOnce(projection(managed))
    .mockResolvedValueOnce(projection(unlocked));
  await expect(readPolicy(binding)).rejects.toThrow();
  expect(readStorage().adminSettings).toBeNull();
  expect(getCustomSetting(await syncPreferences(binding), id, '')).toMatchObject({ value: 'Managed', readOnly: true });
  await syncPreferences(binding, { [id]: { value: 'Edit' } });
  const restored = await syncPreferences(binding, {}, [id]);
  expect(getCustomSetting(restored, id, '')).toMatchObject({ value: 'Personal', readOnly: false });
  expect(http.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET', 'GET', 'GET']);
});

it.each([undefined, 'null', '{}', '[1]', '["x","x"]', '["oneTimeLog"]', '['])(
  'rejects invalid removal projection %s and disables edits until recovery', async raw => {
    const invalid = () => Response.json(stored, { headers: raw ? { 'X-Bullhorn-Removed-Setting-Ids': raw } : {} });
    http.mockResolvedValueOnce(invalid()).mockResolvedValueOnce(projection(stored));
    await expect(syncPreferences(binding)).rejects.toThrow();
    expect(readStorage().userSettings).toEqual(stored);
    await syncPreferences(binding, { x: { value: 1 } }, ['oneTimeLog']);
    expect(http.mock.calls.map(([, init]) => init.method)).toEqual(['GET', 'GET']);
    await resetUif();
    http.mockResolvedValueOnce(Response.json({ userSettings: stored }, { headers: invalid().headers }));
    await expect(preloadSettings(origin)).rejects.toThrow();
    expect(readStorage().userSettings).toBeUndefined();
  });

it('does not send edits without a projection and allows removal-last after a valid read', async () => {
  await chrome.storage.local.remove('bullhornProjection');
  const change = { action: { value: 'Edit' } };
  const saved = vi.fn();
  http.mockResolvedValueOnce(projection(stored))
    .mockResolvedValueOnce(Response.json({ userSettings: stored }))
    .mockResolvedValueOnce(projection(stored));
  await syncPreferences(binding, change, ['action'], undefined, undefined, saved);
  expect(saved).toHaveBeenLastCalledWith(false);
  await syncPreferences(binding, change, ['action'], undefined, undefined, saved);
  expect(saved).toHaveBeenLastCalledWith(true);
  expect(http.mock.calls.map(([, init]) => init.method)).toEqual(['GET', 'POST', 'GET']);
  expect(JSON.parse(String(http.mock.calls[1][1].body))).toEqual({ userSettings: change, settingKeysToRemove: ['action'] });
  expect(readStorage().userSettings).toEqual(stored);
});

it('reloads a stale personal 403 without retrying or dropping the session', async () => {
  const saved = vi.fn();
  http.mockResolvedValueOnce(new Response('Setting managed by administrator', { status: 403 }))
    .mockResolvedValueOnce(projection(stored, ['hidden']));
  await syncPreferences(binding, {}, ['hidden'], undefined, undefined, saved);
  expect(saved).toHaveBeenCalledWith(false);
  expect(http.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'GET']);
  expect(readStorage()).toMatchObject({ bullhornUifSession: session, bullhornProjection: { removedIds: ['hidden'] } });
});

it.each([true, false])('filters protected edits, deletions and derived fields after admin denial (removed %s)', async removed => {
  const id = 'bullhornInboundCallNoteAction';
  const outbound = { bullhornOutboundCallNoteAction: { value: 'Outbound' } };
  const personal = { [id]: { value: 'Personal' }, oneTimeLog: { value: true } };
  const policy = removed ? {} : { [id]: { value: 'Managed', customizable: false } };
  const ids = removed ? [id, 'selectedRegion'] : ['selectedRegion'];
  const effective = { ...policy, oneTimeLog: personal.oneTimeLog };
  await resetUif();
  http.mockResolvedValueOnce(projection({ userSettings: policy }, ids));
  await preloadSettings(origin);
  expect(readStorage()).toMatchObject({ userSettings: policy, bullhornProjection: { removedIds: ids } });
  seedStorage({ bullhornUifSession: session, isAdmin: true, adminSettings: { userSettings: {} }, selectedRegion: 'US' });
  http.mockResolvedValueOnce(projection(effective, ids))
    .mockResolvedValueOnce(new Response('', { status: 403 }))
    .mockResolvedValueOnce(projection(effective, ids))
    .mockResolvedValueOnce(projection(effective, ids))
    .mockResolvedValueOnce(Response.json({ userSettings: { ...personal, ...outbound } }))
    .mockResolvedValueOnce(projection({ ...effective, ...outbound }, ids))
    .mockResolvedValueOnce(projection({ ...personal, ...outbound, [id]: { value: 'Personal', customizable: true } }));
  await syncPreferences(binding);
  await expect(readPolicy(binding)).rejects.toThrow();
  expect(readStorage()).toMatchObject({ isAdmin: false, adminSettings: null, bullhornProjection: { removedIds: ids } });
  const edit = { [id]: { value: 'Edit' } };
  await syncPreferences(binding, edit);
  await syncPreferences(binding, {}, [id]);
  await syncPreferences(binding, { ...edit, ...outbound }, [id]);
  const posts = http.mock.calls.filter(([, init]) => init.method === 'POST');
  expect(posts.map(([, init]) => JSON.parse(String(init.body)))).toEqual([{ userSettings: outbound, settingKeysToRemove: [] }]);
  expect(await syncPreferences(binding)).toEqual({ ...personal, ...outbound, [id]: { value: 'Personal', customizable: true } });
  expect(readStorage().bullhornProjection.removedIds).toEqual([]);
});

it('hides deferred actions and blocks plugin installation and unbound policy writes', async () => {
  const { getAdminPageRender } = await import('../../src/components/admin/adminPage');
  const { onEvent } = await import('../../src/eventHandlers/rc-post-message-request/custom-button-click/plugins/pluginAdminConfigButtons');
  const { uploadAdminSettings } = await import('../../src/core/admin');
  const { getPluginList } = await import('../../src/service/manifestService');
  const { onEvent: submit } = await import('../../src/eventHandlers/rc-post-message-request/custom-button-click/plugins/pluginConfigurePageSubmit');
  const page = getAdminPageRender({ platform: { ...platform, serverSideLogging: {} } });
  expect(page.schema.properties.section.oneOf.map(item => item.const)).toEqual(['managedSettings', 'accountData', 'serverSideLoggingSetting']);
  await onEvent({ data: { body: { button: { formData: { pluginId: 'demo', plugin: { pageContent: [] } } } } },
    manifest, platform, buttonId: 'installButton' });
  expect(getPluginList).not.toHaveBeenCalled();
  await submit({ data: { body: { button: { formData: { pluginId: 'demo' } } } }, manifest, platform });
  await expect(uploadAdminSettings({ adminSettings: { userSettings: { plugin_demo: {} } } })).rejects.toThrow('Unsupported');
  expect(http).not.toHaveBeenCalled();
});

it('bypasses local cache, preserves partial and empty lists and rejects business errors', async () => {
  const data = { bullhornData: { candidateStatuses: [], commentActionList: [{ const: 1, title: 1 }] } };
  http.mockResolvedValueOnce(Response.json({ successful: true, data }))
    .mockResolvedValueOnce(Response.json({ successful: false }, rotated))
    .mockResolvedValueOnce(Response.json({ successful: true, data: { bullhornData: { leadStatuses: [null] } } }));
  expect(await readOptions(binding, ['bullhornData'], false)).toEqual(data);
  await expect(readOptions(binding, ['bullhornData'], true)).rejects.toThrow();
  await expect(readOptions(binding, ['bullhornData'], false)).rejects.toThrow();
  expect(http.mock.calls.map(([url]) => url)).toEqual([false, true, false].map(force =>
    origin + '/accountData?keys=bullhornData&forceRefresh=' + force));
  expect(readStorage().bullhornUifSession).toEqual(session);
});

it('discards delayed responses after another attempt', async () => {
  const replacement = { ...session, id: 'replacement' };
  http.mockImplementationOnce(async () => {
    seedStorage({ bullhornUifSession: replacement });
    return Response.json({ field: { value: 1 } }, rotated);
  });
  await expect(syncPreferences(binding)).rejects.toThrow();
  expect(readStorage()).toMatchObject({ userSettings: stored, bullhornUifSession: replacement });
});

it('keeps a newer token on an old success and clears only current revoked sessions', async () => {
  const replacement = { ...session, token: 'newer' };
  http.mockImplementationOnce(async () => {
    seedStorage({ bullhornUifSession: replacement });
    return Response.json({}, { headers: { ...rotated.headers, 'X-Bullhorn-Removed-Setting-Ids': '[]' } });
  }).mockResolvedValueOnce(Response.json({ successful: false, errorCode: 'CRM_SESSION_REVOKED' }, { status: 401 }));
  await syncPreferences(binding);
  expect(readStorage().bullhornUifSession).toEqual(replacement);
  await expect(readOptions(binding, ['bullhornData'], true)).rejects.toThrow();
  expect(readStorage().bullhornUifSession).toBeUndefined();
  expect(readStorage().userSettings).toBeUndefined();
});

it('skips policy without RC credentials and still accepts personal reads', async () => {
  vi.mocked(getRcAccessToken).mockReturnValue('');
  await expect(readPolicy(binding)).rejects.toThrow();
  http.mockResolvedValueOnce(projection(stored));
  expect(await syncPreferences(binding)).toEqual(stored);
  expect(http).toHaveBeenCalledExactlyOnceWith(origin + '/user/settings', expect.objectContaining({ method: 'GET' }));
});

it('does not apply a preload completed after logout', async () => {
  await resetUif();
  http.mockImplementationOnce(async () => {
    await resetUif();
    return Response.json({ userSettings: stored });
  });
  await preloadSettings(origin);
  expect(readStorage().userSettings).toBeUndefined();
});

it('does not renew or retain a policy response after an owner switch', async () => {
  http.mockImplementationOnce(async () => {
    localStorage.setItem('sdk-rc-widgetplatform', JSON.stringify({ owner_id: 'other' }));
    return Response.json({ userSettings: stored }, rotated);
  });
  await expect(readPolicy(binding)).rejects.toThrow();
  expect(readStorage().adminSettings).toBeUndefined();
  expect(readStorage().bullhornUifSession).toEqual(session);
});

const crm = {
  ...platform, settings: [{ id: 'notes', items: [
    { id: 'action', type: 'option', options: [{ id: 'Managed', name: 'Managed' }] },
    { id: 'removed', type: 'inputField', defaultValue: '' },
    { id: 'unused', type: 'inputField', defaultValue: 'Default' },
    { id: 'copy', type: 'boolean', defaultValue: false },
  ] }],
};

async function openPolicyPage(contact = false) {
  const { installWidgetFrameMock } = await import('../setup/widgetFrameMock');
  const widget = installWidgetFrameMock();
  const { onEvent: render } = contact
    ? await import('../../src/eventHandlers/rc-post-message-request/customizedPage/inputChanged/sections/contactSetting')
    : await import('../../src/eventHandlers/rc-post-message-request/customizedPage/inputChanged/sections/customSettings');
  await render({ platform: crm, data: {} });
  const { id, formData } = widget.postMessage.mock.calls[0][0].page;
  return { id, formData };
}

async function submitPage(button: Awaited<ReturnType<typeof openPolicyPage>>, expected?: object) {
  const { onEvent: submit } = await import('../../src/eventHandlers/rc-post-message-request/custom-button-click/adminSettings/adminSettingsFormSubmit');
  const { default: user } = await import('../../src/core/user');
  const refresh = vi.spyOn(user, 'refreshUserSettings').mockResolvedValue(undefined);
  const responseMessage = vi.fn();
  if (expected) {
    http.mockResolvedValueOnce(Response.json(readStorage().adminSettings))
      .mockResolvedValueOnce(new Response('Admin settings updated'))
      .mockResolvedValueOnce(Response.json({ userSettings: expected }));
  }
  const data = { requestId: 'save', body: { button } };
  await submit({ platform: crm, data, manifest, responseMessage });
  expect(responseMessage).toHaveBeenCalledWith('save', { data: expected ? 'ok' : 'error' });
  if (expected) {
    expect(JSON.parse(String(http.mock.calls.at(-2)?.[1]?.body))).toEqual({ adminSettings: { userSettings: expected } });
    expect(refresh).toHaveBeenCalledWith({ binding });
  } else {
    expect(refresh).not.toHaveBeenCalled();
    expect(http).not.toHaveBeenCalled();
  }
  refresh.mockRestore();
}

async function editCopy(expected: object) {
  const page = await openPolicyPage();
  expect(page.formData.action).toEqual({ value: 'Managed', customizable: false });
  expect(page.formData).not.toHaveProperty('removed');
  page.formData.copy.value = true;
  await submitPage(page, expected);
}

it('preserves contact locks, removals, loose fields and absent entries when editing only creation', async () => {
  const policy = {
    openContactPageFromIncomingCall: { isRemoved: true, value: 'disabled', extra: 0 },
    openContactPageFromOutgoingCall: { value: 'onAnswer', customizable: false, extra: 'keep' },
    openContactPageAfterCreation: { value: false, extra: true },
  };
  seedStorage({ adminSettings: { userSettings: policy } });
  const page = await openPolicyPage(true);
  expect(page.formData.openContactPageFromIncomingCall.customizable).toBe(false);
  page.formData.openContactPageAfterCreation.value = true;
  await submitPage(page, { ...policy, openContactPageAfterCreation: { value: true, extra: true } });
});

it('renders a legacy policy flag as locked and saves an explicit contact unlock', async () => {
  const entry = { value: false, isCustomizable: true };
  seedStorage({ adminSettings: { userSettings: { openContactPageAfterCreation: entry } } });
  const page = await openPolicyPage(true);
  expect(page.formData.openContactPageAfterCreation.customizable).toBe(false);
  expect(page.formData.multiContactMatchBehavior.customizable).toBe(true);
  page.formData.openContactPageAfterCreation.customizable = true;
  await submitPage(page, { openContactPageAfterCreation: { ...entry, customizable: true } });
});

it('keeps a newer lock when two CRM forms opened before the first save', async () => {
  const action = { value: 'Managed', customizable: true, extra: 0 };
  seedStorage({ adminSettings: { userSettings: { action } } });
  const first = await openPolicyPage();
  const second = await openPolicyPage();
  first.formData.action.customizable = false;
  const locked = { action: { ...action, customizable: false } };
  await submitPage(first, locked);
  expect(second.formData.action.customizable).toBe(true);
  second.formData.copy.value = true;
  await submitPage(second, { ...locked, copy: { customizable: true, value: true } });
});

it('rejects a form opened in a previous session even for the same owner', async () => {
  seedStorage({ adminSettings: { userSettings: {} } });
  const page = await openPolicyPage();
  seedStorage({ bullhornUifSession: { ...session, id: 'new-session' } });
  await submitPage(page);
});

it('preserves locked, removed and absent policy entries on an unrelated CRM form edit', async () => {
  const policy = {
    action: { isCustomizable: true, value: 'Managed', extra: 0 },
    removed: { isRemoved: true, value: 'Hidden' },
    overridingNumberFormat: { numberFormatter1: '#', isCustomizable: true },
  };
  seedStorage({ adminSettings: { userSettings: policy } });
  await editCopy({ ...policy, copy: { customizable: true, value: true } });
});

it.each([200, 403])('discards delayed restore (%i) before the next account policy edit', async status => {
  let finish!: (response: Response) => void;
  http.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const restore = readPolicy(binding);
  await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(1));
  const saved = { action: { value: 'Managed', isCustomizable: true }, removed: { isRemoved: true } };
  http.mockResolvedValueOnce(new Response('Admin settings updated'))
    .mockResolvedValueOnce(Response.json({ userSettings: saved }));
  await savePolicy(binding, saved);
  finish(Response.json({ userSettings: {} }, { status, ...rotated }));
  await expect(restore).rejects.toThrow('superseded');
  expect(readStorage()).toMatchObject({ adminSettings: { userSettings: saved }, isAdmin: true, bullhornUifSession: session });
  await editCopy({ ...saved, copy: { customizable: true, value: true } });
});
