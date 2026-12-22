import { loadModule } from '../helpers/loadModule';
import { getWidgetPostMessages } from '../setup/widgetFrameMock';
import { seedStorage } from '../setup/storageHelpers';

function setting(value: unknown = false, overrides: Record<string, unknown> = {}) {
  return {
    value,
    readOnly: false,
    readOnlyReason: '',
    warning: '',
    ...overrides,
  };
}

function userCoreProxy(overrides: Record<PropertyKey, any> = {}) {
  const fns = new Map();
  return new Proxy({}, {
    get(_target, prop) {
      if (!fns.has(prop)) {
        const fn = vi.fn((userSettings, id, defaultValue) => {
          if (Object.prototype.hasOwnProperty.call(overrides, prop)) {
            const override = overrides[prop];
            return typeof override === 'function'
              ? override(userSettings, id, defaultValue)
              : setting(override);
          }
          switch (prop) {
            case 'getPhoneNumberDisplayFormatTypeSetting':
              return setting('custom', { readOnly: true, readOnlyReason: 'Managed by admin' });
            case 'getPhoneNumberDisplayFormatTemplateSetting':
              return setting('(###) ###-####');
            case 'getAutoLogSMSSetting':
              return setting(true, { readOnlyReason: 'Managed SMS' });
            case 'getNotificationLevelSetting':
              return setting(['success', 'warning']);
            case 'getLanguageSetting':
              return setting('auto');
            case 'getQuickAccessButtonSizeSetting':
              return setting('small');
            case 'getIncomingCallPop':
            case 'getOutgoingCallPop':
            case 'getCallPopMultiMatchBehavior':
              return setting('promptToSelect');
            case 'getC2DMatcherTypeSetting':
              return setting('regExp');
            case 'getClickToDialEmbedMode':
            case 'getQuickAccessButtonEmbedMode':
              return setting('whitelist');
            case 'getClickToDialUrls':
            case 'getQuickAccessButtonUrls':
              return setting(['https://crm.example']);
            case 'getNewContactTypeSetting':
              return setting('Lead');
            case 'getDeveloperModeSetting':
              return setting(true);
            case 'getCustomSetting':
              return setting(defaultValue ?? 'custom-value', {
                options: [{ id: 'dynamic', name: 'Dynamic' }],
              });
            case 'getSelectedMessageLogSetting':
              return setting(userSettings?.selectedMessageLog?.value ?? false);
            case 'isSelectedMessageLogEnabled': {
              // Called as isSelectedMessageLogEnabled({ userSettings }), so the
              // first (userSettings) arg is actually the options object.
              const opts = (userSettings ?? {}) as { userSettings?: any };
              return (opts?.userSettings?.selectedMessageLog?.value ?? false) === true;
            }
            default:
              return setting(userSettings?.[prop]?.value ?? false);
          }
        });
        fns.set(prop, fn);
      }
      return fns.get(prop);
    },
  });
}

function manifest() {
  return {
    serverUrl: 'https://server.example',
    author: { name: 'RingCentral' },
    platforms: {
      googleSheets: {
        name: 'googleSheets',
        displayName: 'Google Sheets',
        logoUrl: 'https://logo.example/google-sheets.png',
        useLicense: true,
        hideEditLogButton: true,
        trackSmsTypingDuration: true,
        enableExtensionNumberLoggingSetting: true,
        contactTypes: [{ value: 'Lead', display: 'Lead' }],
        page: {
          appointment: {
            supported: true,
            title: 'CRM Appointments',
          },
        },
        settings: [
          {
            id: 'visibleOptions',
            type: 'section',
            name: 'Visible Options',
            group: 'general',
            items: [
              {
                id: 'customText',
                type: 'inputField',
                name: 'Custom Text',
                defaultValue: 'default text',
              },
              {
                id: 'customBoolean',
                type: 'boolean',
                name: 'Custom Boolean',
                defaultValue: true,
              },
              {
                id: 'customWarning',
                type: 'warning',
                name: 'Heads up',
                value: 'Check configuration',
              },
              {
                id: 'customOption',
                type: 'option',
                name: 'Custom Option',
                dynamicOptions: true,
                multiple: true,
                checkbox: true,
                required: true,
              },
              {
                id: 'customButton',
                type: 'button',
                name: 'Custom Button',
                buttonLabel: 'Launch',
              },
              {
                id: 'deniedByPermission',
                type: 'boolean',
                name: 'Denied',
                requiredPermission: 'missingPermission',
              },
            ],
          },
          {
            id: 'hiddenOptions',
            type: 'section',
            name: 'Hidden Options',
            visibleToUsers: false,
            items: [{ id: 'hidden', type: 'boolean', name: 'Hidden' }],
          },
          {
            id: 'callLogDetailsDuplicate',
            type: 'section',
            name: 'Duplicate',
            items: [{ id: 'addCallLogNote', type: 'boolean', name: 'Skip me' }],
          },
        ],
      },
    },
  };
}

async function loadEmbeddableServices({
  manifestValue = manifest(),
  platformInfo = {
    platformName: 'googleSheets',
    hostname: 'sheets.example',
  },
  userCoreOverrides = {},
}: {
  manifestValue?: Record<string, any>;
  platformInfo?: { platformName: string; hostname?: string } | null;
  userCoreOverrides?: Record<PropertyKey, any>;
} = {}) {
  vi.resetModules();
  const userCore = userCoreProxy(userCoreOverrides);
  vi.doMock('../../src/core/user.ts', () => ({ default: userCore }));
  const authCore = {
    getLicenseStatus: vi.fn(async () => ({
      licenseStatus: 'Active',
      licenseStatusColor: 'inherit',
      licenseStatusDescription: 'Ready',
    })),
  };
  vi.doMock('../../src/core/auth.ts', () => ({ default: authCore }));
  vi.doMock('../../src/service/platformService.ts', () => ({
    getPlatformInfo: vi.fn(async () => platformInfo),
  }));
  vi.doMock('../../src/service/manifestService.ts', () => ({
    getManifest: vi.fn(async () => manifestValue),
  }));
  vi.doMock('../../src/i18n/index.ts', () => ({
    t: vi.fn((key, values) => (values?.author ? `${key}:${values.author}` : key)),
    default: {
      getSupportedLocaleOptions: vi.fn(() => [
        { id: 'en-US', name: 'English (US)' },
        { id: 'de-DE', name: 'Deutsch' },
      ]),
    },
  }));
  const embeddableServices = await loadModule('../../src/service/embeddableServices.ts');
  return {
    embeddableServices,
    userCore,
    authCore,
  };
}

async function loadAuthedAdminServiceManifest() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-15T08:00:00Z'));
  seedStorage({
    isAdmin: true,
    crmAuthed: true,
    developerMode: true,
    crmUserInfo: { name: 'CRM User' },
    userPermissions: {},
    userSettings: {
      allowExtensionNumberLogging: { value: true, customizable: false },
    },
  });
  const loaded = await loadEmbeddableServices();
  const service = await loaded.embeddableServices.getServiceManifest();
  return {
    ...loaded,
    service,
  };
}

describe('embeddableServices', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('registers a placeholder service before CRM selection', async () => {
    const { embeddableServices } = await loadEmbeddableServices();

    await embeddableServices.preconfigureServiceManifest();

    expect(getWidgetPostMessages()).toContainEqual({
      message: {
        type: 'rc-adapter-register-third-party-service',
        service: expect.objectContaining({
          name: 'placeholder',
          authorizationPath: '/platform-selection',
          authorized: false,
        }),
      },
      targetOrigin: '*',
    });
  });

  it('returns the placeholder service when platform info is missing', async () => {
    const { embeddableServices } = await loadEmbeddableServices({ platformInfo: null });

    await expect(embeddableServices.getServiceManifest()).resolves.toMatchObject({
      name: 'placeholder',
      authorizationPath: '/platform-selection',
      authorized: false,
    });
  });

  it('returns the placeholder service when the selected platform is absent from the manifest', async () => {
    const { embeddableServices } = await loadEmbeddableServices({
      platformInfo: { platformName: 'missingCrm' },
    });

    await expect(embeddableServices.getServiceManifest()).resolves.toMatchObject({
      name: 'placeholder',
      authorizationPath: '/platform-selection',
      authorized: false,
    });
  });

  it('shows view contact/log buttons when disableCallPop is absent or false', async () => {
    for (const disableCallPop of [undefined, false]) {
      const manifestValue = manifest();
      if (disableCallPop !== undefined) {
        (manifestValue.platforms.googleSheets as any).disableCallPop = disableCallPop;
      }
      const { embeddableServices } = await loadEmbeddableServices({ manifestValue });
      const service = await embeddableServices.getServiceManifest();

      expect(service.viewMatchedContactPath).toBe('/contacts/view');
      expect(service).not.toHaveProperty('messageLoggerHideViewLogButton');
      expect(service).not.toHaveProperty('callLoggerHideViewLogButton');
    }
  });

  it('hides view contact/log buttons when disableCallPop is true', async () => {
    const manifestValue = manifest();
    (manifestValue.platforms.googleSheets as any).disableCallPop = true;
    const { embeddableServices } = await loadEmbeddableServices({ manifestValue });
    const service = await embeddableServices.getServiceManifest();

    expect(service).not.toHaveProperty('viewMatchedContactPath');
    expect(service.messageLoggerHideViewLogButton).toBe(true);
    expect(service.callLoggerHideViewLogButton).toBe(true);

    const contacts = service.settings.find((s: any) => s.id === 'contacts');
    const ids = (contacts?.items ?? []).map((i: any) => i.id);
    expect(ids).toEqual(['allowExtensionNumberLogging']);
  });

  it('keeps call pop settings when disableCallPop is not set', async () => {
    const { embeddableServices } = await loadEmbeddableServices();
    const service = await embeddableServices.getServiceManifest();
    const ids = service.settings.find((s: any) => s.id === 'contacts').items.map((i: any) => i.id);
    expect(ids).toEqual(expect.arrayContaining([
      'openContactPageFromIncomingCall',
      'openContactPageFromOutgoingCall',
      'multiContactMatchBehavior',
      'openContactPageAfterCreation',
    ]));
  });

  it('builds authorized service identity and license metadata', async () => {
    const { service, authCore } = await loadAuthedAdminServiceManifest();

    expect(service).toMatchObject({
      name: 'googleSheets',
      displayName: 'Google Sheets',
      authorized: true,
      authorizedAccount: 'CRM User common.labels.admin',
      authorizationLogo: 'https://logo.example/google-sheets.png',
      callLoggerHideEditLogButton: true,
      messageLoggerAutoSettingReadOnlyValue: true,
      messageLoggerOpenLogPath: '/messageLogger/openLog',
      messageLoggerGranularSelectionEnabled: false,
      licenseStatus: 'License: Active',
      licenseStatusColor: 'inherit',
      licenseDescription: 'Ready',
      banner: expect.objectContaining({
        id: 'temp-webinar-banner',
      }),
    });
    expect(authCore.getLicenseStatus).toHaveBeenCalledWith({ serverUrl: 'https://server.example' });
  });

  it('enables selected-message logging when the setting is enabled, without a manifest flag', async () => {
    seedStorage({
      isAdmin: false,
      crmAuthed: true,
      crmUserInfo: { name: 'CRM User' },
      userPermissions: {},
      userSettings: { selectedMessageLog: { value: true } },
    });
    const manifestValue = manifest();
    const { embeddableServices } = await loadEmbeddableServices({ manifestValue });

    const service = await embeddableServices.getServiceManifest();

    expect(service.messageLoggerGranularSelectionEnabled).toBe(true);
  });

  it('marks the message auto setting read-only so the widget adopts our auto value', async () => {
    seedStorage({
      isAdmin: false,
      crmAuthed: true,
      crmUserInfo: { name: 'CRM User' },
      userPermissions: {},
      userSettings: { selectedMessageLog: { value: true } },
    });
    const manifestValue = manifest();
    // Even though the auto-log SMS setting is customizable (readOnly false),
    // it must register read-only so the widget syncs its internal autoLog from
    // our value and cannot stay stuck ON.
    const { embeddableServices } = await loadEmbeddableServices({
      manifestValue,
      userCoreOverrides: { getAutoLogSMSSetting: false },
    });

    const service = await embeddableServices.getServiceManifest();

    expect(service.messageLoggerAutoSettingReadOnly).toBe(true);
    expect(service.messageLoggerAutoSettingReadOnlyValue).toBe(false);
  });

  it('disables selected-message logging when the user/admin setting is turned off', async () => {
    seedStorage({
      isAdmin: false,
      crmAuthed: true,
      crmUserInfo: { name: 'CRM User' },
      userPermissions: {},
      userSettings: { selectedMessageLog: { value: false } },
    });
    const manifestValue = manifest();
    const { embeddableServices } = await loadEmbeddableServices({ manifestValue });

    const service = await embeddableServices.getServiceManifest();

    expect(service.messageLoggerGranularSelectionEnabled).toBe(false);
  });

  it('hides "Log selected messages" while "Log SMS conversations automatically" is enabled', async () => {
    seedStorage({
      isAdmin: false,
      crmAuthed: true,
      crmUserInfo: { name: 'CRM User' },
      userPermissions: {},
      userSettings: { selectedMessageLog: { value: false } },
    });
    const manifestValue = manifest();
    // Default getAutoLogSMSSetting mock returns value true.
    const { embeddableServices } = await loadEmbeddableServices({ manifestValue });

    const service = await embeddableServices.getServiceManifest();
    const loggingItemIds = service.settings
      .find((item) => item.id === 'logging').items
      .map((item) => item.id);

    expect(loggingItemIds).toContain('autoLogSMS');
    expect(loggingItemIds).not.toContain('selectedMessageLog');
  });

  it('keeps "Log SMS conversations automatically" visible even while "Log selected messages" is enabled', async () => {
    seedStorage({
      isAdmin: false,
      crmAuthed: true,
      crmUserInfo: { name: 'CRM User' },
      userPermissions: {},
      userSettings: { selectedMessageLog: { value: true } },
    });
    const manifestValue = manifest();
    const { embeddableServices } = await loadEmbeddableServices({
      manifestValue,
      userCoreOverrides: { getAutoLogSMSSetting: false },
    });

    const service = await embeddableServices.getServiceManifest();
    const loggingItemIds = service.settings
      .find((item) => item.id === 'logging').items
      .map((item) => item.id);

    // `autoLogSMS` is always shown; `selectedMessageLog` is only hidden when
    // `autoLogSMS` is enabled. With `autoLogSMS` off both are visible.
    expect(loggingItemIds).toContain('autoLogSMS');
    expect(loggingItemIds).toContain('selectedMessageLog');
  });

  it.each([true, false])('shows RingCX call log options only with permission (%s)', async (ringCX) => {
    seedStorage({ crmAuthed: true, crmUserInfo: { name: 'CRM User' }, userPermissions: { ringCX } });
    const { embeddableServices } = await loadEmbeddableServices({ manifestValue: manifest() });
    const service = await embeddableServices.getServiceManifest();
    const items = service.settings.find((item) => item.id === 'callLogDetails').items;
    const ringCXItems = items.filter((item) => item.id.startsWith('addRingCX'));

    expect(ringCXItems.map(({ id, value }) => ({ id, value }))).toEqual(ringCX ? [
      { id: 'addRingCXDisposition', value: false },
      { id: 'addRingCXQueueOrCampaign', value: false },
    ] : []);
  });

  it('posts phone-number format and SMS typing side effects to the widget', async () => {
    await loadAuthedAdminServiceManifest();

    expect(getWidgetPostMessages()).toEqual(expect.arrayContaining([
      {
        message: {
          type: 'rc-adapter-set-phone-number-format',
          formatType: 'custom',
          template: '(###) ###-####',
          readOnly: true,
          readOnlyReason: 'Managed by admin',
        },
        targetOrigin: '*',
      },
      {
        message: {
          type: 'rc-adapter-update-sms-typing-time-tracking',
          enabled: true,
        },
        targetOrigin: '*',
      },
    ]));
  });

  it('builds visible custom connector settings and filters hidden or unauthorized entries', async () => {
    const { service } = await loadAuthedAdminServiceManifest();

    const settingIds = service.settings.map((item) => item.id);
    expect(settingIds).toEqual(expect.arrayContaining([
      'googleSheetsConfig',
      'visibleOptions',
      'clickToDialMatcher',
      'clickToDialEmbed',
      'callLogDetails',
      'autoLogPreferences',
      'openDeveloperSettingsPage',
    ]));
    expect(settingIds).not.toContain('hiddenOptions');
    expect(settingIds).not.toContain('callLogDetailsDuplicate');

    const visibleOptions = service.settings.find((item) => item.id === 'visibleOptions');
    expect(visibleOptions).toMatchObject({
      groupId: 'general',
      items: [
        expect.objectContaining({ id: 'customText', value: 'default text' }),
        expect.objectContaining({ id: 'customBoolean', value: true }),
        expect.objectContaining({ id: 'customWarning', type: 'admonition' }),
        expect.objectContaining({
          id: 'customOption',
          options: [{ id: 'dynamic', name: 'Dynamic' }],
          multiple: true,
          checkbox: true,
          required: true,
        }),
        expect.objectContaining({ id: 'customButton', buttonLabel: 'Launch' }),
      ],
    });
    expect(visibleOptions.items.map((item) => item.id)).not.toContain('deniedByPermission');
  });

  it('adds a message log details section after call log details with the CRM default first', async () => {
    seedStorage({
      isAdmin: false,
      crmAuthed: true,
      crmUserInfo: { name: 'CRM User' },
      userPermissions: {},
      userSettings: {
        messageLogDateFormat: { value: 'DD/MM/YYYY HH:mm:ss', customizable: false },
      },
    });
    const { embeddableServices, userCore } = await loadEmbeddableServices({
      userCoreOverrides: {
        getMessageLogDateFormatSetting: (userSettings) => setting(userSettings?.messageLogDateFormat?.value, {
          readOnly: true,
          readOnlyReason: 'This setting is managed by admin',
        }),
      },
    });
    const service = await embeddableServices.getServiceManifest();

    const settingIds = service.settings.map((item) => item.id);
    expect(settingIds.indexOf('messageLogDetails')).toBe(settingIds.indexOf('callLogDetails') + 1);
    const section = service.settings.find((item) => item.id === 'messageLogDetails');
    expect(section).toMatchObject({
      type: 'section',
      groupId: 'logging',
      name: 'settings.messageLogDetails.groupName',
    });
    expect(section.items).toHaveLength(1);
    expect(section.items[0]).toMatchObject({
      id: 'messageLogDateFormat',
      type: 'option',
      name: 'settings.messageLogDetails.dateFormat',
      description: 'settings.messageLogDetails.dateFormatDesc',
      value: 'DD/MM/YYYY HH:mm:ss',
      readOnly: true,
      readOnlyReason: 'This setting is managed by admin',
    });
    expect(section.items[0].options).toEqual([
      { id: 'default', name: 'dateFormats.crmDefault' },
      { id: 'YYYY-MM-DD hh:mm:ss A', name: 'dateFormats.general12H' },
      { id: 'YYYY-MM-DD HH:mm:ss', name: 'dateFormats.general24H' },
      { id: 'MM/DD/YYYY hh:mm:ss A', name: 'dateFormats.us12H' },
      { id: 'MM/DD/YYYY HH:mm:ss', name: 'dateFormats.us24H' },
      { id: 'DD/MM/YYYY hh:mm:ss A', name: 'dateFormats.eu12H' },
      { id: 'DD/MM/YYYY HH:mm:ss', name: 'dateFormats.eu24H' },
    ]);
    expect((userCore as Record<string, any>).getMessageLogDateFormatSetting).toHaveBeenCalledWith(expect.objectContaining({
      messageLogDateFormat: { value: 'DD/MM/YYYY HH:mm:ss', customizable: false },
    }));
  });

  it('adds built-in appointment and extension-number settings for supported platforms', async () => {
    const { service } = await loadAuthedAdminServiceManifest();

    const appearanceGroup = service.settings.find((item) => item.id === 'appearance');
    expect(appearanceGroup.items.map((item) => item.id)).toContain('language');
    const languageSection = appearanceGroup.items.find((item) => item.id === 'language');
    const languageOption = languageSection.items.find((item) => item.id === 'language');
    expect(languageOption.type).toBe('option');
    expect(languageOption.value).toBe('auto');
    expect(languageOption.options.map((option) => option.id)).toEqual(
      expect.arrayContaining(['auto', 'en-US', 'de-DE']),
    );
    const tabsSection = appearanceGroup.items.find((item) => item.id === 'tabs');
    expect(tabsSection.items.map((item) => item.id)).toContain('showAppointmentsTab');

    const contactsSection = service.settings.find((item) => item.id === 'contacts');
    expect(contactsSection.items.map((item) => item.id)).toContain('allowExtensionNumberLogging');
  });

  it('builds Clio service with contact-type fallback and number formatter settings', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-01T08:00:00Z'));
    seedStorage({
      isAdmin: false,
      crmAuthed: false,
      developerMode: false,
      crmUserInfo: null,
      userPermissions: {},
      userSettings: {
        overridingPhoneNumberFormat: { value: '(###) ###-####', customizable: true },
        overridingPhoneNumberFormat2: { value: '###.###.####', customizable: false },
        overridingPhoneNumberFormat3: { value: '', customizable: undefined },
      },
      myBannerDismissedDate: 31,
    });
    const { embeddableServices, authCore } = await loadEmbeddableServices({
      platformInfo: {
        platformName: 'clio',
      },
      userCoreOverrides: {
        getDeveloperModeSetting: false,
      },
      manifestValue: {
        serverUrl: 'https://server.example',
        platforms: {
          clio: {
            name: 'clio',
            displayName: 'Clio',
            page: {},
            settings: [
              {
                id: 'clioOptions',
                type: 'section',
                name: 'Clio Options',
                items: [
                  {
                    id: 'plainOption',
                    type: 'option',
                    name: 'Plain Option',
                    options: [{ id: 'one', name: 'One' }],
                  },
                  {
                    id: 'defaultButton',
                    type: 'button',
                    name: 'Default button',
                  },
                ],
              },
            ],
          },
        },
      },
    });

    const service = await embeddableServices.getServiceManifest();

    expect(service).toMatchObject({
      name: 'clio',
      displayName: 'Clio',
      authorized: false,
      authorizationLogo: '',
      callLoggerHideEditLogButton: false,
      info: 'settings.auth.developedBy:Unknown',
    });
    expect(authCore.getLicenseStatus).not.toHaveBeenCalled();
    expect(service).not.toHaveProperty('banner');
    expect(service).not.toHaveProperty('licenseStatus');
    expect(service.settings.map((item) => item.id)).not.toContain('googleSheetsConfig');
    expect(service.settings.map((item) => item.id)).not.toContain('openDeveloperSettingsPage');

    const clioOptions = service.settings.find((item) => item.id === 'clioOptions');
    expect(clioOptions.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'plainOption',
        options: [{ id: 'one', name: 'One' }],
        multiple: false,
        checkbox: false,
        required: false,
      }),
      expect.objectContaining({
        id: 'defaultButton',
        buttonLabel: 'Open',
        buttonType: 'button',
      }),
      expect.objectContaining({
        id: 'numberFormatterTitle',
      }),
      expect.objectContaining({
        id: 'overridingPhoneNumberFormat',
        value: '(###) ###-####',
        readOnly: false,
      }),
      expect.objectContaining({
        id: 'overridingPhoneNumberFormat2',
        value: '###.###.####',
        readOnly: true,
      }),
    ]));

    const autoLogPreferences = service.settings.find((item) => item.id === 'autoLogPreferences');
    expect(autoLogPreferences.items.find((item) => item.id === 'newContactType')).toMatchObject({
      options: [{ id: 'contact', name: 'common.labels.contact' }],
      value: 'contact',
    });
  });

  it('uses Bullhorn-specific multi-match settings without optional platform settings', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-01T08:00:00Z'));
    seedStorage({
      isAdmin: false,
      crmAuthed: true,
      developerMode: false,
      crmUserInfo: { name: 'Bullhorn User' },
      userPermissions: {},
      userSettings: {
        multiContactMatchBehavior: { value: 'openAllMatches' },
      },
    });
    const { embeddableServices } = await loadEmbeddableServices({
      platformInfo: {
        platformName: 'bullhorn',
      },
      manifestValue: {
        serverUrl: 'https://server.example',
        author: { name: 'AC Team' },
        platforms: {
          bullhorn: {
            name: 'bullhorn',
            displayName: 'Bullhorn',
            page: {},
          },
        },
      },
    });

    const service = await embeddableServices.getServiceManifest();

    expect(service.authorizedAccount).toBe('Bullhorn User ');
    expect(service.settings.map((item) => item.id)).not.toContain('googleSheetsConfig');
    const contactsSection = service.settings.find((item) => item.id === 'contacts');
    const multiMatch = contactsSection.items.find((item) => item.id === 'multiContactMatchBehavior');
    expect(multiMatch.options.map((option) => option.id)).toEqual([
      'disabled',
      'promptToSelect',
    ]);
  });
});
