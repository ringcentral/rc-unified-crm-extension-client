import userCore from '../../src/core/user.ts';
import contactCore from '../../src/core/contact.ts';
import logCore from '../../src/core/log.ts';
import logPage from '../../src/components/logPage.ts';
import { getManifest } from '../../src/service/manifestService.ts';
import { getPlatformInfo } from '../../src/service/platformService.ts';
import { cacheLogPageData, logPageFormDataDefaulting } from '../../src/lib/logUtil.ts';
import { responseMessage } from '../../src/lib/util.ts';
import { loadModule } from '../helpers/loadModule';
import { manifest as bullhornManifest, session } from '../helpers/bullhornCalls';
import { getWidgetPostMessages } from '../setup/widgetFrameMock';
import { readStorage, seedStorage } from '../setup/storageHelpers';

vi.mock('../../src/core/user.ts', () => ({
  default: {
    getIncomingCallPop: vi.fn(),
    getOutgoingCallPop: vi.fn(),
    getCallPopMultiMatchBehavior: vi.fn(),
    getCallPopSetting: vi.fn(),
  },
}));

vi.mock('../../src/core/contact.ts', () => ({
  default: {
    getContact: vi.fn(),
    openContactPage: vi.fn(),
  },
}));

vi.mock('../../src/core/log.ts', () => ({
  default: {
    uploadCacheNote: vi.fn(),
    getCachedNote: vi.fn(),
  },
}));

vi.mock('../../src/components/logPage.ts', () => ({
  default: {
    getLogPageRender: vi.fn(),
  },
}));

vi.mock('../../src/service/manifestService.ts', () => ({
  getManifest: vi.fn(),
}));

vi.mock('../../src/service/platformService.ts', () => ({
  getPlatformInfo: vi.fn(),
}));

vi.mock('../../src/lib/logUtil.ts', () => ({
  logPageFormDataDefaulting: vi.fn(),
  cacheLogPageData: vi.fn(),
}));

vi.mock('../../src/lib/util.ts', () => ({
  responseMessage: vi.fn(),
  showNotification: vi.fn(),
}));

async function loadActiveCallHandler() {
  vi.resetModules();
  return loadModule('../../src/eventHandlers/rc-active-call-notify.ts');
}

function setting<T>(value: T) {
  return { value, readOnly: false, readOnlyReason: '' };
}

function manifest() {
  return {
    serverUrl: 'https://server.example',
    platforms: {
      salesforce: {
        name: 'salesforce',
      },
    },
  };
}

describe('rc-active-call-notify event handler', () => {
  beforeEach(() => {
    vi.mocked(getManifest).mockReset().mockResolvedValue(manifest());
    vi.mocked(getPlatformInfo).mockReset().mockResolvedValue({ platformName: 'salesforce' });
    vi.mocked(contactCore.getContact).mockReset().mockResolvedValue({
      matched: true,
      contactInfo: [{ id: 'contact-1', name: 'Jane Smith', type: 'Lead' }],
    });
    vi.mocked(contactCore.openContactPage).mockReset();
    vi.mocked(userCore.getIncomingCallPop).mockReset().mockReturnValue(setting('onFirstRing'));
    vi.mocked(userCore.getOutgoingCallPop).mockReset().mockReturnValue(setting('off'));
    vi.mocked(userCore.getCallPopMultiMatchBehavior).mockReset().mockReturnValue(setting('prompt'));
    vi.mocked(userCore.getCallPopSetting).mockReset().mockReturnValue(setting(true));
    vi.mocked(logCore.uploadCacheNote).mockReset();
    vi.mocked(logCore.getCachedNote).mockReset().mockResolvedValue('cached note');
    vi.mocked(logPage.getLogPageRender).mockReset().mockReturnValue({ id: 'callLogPage' });
    vi.mocked(cacheLogPageData).mockReset();
    vi.mocked(logPageFormDataDefaulting).mockReset().mockImplementation(async ({ targetPage }) => ({
      ...targetPage,
      defaulted: true,
    }));
    vi.mocked(responseMessage).mockReset();
  });

  describe('RingCentral lifecycle with Bullhorn selected', () => {
    const http = vi.fn<typeof fetch>();
    const event = (telephonyStatus: string) => ({
      popupContext: {},
      data: { call: { telephonyStatus, terminationType: 'final', direction: 'Inbound',
        sessionId: 's1', telephonySessionId: 't1', from: { phoneNumber: '+16505550200' } } },
    });

    beforeEach(() => {
      vi.stubEnv('BULLHORN_UIF_ORIGIN', session.origin);
      vi.stubGlobal('navigator', { locks: { request: (_, run) => run() } });
      vi.stubGlobal('fetch', http.mockReset());
      localStorage.setItem('sdk-rc-widgetplatform', JSON.stringify({ owner_id: session.owner }));
      seedStorage({ 'platform-info': { platformName: 'bullhorn' }, bullhornUifSession: session,
        implementedInterfaces: { cacheCallNote: true }, userSettings: {} });
      vi.mocked(getManifest).mockResolvedValue(bullhornManifest);
      vi.mocked(getPlatformInfo).mockResolvedValue({ platformName: 'bullhorn' });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });

    it('rings and resolves on answer without a connected CRM or a contact pop', async () => {
      await chrome.storage.local.remove('bullhornUifSession');
      const handler = await loadActiveCallHandler();
      await handler.onEvent(event('Ringing'));
      expect(readStorage().hasOngoingCall).toBe(true);
      expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: 'incomingCallRinging', callId: 't1', phoneNumber: '+16505550200', callerName: undefined,
      }));
      vi.mocked(userCore.getIncomingCallPop).mockReturnValue(setting('onAnswer'));
      await handler.onEvent(event('CallConnected'));
      expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'incomingCallResolved', callId: 't1' }));
      expect(contactCore.getContact).not.toHaveBeenCalled();
      expect(contactCore.openContactPage).not.toHaveBeenCalled();
      expect(cacheLogPageData).not.toHaveBeenCalled();
    });

    it('clears a pending alert and closes notes after disconnect before hangup', async () => {
      const handler = await loadActiveCallHandler();
      const post = vi.spyOn(window, 'postMessage');
      await handler.onEvent(event('Ringing'));
      expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'incomingCallRinging', callId: 't1' }));
      await chrome.storage.local.remove('bullhornUifSession');
      await handler.onEvent(event('NoCall'));
      expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'incomingCallResolved', callId: 't1' }));
      expect(post).toHaveBeenCalledWith({ type: 'rc-expandable-call-note-terminate' }, '*');
      expect(readStorage()['call-log-data-ready-s1']).toBeDefined();
      expect(logCore.uploadCacheNote).not.toHaveBeenCalled();
      expect(getWidgetPostMessages()).toEqual([]);
    });

    it('records readiness without opening or matching a log when cache rejects the JWT', async () => {
      const handler = await loadActiveCallHandler();
      const { draftKey } = await import('../../src/service/bullhornCalls');
      const realLog = await vi.importActual<typeof import('../../src/core/log')>('../../src/core/log');
      vi.mocked(logCore.uploadCacheNote).mockImplementationOnce(realLog.uploadCacheNote);
      seedStorage({ [draftKey({ callSession: session }, 't1')]: 'draft' });
      http.mockResolvedValueOnce(new Response('Invalid JWT token', { status: 400 }));
      await handler.onEvent(event('NoCall'));
      expect(http).toHaveBeenCalledWith(session.origin + '/callLog/cacheNote', expect.objectContaining({ method: 'POST' }));
      expect(readStorage().bullhornUifSession).toBeUndefined();
      expect(readStorage()['call-log-data-ready-s1']).toBeDefined();
      expect(logCore.getCachedNote).not.toHaveBeenCalled();
      expect(getWidgetPostMessages().map(entry => entry.message.type)).toEqual(['rc-adapter-update-authorization-status']);
    });
  });

  const placeholder = { id: 'createNewContact', isNewContact: true, name: 'Create new contact...' };
  const alex = { id: 7, type: 'Lead', name: 'Alex Lee' };
  it.each([
    { contacts: [alex], name: 'Alex Lee' },
    { contacts: [placeholder, alex], name: 'Alex Lee' },
    { contacts: [placeholder], name: undefined },
    { contacts: [], name: undefined },
    { contacts: [alex, { id: 7, type: 'Contact', name: 'Jane' }], name: undefined },
  ])('uses only a unique Bullhorn caller for ringing and log subject ($contacts)', async ({ contacts, name }) => {
    vi.mocked(getPlatformInfo).mockResolvedValue({ platformName: 'bullhorn' });
    vi.mocked(contactCore.getContact).mockResolvedValue({ matched: true, contactInfo: contacts });
    const handler = await loadActiveCallHandler();
    for (const telephonyStatus of ['Ringing', 'CallConnected']) {
      await handler.onEvent({
        popupContext: {},
        data: { call: { telephonyStatus, sessionId: 'session', direction: 'Inbound', from: { phoneNumber: '+14155556010' } } },
      });
    }
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'incomingCallRinging', callerName: name,
    }));
    expect(cacheLogPageData).toHaveBeenCalledWith(expect.objectContaining({
      contactInfo: contacts,
      logInfo: expect.objectContaining({ subject: name ? `Inbound Call from ${name}` : 'Inbound Call' }),
    }));
  });

  it('handles inbound ringing by setting ongoing-call state and opening the matched contact on first ring', async () => {
    seedStorage({ userSettings: {} });
    const handler = await loadActiveCallHandler();

    await handler.onEvent({
      popupContext: {},
      data: {
        requestId: 'request-1',
        call: {
          telephonyStatus: 'Ringing',
          direction: 'Inbound',
          queueCall: true,
          sessionId: 'session-1',
          telephonySessionId: 'telephony-1',
          from: { phoneNumber: '+16505550100' },
          to: { phoneNumber: '+18005550100' },
        },
      },
    });

    expect(readStorage().hasOngoingCall).toBe(true);
    expect(readStorage()['is-call-queue-session-1'].isQueue).toBe(true);
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
      type: 'incomingCallRinging',
      callId: 'telephony-1',
      telephonySessionId: 'telephony-1',
      sessionId: 'session-1',
      phoneNumber: '+16505550100',
      callerName: 'Jane Smith',
    });
    expect(contactCore.openContactPage).toHaveBeenCalledWith({
      manifest: manifest(),
      platformName: 'salesforce',
      phoneNumber: '+16505550100',
      multiContactMatchBehavior: 'prompt',
      fromCallPop: true,
    });
  });

  it('finishes final call processing when draft upload fails', async () => {
    seedStorage({ implementedInterfaces: { cacheCallNote: true } });
    vi.mocked(logCore.uploadCacheNote).mockRejectedValueOnce(new Error('offline'));
    const handler = await loadActiveCallHandler();
    await handler.onEvent({ popupContext: {}, data: { requestId: 'final', call: {
      telephonyStatus: 'NoCall', terminationType: 'final', direction: 'Inbound', sessionId: 's1',
      from: { phoneNumber: '+16505550200' }, to: { phoneNumber: '+18005550100' },
    } } });
    expect(logCore.uploadCacheNote).toHaveBeenCalledTimes(1);
    expect(getWidgetPostMessages()).toContainEqual({ message: { type: 'rc-adapter-trigger-call-logger-match', sessionIds: ['s1'] }, targetOrigin: '*' });
  });

  it('builds and navigates to a call log page when a final inbound call ends', async () => {
    seedStorage({
      userSettings: {},
      implementedInterfaces: {
        cacheCallNote: true,
        findContactWithName: true,
      },
    });
    const handler = await loadActiveCallHandler();

    await handler.onEvent({
      popupContext: {},
      data: {
        requestId: 'request-2',
        call: {
          telephonyStatus: 'NoCall',
          terminationType: 'final',
          direction: 'Inbound',
          sessionId: 'session-2',
          telephonySessionId: 'telephony-2',
          from: { phoneNumber: '+16505550200' },
          to: { phoneNumber: '+18005550100' },
        },
      },
    });

    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
      type: 'incomingCallResolved',
      callId: 'telephony-2',
      telephonySessionId: 'telephony-2',
      sessionId: 'session-2',
      phoneNumber: '+16505550200',
      callerName: 'Jane Smith',
    });
    expect(logCore.uploadCacheNote).toHaveBeenCalledWith({
      serverUrl: 'https://server.example',
      sessionId: 'session-2',
    });
    expect(cacheLogPageData).toHaveBeenCalledWith(expect.objectContaining({
      id: 'session-2',
      logType: 'Call',
      triggerType: 'createLog',
      platformName: 'salesforce',
      direction: 'Inbound',
      contactInfo: [{ id: 'contact-1', name: 'Jane Smith', type: 'Lead' }],
      logInfo: {
        note: 'cached note',
        subject: 'Inbound Call from Jane Smith',
      },
    }));
    expect(logPage.getLogPageRender).toHaveBeenCalledWith(expect.objectContaining({
      id: 'session-2',
      logType: 'Call',
      triggerType: 'createLog',
      contactPhoneNumber: '+16505550200',
      useContactSearch: true,
    }));
    expect(getWidgetPostMessages()).toContainEqual({
      message: {
        type: 'rc-adapter-update-call-log-page',
        page: { id: 'callLogPage', defaulted: true },
      },
      targetOrigin: '*',
    });
    expect(getWidgetPostMessages()).toContainEqual({
      message: { type: 'rc-adapter-navigate-to', path: '/log/call/session-2' },
      targetOrigin: '*',
    });
    expect(getWidgetPostMessages()).toContainEqual({
      message: {
        type: 'rc-adapter-trigger-call-logger-match',
        sessionIds: ['session-2'],
      },
      targetOrigin: '*',
    });
    expect(readStorage()['call-log-data-ready-session-2'].isReady).toBe(false);
  });

  it('does not open outbound call-pop on answer (handled on first ring)', async () => {
    seedStorage({
      userSettings: {
        allowExtensionNumberLogging: { value: true },
      },
      implementedInterfaces: {},
    });
    vi.mocked(userCore.getOutgoingCallPop).mockReturnValue(setting('onAnswer'));
    const handler = await loadActiveCallHandler();

    await handler.onEvent({
      popupContext: {},
      data: {
        requestId: 'request-3',
        call: {
          telephonyStatus: 'CallConnected',
          direction: 'Outbound',
          sessionId: 'session-3',
          telephonySessionId: 'telephony-3',
          from: { phoneNumber: '+18005550100' },
          to: { phoneNumber: '+16505550300' },
        },
      },
    });

    expect(window.postMessage).toHaveBeenCalledWith({
      type: 'rc-expandable-call-note-open',
      sessionId: 'session-3',
    }, '*');
    expect(contactCore.openContactPage).not.toHaveBeenCalled();
    expect(cacheLogPageData).toHaveBeenCalledWith(expect.objectContaining({
      id: 'session-3',
      direction: 'Outbound',
      logInfo: {
        subject: 'Outbound Call to Jane Smith',
        note: '',
      },
    }));
  });

  it('opens inbound call-pop on answer and skips transferred-on-hold calls', async () => {
    seedStorage({
      userSettings: {},
      implementedInterfaces: {},
    });
    vi.mocked(userCore.getIncomingCallPop).mockReturnValue(setting('onAnswer'));
    const handler = await loadActiveCallHandler();

    await handler.onEvent({
      popupContext: {},
      data: {
        requestId: 'request-inbound-answer',
        call: {
          telephonyStatus: 'CallConnected',
          direction: 'Inbound',
          sessionId: 'session-answer',
          telephonySessionId: 'telephony-answer',
          from: { phoneNumber: '+16505550600' },
          to: { phoneNumber: '+18005550100' },
        },
      },
    });

    expect(contactCore.openContactPage).toHaveBeenCalledWith({
      manifest: manifest(),
      platformName: 'salesforce',
      phoneNumber: '+16505550600',
      multiContactMatchBehavior: 'prompt',
      fromCallPop: true,
    });

    const popupContext = { transferOnHold: 'telephony-transfer' };
    await handler.onEvent({
      popupContext,
      data: {
        requestId: 'request-inbound-transfer',
        call: {
          telephonyStatus: 'CallConnected',
          direction: 'Inbound',
          sessionId: 'session-transfer',
          telephonySessionId: 'telephony-transfer',
          from: { phoneNumber: '+16505550700' },
          to: { phoneNumber: '+18005550100' },
        },
      },
    });

    expect(popupContext.transferOnHold).toBe('');
    expect(contactCore.openContactPage).not.toHaveBeenCalledWith(expect.objectContaining({
      phoneNumber: '+16505550700',
    }));
  });

  it('opens outbound call-pop when outgoing pop is configured for first ring', async () => {
    seedStorage({
      userSettings: {
        allowExtensionNumberLogging: { value: true },
      },
      implementedInterfaces: {},
    });
    vi.mocked(userCore.getOutgoingCallPop).mockReturnValue(setting('onFirstRing'));
    const handler = await loadActiveCallHandler();

    await handler.onEvent({
      popupContext: {},
      data: {
        requestId: 'request-4',
        call: {
          telephonyStatus: 'Ringing',
          direction: 'Outbound',
          sessionId: 'session-4',
          telephonySessionId: 'telephony-4',
          from: { phoneNumber: '+18005550100' },
          to: { phoneNumber: '+16505550400' },
        },
      },
    });

    expect(readStorage().hasOngoingCall).toBe(true);
    expect(contactCore.openContactPage).toHaveBeenLastCalledWith({
      manifest: manifest(),
      platformName: 'salesforce',
      phoneNumber: '+16505550400',
      multiContactMatchBehavior: 'prompt',
        fromCallPop: true,
      });
  });

  it('defaults outbound final call log pages', async () => {
    seedStorage({
      userSettings: {
        allowExtensionNumberLogging: { value: true },
      },
      implementedInterfaces: {},
    });
    const handler = await loadActiveCallHandler();

    await handler.onEvent({
      popupContext: {},
      data: {
        requestId: 'request-5',
        call: {
          telephonyStatus: 'NoCall',
          terminationType: 'final',
          direction: 'Outbound',
          sessionId: 'session-5',
          telephonySessionId: 'telephony-5',
          from: { phoneNumber: '+18005550100' },
          to: { phoneNumber: '+16505550500' },
        },
      },
    });

    expect(logPageFormDataDefaulting).toHaveBeenCalledWith({
      platform: manifest().platforms.salesforce,
      targetPage: { id: 'callLogPage' },
      caseType: 'outboundCall',
      logType: 'callLog',
    });
  });

  it('acknowledges final extension-number calls without opening a log page when extension logging is disabled', async () => {
    seedStorage({
      userSettings: {
        allowExtensionNumberLogging: { value: false },
      },
    });
    const handler = await loadActiveCallHandler();

    await handler.onEvent({
      popupContext: {},
      data: {
        requestId: 'request-6',
        call: {
          telephonyStatus: 'NoCall',
          terminationType: 'final',
          direction: 'Outbound',
          sessionId: 'session-6',
          telephonySessionId: 'telephony-6',
          from: { phoneNumber: '+18005550100' },
          to: { extensionNumber: '101' },
        },
      },
    });

    expect(contactCore.getContact).toHaveBeenCalledWith(expect.objectContaining({
      phoneNumber: '101',
      isExtensionNumber: true,
    }));
    expect(responseMessage).toHaveBeenCalledWith('request-6', { data: 'ok' });
    expect(logPage.getLogPageRender).not.toHaveBeenCalled();
  });

  it('ignores non-final no-call updates', async () => {
    seedStorage({ userSettings: {} });
    const handler = await loadActiveCallHandler();

    await handler.onEvent({
      popupContext: {},
      data: {
        requestId: 'request-non-final',
        call: {
          telephonyStatus: 'NoCall',
          terminationType: 'intermediate',
          direction: 'Inbound',
          sessionId: 'session-non-final',
          telephonySessionId: 'telephony-non-final',
          from: { phoneNumber: '+16505550900' },
          to: { phoneNumber: '+18005550100' },
        },
      },
    });

    expect(chrome.runtime.sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({
      type: 'incomingCallResolved',
    }));
    expect(getWidgetPostMessages()).toEqual([]);
    expect(cacheLogPageData).not.toHaveBeenCalled();
  });

  it('finalizes call data without opening the log page when call auto-popup is disabled', async () => {
    seedStorage({
      userSettings: {},
      implementedInterfaces: {},
    });
    vi.mocked(userCore.getCallPopSetting).mockReturnValue(setting(false));
    const handler = await loadActiveCallHandler();

    await handler.onEvent({
      popupContext: {},
      data: {
        requestId: 'request-no-popup',
        call: {
          telephonyStatus: 'NoCall',
          terminationType: 'final',
          direction: 'Outbound',
          sessionId: 'session-no-popup',
          telephonySessionId: 'telephony-no-popup',
          from: { phoneNumber: '+18005550100' },
          to: { phoneNumber: '+16505551000' },
        },
      },
    });

    expect(logPage.getLogPageRender).not.toHaveBeenCalled();
    expect(readStorage()['call-log-data-ready-session-no-popup'].isReady).toBe(false);
    expect(getWidgetPostMessages()).toContainEqual({
      message: {
        type: 'rc-adapter-trigger-call-logger-match',
        sessionIds: ['session-no-popup'],
      },
      targetOrigin: '*',
    });
  });

  it('marks complete terminal call data as manually ready without enabling automatic logging', async () => {
    seedStorage({
      userSettings: {},
      implementedInterfaces: {},
    });
    vi.mocked(userCore.getCallPopSetting).mockReturnValue(setting(false));
    const handler = await loadActiveCallHandler();

    await handler.onEvent({
      popupContext: {},
      data: {
        requestId: 'request-complete-fallback',
        call: {
          telephonyStatus: 'NoCall',
          terminationType: 'final',
          direction: 'Outbound',
          sessionId: 'session-complete-fallback',
          telephonySessionId: 'telephony-complete-fallback',
          startTime: '2026-08-21T01:00:00.000Z',
          duration: 42,
          result: 'Completed',
          from: { extensionNumber: '101' },
          to: { phoneNumber: '+16505551000' },
        },
      },
    });

    expect(readStorage()['call-log-data-ready-session-complete-fallback']).toMatchObject({
      isReady: false,
      autoReady: false,
      manualReady: true,
      reason: 'complete-data-fallback',
    });
  });
});
