import axios from 'axios';
import { openDB } from 'idb';
import { getRcAccessToken, getRcInfo, setRcAdditionalSubmission, showNotification } from '../../src/lib/util.ts';
import { getPlatformInfo } from '../../src/service/platformService.ts';
import { getManifest } from '../../src/service/manifestService.ts';
import { trackCrmLogout, trackPluginEvent } from '../../src/lib/analytics.ts';
import { recordCrmAuthorization } from '../../src/service/crmAuthorizationAnalytics.ts';
import platformSelectionPage from '../../src/components/platformSelectionPage.ts';
import authPage from '../../src/components/authPage.ts';
import managedOAuthSetupPage from '../../src/components/managedOAuthSetupPage.ts';
import managedOAuthMissingPage from '../../src/components/managedOAuthMissingPage.ts';
import { tryConnectToBullhorn } from '../../src/misc/bullhorn.ts';
import { getPluginConfigurePageRender } from '../../src/components/pluginConfigurePage.ts';
import pluginService from '../../src/service/pluginService.ts';
import embeddableServices from '../../src/service/embeddableServices.ts';
import adminCore from '../../src/core/admin.ts';
import userCore from '../../src/core/user.ts';
import { loadModule } from '../helpers/loadModule';
import { getWidgetFrameWindow, getWidgetPostMessages } from '../setup/widgetFrameMock';
import { readStorage, seedStorage } from '../setup/storageHelpers';

vi.mock('axios', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

vi.mock('idb', () => ({
  openDB: vi.fn(),
}));

vi.mock('../../src/lib/util.ts', () => ({
  getRcAccessToken: vi.fn(() => 'rc-access-token'),
  getRcAccessTokenHeaderConfig: vi.fn((config = {}) => ({
    ...config,
    headers: {
      ...(config.headers ?? {}),
      'X-RC-Access-Token': 'rc-access-token',
    },
  })),
  getRcInfo: vi.fn(),
  showNotification: vi.fn(),
  setRcAdditionalSubmission: vi.fn(),
}));

vi.mock('../../src/service/platformService.ts', () => ({
  getPlatformInfo: vi.fn(),
}));

vi.mock('../../src/service/manifestService.ts', () => ({
  getManifest: vi.fn(),
}));

vi.mock('../../src/lib/analytics.ts', () => ({
  getAnalyticsIdentityRevision: vi.fn(() => 4),
  trackPluginEvent: vi.fn(),
  trackCrmLogout: vi.fn(),
}));

vi.mock('../../src/service/crmAuthorizationAnalytics.ts', () => ({
  recordCrmAuthorization: vi.fn(),
}));

vi.mock('../../src/components/platformSelectionPage.ts', () => ({
  default: {
    getPlatformSelectionPageRender: vi.fn(() => ({ id: 'platformSelectionPage' })),
  },
}));

vi.mock('../../src/components/authPage.ts', () => ({
  default: {
    getAuthPageRender: vi.fn(() => ({ id: 'authPage' })),
  },
}));

vi.mock('../../src/components/managedOAuthSetupPage.ts', () => ({
  default: {
    getManagedOAuthSetupPageRender: vi.fn(() => ({ id: 'managedOAuthSetupPage' })),
  },
}));

vi.mock('../../src/components/managedOAuthMissingPage.ts', () => ({
  default: {
    getManagedOAuthMissingPageRender: vi.fn(() => ({ id: 'managedOAuthMissingPage' })),
  },
}));

vi.mock('../../src/components/pluginConfigurePage.ts', () => ({
  getMergedPluginConfigFromFormData: vi.fn(() => ({})),
  getPluginConfigurePageRender: vi.fn(() => ({ id: 'pluginConfigurePage' })),
}));

vi.mock('../../src/misc/bullhorn.ts', () => ({
  tryConnectToBullhorn: vi.fn(),
  scheduleUifHeartbeat: vi.fn(),
}));

vi.mock('../../src/i18n/index.ts', () => ({
  t: vi.fn((key) => key),
}));

vi.mock('../../src/service/embeddableServices.ts', () => ({
  default: {
    preconfigureServiceManifest: vi.fn(),
  },
}));

vi.mock('../../src/service/pluginService.ts', () => ({
  default: {
    getPluginLicenseStatus: vi.fn(),
  },
}));

vi.mock('../../src/core/admin.ts', () => ({
  default: {
    refreshAdminSettings: vi.fn(async () => ({})),
    authAppConnectServer: vi.fn(),
  },
}));

vi.mock('../../src/core/user.ts', () => ({
  default: {
    updateSSCLToken: vi.fn(),
  },
}));

async function loadAuthCore() {
  vi.resetModules();
  return loadModule('../../src/core/auth.ts');
}

function mockRcInfo() {
  vi.mocked(getRcInfo).mockResolvedValue({
    value: {
      cachedData: {
        extensionInfo: {
          id: 'extension-1',
          account: { id: 'account-1' },
          contact: { email: 'user@example.test' },
          permissions: {
            admin: { enabled: true },
          },
        },
      },
    },
  });
}

describe('auth core', () => {
  beforeEach(() => {
    localStorage.clear();
    mockRcInfo();
    vi.mocked(getPlatformInfo).mockResolvedValue({
      platformName: 'salesforce',
      hostname: 'crm.example',
      connectorId: 'connector-1',
      isPrivate: false,
    });
    vi.mocked(getManifest).mockResolvedValue({
      serverUrl: 'https://server.example',
      platforms: {
        salesforce: {
          name: 'salesforce',
          proxyId: 'proxy-1',
        },
      },
    });
    vi.mocked(setRcAdditionalSubmission).mockResolvedValue({ rcUser: 'Jane Doe' });
    vi.mocked(openDB).mockReset();
    vi.mocked(platformSelectionPage.getPlatformSelectionPageRender).mockClear();
    vi.mocked(authPage.getAuthPageRender).mockClear();
    vi.mocked(managedOAuthSetupPage.getManagedOAuthSetupPageRender).mockClear();
    vi.mocked(managedOAuthMissingPage.getManagedOAuthMissingPageRender).mockClear();
    vi.mocked(tryConnectToBullhorn).mockClear();
    vi.mocked(getPluginConfigurePageRender).mockClear();
    vi.mocked(pluginService.getPluginLicenseStatus).mockReset().mockResolvedValue({
      licenseStatus: true,
      licenseStatusDescription: 'Licensed',
    });
    vi.mocked(embeddableServices.preconfigureServiceManifest).mockClear();
    vi.mocked(adminCore.refreshAdminSettings).mockReset().mockResolvedValue({});
    vi.mocked(adminCore.authAppConnectServer).mockReset();
    vi.mocked(userCore.updateSSCLToken).mockReset();
    vi.mocked(recordCrmAuthorization).mockReset();
  });

  it('builds OAuth URLs with default state, encoded values, and plain scopes', async () => {
    const authCore = await loadAuthCore();

    expect(authCore.buildOAuthUrl({
      authorizationUri: 'https://crm.example/oauth',
      clientId: 'client id',
      redirectUri: 'https://redirect.example/callback',
      scopes: 'contacts write',
      platformName: 'salesforce',
    })).toBe(
      'https://crm.example/oauth?response_type=code&client_id=client%20id&scope=contacts%20write&state=platform=salesforce&redirect_uri=https%3A%2F%2Fredirect.example%2Fcallback',
    );
  });

  it('keeps query-style scopes and custom state as-is', async () => {
    const authCore = await loadAuthCore();

    expect(authCore.buildOAuthUrl({
      authorizationUri: 'https://crm.example/oauth',
      clientId: 'client',
      redirectUri: 'https://redirect.example/callback',
      scopes: 'scope=contacts&audience=crm',
      customState: 'custom-state',
      platformName: 'salesforce',
    })).toBe(
      'https://crm.example/oauth?response_type=code&client_id=client&scope=contacts&audience=crm&state=custom-state&redirect_uri=https%3A%2F%2Fredirect.example%2Fcallback',
    );
  });

  it('injects the tenant hostname into a templated OAuth authorization URL', async () => {
    const authCore = await loadAuthCore();

    expect(authCore.buildOAuthUrl({
      authorizationUri: 'https://{hostname}/oauth',
      hostname: 'tenant.crm.example',
      clientId: 'client',
      redirectUri: 'https://redirect.example/callback',
      platformName: 'custom',
    })).toBe(
      'https://tenant.crm.example/oauth?response_type=code&client_id=client&state=platform=custom&redirect_uri=https%3A%2F%2Fredirect.example%2Fcallback',
    );

    await authCore.onUserClickConnectButton({
      manifest: { serverUrl: 'https://server.example' },
      platformName: 'custom',
      platform: {
        name: 'custom',
        auth: {
          type: 'oauth',
          oauth: {
            authUrl: 'https://{hostname}/oauth',
            clientId: 'client',
          },
        },
      },
    });

    expect(getPlatformInfo).toHaveBeenCalled();
    expect(chrome.runtime.sendMessage).toHaveBeenLastCalledWith({
      type: 'openThirdPartyAuthWindow',
      oAuthUri: 'https://crm.example/oauth?response_type=code&client_id=client&state=platform=custom&redirect_uri=https%3A%2F%2Fringcentral.github.io%2Fringcentral-embeddable%2Fredirect.html',
    });
  });

  it('builds OAuth URLs without scopes and uses connector custom state/default redirect', async () => {
    const authCore = await loadAuthCore();

    expect(authCore.buildOAuthUrl({
      authorizationUri: 'https://crm.example/oauth',
      clientId: 'client',
      redirectUri: 'https://redirect.example/callback',
      platformName: 'salesforce',
    })).toBe(
      'https://crm.example/oauth?response_type=code&client_id=client&state=platform=salesforce&redirect_uri=https%3A%2F%2Fredirect.example%2Fcallback',
    );

    await authCore.onUserClickConnectButton({
      manifest: { serverUrl: 'https://server.example' },
      platformName: 'custom',
      platform: {
        name: 'custom',
        auth: {
          type: 'oauth',
          oauth: {
            authUrl: 'https://crm.example/oauth',
            clientId: 'client',
            customState: 'custom-state',
          },
        },
      },
    });

    expect(chrome.runtime.sendMessage).toHaveBeenLastCalledWith({
      type: 'openThirdPartyAuthWindow',
      oAuthUri: 'https://crm.example/oauth?response_type=code&client_id=client&state=custom-state&redirect_uri=https%3A%2F%2Fringcentral.github.io%2Fringcentral-embeddable%2Fredirect.html',
    });
  });

  it('detects admin-managed OAuth only for enabled OAuth manifests', async () => {
    const authCore = await loadAuthCore();

    expect(authCore.isAdminManagedOAuthEnabled({
      auth: {
        type: 'oauth',
        oauth: {
          adminManaged: { enabled: true },
        },
      },
    })).toBe(true);
    expect(authCore.isAdminManagedOAuthEnabled({ auth: { type: 'oauth', oauth: {} } })).toBe(false);
    expect(authCore.isAdminManagedOAuthEnabled({ auth: { type: 'apiKey' } })).toBe(false);
  });

  it('gets managed OAuth state with RingCentral access token and returns null on failure', async () => {
    const authCore = await loadAuthCore();
    vi.mocked(axios.get)
      .mockResolvedValueOnce({ data: { hasAccountOAuth: true } })
      .mockRejectedValueOnce(new Error('network'));

    await expect(authCore.getManagedOAuthState({
      serverUrl: 'https://server.example',
      platformName: 'salesforce',
    })).resolves.toEqual({ hasAccountOAuth: true });
    await expect(authCore.getManagedOAuthState({
      serverUrl: 'https://server.example',
      platformName: 'salesforce',
    })).resolves.toBeNull();

    expect(axios.get).toHaveBeenNthCalledWith(1, 'https://server.example/oauthManagedAuthState?platform=salesforce', {
      headers: { 'X-RC-Access-Token': 'rc-access-token' },
    });
  });

  it('saves managed OAuth pending values and allows non-managed OAuth visibility', async () => {
    const authCore = await loadAuthCore();
    vi.mocked(axios.post).mockResolvedValueOnce({ data: { saved: true } });

    await expect(authCore.saveManagedOAuthPendingValues({
      serverUrl: 'https://server.example',
      values: { clientId: 'client-id' },
    })).resolves.toEqual({ saved: true });
    await expect(authCore.checkManagedOAuthBeforeCrmVisible({
      manifest: { serverUrl: 'https://server.example' },
      platformName: 'salesforce',
      platform: { auth: { type: 'oauth', oauth: {} } },
    })).resolves.toEqual({ blocked: false });

    expect(axios.post).toHaveBeenCalledWith(
      'https://server.example/admin/managedOAuth/cache',
      { values: { clientId: 'client-id' } },
      { headers: { 'X-RC-Access-Token': 'rc-access-token' } },
    );
  });

  it('gets managed API-key auth state with connector and RingCentral identity context', async () => {
    const authCore = await loadAuthCore();
    vi.mocked(axios.get).mockResolvedValueOnce({ data: { allRequiredFieldsSatisfied: true } });

    await expect(authCore.getManagedAuthState({
      serverUrl: 'https://server.example',
      platformName: 'salesforce',
      connectorId: 'connector-1',
      devRcAccountId: 'connector-owner-account',
      isPrivate: true,
      rcInfo: {
        value: {
          cachedData: {
            extensionInfo: {
              id: 'extension-2',
              account: { id: 'account-2' },
            },
          },
        },
      },
    })).resolves.toEqual({ allRequiredFieldsSatisfied: true });

    expect(axios.get).toHaveBeenCalledWith(
      'https://server.example/apiKeyManagedAuthState?platform=salesforce&connectorId=connector-1&devRcAccountId=connector-owner-account&isPrivate=true&rcAccountId=account-2&rcExtensionId=extension-2',
      { headers: { 'X-RC-Access-Token': 'rc-access-token' } },
    );
  });

  it('gets managed API-key auth state from resolved RingCentral identity fallbacks', async () => {
    const authCore = await loadAuthCore();
    vi.mocked(axios.get).mockResolvedValueOnce({ data: { allRequiredFieldsSatisfied: false } });

    await expect(authCore.getManagedAuthState({
      serverUrl: 'https://server.example',
      platformName: 'salesforce',
    })).resolves.toEqual({ allRequiredFieldsSatisfied: false });

    expect(axios.get).toHaveBeenCalledWith(
      'https://server.example/apiKeyManagedAuthState?platform=salesforce&connectorId=&devRcAccountId=&isPrivate=false&rcAccountId=account-1&rcExtensionId=extension-1',
      { headers: { 'X-RC-Access-Token': 'rc-access-token' } },
    );
  });

  it('returns null for failed managed API-key auth state lookups', async () => {
    const authCore = await loadAuthCore();
    vi.mocked(axios.get).mockRejectedValueOnce(new Error('network'));

    await expect(authCore.getManagedAuthState({
      serverUrl: 'https://server.example',
      platformName: 'sales force',
      rcInfo: {},
      rcAccountId: 'account id',
      rcExtensionId: 'extension id',
    })).resolves.toBeNull();

    expect(axios.get).toHaveBeenCalledWith(
      'https://server.example/apiKeyManagedAuthState?platform=sales%20force&connectorId=&devRcAccountId=&isPrivate=false&rcAccountId=account%20id&rcExtensionId=extension%20id',
      { headers: { 'X-RC-Access-Token': 'rc-access-token' } },
    );
  });

  it('logs in with API key, stores JWT and CRM user info, and updates widget auth status', async () => {
    seedStorage({
      'platform-info': {
        platformName: 'salesforce',
        hostname: 'crm.example',
        connectorId: 'connector-1',
        devRcAccountId: 'connector-owner-account',
        isPrivate: true,
      },
    });
    vi.mocked(axios.post).mockResolvedValueOnce({
      data: {
        jwtToken: 'jwt-1',
        name: 'CRM User',
        returnMessage: {
          message: 'Authorized',
          messageType: 'success',
          ttl: 3000,
        },
      },
    });
    const authCore = await loadAuthCore();

    await expect(authCore.apiKeyLogin({
      serverUrl: 'https://server.example',
      apiKey: 'api-key',
      formData: { apiUrl: 'https://crm.example/api' },
      useLicense: false,
    })).resolves.toBe('jwt-1');

    expect(axios.post).toHaveBeenCalledWith(
      'https://server.example/apiKeyLogin?state=platform=salesforce',
      {
        apiKey: 'api-key',
        platform: 'salesforce',
        hostname: 'crm.example',
        proxyId: 'proxy-1',
        rcAccessToken: 'rc-access-token',
        connectorId: 'connector-1',
        devRcAccountId: 'connector-owner-account',
        isPrivate: true,
        rcAccountId: 'account-1',
        rcExtensionId: 'extension-1',
        userEmail: 'user@example.test',
        additionalInfo: {
          apiUrl: 'https://crm.example/api',
          rcUser: 'Jane Doe',
        },
      },
      { headers: { 'X-RC-Access-Token': 'rc-access-token' } },
    );
    expect(readStorage()).toMatchObject({
      rcUnifiedCrmExtJwt: 'jwt-1',
      crmUserInfo: { name: 'CRM User' },
    });
    expect(showNotification).toHaveBeenCalledWith({
      level: 'success',
      message: 'Authorized',
      ttl: 3000,
    });
    expect(recordCrmAuthorization).toHaveBeenCalledOnce();
    expect(recordCrmAuthorization).toHaveBeenCalledWith(expect.objectContaining({
      connector: expect.objectContaining({ platformName: 'salesforce', connectorId: 'connector-1' }),
      extensionInfo: expect.objectContaining({ id: 'extension-1', account: { id: 'account-1' } }),
      rcAccessToken: 'rc-access-token',
      analyticsRevision: 4,
      jwtToken: 'jwt-1',
    }));
    expect(getWidgetPostMessages().map(({ message }) => message.type)).toEqual(expect.arrayContaining([
      'rc-adapter-update-authorization-status',
      'rc-adapter-navigate-to',
    ]));
  });

  it('shows server API-key login failures without changing local auth state', async () => {
    seedStorage({
      'platform-info': {
        platformName: 'salesforce',
        hostname: 'crm.example',
      },
    });
    vi.mocked(axios.post).mockRejectedValueOnce({
      response: {
        data: {
          returnMessage: {
            message: 'Bad API key',
            messageType: 'error',
          },
        },
      },
    });
    const authCore = await loadAuthCore();

    await expect(authCore.apiKeyLogin({
      serverUrl: 'https://server.example',
      apiKey: 'bad-key',
      formData: {},
      useLicense: false,
    })).resolves.toBeUndefined();

    expect(readStorage().rcUnifiedCrmExtJwt).toBeUndefined();
    expect(showNotification).toHaveBeenCalledWith({
      level: 'error',
      message: 'Bad API key',
      ttl: 3000,
    });
  });

  it('does not record API-key authorization analytics without a JWT', async () => {
    seedStorage({ 'platform-info': { platformName: 'salesforce', hostname: 'crm.example' } });
    vi.mocked(axios.post).mockResolvedValueOnce({ data: { name: 'CRM User' } });
    const authCore = await loadAuthCore();

    await expect(authCore.apiKeyLogin({
      serverUrl: 'https://server.example', apiKey: 'api-key', formData: {}, useLicense: false,
    })).resolves.toBeUndefined();

    expect(recordCrmAuthorization).not.toHaveBeenCalled();
  });

  it('shows default API-key login failure notifications when the server omits returnMessage', async () => {
    seedStorage({
      'platform-info': {
        platformName: 'salesforce',
        hostname: 'crm.example',
      },
    });
    vi.mocked(axios.post).mockRejectedValueOnce(new Error('offline'));
    const authCore = await loadAuthCore();

    await expect(authCore.apiKeyLogin({
      serverUrl: 'https://server.example',
      apiKey: 'bad-key',
      formData: {},
      useLicense: false,
    })).resolves.toBeUndefined();

    expect(showNotification).toHaveBeenCalledWith({
      level: 'warning',
      message: 'Failed to register api key.',
      ttl: 3000,
    });
  });

  it('refreshes license status after API-key login when licensing is enabled', async () => {
    seedStorage({
      'platform-info': {
        platformName: 'salesforce',
        hostname: 'crm.example',
      },
    });
    vi.mocked(axios.post).mockResolvedValueOnce({
      data: {
        jwtToken: 'jwt-licensed',
        name: 'Licensed User',
      },
    });
    vi.mocked(axios.get).mockResolvedValueOnce({
      data: {
        isLicenseValid: true,
        licenseStatus: 'Active',
        licenseStatusDescription: 'Ready',
      },
    });
    const authCore = await loadAuthCore();

    await expect(authCore.apiKeyLogin({
      serverUrl: 'https://server.example',
      apiKey: 'api-key',
      formData: {},
      useLicense: true,
    })).resolves.toBe('jwt-licensed');

    expect(showNotification).toHaveBeenCalledWith({
      level: 'success',
      message: 'notifications.success.authorized',
      ttl: 3000,
    });
    expect(getWidgetPostMessages()).toContainEqual({
      message: {
        type: 'rc-adapter-refresh-license-status',
        licenseStatus: 'License: Active',
        licenseStatusColor: 'inherit',
        licenseDescription: 'Ready',
      },
      targetOrigin: '*',
    });
  });

  it('clears local CRM auth state and Bullhorn-specific state without deleting unrelated storage', async () => {
    seedStorage({
      rcUnifiedCrmExtJwt: 'jwt-1',
      serverSideLoggingToken: 'ssl-token',
      isAdmin: true,
      crmAuthed: true,
      'platform-info': { platformName: 'bullhorn' },
      crm_extension_bullhornUsername: 'bullhorn-user',
      crm_extension_bullhorn_user_urls: { restUrl: 'https://rest.example' },
      unrelated: 'keep-me',
    });
    const authCore = await loadAuthCore();

    await expect(authCore.clearLocalCrmAuthState()).resolves.toBe(true);

    expect(readStorage()).toEqual({
      'platform-info': { platformName: 'bullhorn' },
      unrelated: 'keep-me',
    });
    expect(getWidgetPostMessages()).toContainEqual({
      message: {
        type: 'rc-adapter-update-authorization-status',
        authorized: false,
        authorizedAccount: '',
      },
      targetOrigin: undefined,
    });
  });

  it('clears local CRM auth state without Bullhorn cleanup when no JWT existed', async () => {
    seedStorage({
      'platform-info': { platformName: 'salesforce' },
      crmAuthed: false,
    });
    const authCore = await loadAuthCore();

    await expect(authCore.clearLocalCrmAuthState()).resolves.toBe(false);

    expect(readStorage()).toEqual({
      'platform-info': { platformName: 'salesforce' },
    });
    expect(chrome.storage.local.remove).not.toHaveBeenCalledWith('crm_extension_bullhornUsername');
  });

  it('syncs crmAuthed from stored JWT presence', async () => {
    seedStorage({
      rcUnifiedCrmExtJwt: 'jwt-1',
      crmAuthed: false,
    });
    const authCore = await loadAuthCore();

    await expect(authCore.syncCrmAuthedFromStorage()).resolves.toBe(true);

    expect(readStorage().crmAuthed).toBe(true);
  });

  it('does not rewrite crmAuthed when stored auth already matches JWT state', async () => {
    seedStorage({ crmAuthed: false });
    const authCore = await loadAuthCore();
    const setCallCount = vi.mocked(chrome.storage.local.set).mock.calls.length;

    await expect(authCore.syncCrmAuthedFromStorage()).resolves.toBe(false);

    expect(vi.mocked(chrome.storage.local.set).mock.calls.length).toBe(setCallCount);
  });

  it('calls unauthorize endpoint and then clears local auth state', async () => {
    seedStorage({
      rcUnifiedCrmExtJwt: 'jwt-1',
      'platform-info': { platformName: 'salesforce' },
    });
    vi.mocked(axios.post).mockResolvedValueOnce({
      data: {
        returnMessage: {
          message: 'Unauthorized',
          messageType: 'success',
          ttl: 3000,
        },
      },
    });
    const authCore = await loadAuthCore();

    await authCore.unAuthorize({ serverUrl: 'https://server.example' });

    expect(axios.post).toHaveBeenCalledWith('https://server.example/unAuthorize');
    expect(trackCrmLogout).toHaveBeenCalled();
    expect(readStorage().rcUnifiedCrmExtJwt).toBeUndefined();
  });

  it('shows default unauthorize notification when the server omits returnMessage', async () => {
    seedStorage({
      rcUnifiedCrmExtJwt: 'jwt-1',
      'platform-info': { platformName: 'salesforce' },
    });
    vi.mocked(axios.post).mockResolvedValueOnce({ data: {} });
    const authCore = await loadAuthCore();

    await authCore.unAuthorize({ serverUrl: 'https://server.example' });

    expect(showNotification).toHaveBeenCalledWith({
      level: 'success',
      message: 'notifications.success.unauthorized',
      ttl: 3000,
    });
  });

  it('suppresses unauthorized notifications when requested', async () => {
    seedStorage({
      rcUnifiedCrmExtJwt: 'jwt-1',
      'platform-info': { platformName: 'salesforce' },
    });
    vi.mocked(axios.post).mockResolvedValueOnce({ data: {} });
    const authCore = await loadAuthCore();

    await authCore.unAuthorize({
      serverUrl: 'https://server.example',
      isShowNotification: false,
    });

    expect(trackCrmLogout).toHaveBeenCalled();
    expect(showNotification).not.toHaveBeenCalled();
    expect(readStorage().rcUnifiedCrmExtJwt).toBeUndefined();
  });

  it('still clears local auth state when unauthorize endpoint fails', async () => {
    seedStorage({
      rcUnifiedCrmExtJwt: 'jwt-1',
      'platform-info': { platformName: 'salesforce' },
    });
    vi.mocked(axios.post).mockRejectedValueOnce(new Error('offline'));
    const authCore = await loadAuthCore();

    await authCore.unAuthorize({ serverUrl: 'https://server.example' });

    expect(trackCrmLogout).not.toHaveBeenCalled();
    expect(readStorage().rcUnifiedCrmExtJwt).toBeUndefined();
  });

  it('opens OAuth windows for standard, Pipedrive, Bullhorn, and managed OAuth connectors', async () => {
    const authCore = await loadAuthCore();

    await authCore.onUserClickConnectButton({
      manifest: { serverUrl: 'https://server.example' },
      platformName: 'salesforce',
      platform: {
        name: 'salesforce',
        auth: {
          type: 'oauth',
          oauth: {
            authUrl: 'https://crm.example/oauth',
            clientId: 'client id',
            scope: 'contacts write',
            redirectUri: 'https://redirect.example/callback',
          },
        },
      },
    });
    expect(chrome.runtime.sendMessage).toHaveBeenLastCalledWith({
      type: 'openThirdPartyAuthWindow',
      oAuthUri: 'https://crm.example/oauth?response_type=code&client_id=client%20id&scope=contacts%20write&state=platform=salesforce&redirect_uri=https%3A%2F%2Fredirect.example%2Fcallback',
    });

    // Pipedrive uses the standard flow: scopes live in the Pipedrive app config, not the URL
    await authCore.onUserClickConnectButton({
      manifest: { serverUrl: 'https://server.example' },
      platformName: 'pipedrive',
      platform: {
        name: 'pipedrive',
        auth: {
          type: 'oauth',
          oauth: {
            authUrl: 'https://oauth.pipedrive.example/oauth/authorize',
            clientId: 'pd client',
            redirectUri: 'https://pipedrive.example/auth',
          },
        },
      },
    });
    expect(chrome.runtime.sendMessage).toHaveBeenLastCalledWith({
      type: 'openThirdPartyAuthWindow',
      oAuthUri: 'https://oauth.pipedrive.example/oauth/authorize?response_type=code&client_id=pd%20client&state=platform=pipedrive&redirect_uri=https%3A%2F%2Fpipedrive.example%2Fauth',
    });

    await authCore.onUserClickConnectButton({
      manifest: { serverUrl: 'https://server.example' },
      platformName: 'bullhorn',
      platform: {
        name: 'bullhorn',
        auth: { type: 'oauth', oauth: {} },
      },
    });
    expect(tryConnectToBullhorn).toHaveBeenCalledWith({
      platform: {
        name: 'bullhorn',
        auth: { type: 'oauth', oauth: {} },
      },
    });

    vi.mocked(axios.get).mockResolvedValueOnce({
      data: {
        oauthValues: {
          authorizationUri: 'https://managed.example/oauth',
          clientId: 'managed-client',
          redirectUri: 'https://managed.example/redirect',
          scopes: 'read',
        },
      },
    });
    await authCore.onUserClickConnectButton({
      manifest: { serverUrl: 'https://server.example' },
      platformName: 'managed',
      platform: {
        name: 'managed',
        auth: {
          type: 'oauth',
          oauth: {
            adminManaged: { enabled: true },
          },
        },
      },
    });
    expect(chrome.runtime.sendMessage).toHaveBeenLastCalledWith({
      type: 'openThirdPartyAuthWindow',
      oAuthUri: 'https://managed.example/oauth?response_type=code&client_id=managed-client&scope=read&state=platform=managed&redirect_uri=https%3A%2F%2Fmanaged.example%2Fredirect',
    });
  });

  it('loads missing connect-button context and warns when managed OAuth values are missing', async () => {
    vi.mocked(getPlatformInfo).mockResolvedValueOnce({
      platformName: 'managed',
    });
    vi.mocked(getManifest).mockResolvedValueOnce({
      serverUrl: 'https://server.example',
      platforms: {
        managed: {
          name: 'managed',
          auth: {
            type: 'oauth',
            oauth: {
              adminManaged: { enabled: true },
            },
          },
        },
      },
    });
    vi.mocked(axios.get).mockResolvedValueOnce({ data: { isAdmin: false } });
    const authCore = await loadAuthCore();

    await authCore.onUserClickConnectButton({});

    expect(getManifest).toHaveBeenCalledWith(true);
    expect(showNotification).toHaveBeenCalledWith({
      level: 'warning',
      message: 'Authorization information is not provided. Please contact the admin user.',
      ttl: 60000,
    });
  });

  it('blocks managed OAuth connectors until account OAuth exists', async () => {
    const authCore = await loadAuthCore();
    const platform = {
      auth: {
        type: 'oauth',
        oauth: {
          adminManaged: { enabled: true },
        },
      },
    };
    vi.mocked(axios.get)
      .mockResolvedValueOnce({ data: { hasAccountOAuth: true } })
      .mockResolvedValueOnce({ data: { isAdmin: true, pendingValues: { clientId: 'pending' } } })
      .mockResolvedValueOnce({ data: { isAdmin: false } });

    await expect(authCore.checkManagedOAuthBeforeCrmVisible({
      manifest: { serverUrl: 'https://server.example' },
      platformName: 'salesforce',
      platform,
    })).resolves.toEqual({
      blocked: false,
      state: { hasAccountOAuth: true },
    });

    await expect(authCore.checkManagedOAuthBeforeCrmVisible({
      manifest: { serverUrl: 'https://server.example' },
      platformName: 'salesforce',
      platform,
    })).resolves.toEqual({
      blocked: true,
      state: { isAdmin: true, pendingValues: { clientId: 'pending' } },
    });
    expect(managedOAuthSetupPage.getManagedOAuthSetupPageRender).toHaveBeenCalledWith({
      platform,
      pendingValues: { clientId: 'pending' },
    });

    await authCore.checkManagedOAuthBeforeCrmVisible({
      manifest: { serverUrl: 'https://server.example' },
      platformName: 'salesforce',
      platform,
    });
    expect(managedOAuthMissingPage.getManagedOAuthMissingPageRender).toHaveBeenCalled();
    expect(getWidgetPostMessages().map(({ message }) => message.page?.id)).toEqual(expect.arrayContaining([
      'managedOAuthSetupPage',
      'managedOAuthMissingPage',
    ]));
  });

  it('renders managed OAuth setup with empty pending values and skips platform selection when configured', async () => {
    vi.mocked(getPlatformInfo).mockResolvedValueOnce({ platformName: 'salesforce' });
    const authCore = await loadAuthCore();
    const platform = {
      auth: {
        type: 'oauth',
        oauth: {
          adminManaged: { enabled: true },
        },
      },
    };
    vi.mocked(axios.get).mockResolvedValueOnce({ data: { isAdmin: true } });

    await expect(authCore.checkManagedOAuthBeforeCrmVisible({
      manifest: { serverUrl: 'https://server.example' },
      platformName: 'salesforce',
      platform,
    })).resolves.toEqual({
      blocked: true,
      state: { isAdmin: true },
    });

    expect(managedOAuthSetupPage.getManagedOAuthSetupPageRender).toHaveBeenCalledWith({
      platform,
      pendingValues: {},
    });

    await authCore.checkAndOpenPlatformSelectionPage({
      platformList: [{ id: 'salesforce', name: 'salesforce' }],
    });

    expect(embeddableServices.preconfigureServiceManifest).not.toHaveBeenCalled();
  });

  it('uses managed API-key auth when all required fields are already satisfied', async () => {
    seedStorage({
      'platform-info': {
        connectorId: 'connector-1',
        isPrivate: true,
        platformName: 'salesforce',
        hostname: 'crm.example',
      },
    });
    vi.mocked(axios.get).mockResolvedValueOnce({ data: { allRequiredFieldsSatisfied: true } });
    vi.mocked(axios.post).mockResolvedValueOnce({
      data: {
        jwtToken: 'jwt-1',
        name: 'CRM User',
      },
    });
    vi.mocked(adminCore.refreshAdminSettings).mockResolvedValueOnce({ adminSettings: { userSettings: {} } });
    const authCore = await loadAuthCore();

    await authCore.onUserClickConnectButton({
      manifest: { serverUrl: 'https://server.example' },
      platformName: 'salesforce',
      platform: {
        name: 'salesforce',
        useLicense: false,
        auth: { type: 'apiKey' },
      },
    });

    expect(readStorage()).toMatchObject({
      crmAuthed: true,
      rcUnifiedCrmExtJwt: 'jwt-1',
    });
    expect(userCore.updateSSCLToken).toHaveBeenCalledWith({
      serverUrl: 'https://server.example',
      platform: {
        name: 'salesforce',
        useLicense: false,
        auth: { type: 'apiKey' },
      },
      token: 'jwt-1',
    });
    expect(adminCore.authAppConnectServer).toHaveBeenCalledWith({
      serverUrl: 'https://server.example',
      jwtToken: 'jwt-1',
    });
    expect(getWidgetPostMessages()).toContainEqual({
      message: {
        type: 'rc-adapter-navigate-to',
        path: 'goBack',
      },
      targetOrigin: '*',
    });
  });

  it('stores false auth when managed API-key login returns no JWT and skips admin sync without settings', async () => {
    seedStorage({
      'platform-info': {
        connectorId: 'connector-1',
        isPrivate: false,
        platformName: 'salesforce',
        hostname: 'crm.example',
      },
    });
    const authCore = await loadAuthCore();

    vi.mocked(axios.get).mockResolvedValueOnce({ data: { allRequiredFieldsSatisfied: true } });
    vi.mocked(axios.post).mockRejectedValueOnce(new Error('offline'));
    await authCore.onUserClickConnectButton({
      manifest: { serverUrl: 'https://server.example' },
      platformName: 'salesforce',
      platform: {
        name: 'salesforce',
        useLicense: false,
        auth: { type: 'apiKey' },
      },
    });
    expect(readStorage().crmAuthed).toBe(false);
    expect(userCore.updateSSCLToken).not.toHaveBeenCalled();

    vi.mocked(axios.get).mockResolvedValueOnce({ data: { allRequiredFieldsSatisfied: true } });
    vi.mocked(axios.post).mockResolvedValueOnce({
      data: {
        jwtToken: 'jwt-no-admin-settings',
        name: 'CRM User',
      },
    });
    await authCore.onUserClickConnectButton({
      manifest: { serverUrl: 'https://server.example' },
      platformName: 'salesforce',
      platform: {
        name: 'salesforce',
        useLicense: false,
        auth: { type: 'apiKey' },
      },
    });

    expect(userCore.updateSSCLToken).toHaveBeenCalledWith(expect.objectContaining({
      token: 'jwt-no-admin-settings',
    }));
    expect(adminCore.authAppConnectServer).not.toHaveBeenCalled();
  });

  it('opens API-key auth page when managed fields are not complete', async () => {
    seedStorage({
      'platform-info': {
        connectorId: 'connector-1',
        isPrivate: false,
      },
    });
    vi.mocked(axios.get).mockResolvedValueOnce({
      data: {
        allRequiredFieldsSatisfied: false,
        visibleFieldConsts: ['apiKey'],
      },
    });
    const authCore = await loadAuthCore();

    await authCore.onUserClickConnectButton({
      manifest: { serverUrl: 'https://server.example' },
      platformName: 'salesforce',
      platform: {
        name: 'salesforce',
        auth: { type: 'apiKey' },
      },
    });

    expect(authPage.getAuthPageRender).toHaveBeenCalledWith(expect.objectContaining({
      platformName: 'salesforce',
      visibleFieldConsts: ['apiKey'],
      isAdmin: true,
    }));
    expect(getWidgetPostMessages()).toContainEqual({
      message: {
        type: 'rc-adapter-navigate-to',
        path: '/customized/authPage',
      },
      targetOrigin: '*',
    });
  });

  it('opens API-key auth page with null visible fields and non-admin RingCentral context', async () => {
    seedStorage({
      'platform-info': {
        connectorId: 'connector-1',
        isPrivate: false,
      },
    });
    vi.mocked(axios.get).mockRejectedValueOnce(new Error('network'));
    vi.mocked(getRcInfo).mockResolvedValue({
      value: {
        cachedData: {
          extensionInfo: {
            permissions: {
              admin: { enabled: false },
            },
          },
        },
      },
    });
    const authCore = await loadAuthCore();

    await authCore.onUserClickConnectButton({
      manifest: { serverUrl: 'https://server.example' },
      platformName: 'salesforce',
      platform: {
        name: 'salesforce',
        auth: { type: 'apiKey' },
      },
    });

    expect(authPage.getAuthPageRender).toHaveBeenCalledWith(expect.objectContaining({
      visibleFieldConsts: null,
      isAdmin: false,
    }));
    expect(readStorage().authPageContext).toEqual({ isAdmin: false, visibleFieldConsts: null });
  });

  it('opens platform selection when no platform is configured', async () => {
    vi.mocked(getPlatformInfo).mockResolvedValueOnce(null);
    const authCore = await loadAuthCore();

    await authCore.checkAndOpenPlatformSelectionPage({
      platformList: [{ id: 'salesforce', name: 'salesforce' }],
    });

    expect(embeddableServices.preconfigureServiceManifest).toHaveBeenCalled();
    expect(platformSelectionPage.getPlatformSelectionPageRender).toHaveBeenCalledWith({
      platformList: [{ id: 'salesforce', name: 'salesforce' }],
    });
    expect(getWidgetPostMessages()).toContainEqual({
      message: {
        type: 'rc-adapter-navigate-to',
        path: '/customized/platformSelectionPage',
      },
      targetOrigin: '*',
    });
  });

  it('handles plugin OAuth callbacks and returns to plugin configuration page', async () => {
    seedStorage({
      rcUserInfo: { rcExtensionId: 'hashed-ext-1' },
      cachedPluginConfigFormData: {
        pluginId: 'plugin-1',
        access: 'private',
        plugin: { name: 'Plugin' },
        formData: { apiKey: 'secret' },
      },
    });
    vi.mocked(axios.get).mockResolvedValueOnce({ data: { ok: true } });
    const authCore = await loadAuthCore();
    const state = encodeURIComponent(JSON.stringify({
      from: 'plugin',
      redirectTo: 'https://plugin.example/callback',
    }));

    await authCore.onAuthCallback({
      serverUrl: 'https://server.example',
      callbackUri: `https://redirect.example/callback?state=${state}&code=abc`,
      useLicense: false,
    });

    expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('https://plugin.example/callback?hashedExtensionId=hashed-ext-1&callbackUri='));
    expect(showNotification).toHaveBeenCalledWith({
      level: 'success',
      message: 'Successfully authorized plugin.',
    });
    expect(pluginService.getPluginLicenseStatus).toHaveBeenCalledWith({
      pluginId: 'plugin-1',
      plugin: { name: 'Plugin' },
    });
    expect(getPluginConfigurePageRender).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'plugin-1',
      isLoggedIn: true,
      hasValidLicense: true,
    }));
    expect(readStorage().cachedPluginConfigFormData).toBeUndefined();
    expect(trackPluginEvent).toHaveBeenCalledWith('Plugin Connection Result', expect.objectContaining({ success: true, operation: 'connect' }));
  });

  it('surfaces plugin OAuth callback failures instead of falling through to the connector flow', async () => {
    seedStorage({ rcUserInfo: { rcExtensionId: 'hashed-ext-1' } });
    vi.mocked(axios.get).mockRejectedValueOnce(new Error('plugin callback failed'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const authCore = await loadAuthCore();
    const state = encodeURIComponent(JSON.stringify({
      from: 'plugin',
      redirectTo: 'https://plugin.example/callback',
    }));

    await expect(authCore.onAuthCallback({
      serverUrl: 'https://server.example',
      callbackUri: `https://redirect.example/callback?state=${state}&code=abc`,
      useLicense: false,
    })).resolves.toBeUndefined();

    expect(errorSpy).toHaveBeenCalledWith('Plugin auth callback failed', expect.any(Error));
    expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ level: 'warning' }));
    expect(axios.get).toHaveBeenCalledTimes(1);
    expect(axios.get).not.toHaveBeenCalledWith(expect.stringContaining('/oauth-callback'));
    expect(readStorage().rcUnifiedCrmExtJwt).toBeUndefined();
    errorSpy.mockRestore();
    expect(trackPluginEvent).toHaveBeenCalledWith('Plugin Connection Result', expect.objectContaining({ success: false, errorCode: 'authorization_failed' }));
  });

  it('handles connector OAuth callbacks, stores JWT, and refreshes license status', async () => {
    localStorage.setItem('sdk-rc-widgetplatform', JSON.stringify({ owner_id: 'ext-1' }));
    seedStorage({
      'platform-info': {
        platformName: 'salesforce',
        hostname: 'crm.example',
      },
    });
    vi.mocked(openDB).mockResolvedValue({
      get: vi.fn(async () => ({
        value: {
          cachedData: {
            extensionInfo: {
              id: 'extension-1',
              account: { id: 'account-1' },
              contact: { email: 'user@example.test' },
            },
          },
        },
      })),
    } as unknown as Awaited<ReturnType<typeof openDB>>);
    vi.mocked(axios.get)
      .mockResolvedValueOnce({
        data: {
          jwtToken: 'oauth-jwt',
          name: 'OAuth User',
          returnMessage: { message: 'Authorized' },
        },
      })
      .mockResolvedValueOnce({
        data: {
          isLicenseValid: false,
          licenseStatus: 'Expired',
          licenseStatusDescription: 'Renew license',
        },
      });
    const authCore = await loadAuthCore();

    await expect(authCore.onAuthCallback({
      serverUrl: 'https://server.example',
      callbackUri: 'https://redirect.example/callback?state=platform%3Dsalesforce&code=abc',
      useLicense: true,
    })).resolves.toBe('oauth-jwt');

    expect(axios.get).toHaveBeenNthCalledWith(1, 'https://server.example/oauth-callback?callbackUri=https%3A%2F%2Fredirect.example%2Fcallback%3Fstate%3Dplatform%253Dsalesforce%26code%3Dabc&hostname=crm.example&rcAccountId=account-1&proxyId=proxy-1&userEmail=user%40example.test&rcExtensionId=extension-1');
    expect(readStorage()).toMatchObject({
      rcUnifiedCrmExtJwt: 'oauth-jwt',
      crmUserInfo: { name: 'OAuth User' },
    });
    expect(recordCrmAuthorization).toHaveBeenCalledOnce();
    expect(recordCrmAuthorization).toHaveBeenCalledWith(expect.objectContaining({
      connector: expect.objectContaining({ platformName: 'salesforce' }),
      extensionInfo: expect.objectContaining({ id: 'extension-1', account: { id: 'account-1' } }),
      analyticsRevision: 4,
      jwtToken: 'oauth-jwt',
    }));
    expect(getWidgetPostMessages()).toContainEqual({
      message: {
        type: 'rc-adapter-refresh-license-status',
        licenseStatus: 'License: Expired',
        licenseStatusColor: 'danger.b04',
        licenseDescription: 'Renew license',
      },
      targetOrigin: '*',
    });
  });

  it('stores the new JWT before telling the widget the user is authorized', async () => {
    localStorage.setItem('sdk-rc-widgetplatform', JSON.stringify({ owner_id: 'ext-1' }));
    seedStorage({
      rcUnifiedCrmExtJwt: 'stale-jwt',
      'platform-info': {
        platformName: 'salesforce',
        hostname: 'crm.example',
      },
    });
    vi.mocked(openDB).mockResolvedValue({
      get: vi.fn(async () => ({
        value: {
          cachedData: {
            extensionInfo: {
              id: 'extension-1',
              account: { id: 'account-1' },
              contact: { email: 'user@example.test' },
            },
          },
        },
      })),
    } as unknown as Awaited<ReturnType<typeof openDB>>);
    vi.mocked(axios.get).mockResolvedValueOnce({
      data: { jwtToken: 'fresh-jwt', name: 'OAuth User', returnMessage: { message: 'Authorized' } },
    });
    // The widget fires CRM requests as soon as it is told the user is authorized,
    // and those requests read the JWT from storage.
    let jwtSeenWhenAuthorized: unknown;
    vi.mocked(getWidgetFrameWindow().postMessage).mockImplementation((message: any) => {
      if (message?.type === 'rc-adapter-update-authorization-status' && message.authorized === true) {
        jwtSeenWhenAuthorized = readStorage().rcUnifiedCrmExtJwt;
      }
    });
    const authCore = await loadAuthCore();

    await authCore.onAuthCallback({
      serverUrl: 'https://server.example',
      callbackUri: 'https://redirect.example/callback?state=platform%3Dsalesforce&code=abc',
      useLicense: false,
    });

    expect(jwtSeenWhenAuthorized).toBe('fresh-jwt');
  });

  it('returns early for connector OAuth callbacks without a JWT token', async () => {
    localStorage.setItem('sdk-rc-widgetplatform', JSON.stringify({ owner_id: 'ext-1' }));
    seedStorage({
      'platform-info': {
        platformName: 'salesforce',
        hostname: 'crm.example',
      },
    });
    vi.mocked(openDB).mockResolvedValue({
      get: vi.fn(async () => ({
        value: {
          cachedData: {
            extensionInfo: {
              id: 'extension-1',
              account: { id: 'account-1' },
              contact: { email: 'user@example.test' },
            },
          },
        },
      })),
    } as unknown as Awaited<ReturnType<typeof openDB>>);
    vi.mocked(axios.get).mockResolvedValueOnce({
      data: {
        returnMessage: {
          message: 'Needs another step',
          messageType: 'warning',
          ttl: 5000,
        },
      },
    });
    const authCore = await loadAuthCore();

    await expect(authCore.onAuthCallback({
      serverUrl: 'https://server.example',
      callbackUri: 'https://redirect.example/callback?state=platform%3Dsalesforce&code=abc',
      useLicense: true,
    })).resolves.toBeUndefined();

    expect(showNotification).toHaveBeenCalledWith({
      level: 'warning',
      message: 'Needs another step',
      ttl: 5000,
    });
    expect(recordCrmAuthorization).not.toHaveBeenCalled();
    expect(readStorage().rcUnifiedCrmExtJwt).toBeUndefined();
  });

  describe('Bullhorn CAE', () => {
    const origin = 'https://cae.example';
    const platform = { name: 'bullhorn', auth: { type: 'oauth', oauth: { clientId: 'client' } } };
    const callbackUri = 'https://ringcentral.github.io/ringcentral-embeddable/redirect.html?code=a%2Bb%26c%3D%25&state=platform%3Dbullhorn';
    const username = 'a+b&d@example.com';
    const args = { callbackUri, uifAttempt: 'attempt', serverUrl: 'https://legacy.example', useLicense: true };
    const pending = {
      origin, owner: 'extension-1', id: 'attempt', username,
      tokenUrl: 'https://auth-east.bullhornstaffing.com/oauth/token', apiUrl: 'https://rest.bullhornstaffing.com/rest-services',
    };
    const http = vi.fn();
    beforeEach(() => {
      vi.stubEnv('BULLHORN_UIF_ORIGIN', origin);
      vi.stubGlobal('fetch', http.mockReset());
      vi.stubGlobal('navigator', { locks: { request: (_, run) => run() } });
      localStorage.setItem('sdk-rc-widgetplatform', JSON.stringify({ owner_id: pending.owner }));
      seedStorage({
        'platform-info': { platformName: 'bullhorn', hostname: 'bh.example' },
        bullhornUifSession: pending, crm_extension_bullhornUsername: username,
        crm_extension_bullhorn_user_urls: { restUrl: pending.apiUrl },
      });
      vi.mocked(getManifest).mockResolvedValue({ serverUrl: args.serverUrl, platforms: { bullhorn: platform } });
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    });

    it('sends the complete callback and RC identity only to CAE and stores the isolated session before widget notification', async () => {
      http.mockResolvedValue(Response.json({ successful: true, jwtToken: 'private', name: 'Jane' }));
      const auth = await loadAuthCore();
      const post = vi.spyOn(getWidgetFrameWindow(), 'postMessage').mockImplementation(() => {
        expect(readStorage()).toMatchObject({ bullhornUifSession: { token: 'private' }, crmAuthed: true, crmUserInfo: { name: 'Jane' } });
      });
      expect(await auth.onAuthCallback(args)).toEqual({ uif: true });
      expect(post).toHaveBeenCalled();
      const [url, config] = http.mock.calls[0];
      expect(url.split('?')[0]).toBe(origin + '/oauth-callback');
      expect(Object.fromEntries(new URL(url).searchParams)).toEqual({
        callbackUri, username, tokenUrl: pending.tokenUrl, apiUrl: pending.apiUrl,
        hostname: 'bh.example', rcAccountId: 'account-1', rcExtensionId: 'extension-1',
      });
      expect(config).toMatchObject({ method: 'GET', redirect: 'error', credentials: 'omit' });
      expect(config.headers).toEqual({ 'X-RC-Access-Token': 'rc-access-token' });
      expect(readStorage().rcUnifiedCrmExtJwt).toBeUndefined();
      expect(recordCrmAuthorization).not.toHaveBeenCalled();
      expect(axios.get).not.toHaveBeenCalled();
      expect(await auth.syncCrmAuthedFromStorage()).toBe(true);
      await expect(auth.onAuthCallback(args)).rejects.toThrow();
      expect(http).toHaveBeenCalledTimes(1);
    });

    it.each([{ successful: false, jwtToken: 'bad' }, { successful: true, jwtToken: ' ' }, { error: 'RC mismatch' }])('rejects failed exchanges %o', async data => {
      http.mockResolvedValue(Response.json(data, { status: data.error ? 403 : 200 }));
      const auth = await loadAuthCore();
      expect(await auth.onAuthCallback(args)).toBeUndefined();
      expect(readStorage().bullhornUifSession).toBeUndefined();
      expect(showNotification).toHaveBeenCalled();
    });

    it.each(['', 'http://cae.example', 'https://cae.example/path', 'https://other.example'])('never replays a callback after switching to %s', async value => {
      vi.stubEnv('BULLHORN_UIF_ORIGIN', value);
      const auth = await loadAuthCore();
      await expect(auth.onAuthCallback(args)).rejects.toThrow();
      expect(await auth.syncCrmAuthedFromStorage()).toBe(false);
      expect(readStorage().bullhornUifSession).toBeUndefined();
      expect(http).not.toHaveBeenCalled();
      expect(axios.get).not.toHaveBeenCalled();
    });

    it('ignores logout when a new session replaces the owner during credential clearing', async () => {
      seedStorage({ bullhornUifSession: { ...pending, token: 'old' }, crmAuthed: true });
      const auth = await loadAuthCore();
      let finish!: () => void;
      vi.mocked(userCore.updateSSCLToken).mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
      const logout = auth.unAuthorize({ platform: { ...platform, serverSideLogging: {} } });
      await vi.waitFor(() => expect(finish).toBeDefined());
      const replacement = { ...pending, id: 'new', token: 'new' };
      seedStorage({ bullhornUifSession: replacement });
      finish();
      await logout;
      expect(readStorage().bullhornUifSession).toEqual(replacement);
      expect(http).not.toHaveBeenCalled();
      expect(trackCrmLogout).not.toHaveBeenCalled();
      expect(getWidgetPostMessages().some(({ message }) => message.authorized === false)).toBe(false);
    });

    it.each(['success', 'warning', 'wrapped', 'network'])('clears local state and handles %s logout', async kind => {
      seedStorage({ bullhornUifSession: { ...pending, token: 'private' }, crmAuthed: true, crmUserInfo: { name: 'Jane' } });
      const message = { messageType: kind, message: 'Logout result', ttl: 5000 };
      if (kind === 'network') http.mockRejectedValue(new Error());
      else http.mockResolvedValue(Response.json(kind === 'wrapped' ? { returnMessage: message } : message));
      const auth = await loadAuthCore();
      await auth.unAuthorize({ platform, serverUrl: args.serverUrl });
      expect(http).toHaveBeenCalledWith(origin + '/unAuthorize', expect.objectContaining({
        method: 'POST', headers: { Authorization: 'Bearer private' },
      }));
      if (kind !== 'network') expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ level: kind, message: message.message, ttl: 5000 }));
      expect(Object.keys(readStorage())).toEqual(['platform-info']);
    });
  });

  it('handles Bullhorn OAuth callbacks with Bullhorn token and API URLs', async () => {
    localStorage.setItem('sdk-rc-widgetplatform', JSON.stringify({ owner_id: 'ext-1' }));
    seedStorage({
      'platform-info': {
        platformName: 'bullhorn',
        hostname: 'bh.example',
      },
      crm_extension_bullhorn_user_urls: {
        oauthUrl: 'https://auth.bullhorn.example',
        restUrl: 'https://rest.bullhorn.example',
      },
      crm_extension_bullhornUsername: 'bullhorn-user',
    });
    vi.mocked(getManifest).mockResolvedValueOnce({
      serverUrl: 'https://server.example',
      platforms: {
        bullhorn: {
          name: 'bullhorn',
        },
      },
    });
    vi.mocked(openDB).mockResolvedValue({
      get: vi.fn(async () => ({
        value: {
          cachedData: {
            extensionInfo: {
              id: 'extension-1',
              account: { id: 'account-1' },
              contact: { email: 'user@example.test' },
            },
          },
        },
      })),
    } as unknown as Awaited<ReturnType<typeof openDB>>);
    vi.mocked(axios.get).mockResolvedValueOnce({
      data: {
        jwtToken: 'bullhorn-jwt',
        name: 'Bullhorn User',
      },
    });
    const authCore = await loadAuthCore();

    await expect(authCore.onAuthCallback({
      serverUrl: 'https://unified-crm-extension.labs.ringcentral.com',
      callbackUri: 'https://redirect.example/callback?state=platform%3Dbullhorn&code=abc',
      useLicense: false,
    })).resolves.toBe('bullhorn-jwt');

    const callbackUrl = vi.mocked(axios.get).mock.calls[0][0] as string;
    expect(vi.mocked(axios.get).mock.calls[0][1]).toEqual(expect.objectContaining({
      headers: { 'X-RC-Access-Token': expect.any(String) },
    }));
    expect(callbackUrl).toContain('tokenUrl=https%3A%2F%2Fauth.bullhorn.example%2Ftoken');
    expect(callbackUrl).toContain('apiUrl=https%3A%2F%2Frest.bullhorn.example');
    expect(callbackUrl).toContain('username=bullhorn-user');
    expect(callbackUrl).not.toContain('proxyId');
    expect(readStorage()).toMatchObject({
      rcUnifiedCrmExtJwt: 'bullhorn-jwt',
      crmUserInfo: { name: 'Bullhorn User' },
    });
  });

  it('checks auth state and exposes license helpers', async () => {
    seedStorage({
      rcUnifiedCrmExtJwt: 'jwt-1',
      crmUserInfo: { name: 'CRM User' },
      isAdmin: true,
    });
    vi.mocked(axios.get).mockResolvedValueOnce({
      data: {
        isLicenseValid: true,
        licenseStatus: 'Active',
        licenseStatusDescription: 'Ready',
      },
    });
    const authCore = await loadAuthCore();

    await expect(authCore.checkAuth()).resolves.toBe(true);
    expect(getWidgetPostMessages()).toContainEqual({
      message: {
        type: 'rc-adapter-update-authorization-status',
        authorized: true,
        authorizedAccount: 'CRM User (Admin)',
      },
      targetOrigin: undefined,
    });
    await expect(authCore.getLicenseStatus({ serverUrl: 'https://server.example' })).resolves.toEqual({
      licenseStatus: 'Active',
      licenseStatusColor: 'inherit',
      licenseStatusDescription: 'Ready',
    });
  });

  it('updates auth status without admin suffix when account is not admin', async () => {
    const authCore = await loadAuthCore();

    authCore.setAuth(true, 'CRM User', false);

    expect(getWidgetPostMessages()).toContainEqual({
      message: {
        type: 'rc-adapter-update-authorization-status',
        authorized: true,
        authorizedAccount: 'CRM User ',
      },
      targetOrigin: undefined,
    });
  });
});
