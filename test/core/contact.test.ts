import axios from 'axios';
import analytics from '../../src/lib/analytics.ts';
import { responseMessage, showNotification } from '../../src/lib/util.ts';
import { getManifest } from '../../src/service/manifestService.ts';
import multiContactPopPromptPage from '../../src/components/multiContactPopPromptPage.ts';
import { loadModule } from '../helpers/loadModule';
import { getWidgetFrameWindow, getWidgetPostMessages } from '../setup/widgetFrameMock';
import { readStorage, seedStorage } from '../setup/storageHelpers';

vi.mock('axios', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

vi.mock('../../src/lib/analytics.ts', () => ({
  default: {
    createNewContact: vi.fn(),
    contactPop: vi.fn(),
  },
}));

vi.mock('../../src/lib/util.ts', () => ({
  showNotification: vi.fn(),
  responseMessage: vi.fn(),
  getRcInfo: vi.fn(),
  getRcAccessToken: vi.fn(() => 'rc-token'),
}));

vi.mock('../../src/service/manifestService.ts', () => ({
  getManifest: vi.fn(),
}));

vi.mock('../../src/i18n/index.ts', () => ({
  t: vi.fn((key) => key),
}));

vi.mock('../../src/components/multiContactPopPromptPage.ts', () => ({
  default: {
    getMultiContactPopPromptPageRender: vi.fn(() => ({ id: 'multiContactPopPromptPage' })),
  },
}));

async function loadContactCore() {
  vi.resetModules();
  return loadModule('../../src/core/contact.ts');
}

function manifest() {
  return {
    serverUrl: 'https://server.example',
    platforms: {
      salesforce: {
        contactPageUrl: 'https://{hostname}/contact/{contactId}/{contactType}',
        callPopUrl: 'https://{hostname}/call-pop/{contactId}',
        enableFallbackContactPageUrl: true,
        fallbackContactPageUrl: 'https://{hostname}/search',
        page: {
          disableContactCache: true,
        },
      },
      bullhorn: {
        page: {
          callLog: {
            additionalFields: [
              {
                const: 'noteActions',
                accountDataKey: 'bullhornData',
                accountDataProperty: 'commentActionList',
              },
            ],
          },
          newContact: {
            additionalFields: [
              {
                const: 'status',
                accountDataKey: 'bullhornData',
                accountDataPropertyByContactType: {
                  Lead: 'leadStatuses',
                  Candidate: 'candidateStatuses',
                  Contact: 'contactStatuses',
                },
              },
            ],
          },
        },
      },
    },
  };
}

describe('contact core', () => {
  beforeEach(() => {
    vi.mocked(getManifest).mockResolvedValue(manifest());
    vi.spyOn(window, 'open').mockImplementation(() => ({ blur: vi.fn() }) as unknown as Window);
    vi.spyOn(window, 'focus').mockImplementation(() => {});
  });

  describe('Bullhorn UIF phone matching', () => {
    const origin = 'https://cae.example';
    const phone = '+14155556010';
    const session = { origin, id: 'attempt', owner: '123', token: 'callback-jwt' };
    const options = { platformName: 'bullhorn', phoneNumber: phone, isToTriggerContactMatch: false, widgetMatch: true };
    const platform = { ...manifest().platforms.bullhorn, auth: { type: 'oauth' } };
    const row = { id: 7, type: 'Candidate', name: 'Jane', createdDate: 12, mostRecentActivityDate: 34,
      phone, additionalInfo: { noteActions: ['Call'] } };
    const success = { successful: true, contact: [row] };
    const headers = { 'x-refreshed-jwt-token': 'renewed' };
    const http = vi.fn();

    beforeEach(() => {
      vi.stubEnv('BULLHORN_UIF_ORIGIN', origin);
      vi.stubGlobal('fetch', http.mockReset());
      vi.stubGlobal('navigator', { locks: { request: (_, run) => run() } });
      localStorage.setItem('sdk-rc-widgetplatform', JSON.stringify({ owner_id: session.owner }));
      seedStorage({ 'platform-info': { platformName: 'bullhorn' }, bullhornUifSession: session });
      vi.mocked(getManifest).mockResolvedValue({ platforms: { bullhorn: platform } });
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    });

    it('refreshes from the callback through the widget, ignoring old tasks and caches, then rotates the JWT', async () => {
      const task = 'tempContactMatchTask-' + phone;
      const stale = [{ id: 99, name: 'Old' }];
      seedStorage({
        [task]: stale, ['rc-crm-search-contact-' + phone]: stale,
        bullhornUifSession: { ...session, token: undefined, username: 'Jane', apiUrl: 'api', tokenUrl: 'token' },
      });
      getWidgetFrameWindow().phone.contactMatcher.data = { [phone]: { bullhorn: { data: stale } } };
      const returnMessage = { messageType: 'warning', message: 'No matches', ttl: 4500, details: [{ items: ['Try again'] }] };
      http.mockResolvedValueOnce(Response.json({ successful: true, jwtToken: session.token }))
        .mockResolvedValueOnce(Response.json(success, { headers }))
        .mockResolvedValueOnce(Response.json({ successful: true, returnMessage,
          contact: [{ id: 'createNewContact', isNewContact: true, defaultContactType: 'Lead' }] }));
      await loadContactCore();
      const { finishUif } = await import('../../src/service/bullhornAuth');
      expect(await finishUif(origin, session.id,
        'https://ringcentral.github.io/ringcentral-embeddable/redirect.html?code=abc&state=platform%3Dbullhorn')).toBe(true);
      const { onEvent } = await import('../../src/eventHandlers/rc-post-message-request/contacts/match');
      const event = { platformName: 'bullhorn', manifest: manifest(),
        data: { requestId: 'refresh', body: { phoneNumbers: [phone], triggerFrom: 'manual' } } };
      await onEvent(event);
      expect(http).toHaveBeenCalledTimes(2);
      const [url, config] = http.mock.calls[1];
      expect(url).toBe(origin + '/contact?phoneNumber=%2B14155556010&overridingFormat=&isExtension=false&isForceRefreshAccountData=true');
      expect(config).toMatchObject({ method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store' });
      expect(config.body).toBeUndefined();
      expect(config.headers).toEqual({ Authorization: 'Bearer callback-jwt' });
      expect(responseMessage).toHaveBeenCalledWith('refresh', { data: { [phone]: [{
        id: 7, name: 'Jane', type: 'bullhorn', entityType: 'bullhorn', contactType: 'Candidate',
        createdDate: 12, mostRecentActivityDate: 34, additionalInfo: row.additionalInfo,
        phoneNumbers: [{ phoneNumber: phone, phoneType: 'direct' }],
      }] } });
      expect(showNotification).not.toHaveBeenCalled();
      expect(readStorage()[task]).toBeUndefined();
      await onEvent(event);
      expect(http.mock.calls[2][1].headers).toEqual({ Authorization: 'Bearer renewed' });
      expect(responseMessage).toHaveBeenLastCalledWith('refresh', { data: { [phone]: [] } });
      expect(showNotification).toHaveBeenCalledWith({ level: 'warning', message: 'No matches', ttl: 4500, details: returnMessage.details });
      expect(readStorage().rcUnifiedCrmExtJwt).toBeUndefined();
      expect(axios.get).not.toHaveBeenCalled();
    });

    it.each([undefined, { ...session, token: '' }, { ...session, exchanging: true },
      { ...session, owner: 'other' }, { ...session, origin: 'https://other.example' }])(
      'rejects a missing or mismatched session %# without legacy fallback', async value => {
        seedStorage({ bullhornUifSession: value, rcUnifiedCrmExtJwt: 'legacy' });
        const core = await loadContactCore();
        expect(await core.getContact(options)).toMatchObject({ matched: false, returnMessage: { message: 'notifications.warning.connectToCrm' } });
        expect(http).not.toHaveBeenCalled();
        expect(axios.get).not.toHaveBeenCalled();
      });

    it.each([false, true])('rejects logout during UIF selection with queued contact = %s', async queued => {
      await loadContactCore();
      const { matchUifContact, logoutUif } = await import('../../src/service/bullhornAuth');
      const params = new URLSearchParams({ phoneNumber: phone });
      if (queued) {
        http.mockResolvedValueOnce(Response.json(success));
        expect(await matchUifContact(origin, params, true)).toMatchObject(success);
        http.mockClear();
      }
      http.mockResolvedValueOnce(Response.json({ successful: true }));
      vi.mocked(getManifest).mockImplementationOnce(async () => {
        await logoutUif(origin, false);
        return { platforms: { bullhorn: platform } };
      });
      const result = await matchUifContact(origin, params, false);
      expect(readStorage().bullhornUifSession).toBeUndefined();
      expect(http).toHaveBeenCalledTimes(1);
      expect(http).toHaveBeenCalledWith(origin + '/unAuthorize', expect.objectContaining({ method: 'POST' }));
      expect(result).toEqual({ successful: false, rejected: true });
    });

    it.each(['logout', 'owner', 'platform', 'session', 'rotation'])('guards renewal during %s', async change => {
      http.mockImplementationOnce(() => {
        if (change === 'logout') seedStorage({ bullhornUifSession: undefined });
        if (change === 'owner') localStorage.removeItem('sdk-rc-widgetplatform');
        if (change === 'platform') seedStorage({ 'platform-info': { platformName: 'other' } });
        if (change === 'session') seedStorage({ bullhornUifSession: { ...session, id: 'next' } });
        if (change === 'rotation') seedStorage({ bullhornUifSession: { ...session, token: 'newer' } });
        return Response.json(success, { headers });
      });
      const core = await loadContactCore();
      const result = await core.getContact(options);
      expect(result.matched).toBe(change === 'rotation');
      expect(readStorage().bullhornUifSession?.token).not.toBe('renewed');
    });

    it('distinguishes JWT rejection, session errors and transient failures without adopting failure headers', async () => {
      const warning = { message: 'Rate limited', messageType: 'warning', ttl: 2000 };
      http.mockResolvedValueOnce(new Response('Please go to Settings and authorize CRM platform', { status: 400 }))
        .mockResolvedValueOnce(Response.json({ successful: false, errorCode: 'CRM_SESSION_INVALID' }, { headers }))
        .mockResolvedValueOnce(Response.json({ successful: false, errorCode: 'CRM_SESSION_REVOKED' }, { status: 401 }))
        .mockResolvedValueOnce(Response.json({ successful: false, returnMessage: warning }))
        .mockResolvedValueOnce(Response.json({ error: 'Repeated number' }, { status: 400 }))
        .mockResolvedValueOnce(Response.json({ successful: true, contact: null }, { headers }))
        .mockResolvedValueOnce(new Response('bad JSON'))
        .mockRejectedValueOnce(new Error('offline'));
      const core = await loadContactCore();
      expect((await core.getContact(options)).returnMessage.message).toBe('notifications.warning.connectToCrm');
      for (const errorCode of ['CRM_SESSION_INVALID', 'CRM_SESSION_REVOKED']) {
        expect(await core.getContact(options)).toMatchObject({ matched: false, errorCode });
      }
      expect((await core.getContact(options)).returnMessage).toEqual(warning);
      for (let i = 0; i < 4; i++) {
        expect(await core.getContact(options)).toMatchObject({ matched: false, returnMessage: { message: 'settings.appearance.error' } });
      }
      expect(readStorage().bullhornUifSession).toEqual(session);
    });

    it('consumes a widget follow-up once and discards an older response after a manual refresh', async () => {
      const core = await loadContactCore();
      const automatic = { ...options, isToTriggerContactMatch: true };
      http.mockResolvedValueOnce(Response.json(success));
      await core.getContact(automatic);
      expect(await core.getContact(options)).toMatchObject({ matched: true, contactInfo: [row] });
      expect(http).toHaveBeenCalledTimes(1);
      let complete: (value: Response) => void;
      http.mockReturnValueOnce(new Promise<Response>(resolve => { complete = resolve; }))
        .mockResolvedValueOnce(Response.json({ successful: true, contact: [] }));
      const pending = core.getContact(automatic);
      await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(2));
      expect(await core.getContact({ ...options, isFromManual: true })).toMatchObject({ matched: true, contactInfo: [] });
      complete(Response.json(success, { headers }));
      expect(await pending).toMatchObject({ matched: false, contactInfo: null });
      expect(getWidgetPostMessages()).toHaveLength(1);
      expect(readStorage().bullhornUifSession).toEqual(session);
    });

    const creation = { platformName: 'bullhorn', phoneNumber: '+14155556051', newContactName: 'Taylor Lead',
      newContactType: 'Lead', additionalSubmission: { status: 'New', unrelated: true } };
    const created = { successful: true, contact: { id: 84651, name: 'Taylor Lead', additionalInfo: null },
      returnMessage: { message: 'Lead created.', messageType: 'success', ttl: 2000 } };

    it('posts once with the isolated JWT and hands the record to one widget match', async () => {
      const core = await loadContactCore();
      http.mockResolvedValueOnce(Response.json(created, { headers })).mockResolvedValueOnce(Response.json(success));
      const phoneNumber = creation.phoneNumber;
      expect(await core.createContact(creation)).toEqual({ matched: true, returnMessage: created.returnMessage,
        contactInfo: { ...created.contact, type: 'Lead', phone: phoneNumber } });
      const [url, config] = http.mock.calls[0];
      expect(url).toBe(origin + '/contact');
      expect(config).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store' });
      expect(config.headers).toEqual({ Authorization: 'Bearer callback-jwt', 'Content-Type': 'application/json' });
      expect(JSON.parse(config.body)).toEqual({ phoneNumber, newContactName: 'Taylor Lead',
        newContactType: 'Lead', additionalSubmission: { status: 'New' } });
      expect(readStorage().bullhornUifSession.token).toBe('renewed');
      expect(readStorage().rcUnifiedCrmExtJwt).toBeUndefined();
      expect(readStorage()['tempContactMatchTask-' + phoneNumber]).toBeUndefined();
      expect(analytics.createNewContact).toHaveBeenCalledTimes(1);
      expect(getWidgetPostMessages()).toHaveLength(1);
      const { onEvent } = await import('../../src/eventHandlers/rc-post-message-request/contacts/match');
      const event = { platformName: 'bullhorn', manifest: manifest(),
        data: { requestId: 'created', body: { phoneNumbers: [phoneNumber] } } };
      await onEvent(event);
      expect(responseMessage).toHaveBeenCalledWith('created', { data: { [phoneNumber]: [
        expect.objectContaining({ ...created.contact, contactType: 'Lead' }),
      ] } });
      expect(http).toHaveBeenCalledTimes(1);
      await onEvent(event);
      expect(http.mock.calls[1][1].method).toBe('GET');
      expect(axios.post).not.toHaveBeenCalled();
    });

    it('keeps a queued creation for the widget when a calldown looks up the same phone', async () => {
      const core = await loadContactCore();
      const phoneNumber = creation.phoneNumber;
      http.mockResolvedValueOnce(Response.json(created)).mockResolvedValueOnce(Response.json(success));
      await core.createContact(creation);
      expect(await core.getContact({ platformName: 'bullhorn', phoneNumber, isToTriggerContactMatch: false,
        isForceRefreshAccountData: true })).toMatchObject({ contactInfo: [row] });
      expect(await core.getContact({ ...options, phoneNumber })).toMatchObject({ contactInfo: [created.contact] });
      expect(http.mock.calls.map(([, config]) => config.method)).toEqual(['POST', 'GET']);
    });

    it.each(['owner', 'id'])('checks the group %s inside the dispatch lock', async change => {
      const core = await loadContactCore();
      const { captureContactSession } = await import('../../src/service/bullhornAuth');
      const contactSession = await captureContactSession(origin);
      vi.stubGlobal('navigator', { locks: { request: (_, run) => {
        const replacement = { ...session, [change]: 'replacement' };
        localStorage.setItem('sdk-rc-widgetplatform', JSON.stringify({ owner_id: replacement.owner }));
        seedStorage({ bullhornUifSession: replacement });
        return run();
      } } });
      expect(await core.createContact({ ...creation, contactSession })).toMatchObject({ matched: false });
      expect(http).not.toHaveBeenCalled();
      expect(axios.post).not.toHaveBeenCalled();
    });

    it('rejects missing sessions and changed selection before dispatch even with a legacy JWT', async () => {
      const core = await loadContactCore();
      seedStorage({ rcUnifiedCrmExtJwt: 'legacy', bullhornUifSession: undefined });
      expect(await core.createContact(creation)).toMatchObject({ matched: false });
      seedStorage({ bullhornUifSession: session, 'platform-info': { platformName: 'other' } });
      expect(await core.createContact(creation)).toMatchObject({ matched: false });
      expect(http).not.toHaveBeenCalled();
      expect(axios.post).not.toHaveBeenCalled();
    });

    it.each(['timeout', '404', '405', 'missing id', 'blank id', 'invalid JWT', 'revoked', 'provider'])(
      'does not replay or publish creation on %s', async failure => {
        const core = await loadContactCore();
        seedStorage({ rcUnifiedCrmExtJwt: 'legacy' });
        const warning = { message: 'Warning', messageType: 'warning', ttl: 5000, details: [{ title: 'Details' }] };
        http.mockImplementationOnce(async () => {
          if (failure === 'timeout') throw new Error('timeout');
          if (failure === '404' || failure === '405') return new Response('old server', { status: Number(failure) });
          if (failure === 'invalid JWT') return new Response('Please go to Settings and authorize CRM platform', { status: 400 });
          if (failure === 'revoked' || failure === 'provider') return Response.json({ successful: false,
            errorCode: failure === 'revoked' ? 'CRM_SESSION_REVOKED' : undefined, returnMessage: warning },
          { status: failure === 'revoked' ? 401 : 200, headers });
          return Response.json({ ...created, contact: { name: 'Taylor Lead', id: failure === 'blank id' ? ' ' : undefined } }, { headers });
        });
        const result = await core.createContact(creation);
        expect(result).toMatchObject({ matched: false, contactInfo: null, returnMessage: { messageType: 'warning' } });
        if (failure === 'invalid JWT') expect(result.returnMessage.message).toBe('notifications.warning.connectToCrm');
        if (failure === 'revoked') expect(result.errorCode).toBe('CRM_SESSION_REVOKED');
        if (failure === 'provider') expect(result.returnMessage).toEqual(warning);
        expect(http).toHaveBeenCalledTimes(1);
        expect(axios.post).not.toHaveBeenCalled();
        expect(analytics.createNewContact).not.toHaveBeenCalled();
        expect(getWidgetPostMessages()).toHaveLength(0);
        expect(readStorage().bullhornUifSession).toEqual(session);
      });

    it.each(['logout', 'switch', 'rotation', 'owner', 'exchange'])('checks pending creation after %s', async change => {
      const core = await loadContactCore();
      http.mockImplementationOnce(() => {
        if (change === 'logout') seedStorage({ bullhornUifSession: undefined });
        if (change === 'switch') seedStorage({ 'platform-info': { platformName: 'other' } });
        if (change === 'owner') localStorage.setItem('sdk-rc-widgetplatform', '{}');
        if (change === 'exchange') seedStorage({ bullhornUifSession: { ...session, exchanging: true } });
        if (change === 'rotation') seedStorage({ bullhornUifSession: { ...session, token: 'newer' } });
        return Response.json(created, { headers });
      });
      const result = await core.createContact({ ...creation, additionalSubmission: {} });
      expect(JSON.parse(http.mock.calls[0][1].body).additionalSubmission).toEqual({});
      expect(result.matched).toBe(change === 'rotation');
      expect(readStorage().bullhornUifSession?.token).not.toBe('renewed');
      expect(getWidgetPostMessages()).toHaveLength(change === 'rotation' ? 1 : 0);
    });

    it('supersedes an outstanding lookup and rejects unsupported types before writing', async () => {
      const core = await loadContactCore();
      expect(await core.createContact({ ...creation, newContactType: 'lead' })).toMatchObject({ matched: false });
      let finish: (value: Response) => void;
      http.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
        .mockResolvedValueOnce(Response.json(created));
      const pending = core.getContact({ ...options, isToTriggerContactMatch: true });
      await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(1));
      await core.createContact({ ...creation, phoneNumber: phone });
      finish(Response.json(success, { headers }));
      expect(await pending).toMatchObject({ matched: false });
      expect(await core.getContact(options)).toMatchObject({ contactInfo: [created.contact] });
      expect(http).toHaveBeenCalledTimes(2);
      expect(readStorage().bullhornUifSession).toEqual(session);
    });

    it('uses the legacy route for admin-managed Bullhorn with UIF configured', async () => {
      vi.mocked(getManifest).mockResolvedValue({ platforms: { bullhorn: {
        auth: { type: 'oauth', oauth: { adminManaged: { enabled: true } } },
      } } });
      seedStorage({ rcUnifiedCrmExtJwt: 'legacy' });
      vi.mocked(axios.get).mockResolvedValueOnce({ data: success });
      const core = await loadContactCore();
      expect(await core.getContact({ ...options, serverUrl: manifest().serverUrl })).toMatchObject({ matched: true });
      vi.mocked(axios.post).mockResolvedValueOnce({ data: created });
      expect(await core.createContact({ ...creation, serverUrl: manifest().serverUrl })).toMatchObject({ matched: true });
      expect(axios.post).toHaveBeenCalledWith('https://server.example/contact', expect.objectContaining({
        additionalSubmission: creation.additionalSubmission,
      }));
      expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('https://server.example/contact?'));
      expect(http).not.toHaveBeenCalled();
    });

    it('honors automatic flags, format settings and explicit account refresh', async () => {
      seedStorage({ userSettings: { overridingPhoneNumberFormat: { value: '+1' }, overridingPhoneNumberFormat2: { value: '###' } } });
      http.mockImplementation(() => Response.json(success));
      const core = await loadContactCore();
      await core.getContact({ ...options, phoneNumber: '123', isExtensionNumber: true, isForceRefresh: true });
      expect(http.mock.calls[0][0]).toBe(origin + '/contact?phoneNumber=123&overridingFormat=%2B1%2C%23%23%23&isExtension=true&isForceRefreshAccountData=false');
      await core.getContact({ ...options, isForceRefreshAccountData: true });
      vi.mocked(getManifest).mockResolvedValue({ platforms: { bullhorn: { ...platform, page: { disableContactCache: true } } } });
      await core.getContact(options);
      for (const [url] of http.mock.calls.slice(1)) expect(url).toContain('isForceRefreshAccountData=true');
    });
  });

  it('reads locally cached widget contacts by phone number and platform', async () => {
    getWidgetFrameWindow().phone.contactMatcher.data = {
      '16505550100': {
        salesforce: {
          data: [
            {
              id: 'contact-1',
              name: 'Jane Doe',
              contactType: 'Lead',
              isNewContact: false,
              mostRecentActivityDate: '2026-07-01',
              additionalInfo: { owner: 'Jane' },
            },
          ],
        },
      },
    };
    const contactCore = await loadContactCore();

    expect(contactCore.getLocalCachedContact({
      phoneNumber: '16505550100',
      platformName: 'salesforce',
    })).toEqual([
      {
        id: 'contact-1',
        name: 'Jane Doe',
        type: 'Lead',
        phone: '16505550100',
        isNewContact: false,
        mostRecentActivityDate: '2026-07-01',
        additionalInfo: { owner: 'Jane' },
      },
    ]);
  });

  it('returns an empty local cache result when cache layers are missing', async () => {
    const contactCore = await loadContactCore();

    getWidgetFrameWindow().phone.contactMatcher.data = null;
    expect(contactCore.getLocalCachedContact({
      phoneNumber: '16505550100',
      platformName: 'salesforce',
    })).toEqual([]);

    getWidgetFrameWindow().phone.contactMatcher.data = {};
    expect(contactCore.getLocalCachedContact({
      phoneNumber: '16505550100',
      platformName: 'salesforce',
    })).toEqual([]);

    getWidgetFrameWindow().phone.contactMatcher.data = {
      '16505550100': {
        hubspot: { data: [] },
      },
    };
    expect(contactCore.getLocalCachedContact({
      phoneNumber: '16505550100',
      platformName: 'salesforce',
    })).toEqual([]);
  });

  it('returns cached contact match without calling the server', async () => {
    getWidgetFrameWindow().phone.contactMatcher.data = {
      '16505550100': {
        salesforce: {
          data: [{ id: 'contact-1', name: 'Jane Doe', contactType: 'Lead' }],
        },
      },
    };
    const contactCore = await loadContactCore();

    await expect(contactCore.getContact({
      serverUrl: 'https://server.example',
      phoneNumber: '16505550100',
      platformName: 'salesforce',
    })).resolves.toMatchObject({
      matched: true,
      contactInfo: [{ id: 'contact-1', name: 'Jane Doe', type: 'Lead' }],
    });

    expect(axios.get).not.toHaveBeenCalled();
  });

  it('fetches server contacts with overriding formats and merges cached search contacts', async () => {
    seedStorage({
      rcUnifiedCrmExtJwt: 'jwt-1',
      userSettings: {
        overridingPhoneNumberFormat: { value: 'format-1' },
        overridingPhoneNumberFormat2: { value: 'format-2' },
      },
      'rc-crm-search-contact-16505550100': [
        { id: 'cached-contact', name: 'Cached Contact', type: 'Lead' },
      ],
    });
    vi.mocked(axios.get).mockResolvedValueOnce({
      data: {
        successful: true,
        contact: [{ id: 'server-contact', name: 'Server Contact', type: 'Contact', isNewContact: false }],
        returnMessage: { message: 'Matched' },
      },
    });
    const contactCore = await loadContactCore();

    await expect(contactCore.getContact({
      serverUrl: 'https://server.example',
      phoneNumber: '16505550100',
      platformName: 'salesforce',
      isToTriggerContactMatch: true,
    })).resolves.toMatchObject({
      matched: true,
      contactInfo: [
        { id: 'cached-contact', name: 'Cached Contact', type: 'Lead' },
        { id: 'server-contact', name: 'Server Contact', type: 'Contact', isNewContact: false },
      ],
    });

    expect(axios.get).toHaveBeenCalledWith(
      'https://server.example/contact?phoneNumber=16505550100&overridingFormat=format-1%2Cformat-2&isExtension=false&isForceRefreshAccountData=true',
    );
    expect(readStorage()['tempContactMatchTask-16505550100']).toEqual([
      { id: 'server-contact', name: 'Server Contact', type: 'Contact', isNewContact: false },
    ]);
    expect(getWidgetPostMessages()).toContainEqual({
      message: {
        type: 'rc-adapter-trigger-contact-match',
        phoneNumbers: ['16505550100'],
      },
      targetOrigin: '*',
    });
  });

  it('fetches contacts without platform cache rules and skips duplicate cached search contacts', async () => {
    seedStorage({
      rcUnifiedCrmExtJwt: 'jwt-1',
      userSettings: {
        overridingPhoneNumberFormat3: { value: 'format-3' },
      },
      'rc-crm-search-contact-16505550100': [
        { id: 'server-contact', name: 'Cached Duplicate', type: 'Lead' },
      ],
    });
    vi.mocked(axios.get).mockResolvedValueOnce({
      data: {
        successful: true,
        contact: [{ id: 'server-contact', name: 'Server Contact', type: 'Contact', isNewContact: false }],
      },
    });
    const contactCore = await loadContactCore();

    await expect(contactCore.getContact({
      serverUrl: 'https://server.example',
      phoneNumber: '16505550100',
      platformName: '',
      isForceRefresh: true,
      isToTriggerContactMatch: false,
    })).resolves.toMatchObject({
      matched: true,
      contactInfo: [
        { id: 'server-contact', name: 'Server Contact', type: 'Contact', isNewContact: false },
      ],
    });

    expect(axios.get).toHaveBeenCalledWith(
      'https://server.example/contact?phoneNumber=16505550100&overridingFormat=format-3&isExtension=false&isForceRefreshAccountData=false',
    );
    expect(readStorage()['tempContactMatchTask-16505550100']).toBeUndefined();
  });

  it('encodes a Bullhorn number once and keeps same-ID entities distinct on manual refresh', async () => {
    const phoneNumber = '+14155556010';
    const contact = { id: 42, type: 'Contact', name: 'Alex' };
    const lead = { id: 42, type: 'Lead', name: 'Lee' };
    seedStorage({
      rcUnifiedCrmExtJwt: 'jwt',
      [`rc-crm-search-contact-${phoneNumber}`]: [lead, contact],
    });
    vi.mocked(getManifest).mockResolvedValueOnce({ platforms: {} });
    vi.mocked(axios.get).mockResolvedValueOnce({ data: { contact: [contact] } });
    const core = await loadContactCore();
    const result = await core.getContact({
      serverUrl: 'https://server.example', platformName: 'bullhorn', phoneNumber,
      isFromManual: true, isForceRefresh: true,
    });
    expect(axios.get).toHaveBeenCalledWith(
      'https://server.example/contact?phoneNumber=%2B14155556010&overridingFormat=&isExtension=false&isForceRefreshAccountData=true',
    );
    expect(result).toMatchObject({ matched: true, contactInfo: [lead, contact] });
    expect(readStorage()[`tempContactMatchTask-${phoneNumber}`]).toEqual([contact]);
  });

  it('keeps creation options out of widget tasks and rejects partial failed responses', async () => {
    const placeholder = { id: 'createNewContact', isNewContact: true, defaultContactType: 'Lead' };
    seedStorage({ rcUnifiedCrmExtJwt: 'jwt' });
    vi.mocked(getManifest).mockResolvedValue({ platforms: {} });
    vi.mocked(axios.get)
      .mockResolvedValueOnce({ data: { successful: true, contact: [placeholder] } })
      .mockResolvedValueOnce({ data: { successful: false, contact: [{ id: 42 }], errorCode: 'CRM_SESSION_INVALID' } });
    const core = await loadContactCore();
    const options = { serverUrl: 'https://server.example', platformName: 'bullhorn', isForceRefresh: true };
    await expect(core.getContact({ ...options, phoneNumber: '+14155556010' }))
      .resolves.toMatchObject({ matched: true, contactInfo: [placeholder] });
    expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('isForceRefreshAccountData=false'));
    expect(readStorage()['tempContactMatchTask-+14155556010']).toEqual([]);
    await expect(core.getContact({ ...options, phoneNumber: '+14155556011' }))
      .resolves.toMatchObject({ matched: false, contactInfo: null });
    expect(readStorage()['tempContactMatchTask-+14155556011']).toBeUndefined();
  });

  it('hydrates Bullhorn contact options from account data while preserving the legacy shape', async () => {
    seedStorage({ rcUnifiedCrmExtJwt: 'jwt-1' });
    vi.mocked(axios.get)
      .mockResolvedValueOnce({
        data: {
          successful: true,
          contact: [{
            id: 'createNewContact',
            isNewContact: true,
            defaultContactType: 'Lead',
            additionalInfo: {
              noteActions: [{ const: 'Legacy', title: 'Legacy' }],
              Lead: { status: [{ const: 'Legacy', title: 'Legacy' }] },
            },
          }],
        },
      })
      .mockResolvedValueOnce({
        data: {
          data: {
            bullhornData: {
              commentActionList: [{ const: 'Call', title: 'Call' }],
              leadStatuses: [{ const: 'New', title: 'New' }],
              candidateStatuses: [{ const: 'Active', title: 'Active' }],
              contactStatuses: [{ const: 'Approved', title: 'Approved' }],
            },
          },
        },
      });
    const contactCore = await loadContactCore();

    const result = await contactCore.getContact({
      serverUrl: 'https://bullhorn-server.example',
      phoneNumber: '16505550100',
      platformName: 'bullhorn',
      isForceRefresh: true,
      isToTriggerContactMatch: false,
    });

    expect(result.contactInfo[0].additionalInfo).toEqual({
      noteActions: [{ const: 'Call', title: 'Call' }],
      Lead: { status: [{ const: 'New', title: 'New' }] },
      Candidate: { status: [{ const: 'Active', title: 'Active' }] },
      Contact: { status: [{ const: 'Approved', title: 'Approved' }] },
    });
    expect(axios.get).toHaveBeenNthCalledWith(
      2,
      'https://bullhorn-server.example/accountData?jwtToken=jwt-1&keys=bullhornData&forceRefresh=false',
    );
  });

  it('falls back to Bullhorn options embedded by an old server when account data is unavailable', async () => {
    seedStorage({ rcUnifiedCrmExtJwt: 'jwt-1' });
    const legacyAdditionalInfo = {
      noteActions: [{ const: 'Legacy', title: 'Legacy' }],
      Lead: { status: [{ const: 'Legacy', title: 'Legacy' }] },
    };
    vi.mocked(axios.get)
      .mockResolvedValueOnce({
        data: {
          successful: true,
          contact: [{ id: 'createNewContact', additionalInfo: legacyAdditionalInfo }],
        },
      })
      .mockRejectedValueOnce(new Error('Old server has no accountData endpoint'));
    const contactCore = await loadContactCore();

    const result = await contactCore.getContact({
      serverUrl: 'https://old-bullhorn-server.example',
      phoneNumber: '16505550100',
      platformName: 'bullhorn',
      isForceRefresh: true,
      isToTriggerContactMatch: false,
    });

    expect(result.contactInfo[0].additionalInfo).toEqual(legacyAdditionalInfo);
  });

  it('returns connect-to-CRM warning when no JWT exists', async () => {
    const contactCore = await loadContactCore();

    await expect(contactCore.getContact({
      serverUrl: 'https://server.example',
      phoneNumber: '16505550100',
      platformName: 'salesforce',
    })).resolves.toEqual({
      matched: false,
      returnMessage: {
        message: 'notifications.warning.connectToCrm',
        messageType: 'warning',
        ttl: 3000,
      },
      contactInfo: null,
    });
  });

  it('creates a contact, caches match task, and triggers widget rematch', async () => {
    seedStorage({ rcUnifiedCrmExtJwt: 'jwt-1' });
    vi.mocked(axios.post).mockResolvedValueOnce({
      data: {
        successful: true,
        contact: {
          id: 'new-contact',
          additionalInfo: { owner: 'Jane' },
        },
        returnMessage: { message: 'Created' },
      },
    });
    const contactCore = await loadContactCore();

    await expect(contactCore.createContact({
      serverUrl: 'https://server.example',
      phoneNumber: '16505550100',
      newContactName: 'Jane Doe',
      newContactType: 'Lead',
      additionalSubmission: { source: 'App Connect' },
    })).resolves.toMatchObject({
      matched: true,
      contactInfo: { id: 'new-contact' },
    });

    expect(axios.post).toHaveBeenCalledWith('https://server.example/contact', {
      phoneNumber: '16505550100',
      newContactName: 'Jane Doe',
      newContactType: 'Lead',
      additionalSubmission: { source: 'App Connect' },
    });
    expect(analytics.createNewContact).toHaveBeenCalled();
    expect(readStorage()['tempContactMatchTask-16505550100']).toEqual([
      {
        id: 'new-contact',
        phone: '16505550100',
        name: 'Jane Doe',
        type: 'Lead',
        additionalInfo: { owner: 'Jane' },
      },
    ]);
  });

  it('creates contact match cache with null additional info when server omits it', async () => {
    seedStorage({ rcUnifiedCrmExtJwt: 'jwt-1' });
    vi.mocked(axios.post).mockResolvedValueOnce({
      data: {
        successful: true,
        contact: {
          id: 'new-contact',
        },
      },
    });
    const contactCore = await loadContactCore();

    await contactCore.createContact({
      serverUrl: 'https://server.example',
      phoneNumber: '16505550102',
      newContactName: 'New Person',
      newContactType: 'Contact',
      additionalSubmission: {},
    });

    expect(readStorage()['tempContactMatchTask-16505550102']).toEqual([
      {
        id: 'new-contact',
        phone: '16505550102',
        name: 'New Person',
        type: 'Contact',
        additionalInfo: null,
      },
    ]);
  });

  it('opens direct contact URL from manifest templates', async () => {
    seedStorage({
      'platform-info': {
        hostname: 'crm.example',
      },
      userSettings: {},
    });
    const contactCore = await loadContactCore();

    await contactCore.openContactPage({
      manifest: manifest(),
      platformName: 'salesforce',
      phoneNumber: '16505550100',
      contactId: 'contact-1',
      contactType: 'Lead',
      fromCallPop: true,
    });

    expect(window.open).toHaveBeenCalledWith('https://crm.example/call-pop/contact-1');
    expect(showNotification).toHaveBeenCalled();
  });

  it('opens cached single contacts once and suppresses duplicate opens', async () => {
    seedStorage({
      'platform-info': {
        hostname: 'crm.example',
      },
      userSettings: {},
    });
    getWidgetFrameWindow().phone.contactMatcher.data = {
      '16505550100': {
        salesforce: {
          data: [{ id: 'contact-1', name: 'Jane Doe', contactType: 'Lead' }],
        },
      },
    };
    const contactCore = await loadContactCore();

    await contactCore.openContactPage({
      manifest: manifest(),
      platformName: 'salesforce',
      phoneNumber: '16505550100',
    });
    await contactCore.openContactPage({
      manifest: manifest(),
      platformName: 'salesforce',
      phoneNumber: '16505550100',
    });

    expect(window.open).toHaveBeenCalledTimes(1);
    expect(window.open).toHaveBeenCalledWith('https://crm.example/contact/contact-1/Lead');
  });

  it('opens direct Bullhorn contacts via the app.bullhornstaffing.com openwindow URL without a stored ATS URL', async () => {
    seedStorage({
      'platform-info': {
        hostname: 'bullhorn.example',
      },
      userSettings: {},
      crm_extension_bullhorn_user_urls: {},
    });
    const contactCore = await loadContactCore();

    await contactCore.openContactPage({
      manifest: {
        serverUrl: 'https://server.example',
        platforms: {
          bullhorn: {
            contactPageUrl: 'https://{hostname}/contact/{contactId}',
          },
        },
      },
      platformName: 'bullhorn',
      phoneNumber: '16505550100',
      contactId: 'candidate-1',
      contactType: 'Candidate',
    });

    expect(window.open).toHaveBeenCalledWith(
      'https://app.bullhornstaffing.com/openwindow?entity=Candidate&id=candidate-1&view=Overview',
      '_blank',
      'popup',
    );
  });

  it('shows multi-contact prompt when multiple contacts are matched and prompt behavior is selected', async () => {
    seedStorage({
      rcUnifiedCrmExtJwt: 'jwt-1',
      'platform-info': {
        hostname: 'crm.example',
      },
      userSettings: {},
    });
    vi.mocked(axios.get).mockResolvedValueOnce({
      data: {
        successful: true,
        contact: [
          { id: 'contact-1', name: 'One', type: 'Lead', isNewContact: false },
          { id: 'contact-2', name: 'Two', type: 'Lead', isNewContact: false },
        ],
      },
    });
    const contactCore = await loadContactCore();

    await contactCore.openContactPage({
      manifest: manifest(),
      platformName: 'salesforce',
      phoneNumber: '16505550100',
      multiContactMatchBehavior: 'promptToSelect',
    });

    expect(multiContactPopPromptPage.getMultiContactPopPromptPageRender).toHaveBeenCalledWith({
      contactInfo: [
        { id: 'contact-1', name: 'One', type: 'Lead', isNewContact: false },
        { id: 'contact-2', name: 'Two', type: 'Lead', isNewContact: false },
      ],
    });
    expect(getWidgetPostMessages().map(({ message }) => message.type)).toEqual(expect.arrayContaining([
      'rc-adapter-register-customized-page',
      'rc-adapter-navigate-to',
      'rc-adapter-control-call',
    ]));
  });

  it('returns server no-contact messages and default no-contact fallback', async () => {
    seedStorage({ rcUnifiedCrmExtJwt: 'jwt-1', userSettings: {} });
    vi.mocked(axios.get)
      .mockResolvedValueOnce({
        data: {
          successful: false,
          contact: null,
          returnMessage: { message: 'No CRM match', messageType: 'warning', ttl: 1000 },
        },
      })
      .mockResolvedValueOnce({
        data: {
          successful: false,
          contact: null,
        },
      });
    const contactCore = await loadContactCore();

    await expect(contactCore.getContact({
      serverUrl: 'https://server.example',
      phoneNumber: '16505550100',
      platformName: 'salesforce',
      isForceRefresh: true,
      isExtensionNumber: true,
      isForceRefreshAccountData: true,
      isToTriggerContactMatch: false,
    })).resolves.toEqual({
      matched: false,
      returnMessage: { message: 'No CRM match', messageType: 'warning', ttl: 1000 },
      contactInfo: null,
    });
    await expect(contactCore.getContact({
      serverUrl: 'https://server.example',
      phoneNumber: '16505550101',
      platformName: 'salesforce',
      isForceRefresh: true,
      isToTriggerContactMatch: false,
    })).resolves.toEqual({
      matched: false,
      returnMessage: {
        message: 'notifications.warning.noContactFound',
        messageType: 'warning',
        ttl: 3000,
      },
      contactInfo: null,
    });
    expect(vi.mocked(axios.get).mock.calls[0][0]).toContain('isExtension=true&isForceRefreshAccountData=true');
  });

  it('returns connect-to-CRM warning when creating contacts without JWT', async () => {
    const contactCore = await loadContactCore();

    await expect(contactCore.createContact({
      serverUrl: 'https://server.example',
      phoneNumber: '16505550100',
      newContactName: 'Jane Doe',
      newContactType: 'Lead',
      additionalSubmission: {},
    })).resolves.toEqual({
      matched: false,
      returnMessage: {
        message: 'notifications.warning.connectToCrm',
        messageType: 'warning',
        ttl: 3000,
      },
      contactInfo: null,
    });
  });

  it('opens fallback contact page for unmatched call-pop contacts and blocks unsafe fallback URLs', async () => {
    seedStorage({
      rcUnifiedCrmExtJwt: 'jwt-1',
      'platform-info': { hostname: 'temp' },
      userSettings: {},
    });
    vi.mocked(axios.get)
      .mockResolvedValueOnce({ data: 'crm.example' })
      .mockResolvedValueOnce({
        data: {
          successful: false,
          contact: null,
        },
      })
      .mockResolvedValueOnce({
        data: {
          successful: false,
          contact: null,
        },
      });
    const contactCore = await loadContactCore();

    await contactCore.openContactPage({
      manifest: manifest(),
      platformName: 'salesforce',
      phoneNumber: '16505550100',
      fromCallPop: true,
    });
    expect(window.open).toHaveBeenCalledWith('https://crm.example/search');

    await contactCore.openContactPage({
      manifest: {
        serverUrl: 'https://server.example',
        platforms: {
          salesforce: {
            contactPageUrl: 'https://{hostname}/contact/{contactId}',
            enableFallbackContactPageUrl: true,
            fallbackContactPageUrl: 'javascript:alert(1)',
          },
        },
      },
      platformName: 'salesforce',
      phoneNumber: '16505550101',
      fromCallPop: true,
    });
    expect(window.open).toHaveBeenCalledTimes(1);
  });

  it('does not open fallback pages for unmatched non-call-pop contacts', async () => {
    seedStorage({
      rcUnifiedCrmExtJwt: 'jwt-1',
      'platform-info': { hostname: 'crm.example' },
      userSettings: {},
    });
    vi.mocked(axios.get).mockResolvedValueOnce({
      data: {
        successful: false,
        contact: null,
      },
    });
    const contactCore = await loadContactCore();

    await contactCore.openContactPage({
      manifest: manifest(),
      platformName: 'salesforce',
      phoneNumber: '16505550100',
      fromCallPop: false,
    });

    expect(window.open).not.toHaveBeenCalled();
  });

  it('returns early for multi contacts without behavior or with disabled behavior', async () => {
    seedStorage({
      rcUnifiedCrmExtJwt: 'jwt-1',
      'platform-info': { hostname: 'crm.example' },
      userSettings: {},
    });
    const multiContactResponse = {
      data: {
        successful: true,
        contact: [
          { id: 'contact-1', name: 'One', type: 'Lead', isNewContact: false },
          { id: 'contact-2', name: 'Two', type: 'Contact', isNewContact: false },
        ],
      },
    };
    vi.mocked(axios.get)
      .mockResolvedValueOnce(multiContactResponse)
      .mockResolvedValueOnce(multiContactResponse);
    const contactCore = await loadContactCore();

    await contactCore.openContactPage({
      manifest: manifest(),
      platformName: 'salesforce',
      phoneNumber: '16505550100',
    });
    await contactCore.openContactPage({
      manifest: manifest(),
      platformName: 'salesforce',
      phoneNumber: '16505550101',
      multiContactMatchBehavior: 'disabled',
    });

    expect(window.open).not.toHaveBeenCalled();
    expect(multiContactPopPromptPage.getMultiContactPopPromptPageRender).not.toHaveBeenCalled();
  });

  it('opens all multi-matched contacts and Bullhorn ATS windows', async () => {
    seedStorage({
      rcUnifiedCrmExtJwt: 'jwt-1',
      'platform-info': { hostname: 'crm.example' },
      userSettings: {},
      crm_extension_bullhorn_user_urls: {
        atsUrl: 'https://ats.example',
      },
    });
    vi.mocked(axios.get)
      .mockResolvedValueOnce({
        data: {
          successful: true,
          contact: [
            { id: 'contact-1', name: 'One', type: 'Lead', isNewContact: false },
            { id: 'contact-2', name: 'Two', type: 'Contact', isNewContact: false },
          ],
        },
      })
      .mockResolvedValueOnce({
        data: {
          successful: true,
          contact: [
            { id: 'candidate-1', name: 'Candidate', type: 'Candidate', isNewContact: false },
          ],
        },
      });
    const contactCore = await loadContactCore();

    await contactCore.openContactPage({
      manifest: manifest(),
      platformName: 'salesforce',
      phoneNumber: '16505550100',
      multiContactMatchBehavior: 'openAllMatches',
    });
    expect(window.open).toHaveBeenCalledWith('https://crm.example/contact/contact-1/Lead');
    expect(window.open).toHaveBeenCalledWith('https://crm.example/contact/contact-2/Contact');

    await contactCore.openContactPage({
      manifest: {
        serverUrl: 'https://server.example',
        platforms: {
          bullhorn: {
            contactPageUrl: 'https://{hostname}/contact/{contactId}',
          },
        },
      },
      platformName: 'bullhorn',
      phoneNumber: '16505550200',
    });
    expect(window.open).toHaveBeenCalledWith(
      'https://app.bullhornstaffing.com/openwindow?entity=Candidate&id=candidate-1&view=Overview',
      '_blank',
      'popup',
    );
  });

  it('refreshes the multi-contact prompt page with search text', async () => {
    const contactCore = await loadContactCore();

    contactCore.refreshContactPromptPage({
      contactInfo: [{ id: 'contact-1' }],
      searchWord: 'Jane',
    });

    expect(multiContactPopPromptPage.getMultiContactPopPromptPageRender).toHaveBeenCalledWith({
      contactInfo: [{ id: 'contact-1' }],
      searchWord: 'Jane',
    });
    expect(getWidgetPostMessages()).toContainEqual({
      message: {
        type: 'rc-adapter-navigate-to',
        path: '/customized/multiContactPopPromptPage',
      },
      targetOrigin: '*',
    });
  });
});
