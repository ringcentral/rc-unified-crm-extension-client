import * as uif from '../helpers/bullhornCalls';
import axios from 'axios';
import { showNotification, getRcAccessToken, getRcCallLogIdentity, isObjectEmpty, refreshRCToken } from '../../src/lib/util.ts';
import { trackSyncCallLog, trackSyncMessageLog } from '../../src/lib/analytics.ts';
import { loadModule } from '../helpers/loadModule';
import { getWidgetPostMessages } from '../setup/widgetFrameMock';
import { readStorage, seedStorage } from '../setup/storageHelpers';

vi.mock('axios', () => ({
  default: {
    defaults: {
      headers: {
        common: {},
      },
    },
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
  },
}));

vi.mock('../../src/lib/util.ts', () => ({
  showNotification: vi.fn(),
  getRcAccessToken: vi.fn(() => 'rc-access-token'),
  getRcCallLogIdentity: vi.fn(async () => ({
    extensionNumber: '101',
    hashedExtensionId: 'hash-1',
  })),
  refreshRCToken: vi.fn(async () => {}),
  isObjectEmpty: vi.fn((obj) => !obj || Object.keys(obj).length === 0),
}));

vi.mock('../../src/lib/analytics.ts', () => ({
  trackSyncCallLog: vi.fn(),
  trackSyncMessageLog: vi.fn(),
}));

vi.mock('../../src/i18n/index.ts', () => ({
  t: vi.fn((key) => key),
}));

async function loadLogCore() {
  vi.resetModules();
  return loadModule('../../src/core/log.ts');
}

describe('log core', () => {
  it('does not post a RingEX call log with a provisional session ID', async () => {
    seedStorage({ rcUnifiedCrmExtJwt: 'jwt-1' });
    const logCore = await loadLogCore();

    await logCore.addLog({
      serverUrl: 'https://server.example',
      logType: 'Call',
      logInfo: { sessionId: 's-live-call', telephonySessionId: 's-live-call' },
    });

    expect(showNotification).toHaveBeenCalledWith({
      level: 'warning',
      message: 'notifications.warning.provisionalCallSession',
      ttl: 3000,
    });
    expect(axios.post).not.toHaveBeenCalled();
  });

  it('creates call logs with recording download URL, merged additional submission, and matcher refresh', async () => {
    seedStorage({
      rcUnifiedCrmExtJwt: 'jwt-1',
      userSettings: {
        overridingPhoneNumberFormat: { value: 'format-1' },
      },
      rcAdditionalSubmission: {
        fromStorage: true,
      },
    });
    vi.mocked(axios.post).mockResolvedValueOnce({
      data: {
        successful: true,
        logId: 'log-1',
        returnMessage: { message: 'Call logged', messageType: 'success', ttl: 3000 },
      },
    });
    const logCore = await loadLogCore();
    const logInfo: Record<string, any> = {
      sessionId: 'session-1',
      recording: {
        contentUri: 'https://recording.example/content',
      },
    };

    await logCore.addLog({
      serverUrl: 'https://server.example',
      logType: 'Call',
      logInfo,
      isMain: true,
      subject: 'Call subject',
      note: 'Call note',
      aiNote: 'AI note',
      transcript: 'Transcript',
      contactId: 'contact-1',
      contactType: 'Lead',
      contactName: 'Jane Doe',
      additionalSubmission: { fromForm: true },
      activityCompletionReady: true,
    });

    expect(axios.post).toHaveBeenCalledWith('https://server.example/callLog', {
      logInfo: {
        sessionId: 'session-1',
        recording: {
          contentUri: 'https://recording.example/content',
          downloadUrl: 'https://recording.example/content?accessToken=rc-access-token',
        },
        customSubject: 'Call subject',
      },
      note: 'Call note',
      aiNote: 'AI note',
      transcript: 'Transcript',
      additionalSubmission: {
        fromForm: true,
        fromStorage: true,
      },
      overridingFormat: ['format-1'],
      contactId: 'contact-1',
      contactType: 'Lead',
      contactName: 'Jane Doe',
      extensionNumber: '101',
      hashedExtensionId: 'hash-1',
      activityCompletionReady: true,
    });
    expect(trackSyncCallLog).toHaveBeenCalledWith({ hasNote: true });
    expect(readStorage()['rc-crm-call-log-session-1']).toEqual({
      contact: { id: 'contact-1' },
      logId: 'log-1',
    });
    expect(getWidgetPostMessages()).toContainEqual({
      message: {
        type: 'rc-adapter-trigger-call-logger-match',
        sessionIds: ['session-1'],
      },
      targetOrigin: '*',
    });
  });

  it('includes a linked voicemail media-reader URL in the create call-log payload', async () => {
    seedStorage({
      rcUnifiedCrmExtJwt: 'jwt-1',
      userSettings: {},
    });
    vi.mocked(axios.get).mockResolvedValueOnce({
      data: {
        id: 456,
        attachments: [{
          type: 'AudioRecording',
          uri: 'https://media.ringcentral.com/restapi/v1.0/account/1/extension/2/message-store/456/content/456',
        }],
      },
    });
    vi.mocked(axios.post).mockResolvedValueOnce({
      data: {
        successful: true,
        logId: 'log-voicemail',
      },
    });
    const logCore = await loadLogCore();

    await logCore.addLog({
      serverUrl: 'https://server.example',
      logType: 'Call',
      logInfo: {
        sessionId: 'session-voicemail',
        message: {
          id: '456',
          type: 'VoiceMail',
          uri: 'https://platform.ringcentral.com/restapi/v1.0/account/1/extension/2/message-store/456',
        },
      },
      note: '',
      additionalSubmission: {},
      isShowNotification: false,
    });

    expect(axios.get).toHaveBeenCalledWith(
      'https://platform.ringcentral.com/restapi/v1.0/account/1/extension/2/message-store/456',
      { headers: { Authorization: 'Bearer rc-access-token' } },
    );
    expect(axios.post).toHaveBeenCalledWith(
      'https://server.example/callLog',
      expect.objectContaining({
        voicemailMessageId: '456',
        voicemailLink: 'https://ringcentral.github.io/ringcentral-media-reader/?media=https%3A%2F%2Fmedia.ringcentral.com%2Frestapi%2Fv1.0%2Faccount%2F1%2Fextension%2F2%2Fmessage-store%2F456%2Fcontent%2F456',
      }),
    );
    expect(refreshRCToken).toHaveBeenCalled();
  });

  it('creates message logs and stores conversation logging state', async () => {
    seedStorage({
      rcUnifiedCrmExtJwt: 'jwt-1',
      userSettings: {},
      rcAdditionalSubmission: { disposition: 'Demo' },
    });
    vi.mocked(axios.post).mockResolvedValueOnce({
      data: {
        successful: true,
        logIds: ['message-log-1'],
        returnMessage: { message: 'Message logged', messageType: 'success', ttl: 3000 },
      },
    });
    const logCore = await loadLogCore();
    const logInfo: Record<string, any> = {
      type: 'SMS',
      conversationLogId: 'conversation-1',
      messages: [
        { attachments: [{ type: 'MmsAttachment' }] },
      ],
    };

    await logCore.addLog({
      serverUrl: 'https://server.example',
      logType: 'Message',
      logInfo,
      isMain: true,
      contactId: 'contact-1',
      contactType: 'Lead',
      contactName: 'Jane Doe',
      additionalSubmission: {},
    });

    expect(logInfo.rcAccessToken).toBe('rc-access-token');
    expect(axios.post).toHaveBeenCalledWith('https://server.example/messageLog', {
      logInfo,
      additionalSubmission: { disposition: 'Demo' },
      overridingFormat: [],
      contactId: 'contact-1',
      contactType: 'Lead',
      contactName: 'Jane Doe',
    });
    expect(trackSyncMessageLog).toHaveBeenCalled();
    expect(readStorage()).toMatchObject({
      'rc-crm-conversation-pref-conversation-1': {
        contact: {
          id: 'contact-1',
          type: 'Lead',
          name: 'Jane Doe',
        },
        additionalSubmission: { disposition: 'Demo' },
      },
      'rc-crm-conversation-log-conversation-1': { logged: true },
    });
  });

  it('warns instead of logging when CRM JWT is missing', async () => {
    const logCore = await loadLogCore();

    await logCore.addLog({
      serverUrl: 'https://server.example',
      logType: 'Call',
      logInfo: { sessionId: 'session-1' },
    });

    expect(axios.post).not.toHaveBeenCalled();
    expect(showNotification).toHaveBeenCalledWith({
      level: 'warning',
      message: 'notifications.warning.connectToCrm',
      ttl: 3000,
    });
  });

  it('uses pending recording placeholders and reports unsuccessful call log responses', async () => {
    seedStorage({
      rcUnifiedCrmExtJwt: 'jwt-1',
      [`rec-link-session-2`]: {
        contentUri: 'https://recording.example/pending',
        status: 'pending',
      },
    });
    vi.mocked(axios.post).mockResolvedValueOnce({
      data: {
        successful: false,
        returnMessage: {
          message: 'Call log failed',
          messageType: 'warning',
          ttl: 4000,
          details: 'CRM rejected the request',
        },
      },
    });
    const logCore = await loadLogCore();
    const logInfo: Record<string, any> = {
      sessionId: 'session-2',
    };

    await logCore.addLog({
      serverUrl: 'https://server.example',
      logType: 'Call',
      logInfo,
      note: '',
      contactId: 'contact-2',
      additionalSubmission: {},
    });

    expect(logInfo.recording).toEqual({
      contentUri: 'https://recording.example/pending',
      status: 'pending',
    });
    expect(trackSyncCallLog).not.toHaveBeenCalled();
    expect(showNotification).toHaveBeenCalledWith({
      level: 'warning',
      message: 'Call log failed',
      ttl: 4000,
      details: 'CRM rejected the request',
    });
    expect(readStorage()['rc-crm-call-log-session-2']).toBeUndefined();
    expect(getWidgetPostMessages()).toContainEqual({
      message: {
        type: 'rc-adapter-trigger-call-logger-match',
        sessionIds: ['session-2'],
      },
      targetOrigin: '*',
    });
  });

  it('uses fallback call-log notifications and all overriding phone formats', async () => {
    seedStorage({
      rcUnifiedCrmExtJwt: 'jwt-1',
      userSettings: {
        overridingPhoneNumberFormat2: { value: 'format-2' },
        overridingPhoneNumberFormat3: { value: 'format-3' },
      },
    });
    vi.mocked(axios.post).mockResolvedValueOnce({
      data: {
        successful: true,
        logId: 'log-3',
      },
    });
    const logCore = await loadLogCore();

    await logCore.addLog({
      serverUrl: 'https://server.example',
      logType: 'Call',
      logInfo: { sessionId: 'session-3' },
      note: '',
      contactId: 'contact-3',
      additionalSubmission: {},
    });

    expect(axios.post).toHaveBeenCalledWith('https://server.example/callLog', expect.objectContaining({
      overridingFormat: ['format-2', 'format-3'],
    }));
    expect(trackSyncCallLog).toHaveBeenCalledWith({ hasNote: false });
    expect(showNotification).toHaveBeenCalledWith({
      level: 'success',
      message: 'notifications.success.callLogAdded',
      ttl: 3000,
      details: undefined,
    });
  });

  it('uses fallback unsuccessful call-log notifications and can suppress them', async () => {
    seedStorage({ rcUnifiedCrmExtJwt: 'jwt-1' });
    vi.mocked(axios.post)
      .mockResolvedValueOnce({
        data: {
          successful: false,
        },
      })
      .mockResolvedValueOnce({
        data: {
          successful: false,
        },
      });
    const logCore = await loadLogCore();

    await logCore.addLog({
      serverUrl: 'https://server.example',
      logType: 'Call',
      logInfo: { sessionId: 'session-4' },
      additionalSubmission: {},
    });
    expect(showNotification).toHaveBeenCalledWith({
      level: 'warning',
      message: 'notifications.warning.callLogFailed',
      ttl: 3000,
      details: undefined,
    });

    vi.mocked(showNotification).mockClear();
    await logCore.addLog({
      serverUrl: 'https://server.example',
      logType: 'Call',
      logInfo: { sessionId: 'session-5' },
      additionalSubmission: {},
      isShowNotification: false,
    });
    expect(showNotification).not.toHaveBeenCalled();
  });

  it('gets and updates call logs with RingCentral identity fields', async () => {
    seedStorage({ rcUnifiedCrmExtJwt: 'jwt-1' });
    vi.mocked(axios.get).mockResolvedValueOnce({
      data: {
        successful: true,
        logs: [{ sessionId: 'session-1' }],
        returnMessage: { messageType: 'success', message: 'Found', ttl: 3000 },
      },
    });
    vi.mocked(axios.patch).mockResolvedValueOnce({
      data: {
        returnMessage: { messageType: 'success', message: 'Updated', ttl: 3000 },
      },
    });
    const logCore = await loadLogCore();

    await expect(logCore.getLog({
      serverUrl: 'https://server.example',
      logType: 'Call',
      sessionIds: 'session-1',
      requireDetails: true,
    })).resolves.toEqual({
      successful: true,
      callLogs: [{ sessionId: 'session-1' }],
    });
    await logCore.updateLog({
      serverUrl: 'https://server.example',
      logType: 'Call',
      sessionId: 'session-1',
      note: 'Updated note',
      activityCompletionReady: false,
      isShowNotification: true,
    });

    expect(axios.get).toHaveBeenCalledWith('https://server.example/callLog?sessionIds=session-1&requireDetails=true&extensionNumber=101&hashedExtensionId=hash-1', {
      headers: { Authorization: 'Bearer jwt-1' },
    });
    expect(axios.patch).toHaveBeenCalledWith('https://server.example/callLog', expect.objectContaining({
      sessionId: 'session-1',
      note: 'Updated note',
      extensionNumber: '101',
      hashedExtensionId: 'hash-1',
      activityCompletionReady: false,
    }));
  });

  it('resolves and includes a linked voicemail media-reader URL when updating a call log', async () => {
    seedStorage({ rcUnifiedCrmExtJwt: 'jwt-1' });
    vi.mocked(axios.get).mockResolvedValueOnce({
      data: {
        id: 456,
        attachments: [{
          type: 'AudioRecording',
          uri: 'https://media.ringcentral.com/restapi/v1.0/account/1/extension/2/message-store/456/content/456',
        }],
      },
    });
    vi.mocked(axios.patch).mockResolvedValueOnce({ data: {} });
    const logCore = await loadLogCore();

    await logCore.updateLog({
      serverUrl: 'https://server.example',
      logType: 'Call',
      sessionId: 'session-voicemail',
      call: {
        sessionId: 'session-voicemail',
        message: {
          id: '456',
          type: 'VoiceMail',
          uri: 'https://platform.ringcentral.com/restapi/v1.0/account/1/extension/2/message-store/456',
        },
      },
    });

    expect(axios.get).toHaveBeenCalledWith(
      'https://platform.ringcentral.com/restapi/v1.0/account/1/extension/2/message-store/456',
      { headers: { Authorization: 'Bearer rc-access-token' } },
    );
    expect(axios.patch).toHaveBeenCalledWith(
      'https://server.example/callLog',
      expect.objectContaining({
        sessionId: 'session-voicemail',
        voicemailMessageId: '456',
        voicemailLink: 'https://ringcentral.github.io/ringcentral-media-reader/?media=https%3A%2F%2Fmedia.ringcentral.com%2Frestapi%2Fv1.0%2Faccount%2F1%2Fextension%2F2%2Fmessage-store%2F456%2Fcontent%2F456',
      }),
    );
  });

  it('authenticates standalone call-log lookups with the current CRM token without caching it in Axios defaults', async () => {
    axios.defaults.headers.common.Authorization = 'Bearer stale-token';
    vi.mocked(axios.get).mockImplementation(async (_url, config) => {
      if (config?.headers?.Authorization !== `Bearer ${readStorage().rcUnifiedCrmExtJwt}`) {
        throw Object.assign(new Error('Please go to Settings and authorize CRM platform'), {
          response: { status: 400 },
        });
      }
      return { data: { successful: true, logs: [] } };
    });
    const logCore = await loadLogCore();

    for (const token of ['current-token', 'reauthorized-token']) {
      seedStorage({ rcUnifiedCrmExtJwt: token });
      await expect(logCore.getLog({
        serverUrl: 'https://server.example',
        logType: 'Call',
        sessionIds: 'active-session',
        requireDetails: false,
      })).resolves.toEqual({ successful: true, callLogs: [] });
      expect(axios.get).toHaveBeenLastCalledWith(
        'https://server.example/callLog?sessionIds=active-session&requireDetails=false&extensionNumber=101&hashedExtensionId=hash-1',
        { headers: { Authorization: `Bearer ${token}` } },
      );
      expect(axios.defaults.headers.common.Authorization).toBe('Bearer stale-token');
    }
  });

  it('preserves Axios defaults while authenticating call-log requests with the stored token', async () => {
    seedStorage({ rcUnifiedCrmExtJwt: 'jwt-2' });
    axios.defaults.headers.common.Authorization = 'Bearer existing';
    vi.mocked(axios.get).mockResolvedValueOnce({
      data: {
        successful: true,
        logs: [],
        returnMessage: {},
      },
    });
    const logCore = await loadLogCore();

    await expect(logCore.getLog({
      serverUrl: 'https://server.example',
      logType: 'Call',
      sessionIds: 'session-2',
      requireDetails: false,
    })).resolves.toEqual({
      successful: true,
      callLogs: [],
    });

    expect(axios.defaults.headers.common.Authorization).toBe('Bearer existing');
    expect(axios.get).toHaveBeenCalledWith('https://server.example/callLog?sessionIds=session-2&requireDetails=false&extensionNumber=101&hashedExtensionId=hash-1', {
      headers: { Authorization: 'Bearer jwt-2' },
    });
  });

  it('handles message log variants without MMS or main log ids', async () => {
    seedStorage({
      rcUnifiedCrmExtJwt: 'jwt-1',
      userSettings: {},
    });
    vi.mocked(axios.post)
      .mockResolvedValueOnce({
        data: {
          successful: true,
          logIds: [],
        },
      })
      .mockResolvedValueOnce({
        data: {
          successful: false,
        },
      });
    const logCore = await loadLogCore();
    const faxInfo: Record<string, any> = {
      type: 'Fax',
      conversationLogId: 'fax-conversation',
      messages: [],
    };

    await logCore.addLog({
      serverUrl: 'https://server.example',
      logType: 'Message',
      logInfo: faxInfo,
      isMain: false,
      additionalSubmission: {},
    });
    expect(faxInfo.rcAccessToken).toBe('rc-access-token');
    expect(trackSyncMessageLog).not.toHaveBeenCalled();
    expect(showNotification).not.toHaveBeenCalledWith(expect.objectContaining({
      message: 'notifications.success.messageLogAdded',
    }));
    expect(readStorage()['rc-crm-conversation-log-fax-conversation']).toEqual({ logged: true });

    const smsInfo: Record<string, any> = {
      type: 'SMS',
      conversationLogId: 'sms-conversation',
      messages: [
        { attachments: [{ type: 'TextAttachment' }] },
      ],
    };
    await logCore.addLog({
      serverUrl: 'https://server.example',
      logType: 'Message',
      logInfo: smsInfo,
      isMain: true,
      additionalSubmission: {},
    });
    expect(smsInfo.rcAccessToken).toBeUndefined();
    expect(readStorage()['rc-crm-conversation-log-sms-conversation']).toBeUndefined();
  });

  it('uses fallback message-log notifications when log ids are returned', async () => {
    seedStorage({ rcUnifiedCrmExtJwt: 'jwt-1' });
    vi.mocked(axios.post).mockResolvedValueOnce({
      data: {
        successful: true,
        logIds: ['message-log-2'],
      },
    });
    const logCore = await loadLogCore();

    await logCore.addLog({
      serverUrl: 'https://server.example',
      logType: 'Message',
      logInfo: {
        type: 'SMS',
        conversationLogId: 'conversation-2',
        messages: [{ attachments: [] }],
      },
      isMain: true,
      additionalSubmission: {},
    });

    expect(showNotification).toHaveBeenCalledWith({
      level: 'success',
      message: 'notifications.success.messageLogAdded',
      ttl: 3000,
      details: undefined,
    });
  });

  it('skips update requests without JWT and can suppress update notifications', async () => {
    const logCore = await loadLogCore();

    await logCore.updateLog({
      serverUrl: 'https://server.example',
      logType: 'Call',
      sessionId: 'session-no-auth',
      isShowNotification: true,
    });

    expect(axios.patch).not.toHaveBeenCalled();

    seedStorage({ rcUnifiedCrmExtJwt: 'jwt-1' });
    vi.mocked(axios.patch).mockResolvedValueOnce({
      data: {},
    });
    await logCore.updateLog({
      serverUrl: 'https://server.example',
      logType: 'Call',
      sessionId: 'session-silent',
      isShowNotification: false,
    });

    expect(axios.patch).toHaveBeenCalledWith('https://server.example/callLog', expect.objectContaining({
      sessionId: 'session-silent',
    }));
    expect(showNotification).not.toHaveBeenCalledWith(expect.objectContaining({
      message: 'notifications.warning.callLogUpdateFailed',
    }));
  });

  it('uses fallback update notification messages', async () => {
    seedStorage({ rcUnifiedCrmExtJwt: 'jwt-1' });
    vi.mocked(axios.patch).mockResolvedValueOnce({
      data: {},
    });
    const logCore = await loadLogCore();

    await logCore.updateLog({
      serverUrl: 'https://server.example',
      logType: 'Call',
      sessionId: 'session-update',
      isShowNotification: true,
    });

    expect(showNotification).toHaveBeenCalledWith({
      level: 'warning',
      message: 'notifications.warning.callLogUpdateFailed',
      ttl: 3000,
      details: undefined,
    });
  });

  it('caches and uploads call notes only when JWT and note exist', async () => {
    seedStorage({ rcUnifiedCrmExtJwt: 'jwt-1' });
    vi.mocked(isObjectEmpty).mockImplementation((obj) => !obj || Object.keys(obj).length === 0);
    const logCore = await loadLogCore();

    await logCore.cacheCallNote({ sessionId: 'session-1', note: 'Draft note' });
    await expect(logCore.getCachedNote({ sessionId: 'session-1' })).resolves.toBe('Draft note');
    await logCore.uploadCacheNote({ serverUrl: 'https://server.example', sessionId: 'session-1' });

    expect(axios.post).toHaveBeenCalledWith('https://server.example/callLog/cacheNote', {
      sessionId: 'session-1',
      note: 'Draft note',
    });
  });

  it('finds a live call draft after the final session ID arrives and honors an explicitly cleared note', async () => {
    const logCore = await loadLogCore();
    await logCore.cacheCallNote({ sessionId: 's-live-call', note: 'Draft from the live call' });
    const finalCall = { sessionId: '1167724682010', telephonySessionId: 's-live-call' };

    await expect(logCore.getCachedNote(finalCall)).resolves.toBe('Draft from the live call');
    await logCore.cacheCallNote({ sessionId: finalCall.sessionId, note: '' });
    await expect(logCore.getCachedNote(finalCall)).resolves.toBe('');
  });

  it('opens log URLs and handles missing auth or cache data without server writes', async () => {
    vi.spyOn(window, 'open').mockImplementation(() => null);
    const logCore = await loadLogCore();

    logCore.openLog({
      manifest: {
        platforms: {
          salesforce: {
            logPageUrl: 'https://{hostname}/log/{logId}?contact={contactId}&type={contactType}',
          },
        },
      },
      platformName: 'salesforce',
      hostname: 'crm.example',
      logId: 'log-1',
      contactId: 'contact-1',
      contactType: 'Lead',
      userSettings: {},
    });
    await expect(logCore.getLog({
      serverUrl: 'https://server.example',
      logType: 'Call',
      sessionIds: 'session-1',
      requireDetails: false,
    })).resolves.toEqual({
      successful: false,
      message: 'notifications.warning.connectToCrm',
    });
    await expect(logCore.getCachedNote({ sessionId: 'missing-session' })).resolves.toBe('');
    await logCore.uploadCacheNote({
      serverUrl: 'https://server.example',
      sessionId: 'missing-session',
    });

    expect(window.open).toHaveBeenCalledWith('https://crm.example/log/log-1?contact=contact-1&type=Lead');
    expect(axios.post).not.toHaveBeenCalled();
  });

  it('describes unresolved log conflict content', async () => {
    const logCore = await loadLogCore();

    expect(logCore.getConflictContentFromUnresolvedLog({
      phoneNumber: '16505550100',
      contactInfo: [
        { isNewContact: true },
      ],
    })).toEqual({
      title: '16505550100',
      description: 'conflicts.noMatchedContact',
    });

    expect(logCore.getConflictContentFromUnresolvedLog({
      phoneNumber: '16505550101',
      contactInfo: [
        { id: 'contact-1', name: 'Jane', isNewContact: false },
        { id: 'contact-2', name: 'Alex', isNewContact: false },
      ],
    })).toEqual({
      title: 'conflicts.multipleContacts (16505550101)',
      description: 'conflicts.multipleMatchedContacts',
    });

    expect(logCore.getConflictContentFromUnresolvedLog({
      phoneNumber: '16505550102',
      type: 'Call',
      contactInfo: [
        {
          id: 'contact-1',
          name: 'Jane',
          isNewContact: false,
          additionalInfo: {
            caseId: [
              { const: 'case-1', title: 'Case 1' },
              { const: 'case-2', title: 'Case 2' },
            ],
            ownerSelected: false,
          },
        },
      ],
    })).toEqual({
      title: 'Jane (16505550102)',
      description: 'conflicts.multipleAssociations',
      type: 'Call',
    });
  });
});

describe('Bullhorn UIF calls', () => {
  const http = uif.setupCalls();
  const call = { sessionId: 's1', telephonySessionId: 't1', duration: 180, recording: { link: 'https://media.example/1',
    contentUri: 'private', downloadUrl: 'https://example.com?accessToken=private' },
    legs: [{ recording: { link: 'https://example.com/?media=https%3A%2F%2Fx%3Faccess_token%3Dprivate' } }] };
  const options = { serverUrl: uif.manifest.serverUrl, logType: 'Call', logInfo: call, contactId: 701, contactType: 'Contact',
    additionalSubmission: { noteActions: 'Call', adminAssignedUserToken: 'private' } };
  const fields = { extensionNumber: '101', hashedExtensionId: 'hash-1' };

  it.each([['Inbound', 'Incoming'], ['Outbound', 'Outbound Call']])('uses the %s action when an overlapping call has no explicit selection', async (direction, action) => {
    const core = await loadLogCore();
    seedStorage({ userSettings: { bullhornInboundCallNoteAction: { value: 'Incoming' } } });
    http.mockResolvedValueOnce(Response.json({ successful: true, logId: 701 }));
    await core.addLog({ ...options, logInfo: { ...call, direction }, additionalSubmission: {} });
    expect(JSON.parse(String(http.mock.calls[0][1].body)).additionalSubmission.noteActions).toBe(action);
  });

  it('treats an existing server-side Note as logged and requests a match without another create', async () => {
    const core = await loadLogCore();
    http.mockResolvedValueOnce(Response.json({ successful: false,
      returnMessage: { messageType: 'warning', message: 'Existing log for session s1' } }));
    expect(await core.addLog(options)).toBe(true);
    expect(http).toHaveBeenCalledTimes(1);
    expect(getWidgetPostMessages()).toContainEqual({ message: { type: 'rc-adapter-trigger-call-logger-match', sessionIds: ['s1'] }, targetOrigin: '*' });
  });

  it('creates, rotates, reads ordered batches including repeats and edits without RC credentials', async () => {
    const core = await loadLogCore();
    const ids = ['s1', 's2', 's1', 's 4', 's&5', 's6'];
    const logs = ids.map(sessionId => sessionId === 's1'
      ? { sessionId, matched: true, logId: '801', logData: { note: 'test', dispositions: { noteActions: 'Call' } } }
      : { sessionId, matched: false });
    http.mockResolvedValueOnce(Response.json({ successful: true, logId: 801 }, { headers: { 'x-refreshed-jwt-token': 'next' } }))
      .mockResolvedValueOnce(Response.json({ successful: true, logs: logs.slice(0, 5) }))
      .mockResolvedValueOnce(Response.json({ successful: true, logs: logs.slice(5) }))
      .mockResolvedValueOnce(Response.json({ successful: true, logId: 801, updatedNote: '<b>Agent notes</b>' }));
    expect(await core.addLog(options)).toBe(true);
    expect(getWidgetPostMessages()).toContainEqual({ message: { type: 'rc-adapter-trigger-call-logger-match', sessionIds: ['s1'] }, targetOrigin: '*' });
    expect(await core.getLog({ ...options, sessionIds: ids, requireDetails: true })).toEqual({ successful: true, callLogs: logs });
    expect(await core.updateLog({ ...options, sessionId: 's1', duration: 0, note: 'edit', recordingDownloadLink: 'private' })).toBe(true);
    expect(http).toHaveBeenCalledTimes(4);
    http.mock.calls.forEach(([url, init], index) => {
      expect(String(url).split('?')[0]).toBe(uif.origin + '/callLog');
      expect(init).toMatchObject({ method: ['POST', 'GET', 'GET', 'PATCH'][index], credentials: 'omit', redirect: 'error',
        headers: { Authorization: 'Bearer ' + (index ? 'next' : 'first') } });
      expect(JSON.stringify(init)).not.toContain('private');
    });
    for (const i of [1, 2]) {
      expect(Object.fromEntries(new URL(String(http.mock.calls[i][0])).searchParams)).toEqual({
        ...fields, requireDetails: 'true', sessionIds: (i === 1 ? ids.slice(0, 5) : ids.slice(5)).join(','),
      });
    }
    expect(JSON.parse(String(http.mock.calls[0][1].body))).toMatchObject({ ...fields, contactId: 701,
      logInfo: { sessionId: 's1', duration: 180, recording: { link: 'https://media.example/1' } }, additionalSubmission: { noteActions: 'Call' } });
    expect(JSON.parse(String(http.mock.calls[3][1].body))).toMatchObject({ ...fields, sessionId: 's1', duration: 0, note: 'edit' });
    expect(axios.post).not.toHaveBeenCalled();
    expect(getRcAccessToken).not.toHaveBeenCalled();
  });

  it('preserves escaped URLs and percent signs in create, edit and cached notes', async () => {
    const core = await loadLogCore();
    const note = 'See https://example.org/a%20b for 50% off';
    for (let i = 0; i < 3; i++) http.mockResolvedValueOnce(Response.json({ successful: true, logId: 801 }));
    expect(await core.addLog({ ...options, note, aiNote: 'Before https://media.example/?access_token=private after' })).toBe(true);
    expect(await core.updateLog({ ...options, sessionId: 's1', note })).toBe(true);
    await core.cacheCallNote({ sessionId: 's1', note });
    await core.uploadCacheNote(call);
    expect(http.mock.calls.map(([, init]) => JSON.parse(String(init.body)).note)).toEqual([note, note, note]);
    expect(JSON.parse(String(http.mock.calls[0][1].body)).aiNote).toBe('Before  after');
  });

  it('isolates drafts by OAuth attempt and uploads only a supported nonempty draft', async () => {
    const core = await loadLogCore();
    seedStorage({ s1: 'legacy' });
    await core.cacheCallNote({ sessionId: 't1', note: 'draft' });
    http.mockResolvedValueOnce(Response.json({ successful: true, returnMessage: 'Note cache saved' }));
    await core.uploadCacheNote(call);
    expect(http).toHaveBeenCalledWith(uif.origin + '/callLog/cacheNote', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ sessionId: 's1', note: 'draft' }), headers: expect.objectContaining({ Authorization: 'Bearer first' }),
    }));
    seedStorage({ implementedInterfaces: {} });
    await core.uploadCacheNote(call);
    seedStorage({ bullhornUifSession: { ...uif.session, id: 'B' } });
    expect(await core.getCachedNote(call)).toBe('');
    expect(http).toHaveBeenCalledTimes(1);
  });

  it.each(['timeout', '429'])('retains authorization on a UIF renewal %s warning without replay', async cause => {
    const core = await loadLogCore();
    seedStorage({ crmAuthed: true, userSettings: { oneTimeLog: { value: false } }, crmUserInfo: { id: 123 } });
    const before = readStorage();
    const message = 'Bullhorn is temporarily unavailable. Please try again later.';
    const headers = cause === 'timeout' ? { 'x-refreshed-jwt-token': 'rotated' } : {};
    http.mockResolvedValueOnce(Response.json({
      successful: false, returnMessage: { message, messageType: 'warning', ttl: 5000 },
    }, { headers }));
    expect(await core.updateLog({ ...options, sessionId: 's1', note: 'edit' })).toBe(false);
    expect(http).toHaveBeenCalledTimes(1);
    expect(showNotification).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ level: 'warning', message, ttl: 5000 }));
    expect(getWidgetPostMessages()).toEqual([]);
    expect(readStorage()).toEqual({ ...before, bullhornUifSession: {
      ...uif.session, token: cause === 'timeout' ? 'rotated' : uif.session.token,
    } });
  });

  it.each(['current', 'rotated', 'replaced'])('applies terminal invalid_grant only to the sent token (%s)', async state => {
    const core = await loadLogCore();
    const shared = { crmAuthed: true, crmUserInfo: { id: 123 }, userSettings: { oneTimeLog: { value: false } } };
    seedStorage(shared);
    const next = { ...uif.session, id: state === 'replaced' ? 'B' : uif.session.id, token: 'new' };
    http.mockImplementationOnce(async () => {
      if (state !== 'current') seedStorage({ bullhornUifSession: next });
      return Response.json({ successful: false, errorCode: 'CRM_SESSION_REVOKED',
        returnMessage: { message: 'User session expired. Please connect again.', messageType: 'warning', ttl: 5000 },
      }, { status: 401 });
    });
    expect(await core.getLog({ ...options, sessionIds: 's1', requireDetails: true })).toEqual({ successful: false, callLogs: [] });
    expect(http).toHaveBeenCalledTimes(1);
    if (state === 'current') {
      for (const key of ['bullhornUifSession', ...Object.keys(shared)]) expect(readStorage()).not.toHaveProperty(key);
      expect(getWidgetPostMessages()).toEqual([{ message: { type: 'rc-adapter-update-authorization-status', authorized: false }, targetOrigin: '*' }]);
      expect(showNotification).toHaveBeenCalledTimes(1);
    } else {
      expect(readStorage()).toMatchObject({ ...shared, bullhornUifSession: next });
      expect(getWidgetPostMessages()).toEqual([]);
      if (state === 'replaced') expect(showNotification).not.toHaveBeenCalled();
    }
  });

  it.each([200, 401])('ignores stale completion with status %i', async status => {
    const core = await loadLogCore();
    const next = { ...uif.session, id: 'B', token: 'new' };
    http.mockImplementationOnce(async () => {
      seedStorage({ bullhornUifSession: next });
      return Response.json(status === 200 ? { successful: true, logId: 801 } : { successful: false, errorCode: 'CRM_SESSION_REVOKED' },
        { status, headers: { 'x-refreshed-jwt-token': 'stale' } });
    });
    expect(await core.addLog(options)).toBe(false);
    expect(readStorage().bullhornUifSession).toEqual(next);
    expect(getWidgetPostMessages()).toEqual([]);
    expect(showNotification).not.toHaveBeenCalled();
    expect(trackSyncCallLog).not.toHaveBeenCalled();
  });

  it('rejects malformed matches, invalid IDs and rate limits without replay or logout', async () => {
    const core = await loadLogCore();
    http.mockResolvedValueOnce(Response.json({ successful: true, logs: [{ sessionId: 'wrong', matched: false }] }))
      .mockResolvedValueOnce(Response.json({ successful: true }))
      .mockResolvedValueOnce(Response.json({}, { status: 429 }));
    expect(await core.getLog({ ...options, sessionIds: 's1' })).toEqual({ successful: false, callLogs: [] });
    expect(await core.addLog(options)).toBe(false);
    expect(await core.addLog(options)).toBe(false);
    expect(http).toHaveBeenCalledTimes(3);
    expect(trackSyncCallLog).not.toHaveBeenCalled();
    expect(readStorage().bullhornUifSession).toEqual(uif.session);
  });

  it('refreshes settings after a permission warning and suppresses further edits', async () => {
    const core = await loadLogCore();
    const returnMessage = { message: 'Cannot edit', messageType: 'warning', ttl: 5000 };
    http.mockResolvedValueOnce(Response.json({ successful: true, logId: 801, returnMessage }))
      .mockResolvedValueOnce(Response.json({ oneTimeLog: { value: true } }, { headers: { 'X-Bullhorn-Removed-Setting-Ids': '[]' } }));
    expect(await core.updateLog({ ...options, sessionId: 's1' })).toBe(false);
    expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ level: 'warning', message: 'Cannot edit' }));
    expect(readStorage().userSettings).toEqual({ oneTimeLog: { value: true } });
    await core.updateLog({ ...options, sessionId: 's1' });
    expect(http).toHaveBeenCalledTimes(2);
  });

  it('keeps admin-managed OAuth on legacy Axios when the build includes UIF', async () => {
    const admin = { auth: { type: 'oauth', oauth: { adminManaged: { enabled: true } } } };
    uif.getManifest.mockResolvedValue({ platforms: { bullhorn: admin } });
    seedStorage({ rcUnifiedCrmExtJwt: 'legacy' });
    const core = await loadLogCore();
    vi.mocked(axios.get).mockResolvedValueOnce({ data: { successful: true, logs: [] } });
    await core.getLog({ ...options, sessionIds: 's1' });
    expect(axios.get).toHaveBeenCalledWith(expect.stringContaining(uif.manifest.serverUrl + '/callLog?'),
      { headers: { Authorization: 'Bearer legacy' } });
    expect(http).not.toHaveBeenCalled();
  });

  it('permits one-time creation and preserves a token rotated by another request', async () => {
    const core = await loadLogCore();
    seedStorage({ userSettings: { oneTimeLog: { value: true } } });
    http.mockImplementationOnce(async () => {
      seedStorage({ bullhornUifSession: { ...uif.session, token: 'newer' } });
      return Response.json({ successful: true, logId: 801 }, { headers: { 'x-refreshed-jwt-token': 'older' } });
    });
    expect(await core.addLog(options)).toBe(true);
    expect(await core.updateLog({ ...options, sessionId: 's1' })).toBe(false);
    expect(http).toHaveBeenCalledTimes(1);
    expect(readStorage().bullhornUifSession.token).toBe('newer');
  });

  it('disconnects on in-band invalid credentials and never falls back to legacy', async () => {
    const core = await loadLogCore();
    http.mockResolvedValueOnce(Response.json({ successful: false, errorCode: 'CRM_SESSION_INVALID' },
      { headers: { 'x-refreshed-jwt-token': 'expired' } }));
    await core.getLog({ ...options, sessionIds: 's1' });
    expect(readStorage().bullhornUifSession).toBeUndefined();
    seedStorage({ rcUnifiedCrmExtJwt: 'legacy' });
    await core.addLog(options);
    expect(http).toHaveBeenCalledTimes(1);
    expect(axios.post).not.toHaveBeenCalled();
  });
});

describe('Bullhorn UIF messages', () => {
  const http = uif.setupCalls();
  const input = {
    logType: 'Message', isMain: true, contactId: '["Lead",42]', contactType: 'Lead',
    additionalSubmission: { noteActions: 'SMS' },
    logInfo: { conversationId: 'thread', conversationLogId: 'day', type: 'Fax',
      messages: [{ id: 1, subject: 'hello', attachments: [{ type: 'RenderedDocument', link: 'https://safe.example/fax' }] }] },
  };
  const key = (part: string) => JSON.stringify(['bullhornMessage', uif.origin, '123', 'A', 'rc-crm-conversation-' + part + '-day']);

  it('writes without legacy credentials, sanitizes nested URLs and renews the sent token', async () => {
    seedStorage({ rcAdditionalSubmission: { extra: 'value' }, userSettings: { overridingPhoneNumberFormat: { value: 'E164' } } });
    http.mockResolvedValue(Response.json({ successful: true, logIds: ['1'] }, { headers: { 'x-refreshed-jwt-token': 'next' } }));
    const core = await loadLogCore();
    expect(await core.addLog({ ...input, logInfo: { ...input.logInfo, rcAccessToken: 'private',
      entities: [{ body: 'body https://example.org/?access%5Ftoken=private', downloadUrl: 'private',
        link: 'https://example.org/?signature=private' }] } })).toBe(true);
    expect(http).toHaveBeenCalledExactlyOnceWith(uif.origin + '/messageLog', expect.objectContaining({
      method: 'POST', credentials: 'omit', redirect: 'error', headers: { Authorization: 'Bearer first', 'Content-Type': 'application/json' },
    }));
    const body = String(http.mock.calls[0][1].body);
    expect(body).not.toContain('private');
    expect(JSON.parse(body)).toEqual({ contactId: 42, contactName: '', contactType: 'Lead',
      logInfo: { ...input.logInfo, correspondents: [], entities: [{ body: 'body ' }] },
      additionalSubmission: { noteActions: 'SMS', extra: 'value' }, overridingFormat: ['E164'] });
    expect(readStorage()).toMatchObject({ bullhornUifSession: { token: 'next' }, [key('log')]: { logged: true },
      [key('pref')]: { contact: { id: 42 }, additionalSubmission: { noteActions: 'SMS' } } });
    expect(readStorage()['rc-crm-conversation-log-day']).toBeUndefined();
    expect(trackSyncMessageLog).toHaveBeenCalledOnce();
    expect(getRcAccessToken).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
  });

  it.each([false, true])('marks confirmed duplicates without tracking, shared=%s', async shared => {
    const details = [{ title: 'Message', items: [{ id: '1', type: 'text', text: 'Already logged' }] }];
    const returnMessage = { messageType: 'warning', message: 'Already logged', ttl: 1000, details };
    http.mockResolvedValue(Response.json({ successful: true, logIds: [], returnMessage }));
    await (await loadLogCore()).addLog({ ...input, logInfo: { ...input.logInfo, owner: shared ? { name: 'Team' } : undefined } });
    expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ level: 'warning', message: 'Already logged', ttl: 1000, details }));
    expect(readStorage()[key('log')]).toEqual({ logged: true });
    expect(readStorage()[key('pref')]).toBeUndefined();
    expect(trackSyncMessageLog).not.toHaveBeenCalled();
  });

  it('keeps selected CRM mappings separate from daily icons and preferences', async () => {
    http.mockResolvedValue(Response.json({ successful: true, logIds: ['75', '75'], messageLogs: { 1: '75', 2: '75' } }));
    expect(await (await loadLogCore()).addLog({ ...input, selectedMessageIds: [1, 2],
      logInfo: { ...input.logInfo, selectedMessageIds: [3] } })).toBe(true);
    expect(JSON.parse(String(http.mock.calls[0][1].body))).toMatchObject({ selectedMessageIds: [1, 2], logInfo: { selectedMessageIds: [3] } });
    expect(readStorage()[key('log')]).toBeUndefined();
    expect(readStorage()[key('pref')]).toBeUndefined();
    expect(trackSyncMessageLog).not.toHaveBeenCalled();
  });

  it.each([
    [400, 'Invalid JWT token', true],
    [400, '{"successful":false}', false],
    [401, '{"errorCode":"CRM_SESSION_REVOKED"}', true],
    [200, '{"successful":false,"errorCode":"CRM_SESSION_INVALID"}', true],
    [200, '{"successful":false,"returnMessage":{"message":"Busy","messageType":"warning"}}', false],
    [200, '{"successful":true,"logIds":[null]}', false],
    [200, '{"successful":true}', false],
    [200, 'not JSON', false],
    [503, '{"successful":true,"logIds":["1"]}', false],
  ] as const)('rejects %i %s without replay', async (status, body, revoked) => {
    seedStorage({ rcUnifiedCrmExtJwt: 'legacy' });
    http.mockResolvedValue(new Response(body, { status }));
    expect(await (await loadLogCore()).addLog(input)).toBe(false);
    expect(http).toHaveBeenCalledOnce();
    expect(axios.post).not.toHaveBeenCalled();
    expect(readStorage()[key('log')]).toBeUndefined();
    expect(readStorage().bullhornUifSession).toEqual(revoked ? undefined : uif.session);
    expect(trackSyncMessageLog).not.toHaveBeenCalled();
    if (body.includes('Busy')) expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ message: 'Busy' }));
  });

  it.each([null, { title: 'Issue', items: [null] }, { title: 'Issue', items: [{ id: '1', type: 'html', text: 'unsafe' }] },
    { title: 'Issue', items: [{ id: '1', type: 'text', text: {} }] }, { title: 1, items: [] }])(
    'rejects malformed notification detail %j before success effects', async detail => {
      const returnMessage = { messageType: 'warning', message: 'Invalid detail', details: [detail] };
      http.mockResolvedValue(Response.json({ successful: true, logIds: ['1'], returnMessage }));
      expect(await (await loadLogCore()).addLog(input)).toBe(false);
      expect(readStorage()[key('log')]).toBeUndefined();
      expect(readStorage()[key('pref')]).toBeUndefined();
      expect(trackSyncMessageLog).not.toHaveBeenCalled();
      expect(showNotification).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        level: 'warning', message: 'Message logging failed.', details: undefined,
      }));
    });

  it('discards a late success including renewal after an owner change', async () => {
    http.mockImplementation(async () => {
      localStorage.setItem('sdk-rc-widgetplatform', JSON.stringify({ owner_id: '456' }));
      return Response.json({ successful: true, logIds: ['1'] }, { headers: { 'x-refreshed-jwt-token': 'late' } });
    });
    expect(await (await loadLogCore()).addLog(input)).toBe(false);
    expect(readStorage().bullhornUifSession).toEqual(uif.session);
    expect(readStorage()[key('log')]).toBeUndefined();
    expect(showNotification).not.toHaveBeenCalled();
  });

  it('retains legacy Axios for admin-managed OAuth', async () => {
    uif.getManifest.mockResolvedValue({ platforms: { bullhorn: { auth: { type: 'oauth', oauth: { adminManaged: { enabled: true } } } } } });
    seedStorage({ rcUnifiedCrmExtJwt: 'legacy' });
    vi.mocked(axios.post).mockResolvedValueOnce({ data: { successful: true, logIds: [] } });
    await (await loadLogCore()).addLog({ ...input, logInfo: { ...input.logInfo }, serverUrl: uif.manifest.serverUrl });
    expect(axios.post).toHaveBeenCalledWith(uif.manifest.serverUrl + '/messageLog',
      expect.objectContaining({ logInfo: expect.objectContaining({ rcAccessToken: 'rc-access-token' }) }));
    expect(http).not.toHaveBeenCalled();
  });

  it('does not revoke a newer token or show a muted warning', async () => {
    http.mockImplementationOnce(async () => {
      seedStorage({ bullhornUifSession: { ...uif.session, token: 'newer' } });
      return Response.json({ errorCode: 'CRM_SESSION_REVOKED' }, { status: 401 });
    });
    expect(await (await loadLogCore()).addLog({ ...input, isShowNotification: false })).toBe(false);
    expect(readStorage().bullhornUifSession.token).toBe('newer');
    expect(showNotification).not.toHaveBeenCalled();
  });

  it('never falls back to legacy when the UIF session is missing', async () => {
    seedStorage({ rcUnifiedCrmExtJwt: 'legacy', bullhornUifSession: null });
    expect(await (await loadLogCore()).addLog(input)).toBe(false);
    expect(http).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
  });
});
