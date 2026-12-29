import { showNotification } from '../../src/lib/util';
import userCore from '../../src/core/user';
import { syncBullhorn } from '../../src/service/bullhornSync';
import { readStorage, seedStorage } from '../setup/storageHelpers';
import { getWidgetPostMessages } from '../setup/widgetFrameMock';

vi.mock('../../src/lib/util', async importOriginal => ({ ...await importOriginal<object>(), showNotification: vi.fn() }));
vi.mock('../../src/service/manifestService', () => ({ getManifest: async () => manifest }));
vi.mock('../../src/service/platformService', () => ({ getPlatformInfo: async () => ({ platformName: 'bullhorn' }) }));
vi.mock('../../src/service/embeddableServices', () => ({ default: { getServiceManifest: async () => ({}) } }));
vi.mock('../../src/core/admin', () => ({ default: { refreshAdminSettings: vi.fn() } }));
vi.mock('../../src/lib/embeddableLocale', () => ({ syncLocaleToEmbeddableWhenReady: vi.fn() }));

const origin = 'https://cae.example';
const session = { origin, owner: '123', id: 'A', token: 'first' };
const manifest = { serverUrl: 'https://legacy.example', platforms: { bullhorn: { auth: { type: 'oauth' } } } };
const entry = { id: 'f'.repeat(32), contactId: '42', contactType: 'Candidate', status: 'scheduled',
  scheduledAt: '2030-01-01T10:00:00Z', lastCallAt: null };
const http = vi.fn<typeof fetch>();
let settings: () => Response;
let list: () => Response;

const effective = (userSettings = {}) => () => Response.json(userSettings, { headers: { 'X-Bullhorn-Removed-Setting-Ids': '[]' } });
const listRequests = () => http.mock.calls.filter(([url]) => String(url).startsWith(origin + '/calldown'));
const tabs = () => getWidgetPostMessages().map(({ message }) => message.page).filter(page => page?.id === 'calldownPage');

beforeEach(() => {
  settings = effective();
  list = () => Response.json({ successful: true, items: [entry] });
  vi.stubEnv('BULLHORN_UIF_ORIGIN', origin);
  vi.stubGlobal('navigator', { locks: { request: (_, run) => run() } });
  vi.stubGlobal('fetch', http.mockReset().mockImplementation(async url => String(url).startsWith(origin + '/calldown')
    ? list() : settings()));
  localStorage.setItem('sdk-rc-widgetplatform', JSON.stringify({ owner_id: session.owner }));
  seedStorage({ 'platform-info': { platformName: 'bullhorn' }, bullhornUifSession: session, crmAuthed: true,
    bullhornProjection: { id: 'initial', removedIds: [] } });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('registers the tab with its entries on connect and again on session restore', async () => {
  await syncBullhorn(origin, true, session.id);
  await syncBullhorn(origin, true);
  expect(tabs()).toHaveLength(2);
  for (const tab of tabs()) {
    expect(tab).toMatchObject({ type: 'tab', hidden: false });
    expect(tab.schema.properties.records.oneOf.map(record => record.const)).toEqual([entry.id]);
  }
  expect(listRequests().map(([url, init]) => [url, init.headers])).toEqual(
    Array(2).fill([origin + '/calldown?status=All', { Authorization: 'Bearer first' }]));
});

it('follows showCalldownTab when settings change', async () => {
  settings = effective({ showCalldownTab: { value: false } });
  await userCore.refreshUserSettings({ binding: { origin, owner: '123', id: 'A' } });
  expect(tabs()).toEqual([expect.objectContaining({ hidden: true })]);
  expect(listRequests()).toEqual([]);

  settings = effective();
  await userCore.refreshUserSettings({ binding: { origin, owner: '123', id: 'A' } });
  expect(tabs()[1]).toMatchObject({ hidden: false });
});

it('still registers the tab when the settings read fails', async () => {
  settings = () => new Response('', { status: 500 });
  await syncBullhorn(origin, true);
  expect(tabs()).toEqual([expect.objectContaining({ hidden: false })]);
});

it('keeps the settings refresh working against a server without call backs', async () => {
  list = () => new Response('Not Found', { status: 404 });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await expect(userCore.refreshUserSettings({ binding: { origin, owner: '123', id: 'A' } })).resolves.toEqual({});
  expect(tabs()[0].schema.properties.records.oneOf).toEqual([]);
  expect(readStorage().bullhornUifSession).toEqual(session);
  expect(showNotification).not.toHaveBeenCalled();
});

it('registers no tab for a connection that is not established', async () => {
  await syncBullhorn(origin, false);
  expect(tabs()).toEqual([]);
  expect(listRequests()).toEqual([]);
});
