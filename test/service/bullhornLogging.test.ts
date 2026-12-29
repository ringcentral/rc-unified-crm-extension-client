import { getWidgetPostMessages } from '../setup/widgetFrameMock';
import { getRcInfo, showNotification } from '../../src/lib/util';
import { RcAPI } from '../../src/lib/rcAPI';
import { logging, replaceSubscription, setExclusions } from '../../src/service/bullhornLogging';
import { loggingCredentials, mappingRows, preloadSettings, readPolicy, savePolicy, syncPreferences } from '../../src/service/bullhornSettings';
import { readStorage, seedStorage } from '../setup/storageHelpers';

vi.mock('../../src/lib/util', () => ({
  getRcContactInfo: () => [{ type: 'User', id: '2', email: 'agent@example.com', extensionNumber: '102', agentIds: ['3'] }], getRcAccessToken: () => 'rc', getRcInfo: vi.fn(), refreshRCToken: vi.fn(), showNotification: vi.fn(),
}));
vi.mock('../../src/service/manifestService', () => ({ getManifest: () => ({ platforms: { bullhorn: platform } }) }));
// Settings refresh also reloads the Call Back tab; bullhornCallbacks.test.ts covers that request.
vi.mock('../../src/components/calldownPage', () => ({ default: { getCalldownPageWithRecords: vi.fn() } }));

const platform = { name: 'bullhorn', auth: { type: 'oauth' }, serverSideLogging: {
  url: 'https://legacy.example', rcClientId: 'logger', useAdminAssignedUserToken: true, enableUserMapping: true,
} };
const origin = 'https://cae.example';
const binding = { origin, owner: '12', id: 'session' };
const session = { ...binding, token: 'crm' };
const current = { subscribed: true, crmAuthorized: true, loggingByAdmin: false, loggingWithUserAssigned: true,
  detailedCallLog: true, subscriptionLevel: 'Account', sources: ['cx'] };
const http = vi.fn<typeof fetch>();
const ok = (result = {}) => Response.json({ success: true, result: { message: 'ok', ...result } });
const body = (index: number) => JSON.parse(String(http.mock.calls[index][1]?.body));
const info = (id: string) => ({ value: { cachedData: { extensionInfo: { id: '12', account: { id } } } } });

beforeEach(() => {
  vi.stubGlobal('fetch', http.mockReset());
  vi.stubGlobal('navigator', { locks: { request: (_, run) => run() } });
  vi.stubEnv('BULLHORN_UIF_ORIGIN', origin);
  vi.mocked(getRcInfo).mockResolvedValue(info('34'));
  vi.spyOn(RcAPI.prototype, 'getInteropCode').mockResolvedValue('a+b');
  localStorage.setItem('sdk-rc-widgetplatform', JSON.stringify({ owner_id: binding.owner }));
  seedStorage({ 'platform-info': { platformName: 'bullhorn' },
    bullhornUifSession: { ...session, logging: { account: '34', token: 'logging' } },
    userSettings: { addCallLogLegs: { value: true } }, userPermissions: { ringCX: true, ringSenseInsights: true },
    adminSettings: { userSettings: {} } });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('renews only the logging JWT once and replays the complete trial request on the pinned origin', async () => {
  const serverSideLogging = { enable: true, loggingLevel: 'User' };
  http.mockResolvedValueOnce(Response.json({ ...current, subscribed: false }))
    .mockResolvedValueOnce(new Response('', { status: 401 }))
    .mockResolvedValueOnce(Response.json({ jwtToken: 'renewed', expiresIn: 604800 }))
    .mockResolvedValueOnce(ok({ subscribed: true }))
    .mockResolvedValueOnce(Response.json({ ...current, subscriptionLevel: 'User', sources: [] }))
    .mockResolvedValueOnce(Response.json({ userSettings: { keep: {}, serverSideLogging } }))
    .mockResolvedValueOnce(new Response('Admin settings updated'))
    .mockResolvedValueOnce(Response.json({ userSettings: { keep: {}, serverSideLogging } }));
  await replaceSubscription(binding, platform, { serverSideLogging: 'User', activityRecordOwner: 'user', sources: [] });
  expect(RcAPI.prototype.getInteropCode).toHaveBeenCalledExactlyOnceWith({ rcAccessToken: 'rc', rcClientId: 'logger' });
  expect(http.mock.calls[2][0]).toBe(origin + '/logging/oauth/callback?code=a%2Bb&rcAccountId=34');
  expect(http.mock.calls[3]).toEqual([origin + '/logging/subscribe', expect.objectContaining({
    method: 'POST', credentials: 'omit', headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Access-Token': 'renewed' },
  })]);
  expect(body(1)).toEqual(body(3));
  expect(body(3)).toEqual({ crmAdapterUrl: origin, crmPlatform: 'bullhorn', crmToken: 'crm', subscriptionLevel: 'User',
    loggingByAdmin: false, loggingWithUserAssigned: true, sources: [], detailedCallLog: true });
  expect(body(6)).toEqual({ adminSettings: { userSettings: { keep: {}, serverSideLogging } } });
  expect(readStorage().bullhornUifSession).toMatchObject({ token: 'crm', logging: { token: 'renewed' } });
});

it('rejects a callback after a change of account', async () => {
  seedStorage({ bullhornUifSession: session });
  http.mockImplementationOnce(async () => {
    vi.mocked(getRcInfo).mockResolvedValue(info('56'));
    return Response.json({ jwtToken: 'late', expiresIn: 604800 });
  });
  await expect(logging(binding, platform, 'subscription')).rejects.toThrow();
  expect(readStorage().bullhornUifSession).toEqual(session);
  expect(http).toHaveBeenCalledTimes(1);
});

it('projects disabled status after a failed replacement without reporting success', async () => {
  const serverSideLogging = { enable: false, loggingLevel: 'Disable' };
  http.mockResolvedValueOnce(Response.json(current)).mockResolvedValueOnce(ok({ subscribed: false }))
    .mockResolvedValueOnce(Response.json({ success: false, result: { message: 'Invalid agent' } }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ ...current, subscribed: false }))
    .mockResolvedValueOnce(Response.json({ userSettings: { serverSideLogging } }))
    .mockResolvedValueOnce(new Response('Admin settings updated'))
    .mockResolvedValueOnce(Response.json({ userSettings: { serverSideLogging } }));
  await expect(replaceSubscription(binding, platform, { serverSideLogging: 'Account', activityRecordOwner: 'admin' })).rejects.toThrow();
  expect(http.mock.calls[1][0]).toBe(origin + '/logging/unsubscribe');
  expect(http.mock.calls[1][1]?.body).toBeUndefined();
  expect(body(2)).toMatchObject({ loggingByAdmin: true, loggingWithUserAssigned: false, sources: ['ex'] });
  expect(body(5).adminSettings.userSettings).toEqual({ serverSideLogging });
  expect(showNotification).toHaveBeenCalledWith({ level: 'warning', message: 'Invalid agent' });
});

it('normalizes exclusions, clears CRM credentials and refuses other-admin mutations', async () => {
  http.mockResolvedValueOnce(Response.json(current)).mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok())
    .mockResolvedValueOnce(Response.json({ ...current, subscribedByOtherAdmin: { id: '42', name: 'Owner', setting: current } }));
  await setExclusions(binding, platform, ' 101, (650) 555-0101');
  expect(body(1)).toEqual({ doNotLogNumbers: '101,+16505550101' });
  await logging(binding, platform, 'update-crm-token', { clear: true });
  expect(body(2)).toEqual({ crmToken: '', crmPlatform: 'bullhorn', crmAdapterUrl: origin });
  await expect(replaceSubscription(binding, platform, { serverSideLogging: 'Disable' })).rejects.toThrow();
  expect(http).toHaveBeenCalledTimes(4);
});

it('keeps credentials separate, rotates CRM tokens and preserves mapping agent IDs', async () => {
  const pair = { apiUsername: 'user', apiPassword: 'password' };
  const userMappings = [{ crmUserId: '1', rcExtensionId: ['2'], rcxAgentId: ['3'] }];
  http.mockResolvedValueOnce(Response.json(pair, { headers: { 'x-refreshed-jwt-token': 'new' } }))
    .mockResolvedValueOnce(Response.json({ successful: false, returnMessage: { messageType: 'warning', message: 'Invalid', ttl: 10000 } }))
    .mockResolvedValueOnce(Response.json([{ crmUser: { id: '1' }, rcUser: [{ extensionId: '2', agentIds: ['3'] }] }]))
    .mockResolvedValueOnce(new Response('Admin settings updated'))
    .mockResolvedValueOnce(Response.json({ userSettings: {}, userMappings }));
  expect(await loggingCredentials(binding, '34')).toEqual(pair);
  await expect(loggingCredentials(binding, '34', pair)).rejects.toThrow();
  expect(body(1)).toEqual({ additionalFieldValues: pair });
  await mappingRows(binding, [{ id: '2' }], true);
  expect(http.mock.calls[2]).toEqual([origin + '/admin/reinitializeUserMapping', expect.objectContaining({
    headers: { Authorization: 'Bearer new', 'X-RC-Access-Token': 'rc', 'Content-Type': 'application/json' },
  })]);
  await savePolicy(binding, {}, userMappings);
  expect(body(3)).toEqual({ adminSettings: { userSettings: {}, userMappings } });
  expect(readStorage().adminSettings).toEqual(body(3).adminSettings);
});

it('disconnects on CRM revocation without retrying logging auth', async () => {
  http.mockResolvedValueOnce(Response.json({ errorCode: 'CRM_SESSION_REVOKED' }, { status: 401 }));
  await expect(loggingCredentials(binding, '34')).rejects.toThrow();
  expect(readStorage().bullhornUifSession).toBeUndefined();
  expect(http).toHaveBeenCalledTimes(1);
});

function lastPage() {
  return getWidgetPostMessages().filter(entry => entry.message.page).at(-1)?.message.page;
}

it.each(['Owner', null])('opens read-only settings for owner %s without loading credentials', async name => {
  const { onEvent } = await import('../../src/eventHandlers/rc-post-message-request/customizedPage/inputChanged/sections/serverSideLoggingSetting');
  http.mockResolvedValueOnce(Response.json({ ...current, subscribed: false, sources: [],
    subscribedByOtherAdmin: { name, id: '42', setting: { ...current, doNotLogNumbers: '123' } } }));
  await onEvent({ data: { body: {} }, platform: { ...platform, serverSideLogging: {
    ...platform.serverSideLogging, additionalFields: [{ const: 'apiPassword' }],
  } } });
  const page = lastPage();
  expect(page.schema.properties.warning.description).toContain(name ?? 'another administrator');
  expect(page.formData.serverSideLoggingHolder).toMatchObject({ serverSideLogging: 'Account', sources: ['cx'] });
  expect(page.uiSchema.serverSideLoggingHolder['ui:disabled']).toBe(true);
  expect(page.formData.doNotLogNumbersHolder.doNotLogNumbers).toBe('123');
  expect(page.schema.properties.section).toBeUndefined();
  expect(http).toHaveBeenCalledTimes(1);
});

it('binds mapping edits to the original session and saves both extension and agent IDs', async () => {
  const { handleLogging } = await import('../../src/service/bullhornLoggingForms');
  const rows = [{ crmUser: { id: '1', name: 'Agent' }, rcUser: [] }];
  const userMappings = [{ crmUserId: '1', rcExtensionId: ['2'], rcxAgentId: ['3'] }];
  http.mockResolvedValueOnce(Response.json(current)).mockResolvedValueOnce(Response.json(current))
    .mockResolvedValueOnce(Response.json(rows)).mockResolvedValueOnce(Response.json(current))
    .mockResolvedValueOnce(Response.json(rows)).mockResolvedValueOnce(Response.json({ userSettings: {} }))
    .mockResolvedValueOnce(new Response('Admin settings updated')).mockResolvedValueOnce(Response.json({ userSettings: {}, userMappings }))
    .mockResolvedValueOnce(Response.json(rows));
  await handleLogging('open', 'bullhorn', platform);
  await handleLogging('list', 'bullhorn', platform, lastPage().formData);
  await handleLogging('edit', 'bullhorn', platform, lastPage().formData, '1');
  const form = { ...lastPage().formData, rcExtensionList: ['2'] };
  await handleLogging('submit', 'bullhorn', platform, form);
  expect(body(6)).toEqual({ adminSettings: { userSettings: {}, userMappings } });
  seedStorage({ bullhornUifSession: { ...session, id: 'new' } });
  await handleLogging('submit', 'bullhorn', platform, form);
  expect(http).toHaveBeenCalledTimes(9);
});

it.each([
  { previous: ['4'], selected: ['4'], agents: ['9'] },
  { previous: ['4'], selected: ['4', '2'], agents: ['3', '9'] },
  { previous: ['4', '5'], selected: ['4'], agents: null },
])('protects unresolved agents when changing $previous to $selected', async ({ previous, selected, agents }) => {
  const { handleLogging } = await import('../../src/service/bullhornLoggingForms');
  const rows = [{ crmUser: { id: '1', name: 'Agent' }, rcUser: previous.map(extensionId => ({ extensionId })) }];
  const saved = { crmUserId: '1', rcExtensionId: previous, rcxAgentId: ['9'] };
  http.mockResolvedValueOnce(Response.json(current)).mockResolvedValueOnce(Response.json(current))
    .mockResolvedValueOnce(Response.json(rows)).mockResolvedValueOnce(Response.json(current))
    .mockResolvedValueOnce(Response.json(rows)).mockResolvedValueOnce(Response.json({ userSettings: {}, userMappings: [saved] }));
  if (agents) http.mockResolvedValueOnce(new Response('Admin settings updated'))
    .mockResolvedValueOnce(Response.json({ userSettings: {}, userMappings: [{ ...saved, rcExtensionId: selected, rcxAgentId: agents }] }))
    .mockResolvedValueOnce(Response.json(rows));
  await handleLogging('open', 'bullhorn', platform);
  await handleLogging('list', 'bullhorn', platform, lastPage().formData);
  await handleLogging('edit', 'bullhorn', platform, lastPage().formData, '1');
  await handleLogging('submit', 'bullhorn', platform, { ...lastPage().formData, rcExtensionList: selected });
  if (agents) {
    expect(body(6).adminSettings.userMappings).toEqual([{ ...saved, rcExtensionId: selected, rcxAgentId: agents }]);
  } else {
    expect(http).toHaveBeenCalledTimes(6);
    expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ level: 'warning' }));
  }
});

it.each([
  ['subscriber', true, true, true],
  ['another admin', true, false, false],
  ['disabled', false, false, false],
] as const)('projects User coverage for %s across widget and auto-log', async (_, enable, subscribed, covered) => {
  const user = (await import('../../src/core/user')).default;
  const services = (await import('../../src/service/embeddableServices')).default;
  vi.spyOn(services, 'getServiceManifest').mockResolvedValue({});
  const setAutoLog = vi.fn();
  vi.stubGlobal('RCAdapter', { setAutoLog });
  const post = vi.spyOn(window, 'postMessage');
  seedStorage({ isAdmin: true });
  http.mockResolvedValueOnce(Response.json({ autoLogCall: { value: true },
    serverSideLogging: { enable, loggingLevel: enable ? 'User' : 'Disable' } }, { headers: { 'X-Bullhorn-Removed-Setting-Ids': '[]' } }));
  if (enable) http.mockResolvedValueOnce(Response.json({ ...current, subscribed, subscriptionLevel: 'User' }));
  const settings = await user.refreshUserSettings({ binding });
  expect(post).toHaveBeenCalledWith({ type: 'rc-server-side-logging-enabled', enabled: covered }, '*');
  expect(setAutoLog).toHaveBeenCalledWith({ call: !covered, message: false });
  expect(user.getAutoLogCallSetting(readStorage().userSettings, true).value).toBe(!covered);
  expect(settings.serverSideLogging.enable).toBe(covered);
  expect(http).toHaveBeenCalledTimes(enable ? 2 : 1);
});

it('does not repeat authorization after a second logging 401', async () => {
  http.mockResolvedValueOnce(new Response('', { status: 401 }))
    .mockResolvedValueOnce(Response.json({ jwtToken: 'renewed', expiresIn: 604800 }))
    .mockResolvedValueOnce(Response.json({ success: false }, { status: 401 }));
  await expect(logging(binding, platform, 'subscription')).rejects.toThrow();
  expect(http).toHaveBeenCalledTimes(3);
  expect(readStorage().bullhornUifSession.token).toBe('crm');
});

it('does not confirm an account subscription if the policy write is denied', async () => {
  http.mockResolvedValueOnce(Response.json({ ...current, subscribed: false }))
    .mockResolvedValueOnce(ok({ subscribed: true })).mockResolvedValueOnce(Response.json(current))
    .mockResolvedValueOnce(Response.json({ userSettings: { serverSideLogging: { enable: true, loggingLevel: 'Account' } } }))
    .mockResolvedValueOnce(new Response('', { status: 403 }));
  await expect(replaceSubscription(binding, platform, { serverSideLogging: 'Account', sources: ['cx'] })).rejects.toThrow();
  expect(readStorage().isAdmin).toBe(false);
  expect(readStorage().adminSettings).toBeNull();
});

it('uses only the bound CRM JWT on reconnect and explicitly clears it before disconnect', async () => {
  const { updateSSCLToken } = await import('../../src/core/user');
  http.mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok());
  await updateSSCLToken({ platform, binding, token: 'legacy' });
  await updateSSCLToken({ platform, binding, token: '' });
  expect(body(0)).toEqual({ crmPlatform: 'bullhorn', crmAdapterUrl: origin, crmToken: 'crm' });
  expect(body(1).crmToken).toBe('');
  expect(http.mock.calls.map(([url]) => url)).toEqual(Array(2).fill(origin + '/logging/update-crm-token'));
});

const trial = { enable: true, loggingLevel: 'User' };
const disabled = { enable: false, loggingLevel: 'Disable' };
const trialStatus = { ...current, subscriptionLevel: 'User' };
const effective = (serverSideLogging = trial) => Response.json({ autoLogCall: { value: true }, serverSideLogging },
  { headers: { 'X-Bullhorn-Removed-Setting-Ids': '[]' } });

async function setupWidget() {
  const services = (await import('../../src/service/embeddableServices')).default;
  vi.spyOn(services, 'getServiceManifest').mockResolvedValue({});
  const setAutoLog = vi.fn();
  vi.stubGlobal('RCAdapter', { setAutoLog });
  seedStorage({ isAdmin: true });
  return setAutoLog;
}

it.each([trial, disabled])('disables only the caller with remaining aggregate $loggingLevel', async aggregate => {
  const policy = { userSettings: { serverSideLogging: aggregate, keep: {} } };
  http.mockResolvedValueOnce(Response.json(trialStatus)).mockResolvedValueOnce(ok({ subscribed: false }))
    .mockResolvedValueOnce(Response.json({ ...current, subscribed: false }))
    .mockResolvedValueOnce(Response.json(policy)).mockResolvedValueOnce(new Response('Admin settings updated'))
    .mockResolvedValueOnce(Response.json(policy));
  await replaceSubscription(binding, platform, { serverSideLogging: 'Disable' });
  expect(body(4)).toEqual({ adminSettings: policy });
  expect(readStorage().adminSettings).toEqual(policy);
});

it('resumes auto-log after a confirmed unsubscribe when another trial remains and both refresh lookups fail', async () => {
  const setAutoLog = await setupWidget();
  const { handleLogging } = await import('../../src/service/bullhornLoggingForms');
  const policy = { userSettings: { serverSideLogging: trial } };
  http.mockResolvedValueOnce(effective()).mockResolvedValueOnce(Response.json(trialStatus));
  await syncPreferences(binding);
  expect(readStorage().bullhornProjection.trial.confirmed).toBe(true);
  http.mockResolvedValueOnce(Response.json(trialStatus)).mockResolvedValueOnce(Response.json(trialStatus))
    .mockResolvedValueOnce(ok({ subscribed: false })).mockResolvedValueOnce(Response.json({ ...current, subscribed: false }))
    .mockResolvedValueOnce(Response.json(policy)).mockResolvedValueOnce(new Response('Admin settings updated'))
    .mockResolvedValueOnce(Response.json(policy)).mockResolvedValueOnce(effective())
    .mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
  await handleLogging('open', 'bullhorn', platform);
  await handleLogging('save', 'bullhorn', platform, { ...lastPage().formData,
    serverSideLoggingHolder: { serverSideLogging: 'Disable' } });
  expect(readStorage().adminSettings).toEqual(policy);
  expect(readStorage().bullhornProjection.trial).toMatchObject({ confirmed: false, unresolved: true });
  expect(setAutoLog).toHaveBeenLastCalledWith({ call: true, message: false });
  expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ level: 'success' }));
});

it.each([
  { action: 'disable', active: true, covered: false },
  { action: 'failed replacement', active: true, covered: false },
  { action: 'subscribe', active: false, covered: true },
])('uses the last successful mutation after $action when all three status reads fail', async ({ action, active, covered }) => {
  const setAutoLog = await setupWidget();
  const { handleLogging } = await import('../../src/service/bullhornLoggingForms');
  const initial = { ...trialStatus, subscribed: active };
  http.mockResolvedValueOnce(effective()).mockResolvedValueOnce(Response.json(initial));
  await syncPreferences(binding);
  expect(readStorage().bullhornProjection.trial.confirmed).toBe(active);
  http.mockResolvedValueOnce(Response.json(initial)).mockResolvedValueOnce(Response.json(initial))
    .mockResolvedValueOnce(ok({ subscribed: !active }));
  if (action === 'failed replacement') http.mockResolvedValueOnce(Response.json({ success: false }));
  http.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(effective())
    .mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
  await handleLogging('open', 'bullhorn', platform);
  await handleLogging('save', 'bullhorn', platform, { ...lastPage().formData,
    serverSideLoggingHolder: { serverSideLogging: action === 'disable' ? 'Disable' : 'User' } });
  expect(http.mock.calls.slice(-4).map(([url]) => url)).toEqual([
    origin + '/logging/subscription', origin + '/user/settings', origin + '/logging/subscription', origin + '/logging/subscription',
  ]);
  expect(readStorage().bullhornProjection.trial).toMatchObject({ confirmed: covered, unresolved: true });
  expect(setAutoLog).toHaveBeenLastCalledWith({ call: !covered, message: false });
  expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ level: 'warning' }));
  expect(showNotification).not.toHaveBeenCalledWith(expect.objectContaining({ level: 'success' }));
});

it.each([true, false])('keeps a newly confirmed trial after a policy 403 with lookup available=%s', async available => {
  const setAutoLog = await setupWidget();
  const { handleLogging } = await import('../../src/service/bullhornLoggingForms');
  const inactive = { ...current, subscribed: false };
  http.mockResolvedValueOnce(Response.json(inactive)).mockResolvedValueOnce(Response.json(inactive))
    .mockResolvedValueOnce(ok({ subscribed: true })).mockResolvedValueOnce(Response.json(trialStatus))
    .mockResolvedValueOnce(Response.json({ userSettings: { serverSideLogging: trial } }))
    .mockResolvedValueOnce(new Response('', { status: 403 })).mockResolvedValueOnce(effective());
  if (available) http.mockResolvedValueOnce(Response.json(trialStatus));
  else http.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
  await handleLogging('open', 'bullhorn', platform);
  await handleLogging('save', 'bullhorn', platform, { ...lastPage().formData,
    serverSideLoggingHolder: { serverSideLogging: 'User' } });
  expect(readStorage().isAdmin).toBe(false);
  expect(http.mock.calls.at(-1)?.[0]).toBe(origin + '/logging/subscription');
  expect(readStorage().bullhornProjection.trial).toMatchObject({ confirmed: true, unresolved: !available });
  const user = (await import('../../src/core/user')).default;
  expect(user.getAutoLogCallSetting(readStorage().userSettings, false)).toMatchObject({ value: false, readOnly: true });
  expect(setAutoLog).toHaveBeenLastCalledWith({ call: false, message: false });
  expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ level: 'warning' }));
  expect(showNotification).not.toHaveBeenCalledWith(expect.objectContaining({ level: 'success' }));
});

it('rejects an unconfirmed trial even when another trial supplies the requested aggregate', async () => {
  const policy = { userSettings: { serverSideLogging: trial } };
  const inactive = { ...current, subscribed: false };
  http.mockResolvedValueOnce(Response.json(inactive)).mockResolvedValueOnce(ok({ subscribed: true }))
    .mockResolvedValueOnce(Response.json(inactive)).mockResolvedValueOnce(Response.json(policy))
    .mockResolvedValueOnce(new Response('Admin settings updated')).mockResolvedValueOnce(Response.json(policy));
  await expect(replaceSubscription(binding, platform, { serverSideLogging: 'User' })).rejects.toThrow();
  expect(readStorage().bullhornProjection.trial.confirmed).toBe(false);
  expect(body(4)).toEqual({ adminSettings: policy });
});

it.each(['denied policy write', 'failed replacement'])('refreshes effective settings and reopens after %s', async mode => {
  const setAutoLog = await setupWidget();
  const { handleLogging } = await import('../../src/service/bullhornLoggingForms');
  const policy = { userSettings: { serverSideLogging: disabled } };
  const inactive = { ...current, subscribed: false };
  seedStorage({ userSettings: { serverSideLogging: { enable: true, loggingLevel: 'Account' } } });
  http.mockResolvedValueOnce(Response.json(current)).mockResolvedValueOnce(Response.json(current))
    .mockResolvedValueOnce(ok({ subscribed: false }));
  const denied = mode === 'denied policy write';
  if (!denied) http.mockResolvedValueOnce(Response.json({ success: false, result: { message: 'Invalid agent' } }, { status: 400 }));
  http.mockResolvedValueOnce(Response.json(inactive)).mockResolvedValueOnce(Response.json(policy));
  if (denied) http.mockResolvedValueOnce(new Response('', { status: 403 }));
  else http.mockResolvedValueOnce(new Response('Admin settings updated')).mockResolvedValueOnce(Response.json(policy));
  http.mockResolvedValueOnce(effective(disabled)).mockResolvedValueOnce(Response.json(inactive));
  await handleLogging('open', 'bullhorn', platform);
  await handleLogging('save', 'bullhorn', platform, { ...lastPage().formData,
    serverSideLoggingHolder: { serverSideLogging: denied ? 'Disable' : 'User' } });
  expect(http.mock.calls.at(-1)?.[0]).toBe(origin + '/user/settings');
  expect(readStorage().userSettings.serverSideLogging).toEqual(disabled);
  expect(setAutoLog).toHaveBeenCalledWith({ call: true, message: false });
  expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ level: 'warning' }));
  expect(showNotification).not.toHaveBeenCalledWith(expect.objectContaining({ level: 'success' }));
  await handleLogging('open', 'bullhorn', platform);
  expect(lastPage().formData.serverSideLoggingHolder.serverSideLogging).toBe('Disable');
  http.mockResolvedValueOnce(Response.json(policy))
    .mockResolvedValueOnce(Response.json(policy, { headers: { 'X-Bullhorn-Removed-Setting-Ids': '[]' } }));
  expect(await readPolicy(binding)).toEqual(policy);
  await chrome.storage.local.remove('bullhornUifSession');
  expect(await preloadSettings(origin)).toMatchObject(policy);
});

it('keeps a confirmed trial through an outage, syncs credentials and applies the next negative answer', async () => {
  const setAutoLog = await setupWidget();
  const admin = (await import('../../src/core/admin')).default;
  vi.spyOn(admin, 'refreshAdminSettings').mockResolvedValue({});
  const { syncBullhorn } = await import('../../src/service/bullhornSync');
  http.mockResolvedValueOnce(effective()).mockResolvedValueOnce(Response.json(trialStatus));
  await syncPreferences(binding);
  http.mockResolvedValueOnce(effective()).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(new Response('', { status: 503 })).mockResolvedValueOnce(ok());
  await syncBullhorn(origin, true);
  expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ level: 'warning' }));
  expect(readStorage().bullhornProjection.trial).toMatchObject({ confirmed: true, unresolved: true });
  expect(setAutoLog).toHaveBeenLastCalledWith({ call: false, message: false });
  expect(http.mock.calls.at(-1)?.[0]).toBe(origin + '/logging/update-crm-token');
  http.mockResolvedValueOnce(effective()).mockRejectedValueOnce(new Error('timeout'))
    .mockResolvedValueOnce(Response.json({ ...current, subscribed: false }));
  await syncBullhorn(origin, true);
  expect(readStorage().bullhornProjection.trial).toMatchObject({ confirmed: false, unresolved: false });
  expect(setAutoLog).toHaveBeenLastCalledWith({ call: true, message: false });
  expect(http.mock.calls.at(-1)?.[0]).toBe(origin + '/logging/subscription');
});

it('marks a new session unresolved and never adopts the previous trial or an obsolete retry', async () => {
  seedStorage({ isAdmin: true });
  http.mockResolvedValueOnce(effective()).mockResolvedValueOnce(Response.json(trialStatus));
  await syncPreferences(binding);
  const next = { ...binding, id: 'next' };
  seedStorage({ bullhornUifSession: { ...readStorage().bullhornUifSession, ...next } });
  http.mockResolvedValueOnce(effective()).mockRejectedValueOnce(new Error()).mockRejectedValueOnce(new Error());
  expect((await syncPreferences(next)).serverSideLogging.enable).toBe(false);
  expect(readStorage().bullhornProjection.trial).toMatchObject({ id: 'next', unresolved: true });
  expect(readStorage().bullhornProjection.trial.confirmed).toBeUndefined();
  http.mockResolvedValueOnce(effective()).mockRejectedValueOnce(new Error()).mockImplementationOnce(async () => {
    seedStorage({ bullhornPreferenceRead: 'newer' });
    return Response.json(trialStatus);
  });
  await expect(syncPreferences(next)).rejects.toThrow('superseded');
  expect(readStorage().userSettings.serverSideLogging.enable).toBe(false);
});
