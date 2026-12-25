import { seedStorage } from '../setup/storageHelpers';

export async function withReplacedBullhornSession(
  load: () => Promise<Record<string, any>>,
  run: (logger: Record<string, any>, context: Record<string, any>) => Promise<void>,
) {
  const origin = 'https://cae.example';
  const platform = { auth: { type: 'oauth' } };
  const manifest = { platforms: { bullhorn: platform } };
  const session = { origin, owner: '123', token: 'first', id: 'A' };
  const userSettings = { autoLogSMS: { value: true }, newContactType: { value: 'Lead' },
    unknownContactPreference: { value: 'createNewPlaceholderContact' } };
  seedStorage({ 'platform-info': { platformName: 'bullhorn' }, bullhornUifSession: session, userSettings });
  localStorage.setItem('sdk-rc-widgetplatform', JSON.stringify({ owner_id: session.owner }));
  vi.stubEnv('BULLHORN_UIF_ORIGIN', origin);
  vi.stubGlobal('navigator', { locks: { request: (_, action) => action() } });
  const unknown = { id: 'createNewContact', isNewContact: true };
  const http = vi.fn(async () => Response.json({ successful: true, contact: [unknown] }));
  vi.stubGlobal('fetch', http);
  vi.doMock('../../src/service/manifestService.ts', () => ({ getManifest: async () => manifest }));
  try {
    const logger = await load();
    const { contactCore, logUtil, logCore } = logger;
    const actual = await vi.importActual<typeof import('../../src/core/contact')>('../../src/core/contact');
    contactCore.getContact.mockImplementation(actual.getContact);
    contactCore.createContact.mockImplementation(actual.createContact);
    logUtil.getLogConflictInfo.mockImplementationOnce(async () => {
      seedStorage({ bullhornUifSession: { ...session, id: 'B', token: 'second' } });
      return { hasConflict: true, conflictType: 'Unknown contact' };
    });
    await run(logger, { platformName: 'bullhorn', manifest, platform, userSettings });
    expect(logUtil.getLogConflictInfo).toHaveBeenCalledWith(expect.objectContaining({ contactInfo: [unknown] }));
    expect(http).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(origin + '/contact?'), expect.objectContaining({ method: 'GET' }));
    expect(contactCore.openContactPage).not.toHaveBeenCalled();
    expect(logCore.addLog).not.toHaveBeenCalled();
  } finally {
    vi.doUnmock('../../src/service/manifestService.ts');
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
}
