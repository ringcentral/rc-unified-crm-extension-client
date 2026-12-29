import axios from 'axios';
import contactCore from '../../src/core/contact';
import logCore from '../../src/core/log';
import { showNotification } from '../../src/lib/util';
import { logoutUif } from '../../src/service/bullhornAuth';
import { getCalldownPageWithRecords } from '../../src/components/calldownPage';
import { onEvent as submit } from '../../src/eventHandlers/rc-post-message-request/custom-button-click/calldown/scheduleSubmit';
import { onEvent as call } from '../../src/eventHandlers/rc-post-message-request/custom-button-click/calldown/calldownActionCall';
import { onEvent as complete } from '../../src/eventHandlers/rc-post-message-request/custom-button-click/calldown/calldownActionComplete';
import { onEvent as remove } from '../../src/eventHandlers/rc-post-message-request/custom-button-click/calldown/calldownActionRemove';
import { onEvent as edit } from '../../src/eventHandlers/rc-post-message-request/custom-button-click/calldown/calldownActionEdit';
import { onEvent as view } from '../../src/eventHandlers/rc-post-message-request/custom-button-click/calldown/calldownActionOpen';
import { onEvent as search } from '../../src/eventHandlers/rc-post-message-request/customizedPage/inputChanged/pages/calldownPage';
import { onEvent as route } from '../../src/eventHandlers/rc-route-changed-notify';
import { onEvent as logForm } from '../../src/eventHandlers/rc-post-message-request/callLogger/logForm';
import { onMessage as clickToSchedule } from '../../src/messageHandlers/c2schedule';
import { onEvent as dialerStatus } from '../../src/eventHandlers/rc-dialer-status-notify';
import { readStorage, seedStorage } from '../setup/storageHelpers';
import { getWidgetPostMessages } from '../setup/widgetFrameMock';

vi.mock('axios', () => ({ default: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock('../../src/service/manifestService', () => ({ getManifest: async () => manifest }));
vi.mock('../../src/service/platformService', () => ({ getPlatformInfo: async () => ({ platformName: 'bullhorn' }) }));
vi.mock('../../src/lib/util', async importOriginal => ({
  ...await importOriginal<object>(), showNotification: vi.fn(), responseMessage: vi.fn(),
}));
vi.mock('../../src/lib/analytics', () => ({ trackPage: vi.fn(), trackSyncCallLog: vi.fn(), default: {} }));
vi.mock('../../src/i18n', () => ({ t: (key: string) => key, default: { getLocale: () => 'en-US' } }));
vi.mock('../../src/core/user', () => ({ default: {
  getShowCalldownTabSetting: (settings) => ({ value: settings?.showCalldownTab?.value ?? true }),
  getOneTimeLogSetting: () => ({ value: false }),
  getopenContactPageAfterCreationSetting: () => ({ value: false }),
} }));
vi.mock('../../src/core/contact', () => ({ default: { getContact: vi.fn(), createContact: vi.fn(), openContactPage: vi.fn() } }));
vi.mock('../../src/core/log', () => ({ default: { addLog: vi.fn(), updateLog: vi.fn() } }));
vi.mock('../../src/core/disposition', () => ({ default: { upsertDisposition: vi.fn() } }));
vi.mock('../../src/components/logPage', () => ({ default: {} }));
vi.mock('../../src/components/appointmentsPage/appointmentsPage', () => ({ default: {} }));

const origin = 'https://cae.example';
const session = { origin, owner: '123', id: 'A', token: 'first' };
const other = { ...session, id: 'B', token: 'other' };
const platform = { auth: { type: 'oauth' }, contactTypes: [{ value: 'Candidate', display: 'Candidate' }], page: {} };
const manifest = { serverUrl: 'https://legacy.example', platforms: { bullhorn: platform } };
const entryId = 'f'.repeat(32);
const scheduledAt = new Date(2026, 6, 1, 15, 0).toISOString();
const row = (values = {}) => ({ id: entryId, userId: 'u', contactId: '42', contactType: 'Candidate', status: 'scheduled',
  scheduledAt, lastCallAt: null, platform: 'bullhorn', thirdPartyId: null, ...values });
const jane = { contactName: 'Jane', phoneNumber: '+15550001', contactType: 'Candidate' };
const found = { matched: true, contactInfo: [{ id: 42, name: 'Jane', type: 'Candidate' }] };
const ok = (body = {}, headers = {}) => Response.json({ successful: true, ...body }, { headers });
const failure = (error: string) => Response.json({ error }, { status: 400 });
const expired = () => new Response('Please go to Settings and authorize CRM platform', { status: 400 });
const http = vi.fn<typeof fetch>();

const requests = () => http.mock.calls.map(([url, init]) => ({
  url: String(url), method: init.method, headers: init.headers,
  body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
}));
const writes = () => requests().filter(({ method }) => method !== 'GET');
const messages = () => getWidgetPostMessages().map(({ message }) => message);
const pages = () => messages().map(message => message.page).filter(Boolean);
const listPages = () => pages().filter(page => page.id === 'calldownPage');
const records = (page) => page.schema.properties.records.oneOf;
const warned = (message: string) => expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ level: 'warning', message }));
const succeeded = () => vi.mocked(showNotification).mock.calls.filter(([notice]) => notice.level === 'success');

// A click-to-schedule made while the popup was closed is replayed once the dialer is ready.
const replayClickToSchedule = () => {
  vi.mocked(chrome.runtime.sendMessage).mockResolvedValueOnce({ type: 'c2schedule', phoneNumber: jane.phoneNumber } as never);
  return dialerStatus({ data: { ready: true } });
};

const options = { manifest, platformName: 'bullhorn' };
const rowAction = (listButtonItemId = entryId) => ({ ...options, listButtonItemId, data: { body: { button: {} } } });
const form = (values = {}) => ({ ...options, data: { body: { button: { formData: {
  phone: jane.phoneNumber, callbackDateTime: '2026-07-02T09:30', contact: 42, newContactName: '', note: 'private',
  calldownAttempt: session.id, ...values,
} } } } });
const filter = (value: string) => ({ ...options, data: { requestId: 'filter', body: {
  keys: ['searchWithFilters'], formData: { searchWithFilters: { search: '', filter: value } },
} } });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 6, 1, 12, 0));
  vi.stubEnv('BULLHORN_UIF_ORIGIN', origin);
  vi.stubGlobal('navigator', { locks: { request: (_, run) => run() } });
  vi.stubGlobal('fetch', http.mockReset().mockImplementation(async () => ok({ items: [row()] })));
  vi.mocked(contactCore.getContact).mockResolvedValue(found);
  vi.mocked(logCore.addLog).mockResolvedValue(true as never);
  localStorage.setItem('sdk-rc-widgetplatform', JSON.stringify({ owner_id: session.owner }));
  seedStorage({ 'platform-info': { platformName: 'bullhorn' }, bullhornUifSession: session, crmAuthed: true, userSettings: {},
    calldownContactCache: { '42': jane } });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('UIF call back requests', () => {
  afterEach(() => {
    for (const method of [axios.get, axios.post, axios.patch, axios.delete]) expect(method).not.toHaveBeenCalled();
  });

  it('creates, updates, completes, calls and deletes with only the UIF bearer token', async () => {
    seedStorage({ calldownListCache: [{ ...row(), ...jane }] });
    await submit(form());
    await submit(form({ editingRecordId: entryId }));
    await complete(rowAction());
    await call(rowAction());
    await remove(rowAction('a/b'));

    const json = { Authorization: 'Bearer first', 'Content-Type': 'application/json' };
    const scheduled = { contactId: 42, contactType: 'Candidate', scheduledAt: new Date('2026-07-02T09:30').toISOString() };
    const called = { status: 'called', lastCallAt: new Date().toISOString() };
    expect(writes()).toEqual([
      { url: origin + '/calldown', method: 'POST', headers: json, body: scheduled },
      { url: origin + '/calldown/' + entryId, method: 'PATCH', headers: json, body: scheduled },
      { url: origin + '/calldown/' + entryId, method: 'PATCH', headers: json, body: called },
      { url: origin + '/calldown/' + entryId, method: 'PATCH', headers: json, body: called },
      { url: origin + '/calldown/a%2Fb', method: 'DELETE', headers: { Authorization: 'Bearer first' }, body: undefined },
    ]);
    // Every write reloads the list.
    expect(requests().filter(({ method }) => method === 'GET').map(({ url }) => url))
      .toEqual(Array(5).fill(origin + '/calldown?status=All'));
    expect(http.mock.calls[0][1]).toMatchObject({ credentials: 'omit', redirect: 'error', cache: 'no-store' });
    expect(listPages()).toHaveLength(5);
    expect(messages()).toContainEqual({ type: 'rc-adapter-new-call', phoneNumber: jane.phoneNumber, toCall: true });
    expect(contactCore.getContact).toHaveBeenCalledWith(expect.objectContaining({ contactSession: { origin, owner: '123', id: 'A' } }));
  });

  it('lists entries with locally kept names, filters them and counts those still to call today', async () => {
    const page = await getCalldownPageWithRecords({ manifest, userSettings: {} });
    expect(requests()).toEqual([{ url: origin + '/calldown?status=All', method: 'GET', headers: { Authorization: 'Bearer first' }, body: undefined }]);
    expect(records(page)[0]).toMatchObject({ const: entryId, title: 'Jane', description: jane.phoneNumber, authorName: 'Scheduled' });
    expect(page.unreadCount).toBe(1);
    expect(readStorage().calldownListCache).toEqual([expect.objectContaining({ id: entryId, contactName: 'Jane' })]);

    await search(filter('Called'));
    expect(requests()[1].url).toBe(origin + '/calldown?status=Called');
    expect(records(listPages()[0])).toEqual([]);
  });

  it('keeps names and phones of entries that a status filter or the widget matcher would evict', async () => {
    const john = { contactName: 'John', phoneNumber: '+15550002', contactType: 'Candidate' };
    seedStorage({ calldownContactCache: { '42': jane, '43': john } });
    (document.querySelector('#rc-widget-adapter-frame') as any).contentWindow.phone.contactMatcher.data = {
      [jane.phoneNumber]: { bullhorn: { data: [{ id: 42, name: 'Jane' }] } },
    };
    http.mockResolvedValueOnce(ok({ items: [row({ status: 'called' })] }));
    await getCalldownPageWithRecords({ manifest, filterStatus: 'Called', userSettings: {} });
    expect(Object.keys(readStorage().calldownContactCache)).toEqual(['42', '43']);
    // The complete list shows which entries no longer exist.
    await getCalldownPageWithRecords({ manifest, userSettings: {} });
    expect(readStorage().calldownContactCache).toEqual({ '42': jane });
  });

  it('does not load a list for a hidden tab', async () => {
    const page = await getCalldownPageWithRecords({ manifest, userSettings: { showCalldownTab: { value: false } } });
    expect(page.hidden).toBe(true);
    expect(http).not.toHaveBeenCalled();
  });

  it('shows the server reason for an ordinary 400 and keeps the session', async () => {
    http.mockResolvedValueOnce(failure('Not found'));
    await remove(rowAction());
    warned('Could not delete the call back: Not found');
    expect(readStorage().bullhornUifSession).toEqual(session);
    // The reload drops the entry that is already gone.
    expect(requests().map(({ method }) => method)).toEqual(['DELETE', 'GET']);
    expect(window.postMessage).toHaveBeenLastCalledWith({ type: 'rc-log-modal-loading-off' }, '*');
  });

  it('ends the session on the plain authorize answer without retrying', async () => {
    seedStorage({ calldownListCache: [row()], calldownLastState: { search: 'ja', filter: 'All' } });
    http.mockResolvedValueOnce(expired());
    await submit(form());
    expect(readStorage().bullhornUifSession).toBeUndefined();
    expect(readStorage()).not.toHaveProperty('calldownListCache');
    expect(readStorage()).not.toHaveProperty('calldownLastState');
    expect(readStorage().calldownContactCache).toEqual({ '42': jane });
    expect(showNotification).toHaveBeenCalledTimes(1);
    warned('User session expired. Please connect again.');
    expect(http).toHaveBeenCalledTimes(1);
    expect(pages()).toEqual([]);
  });

  it('clears the list cache on disconnect and keeps the contact cache', async () => {
    seedStorage({ calldownListCache: [row()], calldownLastState: { search: '', filter: 'All' } });
    http.mockResolvedValueOnce(Response.json({ returnMessage: 'Disconnected' }));
    await logoutUif(origin, false);
    expect(readStorage()).not.toHaveProperty('calldownListCache');
    expect(readStorage()).not.toHaveProperty('calldownLastState');
    expect(readStorage().calldownContactCache).toEqual({ '42': jane });
  });

  it('stores a refreshed token only for the session that sent the request', async () => {
    http.mockResolvedValueOnce(ok({ items: [] }, { 'x-refreshed-jwt-token': 'second' }));
    await getCalldownPageWithRecords({ manifest, userSettings: {} });
    expect(readStorage().bullhornUifSession.token).toBe('second');

    http.mockImplementationOnce(async () => {
      seedStorage({ bullhornUifSession: other });
      return ok({ items: [row()] }, { 'x-refreshed-jwt-token': 'third' });
    });
    await expect(getCalldownPageWithRecords({ manifest, userSettings: {} })).resolves.toBeNull();
    expect(readStorage().bullhornUifSession).toEqual(other);
    expect(readStorage().calldownListCache).toEqual([]);
  });

  it('reports nothing for a write whose session ended while it ran', async () => {
    seedStorage({ calldownContactCache: {} });
    http.mockImplementationOnce(async () => {
      seedStorage({ bullhornUifSession: other });
      return ok({ id: entryId });
    });
    await submit(form());
    expect(http).toHaveBeenCalledTimes(1);
    expect(showNotification).not.toHaveBeenCalled();
    expect(pages()).toEqual([]);
    expect(readStorage().calldownContactCache).toEqual({});
    expect(messages()).not.toContainEqual(expect.objectContaining({ type: 'rc-adapter-navigate-to' }));
  });

  it('refuses a form that another session opened', async () => {
    await submit(form({ calldownAttempt: 'earlier' }));
    warned('Your CRM connection changed. Close this page and try again.');
    await chrome.storage.local.remove('bullhornUifSession');
    await submit(form({ calldownAttempt: '' }));
    warned('notifications.warning.connectToCrm');
    expect(http).not.toHaveBeenCalled();
    expect(contactCore.createContact).not.toHaveBeenCalled();
  });

  it('creates a new contact in the same session before scheduling it', async () => {
    vi.mocked(contactCore.createContact).mockResolvedValue({ contactInfo: { id: 77 } });
    http.mockResolvedValueOnce(ok({ id: entryId })).mockResolvedValueOnce(ok({ items: [row({ contactId: '77' })] }));
    await submit(form({ contact: 'newContact', newContactName: 'New Person', newContactType: 'Candidate' }));
    expect(contactCore.createContact).toHaveBeenCalledWith(expect.objectContaining({ contactSession: { origin, owner: '123', id: 'A' } }));
    expect(writes()).toEqual([expect.objectContaining({ method: 'POST', body: expect.objectContaining({ contactId: 77 }) })]);
    expect(readStorage().calldownContactCache['77']).toMatchObject({ contactName: 'New Person', phoneNumber: jane.phoneNumber });
    expect(messages()).not.toContainEqual(expect.objectContaining({ type: 'rc-adapter-trigger-contact-match' }));
  });

  it('sends one POST for one submit of a click-to-schedule form', async () => {
    await clickToSchedule({ request: { phoneNumber: jane.phoneNumber }, sendResponse: vi.fn() });
    const page = pages()[0];
    expect(page.formData).toMatchObject({ contact: 42, calldownAttempt: 'A' });

    const formData = { ...page.formData, callbackDateTime: '2026-07-02T09:30' };
    // Even a click message that carries the page must not add a second request.
    window.dispatchEvent(new MessageEvent('message', { data: {
      type: 'rc-post-message-request', requestId: 'r', path: '/custom-button-click', body: { page, formData },
    } }));
    await submit({ ...options, data: { body: { button: { formData } } } });
    expect(writes()).toHaveLength(1);
    expect(succeeded()).toHaveLength(1);
  });

  it('sends one POST for a click-to-schedule form replayed after a cold start', async () => {
    await replayClickToSchedule();
    const { formData } = pages()[0];
    expect(formData).toMatchObject({ contact: 42, calldownAttempt: 'A' });

    await submit({ ...options, data: { body: { button: { formData: { ...formData, callbackDateTime: '2026-07-02T09:30' } } } } });
    expect(writes()).toHaveLength(1);
    expect(succeeded()).toHaveLength(1);
  });

  it('warns instead of showing a form it cannot save', async () => {
    await chrome.storage.local.remove('bullhornUifSession');
    const sendResponse = vi.fn();
    await clickToSchedule({ request: { phoneNumber: jane.phoneNumber }, sendResponse });
    await replayClickToSchedule();
    warned('notifications.warning.connectToCrm');
    expect(contactCore.getContact).not.toHaveBeenCalled();
    expect(pages()).toEqual([]);
    expect(sendResponse).toHaveBeenCalledTimes(1);
  });

  it('shows no form when the session changes during the contact lookup', async () => {
    vi.mocked(contactCore.getContact).mockImplementation(async () => {
      seedStorage({ bullhornUifSession: other });
      return found;
    });
    seedStorage({ calldownListCache: [{ ...row(), ...jane }] });
    await clickToSchedule({ request: { phoneNumber: jane.phoneNumber }, sendResponse: vi.fn() });
    seedStorage({ bullhornUifSession: session });
    await replayClickToSchedule();
    seedStorage({ bullhornUifSession: session });
    await edit(rowAction());
    seedStorage({ bullhornUifSession: session });
    await view(rowAction());
    expect(pages()).toEqual([]);
    expect(contactCore.openContactPage).not.toHaveBeenCalled();
  });

  it('edits with the stored instant and the matching contact, and opens that contact', async () => {
    seedStorage({ calldownListCache: [{ ...row(), ...jane }] });
    await edit(rowAction());
    expect(pages()[0].formData).toMatchObject({ contact: 42, callbackDateTime: scheduledAt, editingRecordId: entryId, calldownAttempt: 'A' });
    await view(rowAction());
    expect(contactCore.openContactPage).toHaveBeenCalledWith(expect.objectContaining({ contactId: 42, contactType: 'Candidate' }));
  });

  it('keeps the tab on navigation and hides it without a session', async () => {
    const open = () => route({ data: { path: '/customizedTabs/calldownPage' } });
    await open();
    expect(listPages()[0]).toMatchObject({ hidden: false, unreadCount: 1 });
    await chrome.storage.local.remove('bullhornUifSession');
    await open();
    expect(listPages()[1]).toMatchObject({ hidden: true, unreadCount: 0 });
    expect(http).toHaveBeenCalledTimes(1);
  });

  const createLog = () => logForm({ ...options, platform, contactPhoneNumber: jane.phoneNumber, data: { body: {
    call: { sessionId: '1234', telephonySessionId: 's-1234' },
    formData: { triggerType: 'createLog', contact: '["Candidate",42]', contactType: 'Candidate', contactName: 'Jane',
      scheduleCallback: true, callbackDateTime: '2026-07-02T09:30:00', note: 'private' },
  } } });

  it('schedules from the log form and keeps the name and phone for the list', async () => {
    seedStorage({ calldownContactCache: {} });
    await createLog();
    expect(writes()).toEqual([expect.objectContaining({ url: origin + '/calldown', method: 'POST',
      body: { contactId: 42, contactType: 'Candidate', scheduledAt: new Date('2026-07-02T09:30:00').toISOString() } })]);
    expect(readStorage().calldownContactCache['42']).toMatchObject(jane);
    expect(records(listPages()[0])[0]).toMatchObject({ title: 'Jane', description: jane.phoneNumber });
  });

  it.each([
    ['rejected', () => failure('Database error'), 'Call logged, but the call back was not scheduled: Database error'],
    ['offline', () => Promise.reject(new Error('offline')), 'Call logged, but the call back was not scheduled'],
  ])('keeps the saved log and warns when scheduling is %s', async (_, respond, message) => {
    http.mockImplementationOnce(async () => respond());
    await expect(createLog()).resolves.toBeUndefined();
    expect(logCore.addLog).toHaveBeenCalledTimes(1);
    warned(message);
    expect(http).toHaveBeenCalledTimes(1);
  });
});

it('leaves the legacy backend in charge when UIF is not selected', async () => {
  seedStorage({ 'platform-info': { platformName: 'salesforce' } });
  vi.mocked(axios.get).mockResolvedValue({ data: { items: [] } });
  await getCalldownPageWithRecords({ manifest, userSettings: {} });
  expect(axios.get).toHaveBeenCalledWith('https://legacy.example/calldown', { params: { status: 'All' } });
  await remove(rowAction());
  expect(axios.delete).toHaveBeenCalledWith('https://legacy.example/calldown/' + entryId);
  expect(http).not.toHaveBeenCalled();
});
