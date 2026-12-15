import authCore from '../../src/core/auth.ts';
import { showNotification } from '../../src/lib/util.ts';
import { trackCrmAuthFail } from '../../src/lib/analytics.ts';
import { getPlatformInfo } from '../../src/service/platformService.ts';

vi.mock('../../src/core/auth.ts', () => ({
  default: {
    clearLocalCrmAuthState: vi.fn(),
    onUserClickConnectButton: vi.fn(),
  },
}));

vi.mock('../../src/service/platformService.ts', () => ({
  getPlatformInfo: vi.fn(),
}));

vi.mock('../../src/lib/util.ts', () => ({
  showNotification: vi.fn(),
}));

vi.mock('../../src/lib/analytics.ts', () => ({
  trackCrmAuthFail: vi.fn(),
}));

async function loadApiErrorHandler() {
  vi.resetModules();
  return import('../../src/lib/apiErrorHandler.ts');
}

describe('apiErrorHandler', () => {
  beforeEach(() => {
    vi.mocked(getPlatformInfo).mockResolvedValue({ platformName: 'salesforce' });
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-02T09:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('detects CRM auth-required messages in response body forms', async () => {
    const { default: apiErrorHandler } = await loadApiErrorHandler();

    expect(apiErrorHandler.isCrmAuthRequiredResponse({
      status: 400,
      data: 'Please authorize CRM platform',
    })).toBe(true);
    expect(apiErrorHandler.isCrmAuthRequiredResponse({
      status: 400,
      data: { returnMessage: { message: 'Please authorize CRM platform' } },
    })).toBe(true);
    expect(apiErrorHandler.isCrmAuthRequiredResponse({
      status: 401,
      data: { message: 'Please authorize CRM platform' },
    })).toBe(false);
  });

  it('clears CRM auth cache, tracks, invokes callback, and notifies user once', async () => {
    const { default: apiErrorHandler, CRM_AUTH_REQUIRED_MESSAGE } = await loadApiErrorHandler();
    const callback = vi.fn();
    vi.mocked(authCore.clearLocalCrmAuthState).mockResolvedValue(true);
    apiErrorHandler.registerCrmAuthCacheClearedHandler(callback);

    await expect(apiErrorHandler.handleApiError({
      response: {
        status: 400,
        data: { message: 'Please authorize CRM platform' },
      },
    })).resolves.toBe(true);

    expect(authCore.clearLocalCrmAuthState).toHaveBeenCalledTimes(1);
    expect(trackCrmAuthFail).toHaveBeenCalledTimes(1);
    expect(trackCrmAuthFail).toHaveBeenCalledWith({ reason: 'api_auth_required' });
    expect(callback).toHaveBeenCalledTimes(1);
    expect(showNotification).toHaveBeenCalledWith({
      level: 'warning',
      message: CRM_AUTH_REQUIRED_MESSAGE,
      ttl: 60000,
    });
  });

  it('throttles repeated CRM auth cache clearing for five seconds', async () => {
    const { default: apiErrorHandler } = await loadApiErrorHandler();
    vi.mocked(authCore.clearLocalCrmAuthState).mockResolvedValue(true);

    await apiErrorHandler.handleApiError({
      response: {
        status: 400,
        data: { message: 'Please authorize CRM platform' },
      },
    });
    await apiErrorHandler.handleApiError({
      response: {
        status: 400,
        data: { message: 'Please authorize CRM platform' },
      },
    });

    expect(authCore.clearLocalCrmAuthState).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(5001);
    await apiErrorHandler.handleApiError({
      response: {
        status: 400,
        data: { message: 'Please authorize CRM platform' },
      },
    });

    expect(authCore.clearLocalCrmAuthState).toHaveBeenCalledTimes(2);
  });

  it('does nothing for unrelated API errors or when no local CRM auth was cleared', async () => {
    const { default: apiErrorHandler } = await loadApiErrorHandler();
    vi.mocked(authCore.clearLocalCrmAuthState).mockResolvedValue(false);

    await expect(apiErrorHandler.handleApiError({
      response: {
        status: 500,
        data: { message: 'Server error' },
      },
    })).resolves.toBe(false);
    await expect(apiErrorHandler.handleApiError({
      response: {
        status: 400,
        data: { message: 'Please authorize CRM platform' },
      },
    })).resolves.toBe(false);

    expect(trackCrmAuthFail).not.toHaveBeenCalled();
    expect(showNotification).not.toHaveBeenCalled();
  });

  it('can suppress user notification while still clearing auth state', async () => {
    const { default: apiErrorHandler } = await loadApiErrorHandler();
    vi.mocked(authCore.clearLocalCrmAuthState).mockResolvedValue(true);

    await expect(apiErrorHandler.handleApiError({
      response: {
        status: 400,
        data: { message: 'Please authorize CRM platform' },
      },
    }, { showUserNotification: false })).resolves.toBe(true);

    expect(showNotification).not.toHaveBeenCalled();
  });
  describe('stale auth failures', () => {
    const authRequired = { status: 400, data: { message: 'Please authorize CRM platform' } };
    const stubStoredJwt = (jwt: string | null) => {
      vi.stubGlobal('chrome', {
        storage: { local: { get: vi.fn(async () => ({ rcUnifiedCrmExtJwt: jwt })) } },
      });
    };

    beforeEach(() => {
      vi.mocked(authCore.clearLocalCrmAuthState).mockResolvedValue(true);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('extracts the request JWT from Bearer header, params, or URL', async () => {
      const { getRequestJwtToken } = await loadApiErrorHandler();

      expect(getRequestJwtToken(undefined)).toBeUndefined();
      expect(getRequestJwtToken({ headers: { Authorization: 'Bearer a' } })).toBe('a');
      expect(getRequestJwtToken({ headers: { authorization: 'Bearer b' } })).toBe('b');
      expect(getRequestJwtToken({ headers: {}, params: { jwtToken: 'c' } })).toBe('c');
      expect(getRequestJwtToken({ headers: {}, params: new URLSearchParams('jwtToken=d') })).toBe('d');
      expect(getRequestJwtToken({ headers: {}, url: '/contact?jwtToken=e' })).toBe('e');
      expect(getRequestJwtToken({ headers: {}, url: '/contact' })).toBeNull();
    });

    it('ignores a 400 from a request that carried no token when a JWT is now stored', async () => {
      stubStoredJwt('new-jwt');
      const { default: apiErrorHandler } = await loadApiErrorHandler();

      await expect(apiErrorHandler.handleApiError({
        response: authRequired,
        config: { headers: {}, url: '/contact' },
      })).resolves.toBe(false);

      expect(authCore.clearLocalCrmAuthState).not.toHaveBeenCalled();
      expect(trackCrmAuthFail).not.toHaveBeenCalled();
    });

    it('ignores a 400 from a request that used an older token than the stored one', async () => {
      stubStoredJwt('new-jwt');
      const { default: apiErrorHandler } = await loadApiErrorHandler();

      await expect(apiErrorHandler.handleApiError({
        response: authRequired,
        config: { headers: { Authorization: 'Bearer expired-jwt' } },
      })).resolves.toBe(false);

      expect(authCore.clearLocalCrmAuthState).not.toHaveBeenCalled();
    });

    it('still clears the session when the failing request used the stored token', async () => {
      stubStoredJwt('current-jwt');
      const { default: apiErrorHandler } = await loadApiErrorHandler();

      await expect(apiErrorHandler.handleApiError({
        response: authRequired,
        config: { headers: { Authorization: 'Bearer current-jwt' } },
      })).resolves.toBe(true);

      expect(authCore.clearLocalCrmAuthState).toHaveBeenCalledTimes(1);
    });

    it('still clears when no JWT is stored for a request that had none', async () => {
      stubStoredJwt(null);
      const { default: apiErrorHandler } = await loadApiErrorHandler();

      await expect(apiErrorHandler.handleApiError({
        response: authRequired,
        config: { headers: {} },
      })).resolves.toBe(true);

      expect(authCore.clearLocalCrmAuthState).toHaveBeenCalledTimes(1);
    });
  });

  describe('Pipedrive auto reconnect', () => {
    const invalidResponse = { data: { successful: false, errorCode: 'CRM_SESSION_INVALID' } };

    beforeEach(() => {
      vi.mocked(getPlatformInfo).mockResolvedValue({ platformName: 'pipedrive' });
      vi.mocked(authCore.clearLocalCrmAuthState).mockResolvedValue(true);
    });

    it('opens the auth popup instead of the generic notice when the CRM auth is required', async () => {
      const { default: apiErrorHandler } = await loadApiErrorHandler();

      await apiErrorHandler.handleApiError({ response: { status: 400, data: { message: 'Please authorize CRM platform' } } });

      expect(authCore.onUserClickConnectButton).toHaveBeenCalledTimes(1);
      expect(showNotification).toHaveBeenCalledTimes(1);
      expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ message: apiErrorHandler.CRM_RECONNECT_MESSAGE }));
    });

    it('reconnects on an in-band CRM_SESSION_INVALID response', async () => {
      const { default: apiErrorHandler } = await loadApiErrorHandler();

      await expect(apiErrorHandler.handleSessionInvalidResponse(invalidResponse)).resolves.toBe(true);

      expect(authCore.clearLocalCrmAuthState).toHaveBeenCalledTimes(1);
      expect(authCore.onUserClickConnectButton).toHaveBeenCalledTimes(1);
    });

    it('does not reconnect when no session was stored, such as after a logout', async () => {
      const { default: apiErrorHandler } = await loadApiErrorHandler();
      vi.mocked(authCore.clearLocalCrmAuthState).mockResolvedValue(false);

      await expect(apiErrorHandler.handleSessionInvalidResponse(invalidResponse)).resolves.toBe(false);

      expect(authCore.onUserClickConnectButton).not.toHaveBeenCalled();
    });

    it('prompts at most once per cooldown window', async () => {
      const { default: apiErrorHandler } = await loadApiErrorHandler();

      await apiErrorHandler.requestAutoReconnect();
      await apiErrorHandler.requestAutoReconnect();
      expect(authCore.onUserClickConnectButton).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(5 * 60 * 1000);
      await apiErrorHandler.requestAutoReconnect();
      expect(authCore.onUserClickConnectButton).toHaveBeenCalledTimes(2);
    });

    it('ignores other responses and other platforms', async () => {
      const { default: apiErrorHandler } = await loadApiErrorHandler();

      await expect(apiErrorHandler.handleSessionInvalidResponse({ data: { successful: true } })).resolves.toBe(false);

      vi.mocked(getPlatformInfo).mockResolvedValue({ platformName: 'salesforce' });
      await expect(apiErrorHandler.handleSessionInvalidResponse(invalidResponse)).resolves.toBe(false);
      await expect(apiErrorHandler.requestAutoReconnect()).resolves.toBe(false);

      expect(authCore.clearLocalCrmAuthState).not.toHaveBeenCalled();
      expect(authCore.onUserClickConnectButton).not.toHaveBeenCalled();
    });
  });
});
