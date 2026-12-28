import * as uif from '../helpers/bullhornCalls';
import { loadModule } from '../helpers/loadModule';
import { getWidgetPostMessages } from '../setup/widgetFrameMock';
import { readStorage, seedStorage } from '../setup/storageHelpers';

function manifest() {
  return {
    serverUrl: 'https://server.example',
  };
}

async function loadMatchHandler(modulePath, overrides: Record<string, any> = {}) {
  vi.resetModules();

  const contactCore = {
    getContact: vi.fn(async () => ({
      matched: true,
      contactInfo: [
        {
          id: 'contact-1',
          type: 'Lead',
          name: 'Jane Lead',
          additionalInfo: { source: 'crm' },
          mostRecentActivityDate: '2026-07-03',
        },
        {
          id: 'new-contact',
          isNewContact: true,
          type: 'Lead',
          name: 'Create New',
        },
      ],
    })),
    openContactPage: vi.fn(async () => {}),
    ...overrides.contactCore,
  };
  vi.doMock('../../src/core/contact.ts', () => ({ default: contactCore }));

  const logCore = {
    getLog: vi.fn(async () => ({
      successful: true,
      callLogs: [],
    })),
    getCachedNote: vi.fn(async () => ''),
    updateLog: vi.fn(async () => {}),
    ...overrides.logCore,
  };
  vi.doMock('../../src/core/log.ts', () => ({ default: logCore }));

  const userCore: Record<string, any> = {
    getOneTimeLogSetting: vi.fn(() => ({ value: true })),
    getCallPopMultiMatchBehavior: vi.fn(() => ({ value: 'prompt' })),
    ...overrides.userCore,
  };
  userCore.shouldWaitForCompleteCallData ??= vi.fn((settings, platform) => (
    userCore.getOneTimeLogSetting(settings).value
    || (
      !!platform?.supportActivityCompletion
      && (settings?.redtailActivityCompletionMode?.value ?? 'autoWhenAllDataAvailable') === 'autoWhenAllDataAvailable'
    )
  ));
  vi.doMock('../../src/core/user.ts', () => ({ default: userCore }));

  const util = {
    showNotification: vi.fn(),
    isObjectEmpty: vi.fn((obj) => Object.keys(obj || {}).length === 0),
    responseMessage: vi.fn((responseId, response) => {
      document.querySelector<HTMLIFrameElement>('#rc-widget-adapter-frame').contentWindow.postMessage({
        type: 'rc-post-message-response',
        responseId,
        response,
      }, '*');
    }),
    ...overrides.util,
  };
  vi.doMock('../../src/lib/util.ts', () => util);

  const handler = await loadModule(modulePath);
  return {
    handler,
    contactCore,
    logCore,
    userCore,
    util,
  };
}

describe('contact and call-log match handlers', () => {
  beforeEach(() => {
    seedStorage({
      userSettings: {},
    });
  });

  it('registers temporary contact match task results with cached search contacts', async () => {
    seedStorage({
      'tempContactMatchTask-+16505550100': [
        {
          id: 'task-contact',
          type: 'Lead',
          name: 'Task Contact',
          phone: '+16505550100',
          additionalInfo: { task: true },
        },
      ],
      'rc-crm-search-contact-+16505550100': [
        {
          id: 'cached-contact',
          type: 'Contact',
          name: 'Cached Contact',
          phone: '+16505550100',
          additionalInfo: { cached: true },
        },
      ],
    });
    const { handler, util } = await loadMatchHandler(
      '../../src/eventHandlers/rc-post-message-request/contacts/match.ts',
    );

    await handler.onEvent({
      data: {
        requestId: 'request-1',
        body: {
          phoneNumbers: ['+16505550100'],
        },
      },
      manifest: manifest(),
      platformName: 'salesforce',
    });

    expect(readStorage()['tempContactMatchTask-+16505550100']).toBeUndefined();
    expect(util.responseMessage).toHaveBeenCalledWith('request-1', {
      data: {
        '+16505550100': [
          expect.objectContaining({ id: 'cached-contact', contactType: 'Contact' }),
          expect.objectContaining({ id: 'task-contact', contactType: 'Lead' }),
        ],
      },
    });
  });

  it.each([
    { items: [] },
    { items: [{ id: 7, type: 'Contact', createdDate: 123, additionalInfo: { noteActions: [] } }] },
  ])(
    'consumes a Bullhorn task including empty matches %#', async ({ items }) => {
      const phone = '+14155556010';
      seedStorage({
        [`tempContactMatchTask-${phone}`]: items,
        [`rc-crm-search-contact-${phone}`]: items.length ? [{ id: 7, type: 'Lead' }] : [],
      });
      const { handler, util, contactCore } = await loadMatchHandler(
        '../../src/eventHandlers/rc-post-message-request/contacts/match.ts',
      );
      await handler.onEvent({
        data: { requestId: 'match', body: { phoneNumbers: [phone] } },
        manifest: manifest(), platformName: 'bullhorn',
      });
      expect(contactCore.getContact).not.toHaveBeenCalled();
      expect(readStorage()[`tempContactMatchTask-${phone}`]).toBeUndefined();
      expect(util.responseMessage).toHaveBeenCalledWith('match', { data: {
        [phone]: items.length ? [
          expect.objectContaining({ id: 7, contactType: 'Lead' }),
          expect.objectContaining({ id: 7, contactType: 'Contact', createdDate: 123, additionalInfo: { noteActions: [] } }),
        ] : [],
      } });
    },
  );

  it.each([
    { status: 400, data: 'Please go to Settings and authorize CRM platform' },
    { status: 401, data: { errorCode: 'CRM_SESSION_REVOKED', returnMessage: {
      message: 'User session expired. Please connect again.', messageType: 'warning', ttl: 5000,
    } } },
  ])('replies once and schedules remaining numbers after HTTP $status', async (response) => {
    const { handler, util } = await loadMatchHandler(
      '../../src/eventHandlers/rc-post-message-request/contacts/match.ts',
      { contactCore: { getContact: vi.fn().mockRejectedValue({ response }) } },
    );
    const remaining = ['+16505550200', '+16505550300'];
    await handler.onEvent({
      manifest: manifest(),
      platformName: 'bullhorn',
      data: { requestId: 'failed-match', body: { triggerFrom: 'manual', phoneNumbers: ['+16505550100', ...remaining] } },
    });

    expect(util.showNotification).toHaveBeenCalledWith(expect.objectContaining({
      level: 'warning',
      message: typeof response.data === 'string' ? 'notifications.warning.connectToCrm' : response.data.returnMessage.message,
    }));
    expect(util.responseMessage).toHaveBeenCalledExactlyOnceWith('failed-match', { data: {} });
    expect(getWidgetPostMessages().map(entry => entry.message)).toEqual([
      { type: 'rc-adapter-trigger-contact-match', phoneNumbers: remaining },
      { type: 'rc-post-message-response', responseId: 'failed-match', response: { data: {} } },
    ]);
  });

  it('matches the first direct number and triggers remaining phone matches', async () => {
    const { handler, contactCore, util } = await loadMatchHandler(
      '../../src/eventHandlers/rc-post-message-request/contacts/match.ts',
    );

    await handler.onEvent({
      data: {
        requestId: 'request-2',
        body: {
          phoneNumbers: ['+16505550100', '+16505550200'],
          triggerFrom: 'auto',
        },
      },
      manifest: manifest(),
      platformName: 'salesforce',
    });

    expect(contactCore.getContact).toHaveBeenCalledWith(expect.objectContaining({
      phoneNumber: '+16505550100',
      isFromManual: false,
      isExtensionNumber: false,
      isForceRefresh: true,
      isToTriggerContactMatch: false,
    }));
    expect(util.responseMessage).toHaveBeenCalledWith('request-2', {
      data: {
        '+16505550100': [
          expect.objectContaining({
            id: 'contact-1',
            contactType: 'Lead',
            mostRecentActivityDate: '2026-07-03',
          }),
        ],
      },
    });
    expect(getWidgetPostMessages()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        message: {
          type: 'rc-adapter-trigger-contact-match',
          phoneNumbers: ['+16505550200'],
        },
      }),
    ]));
  });

  it('skips manual extension-number contact matches when extension logging is disabled', async () => {
    const { handler, contactCore, util } = await loadMatchHandler(
      '../../src/eventHandlers/rc-post-message-request/contacts/match.ts',
      {
        contactCore: {
          getContact: vi.fn(async () => ({
            matched: false,
            returnMessage: {
              messageType: 'warning',
              message: 'No contact',
              ttl: 3000,
              details: ['Try another number'],
            },
            contactInfo: [],
          })),
        },
      },
    );

    await handler.onEvent({
      data: {
        requestId: 'request-3',
        body: {
          phoneNumbers: ['101'],
          triggerFrom: 'manual',
        },
      },
      manifest: manifest(),
      platformName: 'salesforce',
    });

    expect(contactCore.getContact).not.toHaveBeenCalled();
    expect(util.responseMessage).toHaveBeenCalledWith('request-3', { data: {} });
  });

  it('matches manual extension numbers and shows the CRM no-match warning when enabled', async () => {
    seedStorage({
      userSettings: {
        allowExtensionNumberLogging: { value: true },
      },
    });
    const { handler, contactCore, util } = await loadMatchHandler(
      '../../src/eventHandlers/rc-post-message-request/contacts/match.ts',
      {
        contactCore: {
          getContact: vi.fn(async () => ({
            matched: false,
            returnMessage: {
              messageType: 'warning',
              message: 'No contact',
              ttl: 3000,
              details: ['Try another number'],
            },
            contactInfo: [],
          })),
        },
      },
    );

    await handler.onEvent({
      data: {
        requestId: 'request-4',
        body: {
          phoneNumbers: ['101'],
          triggerFrom: 'manual',
        },
      },
      manifest: manifest(),
      platformName: 'salesforce',
    });

    expect(contactCore.getContact).toHaveBeenCalledWith(expect.objectContaining({
      phoneNumber: '101',
      isFromManual: true,
      isExtensionNumber: true,
    }));
    expect(util.showNotification).toHaveBeenCalledWith({
      level: 'warning',
      message: 'No contact',
      ttl: 3000,
      details: ['Try another number'],
    });
  });

  it('matches call logs from local storage, online logs, queue warnings, and one-time preparation status', async () => {
    seedStorage({
      userSettings: {
        oneTimeLog: { value: true },
      },
      'rc-crm-call-log-local-session': {
        contact: { id: 'local-contact' },
      },
      'is-call-queue-queue-session': {
        isQueue: true,
        warning: 'Answered by someone else',
      },
      'call-log-data-ready-pending-session': {
        isReady: false,
      },
    });
    const { handler, logCore, util } = await loadMatchHandler(
      '../../src/eventHandlers/rc-post-message-request/callLogger/match/index.ts',
      {
        logCore: {
          getLog: vi.fn(async () => ({
            successful: true,
            callLogs: [
              {
                sessionId: 'online-session',
                matched: true,
                telephonySessionId: 'telephony-1',
                logId: 'log-1',
                contact: { id: 'online-contact' },
              },
              {
                sessionId: 'queue-session',
                matched: false,
              },
              {
                sessionId: 'pending-session',
                matched: false,
              },
            ],
          })),
          getCachedNote: vi.fn(async ({ sessionId }) => (sessionId === 'online-session' ? 'cached note' : '')),
          updateLog: vi.fn(async () => {}),
        },
      },
    );

    await handler.onEvent({
      data: {
        requestId: 'request-5',
        body: {
          sessionIds: ['local-session', 'online-session', 'queue-session', 'pending-session'],
        },
      },
      manifest: manifest(),
      platformName: 'salesforce',
    });

    expect(logCore.getLog).toHaveBeenCalledWith({
      serverUrl: 'https://server.example',
      logType: 'Call',
      sessionIds: 'online-session,queue-session,pending-session',
      requireDetails: false,
    });
    expect(logCore.updateLog).toHaveBeenCalledWith({
      serverUrl: 'https://server.example',
      logType: 'Call',
      telephonySessionId: 'telephony-1',
      sessionId: 'online-session',
      note: 'cached note',
    });
    expect(readStorage()['rc-crm-call-log-online-session']).toEqual({
      logId: 'log-1',
      contact: { id: 'online-contact' },
    });
    expect(util.responseMessage).toHaveBeenCalledWith('request-5', {
      data: {
        'local-session': [{ id: 'local-session', note: '', contact: { id: 'local-contact' } }],
        'online-session': [{ id: 'online-session', note: 'cached note' }],
        'queue-session': [
          {
            type: 'status',
            status: 'failed',
            message: 'Answered by someone else',
          },
        ],
        'pending-session': [
          {
            type: 'status',
            status: 'failed',
            message: 'preparing data...',
          },
        ],
      },
    });
  });

  it('shows preparing data status for auto activity completion when one-time logging is off', async () => {
    seedStorage({
      userSettings: {
        oneTimeLog: { value: false },
        redtailActivityCompletionMode: { value: 'autoWhenAllDataAvailable' },
      },
      'call-log-data-ready-pending-activity-session': {
        isReady: false,
        autoReady: false,
        manualReady: false,
      },
    });
    const { handler, util } = await loadMatchHandler(
      '../../src/eventHandlers/rc-post-message-request/callLogger/match/index.ts',
      {
        userCore: {
          getOneTimeLogSetting: vi.fn(() => ({ value: false })),
        },
        logCore: {
          getLog: vi.fn(async () => ({
            successful: true,
            callLogs: [
              {
                sessionId: 'pending-activity-session',
                matched: false,
              },
            ],
          })),
        },
      },
    );

    await handler.onEvent({
      data: {
        requestId: 'request-activity-preparing',
        body: {
          sessionIds: ['pending-activity-session'],
        },
      },
      manifest: manifest(),
      platform: { supportActivityCompletion: true },
    });

    expect(util.responseMessage).toHaveBeenCalledWith('request-activity-preparing', {
      data: {
        'pending-activity-session': [
          {
            type: 'status',
            status: 'failed',
            message: 'preparing data...',
          },
        ],
      },
    });
  });

  it('skips the readiness gate for manual activity completion when one-time logging is off', async () => {
    seedStorage({
      userSettings: {
        oneTimeLog: { value: false },
        redtailActivityCompletionMode: { value: 'manual' },
      },
      'call-log-data-ready-pending-activity-session': {
        isReady: false,
        autoReady: false,
        manualReady: false,
      },
    });
    const { handler, util } = await loadMatchHandler(
      '../../src/eventHandlers/rc-post-message-request/callLogger/match/index.ts',
      {
        userCore: {
          getOneTimeLogSetting: vi.fn(() => ({ value: false })),
        },
        logCore: {
          getLog: vi.fn(async () => ({
            successful: true,
            callLogs: [
              {
                sessionId: 'pending-activity-session',
                matched: false,
              },
            ],
          })),
        },
      },
    );

    await handler.onEvent({
      data: {
        requestId: 'request-activity-manual',
        body: {
          sessionIds: ['pending-activity-session'],
        },
      },
      manifest: manifest(),
      platform: { supportActivityCompletion: true },
    });

    expect(util.responseMessage).toHaveBeenCalledWith('request-activity-manual', {
      data: {},
    });
  });

  it('recovers a stuck one-time call from complete adapter data', async () => {
    seedStorage({
      userSettings: {
        oneTimeLog: { value: true },
      },
      'call-log-data-ready-recovered-session': {
        isReady: false,
      },
    });
    vi.mocked(RCAdapter.getCallLog!).mockResolvedValue({
      call: {
        sessionId: 'recovered-session',
        startTime: '2026-08-21T01:00:00.000Z',
        duration: 42,
        direction: 'Outbound',
        result: 'Completed',
        from: { extensionNumber: '101' },
        to: { phoneNumber: '+16505550100' },
      },
    });
    const { handler, util } = await loadMatchHandler(
      '../../src/eventHandlers/rc-post-message-request/callLogger/match/index.ts',
    );

    await handler.onEvent({
      data: {
        requestId: 'request-recovery',
        body: {
          sessionIds: ['recovered-session'],
        },
      },
      manifest: manifest(),
    });

    expect(RCAdapter.getCallLog).toHaveBeenCalledWith({ sessionId: 'recovered-session' });
    expect(readStorage()['call-log-data-ready-recovered-session']).toMatchObject({
      isReady: false,
      autoReady: false,
      manualReady: true,
      reason: 'complete-data-fallback',
    });
    expect(util.responseMessage).toHaveBeenCalledWith('request-recovery', { data: {} });
  });
});

describe('Bullhorn UIF widget matcher', () => {
  uif.setupCalls();
  it('isolates legacy and replaced matches and reports failed reads as unavailable', async () => {
    seedStorage({ 'rc-crm-call-log-s1': { contact: { id: 'legacy' } } });
    const getLog = vi.fn()
      .mockResolvedValueOnce({ successful: true, callLogs: [{ sessionId: 's1', matched: true, logId: '801' }] })
      .mockResolvedValueOnce({ successful: false, callLogs: [] });
    const { handler, util } = await loadMatchHandler('../../src/eventHandlers/rc-post-message-request/callLogger/match/index.ts',
      { logCore: { getLog } });
    const event = { manifest: uif.manifest, data: { requestId: 'request', body: { sessionIds: ['s1'] } } };
    await handler.onEvent(event);
    await handler.onEvent(event);
    expect(getLog).toHaveBeenCalledTimes(1);
    expect(readStorage()['rc-crm-call-log-s1'].contact.id).toBe('legacy');
    seedStorage({ bullhornUifSession: { ...uif.session, id: 'B' } });
    await handler.onEvent(event);
    expect(getLog).toHaveBeenCalledTimes(2);
    expect(util.responseMessage).toHaveBeenLastCalledWith('request', { data: { s1: [expect.objectContaining({ status: 'failed' })] } });
  });
});
