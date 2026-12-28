import { seedStorage } from '../setup/storageHelpers';

export const origin = 'https://cae.example';
export const session = { origin, owner: '123', id: 'A', token: 'first' };
export const platform = { auth: { type: 'oauth' }, page: { callLog: {
  additionalFields: [{ const: 'noteActions' }, { const: 'copyToContactComments' }],
} } };
export const manifest = { serverUrl: 'https://legacy.example', platforms: { bullhorn: platform } };

export const getManifest = vi.fn();

export function setupCalls() {
  const http = vi.fn<typeof fetch>();
  beforeEach(() => {
    vi.stubEnv('BULLHORN_UIF_ORIGIN', origin);
    vi.stubGlobal('navigator', { locks: { request: (_, run) => run() } });
    vi.stubGlobal('fetch', http.mockReset());
    getManifest.mockReset().mockResolvedValue(manifest);
    vi.doMock('../../src/service/manifestService.ts', () => ({ getManifest }));
    localStorage.setItem('sdk-rc-widgetplatform', JSON.stringify({ owner_id: session.owner }));
    seedStorage({ 'platform-info': { platformName: 'bullhorn' }, bullhornUifSession: session,
      implementedInterfaces: { upsertCallDisposition: true, cacheCallNote: true }, userSettings: {} });
  });
  afterEach(() => {
    vi.doUnmock('../../src/service/manifestService.ts');
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });
  return http;
}
