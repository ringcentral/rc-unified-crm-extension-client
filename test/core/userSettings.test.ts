import { loadModule } from '../helpers/loadModule';

let userCore;

beforeEach(async () => {
  vi.resetModules();
  userCore = await loadModule('../../src/core/user.ts');
});

describe('user settings getters', () => {
  it('maps legacy outgoing call pop "onAnswer" to "onFirstRing"', () => {
    expect(userCore.getOutgoingCallPop({ openContactPageFromOutgoingCall: { value: 'onAnswer' } }).value).toBe('onFirstRing');
    expect(userCore.getIncomingCallPop({ openContactPageFromIncomingCall: { value: 'onAnswer' } }).value).toBe('onAnswer');
  });

  it('uses documented defaults for key feature toggles', () => {
    expect(userCore.getAutoLogCallSetting({}).value).toBe(false);
    expect(userCore.getAutoLogSMSSetting({}).value).toBe(false);
    expect(userCore.getShowChatTabSetting({}).value).toBe(true);
    expect(userCore.getShowMeetingsTabSetting({}).value).toBe(true);
    expect(userCore.getShowTextTabSetting({}).value).toBe(true);
    expect(userCore.getShowFaxTabSetting({}).value).toBe(true);
    expect(userCore.getShowVoicemailTabSetting({}).value).toBe(true);
    expect(userCore.getShowRecordingsTabSetting({}).value).toBe(true);
    expect(userCore.getShowContactsTabSetting({}).value).toBe(true);
    expect(userCore.getShowCalldownTabSetting({}).value).toBe(true);
    expect(userCore.getShowAppointmentsTabSetting({}).value).toBe(true);
    expect(userCore.getC2DMatcherTypeSetting({}).value).toBe('libPhone');
    expect(userCore.getNotificationLevelSetting({}).value).toEqual(['success', 'warning', 'error']);
    expect(userCore.getLanguageSetting({}).value).toBe('auto');
  });

  it('exposes the language setting with admin-managed read-only support', () => {
    expect(userCore.getLanguageSetting({ language: { value: 'de-DE', customizable: true } })).toEqual({
      value: 'de-DE',
      readOnly: false,
      readOnlyReason: '',
    });
    expect(userCore.getLanguageSetting({ language: { value: 'ja-JP', customizable: false } })).toEqual({
      value: 'ja-JP',
      readOnly: true,
      readOnlyReason: 'This setting is managed by admin',
    });
  });

  it('marks settings read-only when admin made them non-customizable', () => {
    expect(userCore.getAutoLogSMSSetting({
      autoLogSMS: {
        value: true,
        customizable: false,
      },
    })).toEqual({
      value: true,
      readOnly: true,
      readOnlyReason: 'This setting is managed by admin',
    });
  });

  it('disables client-side call auto-log when account server-side logging is enabled', () => {
    expect(userCore.getAutoLogCallSetting({
      autoLogCall: { value: true },
      serverSideLogging: {
        enable: true,
        loggingLevel: 'Account',
      },
    })).toEqual({
      value: false,
      readOnly: true,
      readOnlyReason: 'This cannot be turn ON becauase server side logging is enabled by admin',
      warning: 'Unavailable while server side call logging enabled',
    });
  });

  it('disables client-side call auto-log for admins when server-side logging is enabled below account level', () => {
    const userSettings = {
      autoLogCall: { value: true, customizable: true },
      serverSideLogging: {
        enable: true,
        loggingLevel: 'User',
      },
    };

    expect(userCore.getAutoLogCallSetting(userSettings, false)).toEqual({
      value: true,
      readOnly: false,
      readOnlyReason: '',
    });
    expect(userCore.getAutoLogCallSetting(userSettings, true)).toEqual({
      value: false,
      readOnly: true,
      readOnlyReason: 'This cannot be turn ON becauase server side logging is enabled by admin',
      warning: 'Unavailable while server side call logging enabled',
    });
  });

  it('normalizes click-to-dial and quick access URL settings', () => {
    expect(userCore.getClickToDialEmbedMode({}).value).toBe('crmOnly');
    expect(userCore.getQuickAccessButtonEmbedMode({}).value).toBe('crmOnly');
    expect(userCore.getClickToDialUrls({ clickToDialUrls: { value: '' } }).value).toEqual([]);
    expect(userCore.getQuickAccessButtonUrls({ quickAccessButtonUrls: { value: '' } }).value).toEqual([]);
    expect(userCore.getQuickAccessButtonUrls({ quickAccessButtonUrls: { value: ['https://crm.example/*'] } }).value)
      .toEqual(['https://crm.example/*']);
  });

  it('returns custom setting values, defaults, options, and read-only state', () => {
    expect(userCore.getCustomSetting({
      crmStage: {
        value: 'Demo',
        customizable: false,
        options: ['Demo', 'Closed'],
      },
    }, 'crmStage', 'Default')).toEqual({
      value: 'Demo',
      readOnly: true,
      readOnlyReason: 'This setting is managed by admin',
      options: ['Demo', 'Closed'],
    });

    expect(userCore.getCustomSetting({}, 'missing', 'Default')).toEqual({
      value: 'Default',
      readOnly: false,
      readOnlyReason: 'This setting is managed by admin',
      options: [],
    });

    expect(userCore.getCustomSetting(undefined, 'missing', 'Default')).toEqual({
      value: null,
      readOnly: false,
      readOnlyReason: '',
    });

    expect(userCore.getCustomSetting({
      crmStage: {
        value: 'Demo',
        customizable: true,
      },
    }, 'crmStage', 'Default')).toEqual({
      value: 'Demo',
      readOnly: false,
      readOnlyReason: '',
      options: [],
    });
  });

  it('extracts active plugin settings and skips removed plugins', () => {
    const userSettings = {
      plugin_a: { value: { version: '1.0.0' } },
      plugin_b: { value: { version: '2.0.0' }, isRemoved: true },
      plugin_c: {},
      unrelated: { value: true },
    };

    expect(userCore.getAllPluginSettings(userSettings)).toEqual({
      a: { version: '1.0.0' },
      c: null,
    });
    expect(userCore.getPluginSetting(userSettings, 'a')).toEqual({ version: '1.0.0' });
  });

  it('returns defaults for logging, call pop, AI, report, appointment, and formatting settings', () => {
    const defaults: Array<[string, unknown]> = [
      ['getAutoLogVoicemailSetting', false],
      ['getAutoLogInboundFaxSetting', false],
      ['getAutoLogOutboundFaxSetting', false],
      ['getEnableRetroCallLogSync', true],
      ['getOneTimeLogSetting', false],
      ['getCallPopSetting', false],
      ['getSMSPopSetting', false],
      ['getIncomingCallPop', 'disabled'],
      ['getOutgoingCallPop', 'disabled'],
      ['getCallPopMultiMatchBehavior', 'promptToSelect'],
      ['getopenContactPageAfterCreationSetting', false],
      ['getDeveloperModeSetting', false],
      ['getAutoOpenSetting', false],
      ['getShowAiAssistantWidgetSetting', false],
      ['getAutoStartAiAssistantSetting', false],
      ['getShowUserReportTabSetting', true],
      ['getClickToDialEmbedMode', 'crmOnly'],
      ['getQuickAccessButtonEmbedMode', 'crmOnly'],
      ['getAddCallLogNoteSetting', true],
      ['getAddCallSessionIdSetting', false],
      ['getAddRingCentralUserNameSetting', false],
      ['getAddRingCentralNumberSetting', false],
      ['getAddCallLogSubjectSetting', true],
      ['getAddCallLogContactNumberSetting', true],
      ['getAddCallLogDateTimeSetting', true],
      ['getLogDateFormatSetting', 'YYYY-MM-DD hh:mm:ss A'],
      ['getMessageLogDateFormatSetting', 'YYYY-MM-DD hh:mm:ss A'],
      ['getAddCallLogDurationSetting', true],
      ['getAddCallLogResultSetting', true],
      ['getAddCallLogRecordingSetting', true],
      ['getAddCallLogAiNoteSetting', true],
      ['getAddCallLogTranscriptSetting', true],
      ['getUnknownContactPreferenceSetting', 'skipLogging'],
      ['getMultipleContactsPreferenceSetting', 'skipLogging'],
      ['getNewContactTypeSetting', null],
      ['getNewContactNamePrefixSetting', 'PlaceholderContact'],
      ['getPhoneNumberDisplayFormatTypeSetting', 'national'],
      ['getPhoneNumberDisplayFormatTemplateSetting', ''],
      ['getQuickAccessButtonSizeSetting', 'large'],
    ];

    for (const [getter, defaultValue] of defaults) {
      expect(userCore[getter]({}).value).toEqual(defaultValue);
    }
  });

  it('marks remaining getters read-only when managed by admin and preserves configured values', () => {
    const managedSettings = {
      autoLogVoicemail: { value: true, customizable: false },
      autoLogInboundFax: { value: true, customizable: false },
      autoLogOutboundFax: { value: true, customizable: false },
      enableRetroCallLogSync: { value: true, customizable: false },
      oneTimeLog: { value: true, customizable: false },
      popupLogPageAfterCall: { value: true, customizable: false },
      popupLogPageAfterSMS: { value: true, customizable: false },
      openContactPageFromIncomingCall: { value: 'onAnswer', customizable: false },
      openContactPageFromOutgoingCall: { value: 'onFirstRing', customizable: false },
      multiContactMatchBehavior: { value: 'openAllMatches', customizable: false },
      openContactPageAfterCreation: { value: true, customizable: false },
      developerMode: { value: true, customizable: false },
      autoOpenExtension: { value: true, customizable: false },
      showAiAssistantWidget: { value: true, customizable: false },
      autoStartAiAssistant: { value: true, customizable: false },
      showUserReportTab: { value: false, customizable: false },
      clickToDialEmbedMode: { value: 'blacklist', customizable: false },
      quickAccessButtonEmbedMode: { value: 'whitelist', customizable: false },
      addCallLogNote: { value: false, customizable: false },
      addCallSessionId: { value: true, customizable: false },
      addRingCentralUserName: { value: true, customizable: false },
      addRingCentralNumber: { value: true, customizable: false },
      addCallLogSubject: { value: false, customizable: false },
      addCallLogContactNumber: { value: false, customizable: false },
      addCallLogDateTime: { value: false, customizable: false },
      logDateFormat: { value: 'MM/DD/YYYY HH:mm:ss', customizable: false },
      messageLogDateFormat: { value: 'DD/MM/YYYY HH:mm:ss', customizable: false },
      addCallLogDuration: { value: false, customizable: false },
      addCallLogResult: { value: false, customizable: false },
      addCallLogRecording: { value: false, customizable: false },
      addCallLogAiNote: { value: false, customizable: false },
      addCallLogTranscript: { value: false, customizable: false },
      unknownContactPreference: { value: 'createNewPlaceholderContact', customizable: false },
      multipleContactsPreference: { value: 'firstAlphabetical', customizable: false },
      newContactType: { value: 'Lead', customizable: false },
      newContactNamePrefix: { value: 'Auto ', customizable: false },
      phoneNumberDisplayFormatType: { value: 'custom', customizable: false },
      phoneNumberDisplayFormatTemplate: { value: '(###) ###-####', customizable: false },
      quickAccessButtonSize: { value: 'small', customizable: false },
    };
    const expectations: Array<[string, unknown]> = [
      ['getAutoLogVoicemailSetting', true],
      ['getAutoLogInboundFaxSetting', true],
      ['getAutoLogOutboundFaxSetting', true],
      ['getEnableRetroCallLogSync', true],
      ['getOneTimeLogSetting', true],
      ['getCallPopSetting', true],
      ['getSMSPopSetting', true],
      ['getIncomingCallPop', 'onAnswer'],
      ['getOutgoingCallPop', 'onFirstRing'],
      ['getCallPopMultiMatchBehavior', 'openAllMatches'],
      ['getopenContactPageAfterCreationSetting', true],
      ['getDeveloperModeSetting', true],
      ['getAutoOpenSetting', true],
      ['getShowAiAssistantWidgetSetting', true],
      ['getAutoStartAiAssistantSetting', true],
      ['getShowUserReportTabSetting', false],
      ['getClickToDialEmbedMode', 'blacklist'],
      ['getQuickAccessButtonEmbedMode', 'whitelist'],
      ['getAddCallLogNoteSetting', false],
      ['getAddCallSessionIdSetting', true],
      ['getAddRingCentralUserNameSetting', true],
      ['getAddRingCentralNumberSetting', true],
      ['getAddCallLogSubjectSetting', false],
      ['getAddCallLogContactNumberSetting', false],
      ['getAddCallLogDateTimeSetting', false],
      ['getLogDateFormatSetting', 'MM/DD/YYYY HH:mm:ss'],
      ['getMessageLogDateFormatSetting', 'DD/MM/YYYY HH:mm:ss'],
      ['getAddCallLogDurationSetting', false],
      ['getAddCallLogResultSetting', false],
      ['getAddCallLogRecordingSetting', false],
      ['getAddCallLogAiNoteSetting', false],
      ['getAddCallLogTranscriptSetting', false],
      ['getUnknownContactPreferenceSetting', 'createNewPlaceholderContact'],
      ['getMultipleContactsPreferenceSetting', 'firstAlphabetical'],
      ['getNewContactTypeSetting', 'Lead'],
      ['getNewContactNamePrefixSetting', 'Auto '],
      ['getPhoneNumberDisplayFormatTypeSetting', 'custom'],
      ['getPhoneNumberDisplayFormatTemplateSetting', '(###) ###-####'],
      ['getQuickAccessButtonSizeSetting', 'small'],
    ];

    for (const [getter, value] of expectations) {
      expect(userCore[getter](managedSettings)).toEqual({
        value,
        readOnly: true,
        readOnlyReason: 'This setting is managed by admin',
      });
    }
  });

  it('keeps explicitly customizable settings editable without admin warning text', () => {
    const cases: Array<[string, string, unknown]> = [
      ['getAutoLogCallSetting', 'autoLogCall', true],
      ['getAutoLogSMSSetting', 'autoLogSMS', true],
      ['getAutoLogVoicemailSetting', 'autoLogVoicemail', true],
      ['getAutoLogInboundFaxSetting', 'autoLogInboundFax', true],
      ['getAutoLogOutboundFaxSetting', 'autoLogOutboundFax', true],
      ['getEnableRetroCallLogSync', 'enableRetroCallLogSync', false],
      ['getOneTimeLogSetting', 'oneTimeLog', true],
      ['getCallPopSetting', 'popupLogPageAfterCall', true],
      ['getSMSPopSetting', 'popupLogPageAfterSMS', true],
      ['getIncomingCallPop', 'openContactPageFromIncomingCall', 'onFirstRing'],
      ['getOutgoingCallPop', 'openContactPageFromOutgoingCall', 'onFirstRing'],
      ['getCallPopMultiMatchBehavior', 'multiContactMatchBehavior', 'openAllMatches'],
      ['getopenContactPageAfterCreationSetting', 'openContactPageAfterCreation', true],
      ['getDeveloperModeSetting', 'developerMode', true],
      ['getAutoOpenSetting', 'autoOpenExtension', true],
      ['getShowAiAssistantWidgetSetting', 'showAiAssistantWidget', true],
      ['getAutoStartAiAssistantSetting', 'autoStartAiAssistant', true],
      ['getShowChatTabSetting', 'showChatTab', false],
      ['getShowMeetingsTabSetting', 'showMeetingsTab', false],
      ['getShowTextTabSetting', 'showTextTab', false],
      ['getShowFaxTabSetting', 'showFaxTab', false],
      ['getShowVoicemailTabSetting', 'showVoicemailTab', false],
      ['getShowRecordingsTabSetting', 'showRecordingsTab', false],
      ['getShowContactsTabSetting', 'showContactsTab', false],
      ['getShowCalldownTabSetting', 'showCalldownTab', false],
      ['getShowAppointmentsTabSetting', 'showAppointmentsTab', false],
      ['getShowUserReportTabSetting', 'showUserReportTab', false],
      ['getC2DMatcherTypeSetting', 'c2dMatcherType', 'regExp'],
      ['getClickToDialEmbedMode', 'clickToDialEmbedMode', 'whitelist'],
      ['getClickToDialUrls', 'clickToDialUrls', ['https://crm.example/*']],
      ['getQuickAccessButtonEmbedMode', 'quickAccessButtonEmbedMode', 'blacklist'],
      ['getQuickAccessButtonUrls', 'quickAccessButtonUrls', ['https://crm.example/quick/*']],
      ['getNotificationLevelSetting', 'notificationLevelSetting', ['error']],
      ['getAddCallLogNoteSetting', 'addCallLogNote', false],
      ['getAddCallSessionIdSetting', 'addCallSessionId', true],
      ['getAddRingCentralUserNameSetting', 'addRingCentralUserName', true],
      ['getAddRingCentralNumberSetting', 'addRingCentralNumber', true],
      ['getAddCallLogSubjectSetting', 'addCallLogSubject', false],
      ['getAddCallLogContactNumberSetting', 'addCallLogContactNumber', false],
      ['getAddCallLogDateTimeSetting', 'addCallLogDateTime', false],
      ['getLogDateFormatSetting', 'logDateFormat', 'YYYY/MM/DD'],
      ['getMessageLogDateFormatSetting', 'messageLogDateFormat', 'MM/DD/YYYY hh:mm:ss A'],
      ['getAddCallLogDurationSetting', 'addCallLogDuration', false],
      ['getAddCallLogResultSetting', 'addCallLogResult', false],
      ['getAddCallLogRecordingSetting', 'addCallLogRecording', false],
      ['getAddCallLogAiNoteSetting', 'addCallLogAiNote', false],
      ['getAddCallLogTranscriptSetting', 'addCallLogTranscript', false],
      ['getUnknownContactPreferenceSetting', 'unknownContactPreference', 'createNewPlaceholderContact'],
      ['getMultipleContactsPreferenceSetting', 'multipleContactsPreference', 'firstAlphabetical'],
      ['getNewContactTypeSetting', 'newContactType', 'Lead'],
      ['getNewContactNamePrefixSetting', 'newContactNamePrefix', 'Auto'],
      ['getPhoneNumberDisplayFormatTypeSetting', 'phoneNumberDisplayFormatType', 'custom'],
      ['getPhoneNumberDisplayFormatTemplateSetting', 'phoneNumberDisplayFormatTemplate', '+# ### ### ####'],
      ['getQuickAccessButtonSizeSetting', 'quickAccessButtonSize', 'small'],
    ];

    for (const [getter, settingKey, value] of cases) {
      expect(userCore[getter]({
        [settingKey]: {
          value,
          customizable: true,
        },
      })).toEqual({
        value,
        readOnly: false,
        readOnlyReason: '',
      });
    }
  });

  describe('selected-message logging setting', () => {
    it('defaults to disabled and editable', () => {
      // Mirrors the sibling getters: an unset `customizable` leaves the setting
      // editable (readOnly false) while value defaults to off.
      expect(userCore.getSelectedMessageLogSetting({})).toMatchObject({
        value: false,
        readOnly: false,
      });
    });

    it('reflects the stored user value', () => {
      expect(userCore.getSelectedMessageLogSetting({
        selectedMessageLog: { value: false, customizable: true },
      })).toEqual({
        value: false,
        readOnly: false,
        readOnlyReason: '',
      });
    });

    it('is read-only when the admin made it non-customizable', () => {
      expect(userCore.getSelectedMessageLogSetting({
        selectedMessageLog: { value: true, customizable: false },
      })).toEqual({
        value: true,
        readOnly: true,
        readOnlyReason: 'This setting is managed by admin',
      });
    });

    it('is effectively enabled on every platform when the setting is on', () => {
      // Default (off) => disabled
      expect(userCore.isSelectedMessageLogEnabled({ userSettings: {} })).toBe(false);
      // User turned it on => enabled
      expect(userCore.isSelectedMessageLogEnabled({
        userSettings: { selectedMessageLog: { value: true } },
      })).toBe(true);
      // User turned it off => disabled
      expect(userCore.isSelectedMessageLogEnabled({
        userSettings: { selectedMessageLog: { value: false } },
      })).toBe(false);
      // Automatic SMS logging takes precedence: even with selected-message logging
      // stored as on, granular selection is disabled while autoLogSMS is on.
      expect(userCore.isSelectedMessageLogEnabled({
        userSettings: {
          selectedMessageLog: { value: true },
          autoLogSMS: { value: true },
        },
      })).toBe(false);
    });
  });

  it('keeps the message log date format separate from the call log date format', () => {
    expect(userCore.getMessageLogDateFormatSetting({
      logDateFormat: { value: 'DD/MM/YYYY HH:mm:ss', customizable: false },
    })).toMatchObject({ value: 'YYYY-MM-DD hh:mm:ss A', readOnly: false });
    expect(userCore.getLogDateFormatSetting({
      messageLogDateFormat: { value: 'DD/MM/YYYY HH:mm:ss', customizable: false },
    })).toMatchObject({ value: 'YYYY-MM-DD hh:mm:ss A', readOnly: false });
  });

  it('passes through a user-selected message log date format when no admin setting exists', () => {
    expect(userCore.getMessageLogDateFormatSetting({
      messageLogDateFormat: { value: 'YYYY-MM-DD HH:mm:ss' },
    })).toMatchObject({ value: 'YYYY-MM-DD HH:mm:ss', readOnly: false });
    expect(userCore.getMessageLogDateFormatSetting(undefined)).toMatchObject({ value: 'YYYY-MM-DD hh:mm:ss A', readOnly: false });
  });

  it.each(['default', 'YYYY', ''])('shows the default format for the stored message log date format %j', (value) => {
    expect(userCore.getMessageLogDateFormatSetting({
      messageLogDateFormat: { value, customizable: false },
    })).toMatchObject({ value: 'YYYY-MM-DD hh:mm:ss A', readOnly: true });
  });
});
