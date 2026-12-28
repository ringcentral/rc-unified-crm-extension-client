import * as uif from '../helpers/bullhornCalls';
import userCore from '../../src/core/user.ts';
import logCore from '../../src/core/log.ts';
import dispositionCore from '../../src/core/disposition.ts';
import contactCore from '../../src/core/contact.ts';
import logUtil from '../../src/lib/logUtil.ts';
import { showNotification, getRcAccessToken, refreshRCToken } from '../../src/lib/util.ts';
import { loadModule } from '../helpers/loadModule';
import { getWidgetPostMessages } from '../setup/widgetFrameMock';
import { seedStorage } from '../setup/storageHelpers';

const { getMessageByUriMock } = vi.hoisted(() => ({
  getMessageByUriMock: vi.fn(),
}));

vi.mock('../../src/core/user.ts', () => ({
  default: {
    getEnableRetroCallLogSync: vi.fn(() => ({ value: true })),
    getAutoLogCallSetting: vi.fn(() => ({ value: true })),
    getOneTimeLogSetting: vi.fn(() => ({ value: false })),
  },
}));

vi.mock('../../src/core/log.ts', () => ({
  default: {
    getCachedNote: vi.fn(async () => 'cached note'),
    getLog: vi.fn(),
    addLog: vi.fn(),
    updateLog: vi.fn(),
  },
}));

vi.mock('../../src/core/disposition.ts', () => ({
  default: {
    upsertDisposition: vi.fn(),
  },
}));

vi.mock('../../src/core/contact.ts', () => ({
  default: {
    getContact: vi.fn(),
  },
}));

vi.mock('../../src/lib/logUtil.ts', () => ({
  default: {
    getLogConflictInfo: vi.fn(),
  },
}));

vi.mock('../../src/lib/util.ts', () => ({
  showNotification: vi.fn(async () => 'notification-id'),
  isObjectEmpty: vi.fn((obj) => !obj || Object.keys(obj).length === 0),
  getRcAccessToken: vi.fn(() => 'rc-access-token'),
  refreshRCToken: vi.fn(async () => {}),
}));

vi.mock('../../src/lib/rcAPI.ts', () => ({
  RcAPI: class {
    getMessageByUri = getMessageByUriMock;
  },
}));

async function loadLogService() {
  vi.resetModules();
  return loadModule('../../src/service/logService.ts');
}

describe('logService', () => {
  it('does not run retro auto-log when the user disabled retro sync', async () => {
    seedStorage({ userSettings: {} });
    vi.mocked(userCore.getEnableRetroCallLogSync).mockReturnValueOnce({
      value: false,
      readOnly: false,
      readOnlyReason: '',
    });
    const service = await loadLogService();

    await service.retroAutoCallLog({
      manifest: { serverUrl: 'https://server.example' },
      platformName: 'salesforce',
      platform: { name: 'salesforce' },
    });

    expect(RCAdapter.getUnloggedCalls).not.toHaveBeenCalled();
  });

  it('retro auto-logs matched unresolved calls and upserts disposition when supported', async () => {
    seedStorage({
      userSettings: {},
      implementedInterfaces: { upsertCallDisposition: true },
    });
    vi.mocked(RCAdapter.getUnloggedCalls!).mockResolvedValueOnce({
      calls: [
        {
          sessionId: 'session-1',
          direction: 'Inbound',
          from: { phoneNumber: '16505550100' },
          to: { phoneNumber: '18005550100' },
        },
      ],
      hasMore: false,
    });
    vi.mocked(contactCore.getContact).mockResolvedValueOnce({
      matched: true,
      contactInfo: [{ id: 'contact-1', name: 'Jane', type: 'Lead' }],
    });
    vi.mocked(logUtil.getLogConflictInfo).mockResolvedValueOnce({
      hasConflict: false,
      autoSelectAdditionalSubmission: { disposition: 'Demo' },
    });
    vi.mocked(logCore.getLog).mockResolvedValueOnce({
      callLogs: [{ sessionId: 'session-1', matched: false }],
    });
    const service = await loadLogService();

    await service.retroAutoCallLog({
      manifest: { serverUrl: 'https://server.example' },
      platformName: 'salesforce',
      platform: { name: 'salesforce' },
    });

    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
      serverUrl: 'https://server.example',
      logType: 'Call',
      contactId: 'contact-1',
      contactType: 'Lead',
      contactName: 'Jane',
      additionalSubmission: { disposition: 'Demo' },
      isShowNotification: false,
    }));
    expect(dispositionCore.upsertDisposition).toHaveBeenCalledWith({
      serverUrl: 'https://server.example',
      logType: 'Call',
      sessionId: 'session-1',
      dispositions: {
        disposition: 'Demo',
        note: 'cached note',
      },
      rcAdditionalSubmission: {},
    });
    expect(showNotification).toHaveBeenCalledWith({
      level: 'success',
      message: 'Historical call syncing finished. 1 call(s) synced.',
      ttl: 5000,
    });
  });

  it('forces call-log matcher check when server-side logging is enabled and CRM is authed', async () => {
    seedStorage({
      crmAuthed: true,
      userSettings: {
        serverSideLogging: {
          enable: true,
        },
      },
    });
    vi.mocked(RCAdapter.getUnloggedCalls!).mockResolvedValueOnce({
      calls: [{ sessionId: 'session-1' }, { sessionId: 'session-2' }],
      hasMore: false,
    });
    const service = await loadLogService();

    await service.forceCallLogMatcherCheck();

    expect(getWidgetPostMessages()).toContainEqual({
      message: {
        type: 'rc-adapter-trigger-call-logger-match',
        sessionIds: ['session-1', 'session-2'],
      },
      targetOrigin: '*',
    });
  });

  it('syncs call data with recording download link when recording is ready', async () => {
    const service = await loadLogService();

    await service.syncCallData({
      serverUrl: 'https://server.example',
      dataBody: {
        call: {
          sessionId: 'session-1',
          telephonySessionId: 'telephony-1',
          recording: {
            link: 'https://recording.example/play',
            contentUri: 'https://recording.example/content',
          },
          startTime: '2026-07-02T09:00:00Z',
          duration: 60,
          result: 'Call connected',
          direction: 'Inbound',
          from: { phoneNumber: '16505550100' },
          to: { phoneNumber: '18005550100' },
        },
        aiNote: 'AI note',
        transcript: 'Transcript',
      },
    });

    expect(getRcAccessToken).toHaveBeenCalled();
    expect(logCore.updateLog).toHaveBeenCalledWith(expect.objectContaining({
      serverUrl: 'https://server.example',
      logType: 'Call',
      telephonySessionId: 'telephony-1',
      sessionId: 'session-1',
      recordingLink: 'https://recording.example/play',
      recordingDownloadLink: 'https://recording.example/content?accessToken=rc-access-token',
      note: 'cached note',
      aiNote: 'AI note',
      transcript: 'Transcript',
    }));
  });

  it('syncs a linked voicemail as a canonical media-reader link', async () => {
    vi.mocked(logCore.updateLog).mockClear();
    getMessageByUriMock.mockResolvedValueOnce({
      id: 456,
      attachments: [{
        type: 'AudioRecording',
        uri: 'https://media.ringcentral.com/restapi/v1.0/account/1/extension/2/message-store/456/content/456',
      }],
    });
    const service = await loadLogService();

    await service.syncCallData({
      serverUrl: 'https://server.example',
      dataBody: {
        call: {
          sessionId: 'session-voicemail',
          direction: 'Inbound',
          from: { phoneNumber: '16505550100' },
          to: { phoneNumber: '18005550100' },
          message: {
            id: '456',
            type: 'VoiceMail',
            uri: 'https://platform.ringcentral.com/restapi/v1.0/account/1/extension/2/message-store/456',
          },
        },
      },
    });

    expect(getMessageByUriMock).toHaveBeenCalledWith({
      uri: 'https://platform.ringcentral.com/restapi/v1.0/account/1/extension/2/message-store/456',
      rcAccessToken: 'rc-access-token',
    });
    expect(refreshRCToken).toHaveBeenCalled();
    expect(logCore.updateLog).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'session-voicemail',
      voicemailMessageId: '456',
      voicemailLink: 'https://ringcentral.github.io/ringcentral-media-reader/?media=https%3A%2F%2Fmedia.ringcentral.com%2Frestapi%2Fv1.0%2Faccount%2F1%2Fextension%2F2%2Fmessage-store%2F456%2Fcontent%2F456',
    }));
  });

  it('continues checking after the legacy max-attempt counter is exhausted and stays quiet when there are no calls', async () => {
    seedStorage({
      retroAutoCallLogMaxAttempt: 0,
    });
    vi.mocked(RCAdapter.getUnloggedCalls!).mockReset().mockResolvedValueOnce({
      calls: [],
      hasMore: false,
    });
    vi.mocked(showNotification).mockClear();
    const service = await loadLogService();

    await service.retroAutoCallLog({
      manifest: { serverUrl: 'https://server.example' },
      platformName: 'salesforce',
      platform: { name: 'salesforce' },
    });

    expect(RCAdapter.getUnloggedCalls).toHaveBeenCalledWith(50, 1);
    expect(showNotification).not.toHaveBeenCalled();
  });

  it('skips retro calls that are unmatched, conflicted, or already matched', async () => {
    seedStorage({
      userSettings: {},
      retroAutoCallLogNotificationId: 'existing-notification',
    });
    vi.mocked(contactCore.getContact).mockReset();
    vi.mocked(logUtil.getLogConflictInfo).mockReset();
    vi.mocked(logCore.getLog).mockReset();
    vi.mocked(logCore.addLog).mockClear();
    vi.mocked(showNotification).mockClear();
    vi.mocked(RCAdapter.getUnloggedCalls!).mockReset().mockResolvedValueOnce({
      calls: [
        {
          sessionId: 'session-unmatched',
          direction: 'Outbound',
          from: { phoneNumber: '16505550100' },
          to: { phoneNumber: '18005550100' },
        },
        {
          sessionId: 'session-conflict',
          direction: 'Inbound',
          from: { phoneNumber: '16505550200' },
          to: { phoneNumber: '18005550200' },
        },
        {
          sessionId: 'session-existing',
          direction: 'Outbound',
          from: { phoneNumber: '16505550300' },
          to: { phoneNumber: '18005550300' },
        },
      ],
      hasMore: true,
    });
    vi.mocked(contactCore.getContact)
      .mockResolvedValueOnce({
        matched: false,
        contactInfo: [],
      })
      .mockResolvedValueOnce({
        matched: true,
        contactInfo: [{ id: 'contact-2', name: 'Conflict Contact', type: 'Lead' }],
      })
      .mockResolvedValueOnce({
        matched: true,
        contactInfo: [{ id: 'contact-3', name: 'Existing Contact', type: 'Lead' }],
      });
    vi.mocked(logUtil.getLogConflictInfo)
      .mockResolvedValueOnce({
        hasConflict: true,
        autoSelectAdditionalSubmission: {},
      })
      .mockResolvedValueOnce({
        hasConflict: false,
        autoSelectAdditionalSubmission: {},
      });
    vi.mocked(logCore.getLog).mockResolvedValueOnce({
      callLogs: [{ sessionId: 'session-existing', matched: true }],
    });
    const service = await loadLogService();

    await service.retroAutoCallLog({
      manifest: { serverUrl: 'https://server.example' },
      platformName: 'salesforce',
      platform: { name: 'salesforce' },
    });

    expect(contactCore.getContact).toHaveBeenNthCalledWith(1, expect.objectContaining({
      phoneNumber: '18005550100',
    }));
    expect(logCore.addLog).not.toHaveBeenCalled();
    expect(showNotification).not.toHaveBeenCalled();
    expect(getWidgetPostMessages()).toContainEqual({
      message: {
        type: 'rc-adapter-trigger-call-logger-match',
        sessionIds: ['session-existing'],
      },
      targetOrigin: '*',
    });
  });

  it('does not force call-log matcher check when server-side logging or CRM auth is off', async () => {
    seedStorage({
      crmAuthed: false,
      userSettings: {
        serverSideLogging: {
          enable: true,
        },
      },
    });
    vi.mocked(RCAdapter.getUnloggedCalls!).mockReset();
    const service = await loadLogService();

    await service.forceCallLogMatcherCheck();

    expect(RCAdapter.getUnloggedCalls).not.toHaveBeenCalled();
  });

  it('syncs call data without recording fields when no recording link is ready', async () => {
    vi.mocked(logCore.updateLog).mockClear();
    const service = await loadLogService();

    await service.syncCallData({
      serverUrl: 'https://server.example',
      dataBody: {
        call: {
          sessionId: 'session-no-recording',
          direction: 'Outbound',
          from: { phoneNumber: '16505550100' },
          to: { phoneNumber: '18005550100' },
        },
      },
    });

    expect(logCore.updateLog).toHaveBeenCalledWith(expect.objectContaining({
      serverUrl: 'https://server.example',
      logType: 'Call',
      sessionId: 'session-no-recording',
      note: 'cached note',
      direction: 'Outbound',
    }));
    expect(logCore.updateLog).toHaveBeenCalledWith(expect.not.objectContaining({
      recordingLink: expect.anything(),
    }));
  });
});

describe('Bullhorn UIF sync', () => {
  uif.setupCalls();

  it('enriches the saved call without overwriting manual text or generating download credentials', async () => {
    const service = await loadLogService();
    const call = { sessionId: 's1', telephonySessionId: 't1', duration: 180, recording: { link: 'media', contentUri: 'uri' } };
    await service.syncCallData({ serverUrl: uif.manifest.serverUrl, dataBody: { call } });
    expect(logCore.updateLog).toHaveBeenCalledWith(expect.objectContaining({
      callSession: { owner: '123', id: 'A', origin: uif.origin }, sessionId: 's1', recordingLink: 'media', duration: 180,
    }));
    expect(logCore.getCachedNote).not.toHaveBeenCalled();
    expect(getRcAccessToken).not.toHaveBeenCalled();
  });

  const retroOptions = { manifest: uif.manifest, platformName: 'bullhorn', platform: uif.platform };
  const candidate = { sessionId: 's1', telephonySessionId: 't1', direction: 'Inbound', from: { phoneNumber: '1234567890' } };

  it('does not scan when suppressed or when the scheduled session was replaced', async () => {
    const service = await loadLogService();
    vi.mocked(userCore.getAutoLogCallSetting).mockReturnValueOnce({ value: false, readOnly: true, readOnlyReason: '' });
    await service.retroAutoCallLog(retroOptions);
    await service.retroAutoCallLog({ ...retroOptions, callSession: { ...uif.session, id: 'old' } });
    expect(RCAdapter.getUnloggedCalls).not.toHaveBeenCalled();
  });

  it('abandons retro work after a session switch during contact lookup', async () => {
    const service = await loadLogService();
    vi.mocked(RCAdapter.getUnloggedCalls!).mockResolvedValueOnce({ calls: [candidate], hasMore: false });
    vi.mocked(contactCore.getContact).mockImplementationOnce(async () => {
      seedStorage({ bullhornUifSession: { ...uif.session, id: 'B' } });
      return { matched: true, contactInfo: [{ id: 701 }] };
    });
    await service.retroAutoCallLog(retroOptions);
    expect(contactCore.getContact).toHaveBeenCalled();
    expect(logCore.getCachedNote).not.toHaveBeenCalled();
    expect(logCore.addLog).not.toHaveBeenCalled();
  });

  it('skips filtered candidates and stops after ten confirmed retro creates', async () => {
    const service = await loadLogService();
    const calls = [
      { ...candidate, from: { phoneNumber: '101' } },
      { ...candidate, result: 'Missed', queueCall: true },
      { ...candidate, sessionId: 't1' },
      ...Array.from({ length: 13 }, (_, i) => ({ ...candidate, sessionId: 'call-' + i, telephonySessionId: 'tel-' + i })),
    ];
    vi.mocked(RCAdapter.getUnloggedCalls!).mockResolvedValueOnce({ calls, hasMore: true });
    for (let i = 0; i < 12; i++) {
      vi.mocked(contactCore.getContact).mockResolvedValueOnce({ matched: true, contactInfo: [{ id: 'createNewContact' }, { id: 701 }] });
      vi.mocked(logUtil.getLogConflictInfo).mockResolvedValueOnce({ hasConflict: false, autoSelectAdditionalSubmission: {} });
      vi.mocked(logCore.getLog).mockResolvedValueOnce({ successful: true, callLogs: [{ sessionId: 'call-' + i, matched: i === 0 }] });
      if (i) vi.mocked(logCore.addLog).mockResolvedValueOnce(i !== 1);
    }
    await service.retroAutoCallLog(retroOptions);
    expect(RCAdapter.getUnloggedCalls).toHaveBeenCalledExactlyOnceWith(50, 1);
    expect(logCore.addLog).toHaveBeenCalledTimes(11);
    expect(logCore.addLog).toHaveBeenLastCalledWith(expect.objectContaining({ logInfo: calls[14], contactId: 701 }));
    expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('10 call(s)') }));
  });

  it('does not count or disposition a rejected retro create', async () => {
    const service = await loadLogService();
    vi.mocked(RCAdapter.getUnloggedCalls!).mockResolvedValueOnce({ calls: [
      { sessionId: 's1', direction: 'Inbound', from: { phoneNumber: '1234567890' } },
    ], hasMore: false });
    vi.mocked(contactCore.getContact).mockResolvedValueOnce({ matched: true, contactInfo: [{ id: 701 }] });
    vi.mocked(logUtil.getLogConflictInfo).mockResolvedValueOnce({ hasConflict: false, autoSelectAdditionalSubmission: { noteActions: 'Call' } });
    vi.mocked(logCore.getLog).mockResolvedValueOnce({ successful: true, callLogs: [{ sessionId: 's1', matched: false }] });
    vi.mocked(logCore.addLog).mockResolvedValueOnce(false);
    await service.retroAutoCallLog({ manifest: uif.manifest, platformName: 'bullhorn', platform: uif.platform });
    expect(logCore.addLog).toHaveBeenCalledTimes(1);
    expect(dispositionCore.upsertDisposition).not.toHaveBeenCalled();
    expect(showNotification).not.toHaveBeenCalled();
  });
});
