import * as uif from '../helpers/bullhornCalls';
import { withReplacedBullhornSession } from '../helpers/replacedBullhornSession';
import { loadModule } from '../helpers/loadModule';
import { getWidgetPostMessages } from '../setup/widgetFrameMock';
import { readStorage, seedStorage } from '../setup/storageHelpers';
import { CONSTANTS } from '../../src/misc/constant';

async function loadMessageLogger() {
  vi.resetModules();

  const util = {
    isObjectEmpty: (value: object) => !Object.keys(value).length,
    showNotification: vi.fn(),
    responseMessage: vi.fn(),
  };
  vi.doMock('../../src/lib/util.ts', () => util);

  const userCore: Record<string, any> = {
    getSMSPopSetting: vi.fn((settings) => ({ value: settings?.messageAutoPopup?.value ?? false })),
    getopenContactPageAfterCreationSetting: vi.fn((settings) => ({ value: settings?.openContactPageAfterCreation?.value ?? false })),
    getUnknownContactPreferenceSetting: vi.fn((settings) => ({ value: settings?.unknownContactPreference?.value ?? 'skipLogging' })),
    getMultipleContactsPreferenceSetting: vi.fn((settings) => ({ value: settings?.multipleContactsPreference?.value ?? 'skipLogging' })),
    getNewContactTypeSetting: vi.fn((settings) => ({ value: settings?.newContactType?.value ?? null })),
    getNewContactNamePrefixSetting: vi.fn((settings) => ({ value: settings?.newContactNamePrefix?.value ?? 'PlaceholderContact' })),
  };
  vi.doMock('../../src/core/user.ts', () => ({ default: userCore }));

  const logCore: Record<string, any> = {
    addLog: vi.fn(async () => ({})),
    getConflictContentFromUnresolvedLog: vi.fn(() => ({ description: 'Multiple contacts found' })),
  };
  vi.doMock('../../src/core/log.ts', () => ({ default: logCore }));

  const contactCore: Record<string, any> = {
    getContact: vi.fn(async () => ({
      contactInfo: [{ id: 'contact-1', type: 'Lead', name: 'Jane Smith' }],
    })),
    createContact: vi.fn(async () => ({
      contactInfo: { id: 'new-contact', type: 'Lead', name: 'New Contact' },
    })),
    openContactPage: vi.fn(async () => {}),
  };
  vi.doMock('../../src/core/contact.ts', () => ({ default: contactCore }));

  const logUtil: Record<string, any> = {
    getLogConflictInfo: vi.fn(async () => ({
      hasConflict: false,
      autoSelectAdditionalSubmission: { disposition: 'sms' },
      requireManualDisposition: false,
    })),
    logPageFormDataDefaulting: vi.fn(async ({ targetPage }) => ({
      ...targetPage,
      defaulted: true,
    })),
    cacheLogPageData: vi.fn(async () => {}),
    resolveMultipleContactsByPreference: vi.fn(({ contactInfo = [], preference } = {}) => {
      const existingContacts = (contactInfo || []).filter((contact) => !contact.isNewContact);
      if (preference === 'firstAlphabetical') {
        const contact = [...existingContacts].sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))[0] ?? null;
        return { contact, resolved: !!contact, missingCreatedDate: false };
      }
      if (preference === 'mostRecentActivity') {
        const contact = [...existingContacts]
          .filter((item) => item.mostRecentActivityDate)
          .sort((a, b) => new Date(b.mostRecentActivityDate).getTime() - new Date(a.mostRecentActivityDate).getTime())[0] ?? null;
        return { contact, resolved: !!contact, missingCreatedDate: false };
      }
      if (preference === 'earliestCreated') {
        const missingCreatedDate = existingContacts.some((contact) => !contact.createdDate);
        if (missingCreatedDate) {
          return { contact: null, resolved: false, missingCreatedDate: true };
        }
        const contact = [...existingContacts].sort(
          (a, b) => new Date(a.createdDate).getTime() - new Date(b.createdDate).getTime(),
        )[0] ?? null;
        return { contact, resolved: !!contact, missingCreatedDate: false };
      }
      return { contact: null, resolved: false, missingCreatedDate: false };
    }),
  };
  vi.doMock('../../src/lib/logUtil.ts', () => logUtil);

  const logPage = {
    getLogPageRender: vi.fn(() => ({ id: 'messageLogPage', formData: {} })),
  };
  vi.doMock('../../src/components/logPage.ts', () => ({ default: logPage }));

  const groupLogPage = {
    getGroupLogPageRender: vi.fn<(args: Record<string, any>) => Record<string, any>>(() => ({ id: 'groupMessageLogPage', formData: { section_0: {}, section_1: {} } })),
  };
  vi.doMock('../../src/components/groupLogPage.ts', () => ({ default: groupLogPage }));

  const messageLogger = await loadModule('../../src/eventHandlers/rc-post-message-request/messageLogger/index.ts');
  return {
    messageLogger,
    util,
    userCore,
    logCore,
    contactCore,
    logUtil,
    logPage,
    groupLogPage,
  };
}

function manifest() {
  return {
    serverUrl: 'https://server.example',
    platforms: {
      salesforce: {
        page: {
          messageLog: {
            additionalFields: [
              { const: 'messageType' },
              { const: 'ignoreNone' },
            ],
          },
          newContact: {
            additionalFields: [
              { const: 'newCategory' },
            ],
          },
        },
      },
    },
  };
}

function conversation(overrides: Record<string, any> = {}) {
  return {
    conversationId: 'conversation-1',
    conversationLogId: 'conversation-log-1',
    type: 'SMS',
    messages: [
      {
        creationTime: '2026-07-03T08:00:00Z',
        direction: 'Outbound',
      },
    ],
    correspondents: [
      {
        phoneNumber: '+16505550100',
      },
    ],
    ...overrides,
  };
}

function eventFor(overrides: Record<string, any> = {}) {
  return {
    requestId: 'request-1',
    body: {
      triggerType: 'auto',
      conversation: conversation(),
      redirect: false,
      ...overrides,
    },
  };
}

const context = {
  manifest: manifest(),
  platformInfo: { platformName: 'salesforce' },
  platformName: 'salesforce',
  platform: {},
};

describe('messageLogger', () => {
  it('keeps Bullhorn group SMS defaults and submissions scoped to each phone number', async () => {
    const first = '+16505550100';
    const second = '+16505550101';
    const group = conversation({ correspondents: [{ phoneNumber: first }, { phoneNumber: second }] });
    const lead = { id: 7, type: 'Lead', name: 'Alex' };
    const contact = { id: 7, type: 'Contact', name: 'Jane' };
    seedStorage({ userSettings: {}, [`rc-crm-search-contact-${first}`]: [lead] });
    const { messageLogger, contactCore, logCore, groupLogPage } = await loadMessageLogger();
    const renderer = await vi.importActual<typeof import('../../src/components/groupLogPage')>('../../src/components/groupLogPage');
    groupLogPage.getGroupLogPageRender.mockImplementationOnce(renderer.default.getGroupLogPageRender);
    contactCore.getContact.mockResolvedValueOnce({ contactInfo: [] }).mockResolvedValueOnce({ contactInfo: [contact] });
    const bullhorn = {
      ...context, platformName: 'bullhorn', manifest: { ...manifest(), platforms: { bullhorn: { displayName: 'Bullhorn' } } },
    };
    await messageLogger.onEvent({
      ...bullhorn, data: eventFor({ triggerType: 'manual', redirect: true, conversation: group }),
    });
    const { formData } = getWidgetPostMessages()[0].message.page;
    expect(formData).toMatchObject({
      section_0: { contactPhoneNumber: first, contact: '["Lead",7]', contactType: 'Lead', contactName: 'Alex' },
      section_1: { contactPhoneNumber: second, contact: '["Contact",7]', contactType: 'Contact', contactName: 'Jane' },
    });
    await messageLogger.onEvent({
      ...bullhorn, data: eventFor({ triggerType: 'logForm', conversation: group, formData }),
    });
    expect(logCore.addLog).toHaveBeenCalledTimes(2);
    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
      contactPhoneNumber: first, contactId: 7, contactType: 'Lead', contactName: 'Alex',
    }));
    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
      contactPhoneNumber: second, contactId: 7, contactType: 'Contact', contactName: 'Jane',
    }));
  });

  it.each([false, true])('submits the original Bullhorn message contact ID (group %s)', async group => {
    seedStorage({ userSettings: {} });
    const { messageLogger, logCore } = await loadMessageLogger();
    const form = {
      contact: '["Lead",7]', contactType: 'Lead', contactName: 'Alex',
      newContactName: '', newContactType: '', contactPhoneNumber: '+16505550100',
    };
    await messageLogger.onEvent({
      ...context, platformName: 'bullhorn', manifest: { ...manifest(), platforms: { bullhorn: {} } },
      data: eventFor({ triggerType: 'logForm', formData: group ? { section_0: form } : form }),
    });
    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
      contactId: 7, contactType: 'Lead', contactName: 'Alex',
    }));
  });

  it('caches both Bullhorn types for the return from message contact search', async () => {
    const lead = { id: 7, type: 'Lead', name: 'Alex' };
    const contact = { id: 7, type: 'Contact', name: 'Jane' };
    seedStorage({ userSettings: {}, 'rc-crm-search-contact-+16505550100': [lead] });
    const { messageLogger, logUtil, contactCore } = await loadMessageLogger();
    contactCore.getContact.mockResolvedValueOnce({ contactInfo: [contact] });
    await messageLogger.onEvent({
      ...context, platformName: 'bullhorn', manifest: { ...manifest(), platforms: { bullhorn: {} } },
      data: eventFor({ triggerType: 'manual', redirect: true }),
    });
    expect(logUtil.cacheLogPageData).toHaveBeenCalledWith(expect.objectContaining({ contactInfo: [lead, contact] }));
  });

  it('rejects extension numbers and unsupported group auto logs early', async () => {
    seedStorage({ userSettings: {} });
    const { messageLogger, util, logCore } = await loadMessageLogger();

    await messageLogger.onEvent({
      data: eventFor({
        conversation: conversation({
          correspondents: [{ extensionNumber: '101' }],
        }),
      }),
      ...context,
    });
    expect(util.showNotification).toHaveBeenCalledWith(expect.objectContaining({
      message: 'Extension numbers cannot be logged',
    }));
    expect(util.responseMessage).toHaveBeenCalledWith('request-1', { data: 'ok' });
    expect(logCore.addLog).not.toHaveBeenCalled();

    await messageLogger.onEvent({
      data: eventFor({
        conversation: conversation({
          type: 'Fax',
          correspondents: [
            { phoneNumber: '+16505550100' },
            { phoneNumber: '+16505550200' },
          ],
        }),
      }),
      ...context,
    });
    expect(util.showNotification).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('Group messages of this type are not supported'),
    }));
  });

  it('auto logs group SMS members independently and reports skipped conflicts', async () => {
    seedStorage({
      userSettings: {
        autoLogSMS: { value: true },
      },
    });
    const { messageLogger, contactCore, logUtil, logCore, util } = await loadMessageLogger();

    contactCore.getContact
      .mockResolvedValueOnce({
        contactInfo: [{ id: 'contact-1', type: 'Lead', name: 'Jane Smith' }],
      })
      .mockResolvedValueOnce({
        contactInfo: [],
      })
      .mockResolvedValueOnce({
        contactInfo: [
          { id: 'contact-3a', type: 'Lead', name: 'Zoe Zeta' },
          { id: 'contact-3b', type: 'Lead', name: 'Amy Alpha' },
        ],
      });
    logUtil.getLogConflictInfo
      .mockResolvedValueOnce({
        hasConflict: false,
        autoSelectAdditionalSubmission: { disposition: 'sms' },
        requireManualDisposition: true,
      })
      .mockResolvedValueOnce({
        hasConflict: true,
        conflictType: CONSTANTS.UNKNOWN_CONTACT_CONFLICT_TYPE,
        autoSelectAdditionalSubmission: {},
        requireManualDisposition: false,
      })
      .mockResolvedValueOnce({
        hasConflict: true,
        conflictType: CONSTANTS.MULTIPLE_CONTACTS_CONFLICT_TYPE,
        autoSelectAdditionalSubmission: {},
        requireManualDisposition: false,
      });

    await messageLogger.onEvent({
      data: eventFor({
        conversation: conversation({
          correspondents: [
            { phoneNumber: '+16505550100' },
            { phoneNumber: '+16505550200' },
            { phoneNumber: '+16505550300' },
          ],
        }),
      }),
      ...context,
    });

    expect(contactCore.getContact).toHaveBeenCalledTimes(3);
    expect(logCore.addLog).toHaveBeenCalledTimes(1);
    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
      contactId: 'contact-1',
      contactName: 'Jane Smith',
      contactPhoneNumber: '+16505550100',
      additionalSubmission: { disposition: 'sms' },
    }));
    expect(util.showNotification).toHaveBeenCalledWith(expect.objectContaining({
      message: '2 group member(s) could not be auto-logged (no match or multiple matches). Please log them manually.',
    }));
    expect(util.showNotification).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('Manual disposition might be needed'),
    }));
    expect(util.responseMessage).toHaveBeenCalledWith('request-1', { data: 'ok' });
  });

  it('auto logs messages from stored preferences or contact match results', async () => {
    const prefKey = 'rc-crm-conversation-pref-conversation-log-1';
    seedStorage({
      userSettings: {
        autoLogSMS: { value: true },
      },
      [prefKey]: {
        additionalSubmission: { messageType: 'pref' },
        contact: {
          id: 'pref-contact',
          type: 'Contact',
          name: 'Preferred Contact',
        },
      },
    });
    const { messageLogger, logCore, contactCore, logUtil } = await loadMessageLogger();

    await messageLogger.onEvent({
      data: eventFor(),
      ...context,
    });
    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
      logType: 'Message',
      additionalSubmission: { messageType: 'pref' },
      contactId: 'pref-contact',
      contactType: 'Contact',
      contactName: 'Preferred Contact',
    }));

    seedStorage({
      userSettings: {
        autoLogSMS: { value: true },
      },
    });
    await messageLogger.onEvent({
      data: eventFor({
        conversation: conversation({ conversationId: 'conversation-2', conversationLogId: 'conversation-log-2' }),
      }),
      ...context,
    });
    expect(contactCore.getContact).toHaveBeenCalledWith({
      serverUrl: 'https://server.example',
      phoneNumber: '+16505550100',
      platformName: 'salesforce',
    });
    expect(logUtil.getLogConflictInfo).toHaveBeenCalledWith(expect.objectContaining({
      logType: 'messageLog',
      isAutoLog: true,
    }));
    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
      contactId: 'contact-1',
      additionalSubmission: { disposition: 'sms' },
    }));
  });

  it('warns when voicemail auto logging hits a conflict requiring manual disposition', async () => {
    seedStorage({
      userSettings: {
        autoLogVoicemail: { value: true },
      },
    });
    const { messageLogger, logUtil, util, logCore } = await loadMessageLogger();

    logUtil.getLogConflictInfo.mockResolvedValueOnce({
      hasConflict: true,
      autoSelectAdditionalSubmission: {},
      requireManualDisposition: true,
    });
    await messageLogger.onEvent({
      data: eventFor({
        conversation: conversation({
          conversationId: 'voicemail-1',
          conversationLogId: 'voicemail-log-1',
          type: 'VoiceMail',
        }),
      }),
      ...context,
    });
    expect(util.showNotification).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('Voicemail not logged'),
    }));
    expect(util.showNotification).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('Manual disposition might be needed'),
    }));
    expect(logCore.addLog).not.toHaveBeenCalled();
  });

  it('auto logs outbound fax messages with selected additional submission', async () => {
    seedStorage({
      userSettings: {
        autoLogOutboundFax: { value: true },
      },
    });
    const { messageLogger, logUtil, logCore } = await loadMessageLogger();

    logUtil.getLogConflictInfo.mockResolvedValueOnce({
      hasConflict: false,
      autoSelectAdditionalSubmission: { faxType: 'outbound' },
      requireManualDisposition: false,
    });
    await messageLogger.onEvent({
      data: eventFor({
        conversation: conversation({
          conversationId: 'fax-1',
          conversationLogId: 'fax-log-1',
          type: 'Fax',
          messages: [{ creationTime: '2026-07-03T08:00:00Z', direction: 'Outbound' }],
        }),
      }),
      ...context,
    });
    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
      contactId: 'contact-1',
      additionalSubmission: { faxType: 'outbound' },
    }));
  });

  it('submits a manual message log form for a new contact and opens it after creation', async () => {
    seedStorage({
      userSettings: {
        openContactPageAfterCreation: { value: true },
      },
    });
    const { messageLogger, contactCore, logCore } = await loadMessageLogger();

    await messageLogger.onEvent({
      data: eventFor({
        triggerType: 'logForm',
        redirect: true,
        formData: {
          contact: 'createNewContact',
          newContactName: 'New Contact',
          newContactType: 'Lead',
          contactType: '',
          contactName: '',
          messageType: 'sms',
          ignoreNone: 'none',
          newCategory: 'prospect',
        },
      }),
      ...context,
    });
    expect(contactCore.createContact).toHaveBeenCalledWith(expect.objectContaining({
      phoneNumber: '+16505550100',
      newContactName: 'New Contact',
      newContactType: 'Lead',
      additionalSubmission: {
        messageType: 'sms',
        newCategory: 'prospect',
      },
    }));
    expect(contactCore.openContactPage).toHaveBeenCalledWith(expect.objectContaining({
      contactId: 'new-contact',
    }));
    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
      contactId: 'new-contact',
      contactType: 'Lead',
      contactName: 'New Contact',
    }));
  });

  it('submits a grouped manual message log form section for an existing contact', async () => {
    seedStorage({
      userSettings: {},
    });
    const { messageLogger, logCore } = await loadMessageLogger();

    await messageLogger.onEvent({
      data: eventFor({
        triggerType: 'logForm',
        formData: {
          section_0: {
            contact: 'contact-1',
            contactName: 'Jane Smith',
            contactType: 'Lead',
            newContactName: '',
            newContactType: '',
            contactPhoneNumber: '+16505550200',
            messageType: 'sms',
          },
        },
      }),
      ...context,
    });
    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
      contactId: 'contact-1',
      contactName: 'Jane Smith',
      contactPhoneNumber: '+16505550200',
      additionalSubmission: expect.objectContaining({
        messageType: 'sms',
      }),
    }));
  });

  it('opens a single message log page with cached contacts and defaulted form data', async () => {
    seedStorage({
      userSettings: {
        messageAutoPopup: { value: true },
      },
      implementedInterfaces: {
        findContactWithName: true,
      },
      'rc-crm-search-contact-+16505550100': [
        { id: 'cached-contact', type: 'Lead', name: 'Cached Contact' },
      ],
    });
    const { messageLogger, logUtil, logPage } = await loadMessageLogger();

    await messageLogger.onEvent({
      data: eventFor({
        triggerType: 'manual',
        redirect: true,
        conversation: conversation({
          conversationId: 'single-open',
          conversationLogId: 'single-log',
          type: 'Thread',
        }),
      }),
      ...context,
    });
    expect(logUtil.cacheLogPageData).toHaveBeenCalledWith(expect.objectContaining({
      id: 'single-open',
      logType: 'Message',
      getContactMatchResult: expect.objectContaining({
        '+16505550100': expect.arrayContaining([
          expect.objectContaining({ id: 'cached-contact' }),
        ]),
      }),
    }));
    expect(logPage.getLogPageRender).toHaveBeenCalledWith(expect.objectContaining({
      id: 'single-open',
      logType: 'Message',
      useContactSearch: true,
    }));
    expect(logUtil.logPageFormDataDefaulting).toHaveBeenCalledWith(expect.objectContaining({
      caseType: 'message',
      logType: 'messageLog',
    }));
    expect(getWidgetPostMessages()).toEqual(expect.arrayContaining([
      {
        message: {
          type: 'rc-adapter-update-messages-log-page',
          page: expect.objectContaining({ id: 'messageLogPage', defaulted: true }),
        },
        targetOrigin: '*',
      },
      {
        message: {
          type: 'rc-adapter-navigate-to',
          path: '/log/messages/single-open',
        },
        targetOrigin: '*',
      },
    ]));
  });

  it('opens a group message log page with fax-specific defaulted form data', async () => {
    seedStorage({
      userSettings: {
        messageAutoPopup: { value: true },
      },
      implementedInterfaces: {
        findContactWithName: true,
      },
      'rc-crm-search-contact-+16505550100': [
        { id: 'cached-contact', type: 'Lead', name: 'Cached Contact' },
      ],
    });
    const { messageLogger, logUtil, groupLogPage } = await loadMessageLogger();

    await messageLogger.onEvent({
      data: eventFor({
        triggerType: 'manual',
        redirect: true,
        conversation: conversation({
          conversationId: 'group-open',
          conversationLogId: 'group-log',
          type: 'Fax',
          correspondents: [
            { phoneNumber: '+16505550100' },
            { phoneNumber: '+16505550300' },
          ],
        }),
      }),
      ...context,
    });
    expect(groupLogPage.getGroupLogPageRender).toHaveBeenCalledWith(expect.objectContaining({
      id: 'group-open',
      useContactSearch: true,
    }));
    expect(logUtil.logPageFormDataDefaulting).toHaveBeenCalledWith(expect.objectContaining({
      caseType: 'fax',
    }));
  });

  it('stops automatic single SMS creation when Bullhorn changes after lookup', async () => {
    await withReplacedBullhornSession(loadMessageLogger, async ({ messageLogger }, options) => {
      await messageLogger.onEvent({ ...options, data: eventFor() });
    });
  });

  it.each(['auto', 'logForm'])('stops %s group creation when row one changes sessions', async triggerType => {
    const origin = 'https://cae.example';
    const platform = { auth: { type: 'oauth' } };
    const config = { platforms: { bullhorn: platform } };
    const session = { origin, owner: '123', token: 'first', id: 'A' };
    seedStorage({ 'platform-info': { platformName: 'bullhorn' }, bullhornUifSession: session,
      userSettings: { autoLogSMS: { value: true }, newContactType: { value: 'Lead' },
        unknownContactPreference: { value: 'createNewPlaceholderContact' } } });
    localStorage.setItem('sdk-rc-widgetplatform', JSON.stringify({ owner_id: session.owner }));
    vi.stubEnv('BULLHORN_UIF_ORIGIN', origin);
    vi.stubGlobal('navigator', { locks: { request: (_, run) => run() } });
    const http = vi.fn(async () => {
      seedStorage({ bullhornUifSession: { ...session, id: 'B', token: 'second' } });
      return Response.json({ successful: true, contact: { id: 7, name: 'Taylor' } });
    });
    vi.stubGlobal('fetch', http);
    vi.doMock('../../src/service/manifestService.ts', () => ({ getManifest: async () => config }));
    try {
      const { messageLogger, contactCore, logUtil, logCore } = await loadMessageLogger();
      const actual = await vi.importActual<typeof import('../../src/core/contact')>('../../src/core/contact');
      contactCore.createContact.mockImplementation(actual.createContact);
      logUtil.getLogConflictInfo.mockResolvedValue({ conflictType: CONSTANTS.UNKNOWN_CONTACT_CONFLICT_TYPE });
      const correspondents = [{ phoneNumber: '+111' }, { phoneNumber: '+222' }];
      if (triggerType === 'logForm') {
        await messageLogger.onEvent({ platformName: 'bullhorn', manifest: config, platform,
          data: eventFor({ triggerType: 'manual', redirect: true, conversation: conversation({ correspondents }) }) });
      }
      const messageRenderId = getWidgetPostMessages()[0]?.message.page.formData.section_0.messageRenderId;
      const formData = Object.fromEntries(correspondents.map(({ phoneNumber }, i) => [`section_${i}`, {
        messageRenderId, contact: 'createNewContact', contactPhoneNumber: phoneNumber,
        newContactType: 'Lead', newContactName: 'Taylor',
      }]));
      await messageLogger.onEvent({ platformName: 'bullhorn', manifest: config, platform,
        data: eventFor({ triggerType, redirect: true, conversation: conversation({ correspondents }), formData }) });
      expect(http).toHaveBeenCalledTimes(1);
      expect(http).toHaveBeenCalledWith(origin + '/contact', expect.objectContaining({ method: 'POST' }));
      expect(contactCore.createContact).toHaveBeenCalledTimes(1);
      expect(logCore.addLog).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('../../src/service/manifestService.ts');
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it.each([true, false])('skips failed placeholder creation for automatic SMS, group=%s', async group => {
    seedStorage({ userSettings: { autoLogSMS: { value: true }, newContactType: { value: 'Lead' },
      unknownContactPreference: { value: 'createNewPlaceholderContact' } } });
    const { messageLogger, contactCore, logUtil, logCore, util } = await loadMessageLogger();
    contactCore.getContact.mockResolvedValueOnce({ contactInfo: [{ isNewContact: true, additionalInfo: { Lead: { status: [] } } }] });
    contactCore.createContact.mockResolvedValueOnce({ matched: false, contactInfo: null,
      returnMessage: { message: 'Rate limit exceeded', messageType: 'warning', details: ['details'] } });
    logUtil.getLogConflictInfo.mockResolvedValueOnce({ hasConflict: true, conflictType: CONSTANTS.UNKNOWN_CONTACT_CONFLICT_TYPE });
    const correspondents = [{ phoneNumber: '+111' }, { phoneNumber: '+222' }].slice(0, group ? 2 : 1);
    await messageLogger.onEvent({ data: eventFor({ conversation: conversation({ correspondents }) }), ...context,
      platform: { page: { newContact: { additionalFields: [{ const: 'status' }] } } } });
    expect(contactCore.createContact).toHaveBeenCalledWith(expect.objectContaining({
      platformName: context.platformName, additionalSubmission: {},
    }));
    expect(util.showNotification).toHaveBeenCalledWith(expect.objectContaining({ message: 'Rate limit exceeded', details: ['details'] }));
    expect(logCore.addLog).toHaveBeenCalledTimes(group ? 1 : 0);
    if (group) expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({ contactPhoneNumber: '+222' }));
  });

  it.each([true, false])('handles failed manual SMS creation per row, group=%s', async group => {
    seedStorage({ userSettings: { openContactPageAfterCreation: { value: true } } });
    const { messageLogger, contactCore, logCore } = await loadMessageLogger();
    contactCore.createContact.mockResolvedValueOnce({ matched: false, contactInfo: null });
    const first = { contact: 'createNewContact', newContactType: 'Lead', contactPhoneNumber: '+111' };
    const second = { ...first, newContactType: 'Candidate', contactPhoneNumber: '+222' };
    await messageLogger.onEvent({ ...context, data: eventFor({ triggerType: 'logForm', redirect: true,
      formData: group ? { section_0: first, section_1: second } : first }) });
    expect(contactCore.openContactPage).toHaveBeenCalledTimes(group ? 1 : 0);
    expect(logCore.addLog).toHaveBeenCalledTimes(group ? 1 : 0);
    if (group) expect(contactCore.openContactPage).toHaveBeenCalledWith(expect.objectContaining({ contactType: 'Candidate' }));
  });

  it('creates placeholder contacts for unknown group SMS members when configured', async () => {
    seedStorage({
      userSettings: {
        autoLogSMS: { value: true },
        unknownContactPreference: { value: 'createNewPlaceholderContact' },
        newContactType: { value: 'Lead' },
        newContactNamePrefix: { value: 'Prefix ' },
      },
    });
    const { messageLogger, contactCore, logUtil, logCore } = await loadMessageLogger();

    contactCore.getContact
      .mockResolvedValueOnce({
        contactInfo: [{
          additionalInfo: {
            Lead: {
              category: [{ const: 'prospect', title: 'Prospect' }],
              region: 'West',
            },
          },
        }],
      })
      .mockResolvedValueOnce({
        contactInfo: [{ id: 'contact-2', type: 'Contact', name: 'Alex Green' }],
      });
    logUtil.getLogConflictInfo
      .mockResolvedValueOnce({
        hasConflict: true,
        conflictType: CONSTANTS.UNKNOWN_CONTACT_CONFLICT_TYPE,
        autoSelectAdditionalSubmission: {},
        requireManualDisposition: false,
      })
      .mockResolvedValueOnce({
        hasConflict: false,
        conflictType: 'No conflict',
        autoSelectAdditionalSubmission: { disposition: 'sms' },
        requireManualDisposition: false,
      });

    await messageLogger.onEvent({
      data: eventFor({
        conversation: conversation({
          correspondents: [
            { phoneNumber: '+16505550100', name: 'Jane' },
            { phoneNumber: '+16505550200' },
          ],
        }),
      }),
      ...context,
      platform: {
        page: {
          newContact: {
            additionalFields: [{ const: 'category' }, { const: 'region' }],
          },
        },
      },
    });

    expect(contactCore.createContact).toHaveBeenCalledWith(expect.objectContaining({
      phoneNumber: '+16505550100',
      newContactName: 'Prefix Jane +16505550100',
      newContactType: 'Lead',
      additionalSubmission: {
        category: 'prospect',
        region: 'West',
      },
    }));
    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
      contactId: 'new-contact',
      contactPhoneNumber: '+16505550100',
    }));
    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
      contactId: 'contact-2',
      contactPhoneNumber: '+16505550200',
    }));
  });

  it('selects group SMS multiple contacts by configured preference', async () => {
    seedStorage({
      userSettings: {
        autoLogSMS: { value: true },
        multipleContactsPreference: { value: 'firstAlphabetical' },
      },
    });
    const { messageLogger, contactCore, logUtil, logCore } = await loadMessageLogger();

    contactCore.getContact.mockResolvedValue({
      contactInfo: [
        { id: 'z-contact', type: 'Lead', name: 'Zoe Zeta', mostRecentActivityDate: '2026-07-01T08:00:00Z' },
        { id: 'a-contact', type: 'Lead', name: 'Amy Alpha', mostRecentActivityDate: '2026-07-02T08:00:00Z' },
      ],
    });
    logUtil.getLogConflictInfo.mockResolvedValue({
      hasConflict: true,
      conflictType: CONSTANTS.MULTIPLE_CONTACTS_CONFLICT_TYPE,
      autoSelectAdditionalSubmission: {},
      requireManualDisposition: false,
    });

    await messageLogger.onEvent({
      data: eventFor({
        conversation: conversation({
          correspondents: [
            { phoneNumber: '+16505550100' },
            { phoneNumber: '+16505550200' },
          ],
        }),
      }),
      ...context,
    });
    expect(logUtil.resolveMultipleContactsByPreference).toHaveBeenCalledWith(expect.objectContaining({
      preference: 'firstAlphabetical',
    }));
    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
      contactId: 'a-contact',
    }));

    seedStorage({
      userSettings: {
        autoLogSMS: { value: true },
        multipleContactsPreference: { value: 'mostRecentActivity' },
      },
    });
    logCore.addLog.mockClear();

    await messageLogger.onEvent({
      data: eventFor({
        conversation: conversation({
          conversationId: 'conversation-activity',
          conversationLogId: 'conversation-log-activity',
          correspondents: [
            { phoneNumber: '+16505550300' },
            { phoneNumber: '+16505550400' },
          ],
        }),
      }),
      ...context,
    });
    expect(logUtil.resolveMultipleContactsByPreference).toHaveBeenCalledWith(expect.objectContaining({
      preference: 'mostRecentActivity',
    }));
    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
      contactId: 'a-contact',
    }));
  });

  it('logs one-to-one SMS, voicemail, and fax using the multiple-contact preference', async () => {
    seedStorage({
      userSettings: {
        autoLogSMS: { value: true },
        multipleContactsPreference: { value: 'firstAlphabetical' },
      },
    });
    const { messageLogger, contactCore, logUtil, logCore, util } = await loadMessageLogger();
    const matchedContacts = [
      { id: 'z-contact', type: 'Lead', name: 'Zoe Zeta', createdDate: '2026-07-02T08:00:00Z', mostRecentActivityDate: '2026-07-01T08:00:00Z' },
      { id: 'a-contact', type: 'Lead', name: 'Amy Alpha', createdDate: '2026-07-01T08:00:00Z', mostRecentActivityDate: '2026-07-03T08:00:00Z' },
    ];
    contactCore.getContact.mockResolvedValue({ contactInfo: matchedContacts });
    logUtil.getLogConflictInfo.mockResolvedValue({
      hasConflict: true,
      conflictType: CONSTANTS.MULTIPLE_CONTACTS_CONFLICT_TYPE,
      autoSelectAdditionalSubmission: { disposition: 'sms' },
      requireManualDisposition: false,
    });

    await messageLogger.onEvent({
      data: eventFor(),
      ...context,
    });
    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
      contactId: 'a-contact',
      contactName: 'Amy Alpha',
      additionalSubmission: { disposition: 'sms' },
    }));
    expect(util.showNotification).not.toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('Message not logged'),
    }));

    seedStorage({
      userSettings: {
        autoLogVoicemail: { value: true },
        multipleContactsPreference: { value: 'mostRecentActivity' },
      },
    });
    logCore.addLog.mockClear();
    await messageLogger.onEvent({
      data: eventFor({
        conversation: conversation({
          conversationId: 'voicemail-pref',
          conversationLogId: 'voicemail-pref-log',
          type: 'VoiceMail',
        }),
      }),
      ...context,
    });
    expect(logUtil.resolveMultipleContactsByPreference).toHaveBeenCalledWith(expect.objectContaining({
      preference: 'mostRecentActivity',
    }));
    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
      contactId: 'a-contact',
      contactName: 'Amy Alpha',
    }));

    seedStorage({
      userSettings: {
        autoLogInboundFax: { value: true },
        multipleContactsPreference: { value: 'earliestCreated' },
      },
    });
    logCore.addLog.mockClear();
    await messageLogger.onEvent({
      data: eventFor({
        conversation: conversation({
          conversationId: 'fax-pref',
          conversationLogId: 'fax-pref-log',
          type: 'Fax',
          messages: [{ creationTime: '2026-07-03T08:00:00Z', direction: 'Inbound' }],
        }),
      }),
      ...context,
    });
    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
      contactId: 'a-contact',
      contactName: 'Amy Alpha',
    }));
  });

  it('still skips one-to-one SMS when the multiple-contact preference is skip logging', async () => {
    seedStorage({
      userSettings: {
        autoLogSMS: { value: true },
        multipleContactsPreference: { value: 'skipLogging' },
      },
    });
    const { messageLogger, contactCore, logUtil, logCore, util } = await loadMessageLogger();
    contactCore.getContact.mockResolvedValue({
      contactInfo: [
        { id: 'contact-a', type: 'Lead', name: 'Amy Alpha' },
        { id: 'contact-b', type: 'Lead', name: 'Zoe Zeta' },
      ],
    });
    logUtil.getLogConflictInfo.mockResolvedValue({
      hasConflict: true,
      conflictType: CONSTANTS.MULTIPLE_CONTACTS_CONFLICT_TYPE,
      autoSelectAdditionalSubmission: {},
      requireManualDisposition: false,
    });

    await messageLogger.onEvent({
      data: eventFor(),
      ...context,
    });

    expect(logCore.addLog).not.toHaveBeenCalled();
    expect(util.showNotification).toHaveBeenCalledWith(expect.objectContaining({
      message: 'Message not logged. Multiple contacts found.',
    }));
  });

  it('warns and skips when the earliest-created preference is missing created dates', async () => {
    seedStorage({
      userSettings: {
        autoLogSMS: { value: true },
        multipleContactsPreference: { value: 'earliestCreated' },
      },
    });
    const { messageLogger, contactCore, logUtil, logCore, util } = await loadMessageLogger();
    contactCore.getContact.mockResolvedValue({
      contactInfo: [
        { id: 'contact-a', type: 'Lead', name: 'Amy Alpha', createdDate: '2026-07-01T08:00:00Z' },
        { id: 'contact-b', type: 'Lead', name: 'Zoe Zeta' },
      ],
    });
    logUtil.getLogConflictInfo.mockResolvedValue({
      hasConflict: true,
      conflictType: CONSTANTS.MULTIPLE_CONTACTS_CONFLICT_TYPE,
      autoSelectAdditionalSubmission: {},
      requireManualDisposition: false,
    });

    await messageLogger.onEvent({
      data: eventFor(),
      ...context,
    });
    expect(logCore.addLog).not.toHaveBeenCalled();
    expect(util.showNotification).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('Message not logged. The earliest-created contact resolver requires every matched contact to include a created date.'),
    }));

    seedStorage({
      userSettings: {
        autoLogSMS: { value: true },
        multipleContactsPreference: { value: 'earliestCreated' },
      },
    });
    util.showNotification.mockClear();
    await messageLogger.onEvent({
      data: eventFor({
        conversation: conversation({
          conversationId: 'group-missing-created',
          conversationLogId: 'group-missing-created-log',
          correspondents: [
            { phoneNumber: '+16505550100' },
            { phoneNumber: '+16505550200' },
          ],
        }),
      }),
      ...context,
    });
    expect(logCore.addLog).not.toHaveBeenCalled();
    expect(util.showNotification).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('Group message not logged. The earliest-created contact resolver requires every matched contact to include a created date.'),
    }));
  });

  it('creates a placeholder contact for an unknown one-to-one SMS when configured', async () => {
    seedStorage({
      userSettings: {
        autoLogSMS: { value: true },
        unknownContactPreference: { value: 'createNewPlaceholderContact' },
        newContactType: { value: 'Lead' },
        newContactNamePrefix: { value: 'Prefix ' },
      },
    });
    const { messageLogger, contactCore, logUtil, logCore } = await loadMessageLogger();
    contactCore.getContact.mockResolvedValue({
      contactInfo: [{
        isNewContact: true,
        additionalInfo: {
          Lead: {
            category: [{ const: 'prospect', title: 'Prospect' }],
          },
        },
      }],
    });
    logUtil.getLogConflictInfo.mockResolvedValue({
      hasConflict: true,
      conflictType: CONSTANTS.UNKNOWN_CONTACT_CONFLICT_TYPE,
      autoSelectAdditionalSubmission: {},
      requireManualDisposition: false,
    });

    await messageLogger.onEvent({
      data: eventFor({
        conversation: conversation({
          correspondents: [{ phoneNumber: '+16505550100', name: 'Jane' }],
        }),
      }),
      ...context,
      platform: {
        page: {
          newContact: {
            additionalFields: [{ const: 'category' }],
          },
        },
      },
    });

    expect(contactCore.createContact).toHaveBeenCalledWith(expect.objectContaining({
      phoneNumber: '+16505550100',
      newContactName: 'Prefix Jane +16505550100',
      newContactType: 'Lead',
      additionalSubmission: { category: 'prospect' },
    }));
    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
      contactId: 'new-contact',
      contactName: 'New Contact',
    }));
  });

  it('skips auto logging for unsupported message types and empty contact matches', async () => {
    seedStorage({
      userSettings: {
        autoLogSMS: { value: true },
      },
    });
    const { messageLogger, contactCore, logUtil, logCore, util } = await loadMessageLogger();

    await messageLogger.onEvent({
      data: eventFor({
        conversation: conversation({
          conversationId: 'thread-1',
          conversationLogId: 'thread-log-1',
          type: 'Thread',
        }),
      }),
      ...context,
    });
    expect(logCore.addLog).not.toHaveBeenCalled();
    expect(logUtil.getLogConflictInfo).not.toHaveBeenCalled();

    contactCore.getContact.mockResolvedValueOnce({ contactInfo: null });
    logUtil.getLogConflictInfo.mockResolvedValueOnce({
      hasConflict: true,
      autoSelectAdditionalSubmission: {},
      requireManualDisposition: false,
    });
    await messageLogger.onEvent({
      data: eventFor({
        conversation: conversation({
          conversationId: 'sms-null-match',
          conversationLogId: 'sms-null-match-log',
        }),
      }),
      ...context,
    });
    expect(logCore.addLog).not.toHaveBeenCalled();
    expect(util.showNotification).toHaveBeenCalledWith(expect.objectContaining({
      message: 'Message not logged. Multiple contacts found.',
    }));

    contactCore.getContact.mockResolvedValueOnce({ contactInfo: [] });
    logUtil.getLogConflictInfo.mockResolvedValueOnce({
      hasConflict: true,
      conflictType: CONSTANTS.MULTIPLE_CONTACTS_CONFLICT_TYPE,
      autoSelectAdditionalSubmission: {},
      requireManualDisposition: false,
    });
    await messageLogger.onEvent({
      data: eventFor({
        conversation: conversation({
          conversationId: 'sms-empty-match',
          conversationLogId: 'sms-empty-match-log',
        }),
      }),
      ...context,
    });
    expect(logCore.addLog).not.toHaveBeenCalled();
  });

  it('creates a one-to-one placeholder when the platform has no new-contact fields', async () => {
    seedStorage({
      userSettings: {
        autoLogSMS: { value: true },
        unknownContactPreference: { value: 'createNewPlaceholderContact' },
        newContactType: { value: 'Lead' },
        newContactNamePrefix: { value: 'Prefix ' },
      },
    });
    const { messageLogger, contactCore, logUtil, logCore } = await loadMessageLogger();
    contactCore.getContact.mockResolvedValue({ contactInfo: [] });
    logUtil.getLogConflictInfo.mockResolvedValue({
      hasConflict: true,
      conflictType: CONSTANTS.UNKNOWN_CONTACT_CONFLICT_TYPE,
      autoSelectAdditionalSubmission: {},
      requireManualDisposition: false,
    });

    await messageLogger.onEvent({
      data: eventFor({
        conversation: conversation({
          correspondents: [{ phoneNumber: '+16505550100' }],
        }),
      }),
      ...context,
      platform: {
        page: {
          newContact: {},
        },
      },
    });

    expect(contactCore.createContact).toHaveBeenCalledWith(expect.objectContaining({
      phoneNumber: '+16505550100',
      newContactName: 'Prefix +16505550100',
      additionalSubmission: {},
    }));
    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
      contactId: 'new-contact',
    }));

    contactCore.createContact.mockClear();
    await messageLogger.onEvent({
      data: eventFor({
        conversation: conversation({
          conversationId: 'sms-placeholder-no-values',
          conversationLogId: 'sms-placeholder-no-values-log',
          correspondents: [{ phoneNumber: '+16505550123' }],
        }),
      }),
      ...context,
      platform: {
        page: {
          newContact: {
            additionalFields: [{ const: 'category' }],
          },
        },
      },
    });
    expect(contactCore.createContact).toHaveBeenCalledWith(expect.objectContaining({
      phoneNumber: '+16505550123',
      additionalSubmission: {},
    }));
  });

  it('skips SMS auto logging when disabled and logs voicemail without conflicts', async () => {
    seedStorage({
      userSettings: {
        autoLogSMS: { value: false },
      },
    });
    const { messageLogger, logCore, logUtil } = await loadMessageLogger();

    await messageLogger.onEvent({
      data: eventFor(),
      ...context,
    });
    expect(logCore.addLog).not.toHaveBeenCalled();

    seedStorage({
      userSettings: {
        autoLogVoicemail: { value: true },
      },
    });
    logUtil.getLogConflictInfo.mockResolvedValueOnce({
      hasConflict: false,
      autoSelectAdditionalSubmission: { voicemailType: 'vm' },
      requireManualDisposition: false,
    });

    await messageLogger.onEvent({
      data: eventFor({
        conversation: conversation({
          conversationId: 'voicemail-2',
          conversationLogId: 'voicemail-log-2',
          type: 'VoiceMail',
        }),
      }),
      ...context,
    });
    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
      additionalSubmission: { voicemailType: 'vm' },
      contactId: 'contact-1',
    }));
  });

  it('warns on inbound fax conflicts and ignores fax directions without enabled auto log', async () => {
    seedStorage({
      userSettings: {
        autoLogInboundFax: { value: true },
        autoLogOutboundFax: { value: false },
      },
    });
    const { messageLogger, logUtil, util, logCore } = await loadMessageLogger();

    logUtil.getLogConflictInfo.mockResolvedValueOnce({
      hasConflict: true,
      autoSelectAdditionalSubmission: {},
      requireManualDisposition: true,
    });
    await messageLogger.onEvent({
      data: eventFor({
        conversation: conversation({
          conversationId: 'fax-inbound',
          conversationLogId: 'fax-inbound-log',
          type: 'Fax',
          messages: [{ creationTime: '2026-07-03T08:00:00Z', direction: 'Inbound' }],
        }),
      }),
      ...context,
    });
    expect(util.showNotification).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('Fax not logged'),
    }));
    expect(util.showNotification).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('Manual disposition might be needed'),
    }));
    expect(logCore.addLog).not.toHaveBeenCalled();

    logUtil.getLogConflictInfo.mockResolvedValueOnce({
      hasConflict: false,
      autoSelectAdditionalSubmission: { faxType: 'outbound' },
      requireManualDisposition: false,
    });
    await messageLogger.onEvent({
      data: eventFor({
        conversation: conversation({
          conversationId: 'fax-outbound-disabled',
          conversationLogId: 'fax-outbound-disabled-log',
          type: 'Fax',
          messages: [{ creationTime: '2026-07-03T08:00:00Z', direction: 'Outbound' }],
        }),
      }),
      ...context,
    });
    expect(logCore.addLog).not.toHaveBeenCalled();
  });

  it('submits manual existing-contact forms and grouped new-contact forms', async () => {
    seedStorage({
      userSettings: {
        openContactPageAfterCreation: { value: true },
      },
    });
    const { messageLogger, contactCore, logCore } = await loadMessageLogger();

    await messageLogger.onEvent({
      data: eventFor({
        triggerType: 'logForm',
        redirect: false,
        formData: {
          contact: 'contact-1',
          newContactName: '',
          newContactType: '',
          contactType: 'Lead',
          contactName: 'Jane Smith',
          messageType: 'sms',
          ignoreNone: 'none',
          newCategory: 'none',
        },
      }),
      ...context,
    });
    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
      contactId: 'contact-1',
      contactType: 'Lead',
      contactName: 'Jane Smith',
    }));

    await messageLogger.onEvent({
      data: eventFor({
        triggerType: 'logForm',
        redirect: true,
        formData: {
          section_0: {
            contact: 'createNewContact',
            contactName: '',
            contactType: '',
            newContactName: 'Group New',
            newContactType: 'Lead',
            contactPhoneNumber: '+16505550999',
            messageType: 'sms',
            newCategory: 'prospect',
          },
        },
      }),
      ...context,
    });
    expect(contactCore.createContact).toHaveBeenCalledWith(expect.objectContaining({
      phoneNumber: '+16505550999',
      newContactName: 'Group New',
      newContactType: 'Lead',
    }));
    expect(contactCore.openContactPage).toHaveBeenCalledWith(expect.objectContaining({
      contactId: 'new-contact',
    }));
    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
      contactId: 'new-contact',
      contactName: 'Group New',
      contactPhoneNumber: '+16505550999',
    }));
  });

  it('handles disabled group auto logging and placeholder creation without optional group data', async () => {
    seedStorage({
      userSettings: {
        autoLogSMS: { value: false },
      },
    });
    const { messageLogger, contactCore, logUtil, logCore, util } = await loadMessageLogger();

    await messageLogger.onEvent({
      data: eventFor({
        conversation: conversation({
          conversationId: 'group-disabled',
          conversationLogId: 'group-disabled-log',
          correspondents: [
            { phoneNumber: '+16505550100' },
            { phoneNumber: '+16505550200' },
          ],
        }),
      }),
      ...context,
    });

    expect(contactCore.getContact).not.toHaveBeenCalled();
    expect(logCore.addLog).not.toHaveBeenCalled();
    expect(util.responseMessage).toHaveBeenCalledWith('request-1', { data: 'ok' });

    seedStorage({
      userSettings: {
        autoLogSMS: { value: true },
        unknownContactPreference: { value: 'createNewPlaceholderContact' },
        newContactType: { value: 'Lead' },
        newContactNamePrefix: { value: 'Prefix ' },
      },
    });
    contactCore.getContact
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        contactInfo: [{ id: 'contact-2', type: 'Lead', name: 'Alex Green' }],
      });
    logUtil.getLogConflictInfo
      .mockResolvedValueOnce({
        hasConflict: true,
        conflictType: CONSTANTS.UNKNOWN_CONTACT_CONFLICT_TYPE,
        autoSelectAdditionalSubmission: {},
        requireManualDisposition: false,
      })
      .mockResolvedValueOnce({
        hasConflict: false,
        conflictType: 'No conflict',
        autoSelectAdditionalSubmission: { disposition: 'sms' },
        requireManualDisposition: false,
      });

    await messageLogger.onEvent({
      data: eventFor({
        conversation: conversation({
          conversationId: 'group-placeholder-defaults',
          conversationLogId: 'group-placeholder-defaults-log',
          correspondents: [
            { phoneNumber: '+16505550300' },
            { phoneNumber: '+16505550400' },
          ],
        }),
      }),
      ...context,
      platform: {},
    });

    expect(contactCore.createContact).toHaveBeenCalledWith(expect.objectContaining({
      phoneNumber: '+16505550300',
      newContactName: 'Prefix +16505550300',
      additionalSubmission: {},
    }));
    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
      contactId: 'new-contact',
      contactPhoneNumber: '+16505550300',
    }));
    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
      contactId: 'contact-2',
      contactPhoneNumber: '+16505550400',
    }));
  });

  it('opens SMS and voicemail message pages with cached-contact fallbacks', async () => {
    seedStorage({
      userSettings: {
        messageAutoPopup: { value: true },
      },
      'rc-crm-search-contact-+16505550100': [
        { id: 'contact-1', type: 'Lead', name: 'Duplicate Cached' },
      ],
    });
    const { messageLogger, contactCore, logUtil, logPage } = await loadMessageLogger();

    contactCore.getContact.mockResolvedValueOnce({
      contactInfo: [{ id: 'contact-1', type: 'Lead', name: 'Jane Smith' }],
    });
    await messageLogger.onEvent({
      data: eventFor({
        triggerType: 'manual',
        redirect: true,
        conversation: conversation({
          conversationId: 'sms-open',
          conversationLogId: 'sms-open-log',
          type: 'SMS',
        }),
      }),
      ...context,
    });

    expect(logUtil.logPageFormDataDefaulting).toHaveBeenCalledWith(expect.objectContaining({
      caseType: 'message',
    }));
    expect(logPage.getLogPageRender).toHaveBeenCalledWith(expect.objectContaining({
      contactInfo: [expect.objectContaining({ id: 'contact-1' })],
    }));

    seedStorage({
      userSettings: {
        messageAutoPopup: { value: true },
      },
    });
    contactCore.getContact.mockResolvedValueOnce({});
    await messageLogger.onEvent({
      data: eventFor({
        triggerType: 'manual',
        redirect: true,
        conversation: conversation({
          conversationId: 'voicemail-open',
          conversationLogId: 'voicemail-open-log',
          type: 'VoiceMail',
        }),
      }),
      ...context,
    });

    expect(logPage.getLogPageRender).toHaveBeenLastCalledWith(expect.objectContaining({
      id: 'voicemail-open',
      contactInfo: [],
      useContactSearch: undefined,
    }));
    expect(logUtil.logPageFormDataDefaulting).toHaveBeenLastCalledWith(expect.objectContaining({
      caseType: 'voicemail',
      logType: 'messageLog',
    }));
  });

  it('submits manual message forms when optional field configuration is absent', async () => {
    seedStorage({
      userSettings: {},
    });
    const { messageLogger, logCore } = await loadMessageLogger();
    const minimalManifest = {
      serverUrl: 'https://server.example',
      platforms: {
        salesforce: {
          page: {},
        },
      },
    };

    await messageLogger.onEvent({
      data: eventFor({
        triggerType: 'logForm',
        formData: {
          contact: 'contact-1',
          newContactName: 'Renamed Contact',
          newContactType: 'Lead',
          contactType: 'Contact',
          contactName: 'Jane Smith',
        },
      }),
      ...context,
      manifest: minimalManifest,
    });

    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
      contactId: 'contact-1',
      contactType: 'Lead',
      contactName: 'Renamed Contact',
      additionalSubmission: {},
    }));
  });

  it('does not open message pages when neither redirect nor auto popup is enabled', async () => {
    seedStorage({
      userSettings: {
        messageAutoPopup: { value: false },
      },
    });
    const { messageLogger, logUtil, logPage, groupLogPage, util } = await loadMessageLogger();

    await messageLogger.onEvent({
      data: eventFor({
        triggerType: 'manual',
        redirect: false,
      }),
      ...context,
    });

    expect(logUtil.cacheLogPageData).not.toHaveBeenCalled();
    expect(logPage.getLogPageRender).not.toHaveBeenCalled();
    expect(groupLogPage.getGroupLogPageRender).not.toHaveBeenCalled();
    expect(getWidgetPostMessages()).toEqual([]);
    expect(util.responseMessage).toHaveBeenCalledWith('request-1', { data: 'ok' });
  });
});

describe('UIF message widget', () => {
  const http = uif.setupCalls();
  const options = { platformName: 'bullhorn', platform: uif.platform, manifest: uif.manifest };
  const binding = { origin: uif.origin, owner: '123', id: 'A' };
  const key = (part: string) => JSON.stringify(['bullhornMessage', uif.origin, '123', 'A', 'rc-crm-conversation-' + part + '-conversation-log-1']);

  it.each([
    ['SMS', 'Inbound', 'autoLogSMS'],
    ['VoiceMail', 'Inbound', 'autoLogVoicemail'],
    ['Fax', 'Inbound', 'autoLogInboundFax'],
    ['Fax', 'Outbound', 'autoLogOutboundFax'],
  ])('checks %s %s eligibility before using a saved contact', async (type, direction, setting) => {
    const { messageLogger, logCore, contactCore, util } = await loadMessageLogger();
    const data = eventFor({ conversation: conversation({ type, messages: [{ id: 123, direction }], selectedMessageIds: [123] }), selectedMessageIds: [123] });
    const userSettings = { autoLogSMS: { value: true }, autoLogVoicemail: { value: true },
      autoLogInboundFax: { value: true }, autoLogOutboundFax: { value: true }, [setting]: { value: false } };
    seedStorage({ userSettings, [key('pref')]: { contact: { id: 25, type: 'Lead' } } });
    await messageLogger.onEvent({ ...options, data });
    expect(logCore.addLog).not.toHaveBeenCalled();
    expect(contactCore.getContact).not.toHaveBeenCalled();
    expect(contactCore.createContact).not.toHaveBeenCalled();
    expect(util.responseMessage).toHaveBeenCalledWith('request-1', { data: 'ok' });
    seedStorage({ userSettings: { [setting]: { value: true } } });
    await messageLogger.onEvent({ ...options, data });
    expect(logCore.addLog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ contactId: 25 }));
    expect(logCore.addLog.mock.calls[0][0]).not.toHaveProperty('selectedMessageIds');
    expect(logCore.addLog.mock.calls[0][0].logInfo).not.toHaveProperty('selectedMessageIds');
  });

  it('uses the chosen group member contact for Note Action and skips extension recipients', async () => {
    const { messageLogger, logCore, contactCore, logUtil } = await loadMessageLogger();
    seedStorage({ userSettings: { autoLogSMS: { value: true }, multipleContactsPreference: { value: 'firstAlphabetical' } } });
    const chosen = { name: 'Alice', id: 71, additionalInfo: { noteActions: [{ const: 'SMS' }] } };
    contactCore.getContact.mockResolvedValueOnce({ contactInfo: [{ name: 'Bob', id: 72 }, chosen] });
    logUtil.getLogConflictInfo.mockResolvedValueOnce({ hasConflict: true, conflictType: CONSTANTS.MULTIPLE_CONTACTS_CONFLICT_TYPE })
      .mockResolvedValueOnce({ hasConflict: false, autoSelectAdditionalSubmission: { noteActions: 'SMS' } });
    const correspondents = [{ extensionNumber: '101' }, { phoneNumber: '+16505550100' }];
    await messageLogger.onEvent({ ...options, data: eventFor({ conversation: conversation({ correspondents }) }) });
    expect(contactCore.getContact).toHaveBeenCalledTimes(1);
    expect(logUtil.getLogConflictInfo).toHaveBeenLastCalledWith(expect.objectContaining({ contactInfo: [chosen] }));
    expect(logCore.addLog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      contactId: 71, additionalSubmission: { noteActions: 'SMS' }, logInfo: expect.objectContaining({ correspondents }),
    }));
  });

  it.each([
    [1, CONSTANTS.UNKNOWN_CONTACT_CONFLICT_TYPE, 'unknownContactPreference', 'createNewPlaceholderContact'],
    [2, CONSTANTS.UNKNOWN_CONTACT_CONFLICT_TYPE, 'unknownContactPreference', 'createNewPlaceholderContact'],
    [1, CONSTANTS.MULTIPLE_CONTACTS_CONFLICT_TYPE, 'multipleContactsPreference', 'firstAlphabetical'],
    [2, CONSTANTS.MULTIPLE_CONTACTS_CONFLICT_TYPE, 'multipleContactsPreference', 'firstAlphabetical'],
  ] as const)('refreshes policy for %i SMS recipient(s) and %s while SMS stays enabled', async (count, conflictType, key, value) => {
    const { messageLogger, logCore, contactCore, logUtil } = await loadMessageLogger();
    const userSettings = { autoLogSMS: { value: true }, [key]: { value } };
    seedStorage({ userSettings });
    logUtil.getLogConflictInfo.mockImplementationOnce(async () => {
      seedStorage({ userSettings: { ...userSettings, [key]: { value: 'skipLogging' } } });
      return { hasConflict: true, conflictType };
    });
    const correspondents = [{ phoneNumber: '111' }, { phoneNumber: '222' }].slice(0, count);
    await messageLogger.onEvent({ ...options, data: eventFor({ conversation: conversation({ correspondents }) }) });
    expect(logUtil.getLogConflictInfo).toHaveBeenCalled();
    expect(contactCore.createContact).not.toHaveBeenCalled();
    expect(logCore.addLog).toHaveBeenCalledTimes(count - 1);
    if (count === 2) expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({ contactPhoneNumber: '222' }));
  });

  it('withholds the SMS Note when policy changes while creating the placeholder', async () => {
    const { messageLogger, logCore, contactCore, logUtil } = await loadMessageLogger();
    const autoLogSMS = { value: true };
    seedStorage({ userSettings: { autoLogSMS, unknownContactPreference: { value: 'createNewPlaceholderContact' } } });
    logUtil.getLogConflictInfo.mockResolvedValueOnce({ hasConflict: true, conflictType: CONSTANTS.UNKNOWN_CONTACT_CONFLICT_TYPE });
    contactCore.createContact.mockImplementationOnce(async () => {
      seedStorage({ userSettings: { autoLogSMS, unknownContactPreference: { value: 'skipLogging' } } });
      return { contactInfo: { id: 'new-contact', type: 'Lead', name: 'New Contact' } };
    });
    await messageLogger.onEvent({ ...options, data: eventFor() });
    expect(contactCore.createContact).toHaveBeenCalledTimes(1);
    expect(logCore.addLog).not.toHaveBeenCalled();
  });

  it('stops before placeholder creation if SMS is disabled during lookup', async () => {
    const { messageLogger, logCore, contactCore, logUtil } = await loadMessageLogger();
    seedStorage({ userSettings: { autoLogSMS: { value: true }, unknownContactPreference: { value: 'createNewPlaceholderContact' } } });
    logUtil.getLogConflictInfo.mockImplementationOnce(async () => {
      seedStorage({ userSettings: {} });
      return { hasConflict: true, conflictType: CONSTANTS.UNKNOWN_CONTACT_CONFLICT_TYPE };
    });
    await messageLogger.onEvent({ ...options, data: eventFor() });
    expect(logUtil.getLogConflictInfo).toHaveBeenCalled();
    expect(contactCore.createContact).not.toHaveBeenCalled();
    expect(logCore.addLog).not.toHaveBeenCalled();
  });

  it('uses only the current session preference and forwards a manual selection', async () => {
    seedStorage({ userSettings: { autoLogSMS: { value: true } }, [key('pref')]: { contact: { id: 25, type: 'Lead' }, additionalSubmission: { noteActions: 'SMS' } },
      'rc-crm-conversation-pref-conversation-log-1': { contact: { id: 9 } } });
    const { messageLogger, logCore, contactCore, util } = await loadMessageLogger();
    await messageLogger.onEvent({ ...options, data: eventFor() });
    expect(contactCore.getContact).not.toHaveBeenCalled();
    expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({ contactId: 25, messageSession: binding,
      additionalSubmission: { noteActions: 'SMS' } }));
    await messageLogger.onEvent({ ...options, data: eventFor({ triggerType: 'manual', redirect: true }) });
    const { messageRenderId } = getWidgetPostMessages()[0].message.page.formData;
    await messageLogger.onEvent({ ...options, data: eventFor({ triggerType: 'logForm', selectedMessageIds: [1],
      formData: { messageRenderId, contact: '["Lead",7]', newContactType: '', contactType: 'Lead' } }) });
    expect(logCore.addLog).toHaveBeenLastCalledWith(expect.objectContaining({ messageSession: binding, contactId: 7, selectedMessageIds: [1] }));
    expect(util.responseMessage).toHaveBeenCalledWith('request-1', { data: 'ok' });
  });

  it('stops group auto logging after a session change during the first write', async () => {
    seedStorage({ userSettings: { autoLogSMS: { value: true } } });
    const { messageLogger, logCore } = await loadMessageLogger();
    logCore.addLog.mockImplementationOnce(async () => seedStorage({ bullhornUifSession: { ...uif.session, id: 'B' } }));
    await messageLogger.onEvent({ ...options, data: eventFor({ conversation: conversation({
      correspondents: [{ phoneNumber: '111' }, { phoneNumber: '222' }] }) }) });
    expect(logCore.addLog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageSession: binding, contactPhoneNumber: '111' }));
  });

  it('acknowledges a stale form without submitting to a replacement session', async () => {
    const { messageLogger, util, logCore } = await loadMessageLogger();
    await messageLogger.onEvent({ ...options, data: eventFor({ triggerType: 'manual', redirect: true }) });
    seedStorage({ bullhornUifSession: { ...uif.session, id: 'B' } });
    await messageLogger.onEvent({ ...options, data: eventFor({ triggerType: 'logForm', formData: { contact: '7' } }) });
    expect(logCore.addLog).not.toHaveBeenCalled();
    expect(util.responseMessage).toHaveBeenCalledTimes(2);
  });

  it('maps a configured SMS default through each group section and ignores root metadata', async () => {
    const { messageLogger, logCore, contactCore, util, groupLogPage, logUtil, userCore } = await loadMessageLogger();
    const renderer = await vi.importActual<typeof import('../../src/components/groupLogPage')>('../../src/components/groupLogPage');
    const helper = await vi.importActual<typeof import('../../src/lib/logUtil')>('../../src/lib/logUtil');
    groupLogPage.getGroupLogPageRender.mockImplementation(renderer.default.getGroupLogPageRender);
    logUtil.logPageFormDataDefaulting.mockImplementation(helper.logPageFormDataDefaulting);
    userCore.getCustomSetting = (settings, id) => settings[id];
    seedStorage({ userSettings: { smsAction: { value: 'SMS' } } });
    const platform = {
      ...uif.platform, name: 'bullhorn', displayName: 'Bullhorn',
      settings: [{ id: 'actions', items: [{ id: 'smsAction' }] }],
      page: { messageLog: { additionalFields: [{ const: 'noteActions', type: 'selection',
        defaultSettingId: 'actions', defaultSettingValues: { message: { settingId: 'smsAction' } } }] } },
    };
    const config = { ...options, platform, manifest: { ...uif.manifest, platforms: { bullhorn: platform } } };
    const thread = conversation({ correspondents: [{ phoneNumber: '111' }, { phoneNumber: '222' }] });
    for (const id of [1, 2]) {
      contactCore.getContact.mockResolvedValueOnce({ contactInfo: [{ id, type: 'Lead', name: 'Alex',
        additionalInfo: { noteActions: [{ const: 'Call', title: 'Call' }, { const: 'sms-' + id, title: 'SMS' }] } }] });
    }
    await messageLogger.onEvent({ ...config, data: eventFor({ triggerType: 'manual', redirect: true, conversation: thread }) });
    expect(util.responseMessage).toHaveBeenCalledWith('request-1', { data: 'ok' });
    const { formData } = getWidgetPostMessages()[0].message.page;
    expect(formData).not.toHaveProperty('noteActions');
    expect(formData.section_0.messageRenderId).toEqual(expect.any(String));
    expect(formData.section_1.messageRenderId).toBe(formData.section_0.messageRenderId);
    expect(formData.section_0.noteActions).toBe('sms-1');
    expect(formData.section_1.noteActions).toBe('sms-2');
    await messageLogger.onEvent({ ...config, data: eventFor({ triggerType: 'logForm', conversation: thread,
      formData: { ...formData, noteActions: 'SMS', section_meta: {}, selectedMessageIds: [7] } }) });
    expect(util.responseMessage).toHaveBeenCalledTimes(2);
    expect(logCore.addLog).toHaveBeenCalledTimes(2);
    for (const id of [1, 2]) {
      expect(logCore.addLog).toHaveBeenCalledWith(expect.objectContaining({
        contactId: id, additionalSubmission: { noteActions: 'sms-' + id }, selectedMessageIds: [7],
      }));
    }
  });

  it.each([false, true])('rejects delayed forms after reopening the same bucket, group=%s', async group => {
    const { messageLogger, logCore, util } = await loadMessageLogger();
    const thread = conversation(group ? { correspondents: [{ phoneNumber: '111' }, { phoneNumber: '222' }] } : {});
    const render = async () => {
      await messageLogger.onEvent({ ...options, data: eventFor({ triggerType: 'manual', redirect: true, conversation: thread }) });
      const form = getWidgetPostMessages().at(-2).message.page.formData;
      for (const row of group ? Object.values<any>(form) : [form]) row.contact = '7';
      return form;
    };
    const submit = formData => messageLogger.onEvent({ ...options, data: eventFor({ triggerType: 'logForm', conversation: thread, formData }) });
    const stale = await render();
    seedStorage({ bullhornUifSession: { ...uif.session, id: 'B' } });
    const fresh = await render();
    await submit(stale);
    if (group) await submit({ ...fresh, section_1: stale.section_1 });
    expect(logCore.addLog).not.toHaveBeenCalled();
    expect(util.responseMessage).toHaveBeenCalledTimes(group ? 4 : 3);
    await submit(fresh);
    expect(logCore.addLog).toHaveBeenCalledTimes(group ? 2 : 1);
  });

  it.each([false, true])('ignores delayed search results after page replacement, reconnect=%s', async reconnect => {
    const { messageLogger, logUtil, logPage } = await loadMessageLogger();
    const handler = await import('../../src/eventHandlers/rc-post-message-request/customizedPage/inputChanged/pages/contactSearchResultMessageLog');
    const input = await import('../../src/eventHandlers/rc-post-message-request/messageLogger/inputChanged');
    const search = await import('../../src/eventHandlers/rc-post-message-request/custom-button-click/contactSearch/contactSearchAdapterButtonMessageLog');
    const get = vi.spyOn((await import('axios')).default, 'get');
    Object.assign(logPage, { getUpdatedLogPageRender: ({ updateData }) => updateData });
    const render = async (id: string) => {
      await messageLogger.onEvent({ ...options, data: eventFor({ triggerType: 'manual', redirect: true }) });
      const { messageCacheKey, ...page } = logUtil.cacheLogPageData.mock.lastCall[0];
      seedStorage({ [messageCacheKey]: page });
      const formData = { ...getWidgetPostMessages().at(-2).message.page.formData, contactPhoneNumber: '111', contact: 'searchContact' };
      await input.onEvent({ ...options, data: { body: { keys: ['contact'], formData } } });
      const button = getWidgetPostMessages().at(-2).message.page;
      get.mockResolvedValueOnce({ data: { successful: true, contact: [{ id, type: 'Lead' }] } });
      await search.onEvent({ ...options, data: { body: { button } } });
      const result = getWidgetPostMessages().at(-2).message.page;
      expect(result.id).toBe('contactSearchResultMessageLog');
      expect(result.formData.messageRenderId).toBe(page.messageRenderId);
      return result.formData;
    };
    const select = form => handler.onEvent({ ...options, data: { body: { keys: ['contactList'], page: { formData: form },
      formData: { ...form, contactList: JSON.stringify(['Lead', form.contactInfo[0].id]) } } } });
    const stale = await render('old');
    if (reconnect) seedStorage({ bullhornUifSession: { ...uif.session, id: 'B' } });
    const fresh = await render('new');
    const searchKey = JSON.stringify(['bullhornMessage', uif.origin, '123', reconnect ? 'B' : 'A', 'rc-crm-search-contact-111']);
    get.mockRestore();
    const count = getWidgetPostMessages().length;
    await select(stale);
    expect(readStorage()[searchKey]).toBeUndefined();
    expect(getWidgetPostMessages()).toHaveLength(count);
    await select(fresh);
    expect(readStorage()[searchKey]).toEqual(fresh.contactInfo);
    expect(getWidgetPostMessages().at(-3).message.page.formData.messageRenderId).toBe(fresh.messageRenderId);
  });

  it('keeps daily match local and isolated through reconnect', async () => {
    const { util } = await loadMessageLogger();
    const handler = await loadModule('../../src/eventHandlers/rc-post-message-request/messageLogger/match/index.ts');
    seedStorage({ [key('log')]: { logged: true }, 'rc-crm-conversation-log-other': { logged: true } });
    const data = { requestId: 'match', body: { conversationLogIds: ['conversation-log-1', 'other'] } };
    await handler.onEvent({ ...options, data });
    expect(util.responseMessage).toHaveBeenCalledWith('match', { data: { 'conversation-log-1': [{ id: 'dummyId' }] } });
    seedStorage({ bullhornUifSession: { ...uif.session, id: 'B' } });
    await handler.onEvent({ ...options, data });
    expect(util.responseMessage).toHaveBeenLastCalledWith('match', { data: {} });
    expect(http).not.toHaveBeenCalled();
  });

  it('preserves repeated hits and misses over two batches with the exact group key', async () => {
    const { util } = await loadMessageLogger();
    const handler = await loadModule('../../src/eventHandlers/rc-post-message-request/messageLogger/match/index.ts');
    const messageIds = [...Array.from({ length: 100 }, (_, i) => i + 1), 1];
    const row = (messageId: string) => messageId === '1' ? { messageId, matched: true, logId: '77' } : { messageId, matched: false };
    http.mockImplementation(async (url, init) => {
      expect(url).toBe(uif.origin + '/messageLog/match');
      const body = JSON.parse(String(init.body));
      expect(body.conversationId).toBe('thread-7');
      return Response.json({ successful: true, logs: body.messageIds.map(row), messageLogs: { 1: '77' } });
    });
    await handler.onEvent({ ...options, data: { requestId: 'match', body: { conversationId: 'thread-7', messageIds } } });
    expect(http.mock.calls.map(([, init]) => JSON.parse(String(init.body)).messageIds.length)).toEqual([100, 1]);
    expect(util.responseMessage).toHaveBeenCalledWith('match', { data: {
      successful: true, logs: messageIds.map(String).map(row), messageLogs: { 1: '77' },
    } });
  });
});
