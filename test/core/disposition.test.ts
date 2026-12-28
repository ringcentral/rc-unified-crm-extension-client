import * as uif from '../helpers/bullhornCalls';
import axios from 'axios';
import { showNotification, getRcCallLogIdentity } from '../../src/lib/util.ts';
import { loadModule } from '../helpers/loadModule';
import { seedStorage } from '../setup/storageHelpers';

vi.mock('axios', () => ({
  default: {
    put: vi.fn(),
  },
}));

vi.mock('../../src/lib/util.ts', () => ({
  showNotification: vi.fn(),
  getRcCallLogIdentity: vi.fn(async () => ({
    extensionNumber: '101',
    hashedExtensionId: 'hash-1',
  })),
}));

async function loadDispositionCore() {
  vi.resetModules();
  return loadModule('../../src/core/disposition.ts');
}

describe('disposition core', () => {
  it('upserts call disposition with auth, additional submission, and RingCentral identity', async () => {
    seedStorage({
      rcUnifiedCrmExtJwt: 'jwt-1',
      rcAdditionalSubmission: {
        account: 'Enterprise',
      },
    });
    vi.mocked(axios.put).mockResolvedValueOnce({
      data: {
        returnMessage: {
          message: 'Disposition updated',
          messageType: 'success',
          ttl: 3000,
        },
      },
    });
    const dispositionCore = await loadDispositionCore();

    await dispositionCore.upsertDisposition({
      serverUrl: 'https://server.example',
      logType: 'Call',
      sessionId: 'session-1',
      dispositions: { result: 'Demo' },
    });

    expect(getRcCallLogIdentity).toHaveBeenCalled();
    expect(axios.put).toHaveBeenCalledWith('https://server.example/callDisposition', {
      sessionId: 'session-1',
      dispositions: { result: 'Demo' },
      additionalSubmission: { account: 'Enterprise' },
      extensionNumber: '101',
      hashedExtensionId: 'hash-1',
    });
    expect(showNotification).toHaveBeenCalledWith({
      level: 'success',
      message: 'Disposition updated',
      ttl: 3000,
      details: undefined,
    });
  });

  it('does not call server when JWT is missing', async () => {
    const dispositionCore = await loadDispositionCore();

    await dispositionCore.upsertDisposition({
      serverUrl: 'https://server.example',
      logType: 'Call',
      sessionId: 'session-1',
      dispositions: { result: 'Demo' },
    });

    expect(axios.put).not.toHaveBeenCalled();
  });
});

describe('Bullhorn UIF disposition', () => {
  const http = uif.setupCalls();
  const input = { serverUrl: uif.manifest.serverUrl, logType: 'Call', sessionId: 's1',
    dispositions: { noteActions: 'Meeting', copyToContactComments: true, note: 'Agent note' } };
  const refreshed = () => Response.json({ successful: true }, { headers: { 'x-refreshed-jwt-token': 'renewed' } });
  const revoked = () => Response.json({ successful: false, errorCode: 'CRM_SESSION_REVOKED' }, { status: 401 });

  beforeEach(() => {
    seedStorage({ rcUnifiedCrmExtJwt: 'legacy' });
  });

  afterEach(() => {
    expect(axios.put).not.toHaveBeenCalled();
  });

  it('renews the current session silently after a successful disposition', async () => {
    const core = await loadDispositionCore();
    vi.mocked(getRcCallLogIdentity).mockResolvedValueOnce({ extensionNumber: '101', hashedExtensionId: 'h1' });
    http.mockResolvedValueOnce(refreshed());
    await core.upsertDisposition(input);
    expect(http).toHaveBeenCalledExactlyOnceWith(uif.origin + '/callDisposition', expect.objectContaining({
      method: 'PUT', headers: { Authorization: 'Bearer first', 'Content-Type': 'application/json' },
    }));
    expect(JSON.parse(String(http.mock.calls[0][1].body))).toEqual({
      sessionId: 's1', extensionNumber: '101', hashedExtensionId: 'h1', additionalSubmission: {},
      dispositions: input.dispositions,
    });
    expect(showNotification).not.toHaveBeenCalled();
    expect(await chrome.storage.local.get('bullhornUifSession')).toEqual({
      bullhornUifSession: { ...uif.session, token: 'renewed' },
    });
  });

  it('sends an action without copying and strips private fields and signed URLs', async () => {
    const core = await loadDispositionCore();
    http.mockResolvedValueOnce(Response.json({ successful: true }));
    await core.upsertDisposition({ ...input, dispositions: { noteActions: 'Meeting',
      note: 'Agent note https://example.org/?token=private', contactId: '701', accessToken: 'private' } });
    expect(http).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(http.mock.calls[0][1].body)).dispositions).toEqual({
      noteActions: 'Meeting', note: 'Agent note ',
    });
  });

  it.each(['none', '  '])('omits action "%s" and submits only an eligible copy', async noteActions => {
    const core = await loadDispositionCore();
    http.mockResolvedValueOnce(Response.json({ successful: true }));
    await core.upsertDisposition({ ...input, dispositions: { noteActions, note: 'note' } });
    await core.upsertDisposition({ ...input, dispositions: { noteActions, copyToContactComments: true, note: ' ' } });
    expect(http).not.toHaveBeenCalled();
    await core.upsertDisposition({ ...input, dispositions: { ...input.dispositions, noteActions } });
    expect(http).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(http.mock.calls[0][1].body)).dispositions).toEqual({
      copyToContactComments: true, note: 'Agent note',
    });
  });

  it('skips one-time logging and a superseded call binding', async () => {
    const core = await loadDispositionCore();
    seedStorage({ userSettings: { oneTimeLog: { value: true } } });
    await core.upsertDisposition(input);
    seedStorage({ userSettings: {}, bullhornUifSession: { ...uif.session, id: 'B' } });
    await core.upsertDisposition({ ...input, callSession: uif.session });
    expect(http).not.toHaveBeenCalled();
  });

  it.each([
    ['authorization prompt', () => new Response('Please go to Settings and authorize CRM platform', { status: 400 })],
    ['invalid JWT', () => new Response('Invalid JWT token', { status: 400 })],
    ['revoked CRM session', revoked],
  ] as const)('disconnects once on %s', async (_, response) => {
    const core = await loadDispositionCore();
    http.mockResolvedValueOnce(response());
    await core.upsertDisposition(input);
    expect(http).toHaveBeenCalledTimes(1);
    expect(await chrome.storage.local.get('bullhornUifSession')).toEqual({});
    expect(showNotification).toHaveBeenCalledExactlyOnceWith({
      level: 'warning', message: 'User session expired. Please connect again.',
    });
  });

  it.each([
    ['bad JSON body', () => Response.json({ error: 'Invalid JSON body' }, { status: 400 })],
    ['malformed response', () => new Response('{')],
    ['network error', () => { throw new TypeError('offline'); }],
    ['temporary renewal failure', () => Response.json({ successful: false })],
  ] as const)('stays connected without replay on %s', async (_, response) => {
    const core = await loadDispositionCore();
    http.mockImplementationOnce(async () => response());
    await core.upsertDisposition(input);
    expect(http).toHaveBeenCalledTimes(1);
    expect(await chrome.storage.local.get('bullhornUifSession')).toEqual({ bullhornUifSession: uif.session });
  });

  it.each([
    ['refresh', refreshed, { ...uif.session, id: 'B' }],
    ['revocation', revoked, { ...uif.session, id: 'B' }],
    ['refresh', refreshed, { ...uif.session, token: 'newer' }],
    ['revocation', revoked, { ...uif.session, token: 'newer' }],
  ] as const)('ignores late %s for replacement %j', async (_, response, replacement) => {
    const core = await loadDispositionCore();
    http.mockImplementationOnce(async () => {
      seedStorage({ bullhornUifSession: replacement });
      return response();
    });
    await core.upsertDisposition(input);
    expect(http).toHaveBeenCalledTimes(1);
    expect(await chrome.storage.local.get('bullhornUifSession')).toEqual({ bullhornUifSession: replacement });
  });

  it.each([
    [true, 'Copy failed', 5000],
    [false, 'Authorization error', 5000],
    [false, 'Action denied', 3000],
  ] as const)('preserves warning details with successful=%s for %s and never retries', async (successful, message, ttl) => {
    const core = await loadDispositionCore();
    const details = [{ title: 'Manual action', items: [{ id: '1', type: 'text', text: 'Check permissions' }] }];
    const dispositions = { noteActions: 'Call', note: 'note', copyToContactComments: true };
    http.mockResolvedValueOnce(Response.json({ successful, returnMessage: { message, messageType: 'warning', ttl, details } }));
    await core.upsertDisposition({ ...input, dispositions });
    expect(http).toHaveBeenCalledWith(uif.origin + '/callDisposition', expect.objectContaining({
      method: 'PUT', headers: { Authorization: 'Bearer first', 'Content-Type': 'application/json' },
    }));
    expect(JSON.parse(String(http.mock.calls[0][1].body))).toMatchObject({
      sessionId: 's1', dispositions, extensionNumber: '101', hashedExtensionId: 'hash-1',
    });
    expect(showNotification).toHaveBeenCalledExactlyOnceWith({ level: 'warning', message, ttl, details });
    expect(await chrome.storage.local.get('bullhornUifSession')).toEqual({ bullhornUifSession: uif.session });
    await core.upsertDisposition({ ...input, dispositions: { note: 'only' } });
    seedStorage({ implementedInterfaces: {} });
    await core.upsertDisposition(input);
    expect(http).toHaveBeenCalledTimes(1);
  });
});
