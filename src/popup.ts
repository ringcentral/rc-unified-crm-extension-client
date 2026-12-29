import { checkC2DCollision, showNotification } from './lib/util';
import { setAuthor } from './lib/analytics';
import axios from 'axios';
import { selectedUif } from './service/bullhornAuth';
import calldownPage from './components/calldownPage';
import authCore from './core/auth';
import apiErrorHandler from './lib/apiErrorHandler';
import embeddableServices from './service/embeddableServices';
import { getManifest as getManifestBase } from './service/manifestService';
import { saveManifestUrl, migrateLegacyManifestUrl } from './service/manifestService';
import logRecorder from './lib/logRecorder';
import i18n from './i18n';

// event handlers
import rcTelephonySessionNotifyHandler from './eventHandlers/rc-telephony-session-notify';
import rcCallingSettingsNotifyHandler from './eventHandlers/rc-calling-settings-notify';
import rcRegionSettingsNotifyHandler from './eventHandlers/rc-region-settings-notify';
import rcAdapterSideDrawerOpenNotifyHandler from './eventHandlers/rc-adapter-side-drawer-open-notify';
import rcDialerStatusNotifyHandler from './eventHandlers/rc-dialer-status-notify';
import rcWebphoneConnectionStatusNotifyHandler from './eventHandlers/rc-webphone-connection-status-notify';
import rcAdapterPushAdapterStateHandler from './eventHandlers/rc-adapter-pushAdapterState';
import rcLoginStatusNotifyHandler from './eventHandlers/rc-login-status-notify';
import rcLoginPopupNotifyHandler from './eventHandlers/rc-login-popup-notify';
import rcCallInitNotifyHandler from './eventHandlers/rc-call-init-notify';
import rcCallStartNotifyHandler from './eventHandlers/rc-call-start-notify';
import rcRingoutCallNotifyHandler from './eventHandlers/rc-ringout-call-notify';
import rcActiveCallNotifyHandler from './eventHandlers/rc-active-call-notify';
import rcAnalyticsTrackNotifyHandler from './eventHandlers/rc-analytics-track';
import rcCallLoggerAutoLogNotifyHandler from './eventHandlers/rc-callLogger-auto-log-notify';
import rcMessageLoggerAutoLogNotifyHandler from './eventHandlers/rc-messageLogger-auto-log-notify';
import rcRouteChangedNotifyHandler from './eventHandlers/rc-route-changed-notify';
import rcAdapterAiAssistantSettingsNotifyHandler from './eventHandlers/rc-adapter-ai-assistant-settings-notify';
import rcPostMessageRequestHandler from './eventHandlers/rc-post-message-request';
import rcAdapterPhoneNumberFormatSettingsNotifyHandler from './eventHandlers/rc-adapter-phone-number-format-settings-notify';
import { syncLocaleToEmbeddableWhenReady } from './lib/embeddableLocale';
import { INSIGHTLY_GET_API_KEY_ACTION } from './eventHandlers/rc-post-message-request/custom-button-click/auth/insightlyGetApiKey';

// message handlers
import oauthCallBackHandler from './messageHandlers/oauthCallBack';
import c2smsHandler from './messageHandlers/c2sms';
import c2dHandler from './messageHandlers/c2d';
import c2scheduleHandler from './messageHandlers/c2schedule';
import navigateHandler from './messageHandlers/navigate';
import insightlyAuthHandler from './messageHandlers/insightlyAuth';
import ringsenseRefTrackHandler from './messageHandlers/ringsenseRefTrack';
import controlCallHandler from './messageHandlers/controlCall';

type UnknownRecord = Record<string, any>;

const chromeStorageLocal = chrome.storage.local as any;

async function getManifest(): Promise<UnknownRecord> {
  return (await getManifestBase()) as UnknownRecord;
}

function getWidgetFrame(): UnknownRecord {
  return document.querySelector('#rc-widget-adapter-frame') as UnknownRecord;
}

const popupContext = {
  transferOnHold: ''
};

let isLoggingOut = false;
const rotatedJwtTokens = new Map<string, string>();

function isAxiosAbsoluteUrl(url: string): boolean {
  return /^([a-z][a-z\d+\-.]*:)?\/\//i.test(url);
}

// Mirror Axios' browser adapter URL combination so the checked target is the target actually sent.
function resolveAxiosBrowserRequestUrl(url: unknown, baseURL: unknown): URL | null {
  const requestedUrl = typeof url === 'string' ? url : '';
  let fullPath = requestedUrl;
  if (typeof baseURL === 'string' && baseURL && !isAxiosAbsoluteUrl(requestedUrl)) {
    fullPath = requestedUrl
      ? `${baseURL.replace(/\/?\/$/, '')}/${requestedUrl.replace(/^\/+/, '')}`
      : baseURL;
  }
  if (!fullPath) {
    return null;
  }
  return new URL(fullPath, window.location.origin);
}

function extractJwtTokenFromUrl(url, baseURL) {
  if (!url || typeof url !== 'string') {
    return { sanitizedUrl: url, jwtToken: null };
  }
  try {
    const isAbsoluteUrl = isAxiosAbsoluteUrl(url);
    const parsed = resolveAxiosBrowserRequestUrl(url, baseURL);
    if (!parsed) {
      return { sanitizedUrl: url, jwtToken: null };
    }
    const jwtTokens = parsed.searchParams.getAll('jwtToken');
    if (jwtTokens.length === 0) {
      return { sanitizedUrl: url, jwtToken: null };
    }
    const jwtToken = jwtTokens.find(Boolean) || null;
    parsed.searchParams.delete('jwtToken');
    const sanitizedUrl = (isAbsoluteUrl || baseURL) ? parsed.toString() : `${parsed.pathname}${parsed.search}${parsed.hash}`;
    return { sanitizedUrl, jwtToken };
  } catch {
    return { sanitizedUrl: url, jwtToken: null };
  }
}

function extractJwtTokenFromParams(params) {
  if (!params) {
    return { sanitizedParams: params, jwtToken: null };
  }
  if (params instanceof URLSearchParams) {
    if (!params.has('jwtToken')) {
      return { sanitizedParams: params, jwtToken: null };
    }
    const jwtToken = params.getAll('jwtToken').find(Boolean) || null;
    const sanitizedParams = new URLSearchParams(params);
    sanitizedParams.delete('jwtToken');
    return { sanitizedParams, jwtToken };
  }
  if (typeof params === 'object' && !Array.isArray(params)) {
    if (!Object.prototype.hasOwnProperty.call(params, 'jwtToken')) {
      return { sanitizedParams: params, jwtToken: null };
    }
    const { jwtToken, ...sanitizedParams } = params;
    return { sanitizedParams, jwtToken };
  }
  return { sanitizedParams: params, jwtToken: null };
}

function getBearerToken(headers): string | null {
  const authorization = headers?.Authorization || headers?.authorization;
  return typeof authorization === 'string' && authorization.startsWith('Bearer ')
    ? authorization.slice('Bearer '.length)
    : null;
}

function getCurrentJwtToken(token: string | null): string | null {
  if (!token) {
    return null;
  }
  const visited = new Set<string>();
  let current = token;
  while (rotatedJwtTokens.has(current) && !visited.has(current)) {
    visited.add(current);
    current = rotatedJwtTokens.get(current)!;
  }
  return current;
}

function replaceJwtTokenInUrl(url: string, token: string): string {
  const parsed = new URL(url, window.location.origin);
  parsed.searchParams.set('jwtToken', token);
  return isAxiosAbsoluteUrl(url) ? parsed.toString() : `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

function replaceJwtTokenInParams(params, token: string) {
  if (params instanceof URLSearchParams) {
    const updated = new URLSearchParams(params);
    updated.set('jwtToken', token);
    return updated;
  }
  return { ...params, jwtToken: token };
}

function normalizeServerBasePath(pathname: string): string {
  return pathname.replace(/\/+$/, '') || '/';
}

function isRequestToManifestServer(config: UnknownRecord, manifestServerUrl: unknown): boolean {
  if (typeof manifestServerUrl !== 'string' || !manifestServerUrl) {
    return false;
  }
  try {
    const requestUrl = resolveAxiosBrowserRequestUrl(config.url, config.baseURL);
    if (!requestUrl) {
      return false;
    }
    const serverUrl = new URL(manifestServerUrl);
    if (
      !['http:', 'https:'].includes(serverUrl.protocol)
      || serverUrl.username
      || serverUrl.password
      || serverUrl.search
      || serverUrl.hash
    ) {
      return false;
    }
    if (requestUrl.origin !== serverUrl.origin) {
      return false;
    }
    const serverBasePath = normalizeServerBasePath(serverUrl.pathname);
    const requestPath = normalizeServerBasePath(requestUrl.pathname);
    return serverBasePath === '/'
      || requestPath === serverBasePath
      || requestPath.startsWith(`${serverBasePath}/`);
  } catch {
    return false;
  }
}

async function persistRefreshedJwtToken(headers, requestConfig?) {
  const refreshedToken = headers?.['x-refreshed-jwt-token'] || headers?.['X-Refreshed-Jwt-Token'];
  if (refreshedToken && !await selectedUif()) {
    const previousToken = getBearerToken(requestConfig?.headers)
      || extractJwtTokenFromUrl(requestConfig?.url, requestConfig?.baseURL).jwtToken
      || extractJwtTokenFromParams(requestConfig?.params).jwtToken;
    const manifest = previousToken ? await getManifest() : null;
    if (previousToken && previousToken !== refreshedToken
      && isRequestToManifestServer(requestConfig, manifest?.serverUrl)) {
      rotatedJwtTokens.set(previousToken, refreshedToken);
    }
    await chrome.storage.local.set({ rcUnifiedCrmExtJwt: refreshedToken });
  }
}

axios.defaults.timeout = 30000; // Set default timeout to 30 seconds, can be overriden with server manifest
// Add request interceptor
axios.interceptors.request.use(
  async (config) => {
    const requestConfig = config as UnknownRecord;
    const { sanitizedUrl, jwtToken: tokenFromUrl } = extractJwtTokenFromUrl(requestConfig.url, requestConfig.baseURL);
    const { sanitizedParams, jwtToken: tokenFromParams } = extractJwtTokenFromParams(requestConfig.params);
    const manifest = await getManifest();
    const isManifestServerRequest = isRequestToManifestServer(requestConfig, manifest?.serverUrl);
    // Keep jwtToken on the wire for the App Connect server (query + Bearer).
    // Strip it from any other origin so a leaked URL cannot send the token elsewhere.
    if (!isManifestServerRequest) {
      if (tokenFromUrl) {
        requestConfig.url = sanitizedUrl;
      }
      if (tokenFromParams !== null) {
        requestConfig.params = sanitizedParams;
      }
    }
    if (!requestConfig.skipAuthorization && !await selectedUif()) {
      const { rcUnifiedCrmExtJwt } = await chromeStorageLocal.get({ rcUnifiedCrmExtJwt: null });
      const requestedToken = getBearerToken(requestConfig.headers) || tokenFromUrl || tokenFromParams;
      const tokenToUse = isManifestServerRequest
        ? getCurrentJwtToken(requestedToken) || rcUnifiedCrmExtJwt
        : requestedToken || rcUnifiedCrmExtJwt;
      if (tokenToUse) {
        requestConfig.headers = requestConfig.headers || {};
        if (isManifestServerRequest && requestedToken && tokenToUse !== requestedToken) {
          if (tokenFromUrl === requestedToken) {
            requestConfig.url = replaceJwtTokenInUrl(requestConfig.url, tokenToUse);
          }
          if (tokenFromParams === requestedToken) {
            requestConfig.params = replaceJwtTokenInParams(requestConfig.params, tokenToUse);
          }
          if (getBearerToken(requestConfig.headers) === requestedToken) {
            if (requestConfig.headers.Authorization) {
              requestConfig.headers.Authorization = `Bearer ${tokenToUse}`;
            } else {
              requestConfig.headers.authorization = `Bearer ${tokenToUse}`;
            }
          }
        }
        if (
          isManifestServerRequest
          && !requestConfig.headers.Authorization
          && !requestConfig.headers.authorization
        ) {
          requestConfig.headers.Authorization = `Bearer ${tokenToUse}`;
        }
      }
    }
    if (await logRecorder.isRecordingLogs()) {
      logRecorder.logAction({
        name: 'API_REQUEST',
        data: {
          method: requestConfig.method,
          url: requestConfig.url,
          params: requestConfig.params,
          data: requestConfig.data,
          headers: requestConfig.headers
        }
      });
    }
    return requestConfig as any;
  },
  async (error) => {
    if (await logRecorder.isRecordingLogs()) {
      logRecorder.logAction({
        name: 'API_REQUEST_ERROR',
        data: { error: error.message }
      });
    }
    return Promise.reject(error);
  }
);

// Add response interceptor
axios.interceptors.response.use(
  async (response) => {
    await persistRefreshedJwtToken(response.headers, response.config);
    if (!(response.config as UnknownRecord)?.skipAuthorization && !response.config?.url?.includes('/unAuthorize')) {
      await apiErrorHandler.handleSessionInvalidResponse(response);
    }
    if (await logRecorder.isRecordingLogs()) {
      logRecorder.logAction({
        name: 'API_RESPONSE',
        data: {
          url: response.config.url,
          status: response.status,
          statusText: response.statusText,
          data: response.data
        }
      });
    }
    return response;
  },
  async (error) => {
    await persistRefreshedJwtToken(error.response?.headers, error.config);
    if (await logRecorder.isRecordingLogs()) {
      logRecorder.logAction({
        name: 'API_RESPONSE_ERROR',
        data: {
          url: error.config?.url,
          status: error.response?.status,
          statusText: error.response?.statusText,
          data: error.response?.data,
          message: error.message
        }
      });
    }
    await apiErrorHandler.handleApiError(error);
    const isCrmSessionRevoked = error.response?.data?.errorCode === 'CRM_SESSION_REVOKED';
    if (error.response?.status === 401 && isCrmSessionRevoked && !isLoggingOut && !await selectedUif()) {
      const url = error.config?.baseURL ? `${error.config.baseURL}${error.config.url}` : error.config?.url || '';
      const hasBearerHeader = !!(error.config?.headers?.Authorization || error.config?.headers?.authorization);
      if ((url.includes('jwtToken=') || hasBearerHeader) && !url.includes('/unAuthorize') && !(error.config as UnknownRecord)?.skipAuthorization) {
        isLoggingOut = true;
        try {
          const hadJwt = await authCore.clearLocalCrmAuthState();
          if (hadJwt) {
            await apiErrorHandler.requestAutoReconnect();
          }
        } finally {
          isLoggingOut = false;
        }
      }
    }
    return Promise.reject(error);
  }
);

window.__ON_RC_POPUP_WINDOW = 1;

apiErrorHandler.registerCrmAuthCacheClearedHandler(async () => {
  const adapterFrame = getWidgetFrame();
  if (adapterFrame?.contentWindow) {
    const serviceManifest = await embeddableServices.getServiceManifest();
    adapterFrame.contentWindow.postMessage({
      type: 'rc-adapter-register-third-party-service',
      service: serviceManifest
    }, '*');
  }
});

authCore.syncCrmAuthedFromStorage();

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local') {
    return;
  }
  // Logout, expiry, reset and reconnect all drop the UIF token, possibly from another window.
  const uifSession = changes.bullhornUifSession as { oldValue?: UnknownRecord; newValue?: UnknownRecord } | undefined;
  if (uifSession?.oldValue?.token && !uifSession.newValue?.token) {
    const page = calldownPage.getCalldownPageRender();
    page.hidden = true;
    page.unreadCount = 0;
    getWidgetFrame()?.contentWindow?.postMessage({ type: 'rc-adapter-register-customized-page', page }, '*');
  }
  if (changes.rcUnifiedCrmExtJwt?.newValue) {
    await authCore.syncCrmAuthedFromStorage();
  }
  if (changes.rcUnifiedCrmExtJwt || changes.crmAuthed) {
    const adapterFrame = getWidgetFrame();
    if (adapterFrame?.contentWindow) {
      const serviceManifest = await embeddableServices.getServiceManifest();
      adapterFrame.contentWindow.postMessage({
        type: 'rc-adapter-register-third-party-service',
        service: serviceManifest
      }, '*');
    }
  }
});

initializePopup();

async function initializePopup() {
  // Initialize i18n with stored locale before early API calls so Accept-Language is applied.
  const locale = await i18n.restoreLocale();
  if (locale) {
    syncLocaleToEmbeddableWhenReady(locale).catch((e) => {
      console.warn('[i18n] Failed to sync locale to embeddable:', e);
    });
  }
  checkC2DCollision();
  getCustomManifest();
}

async function getCustomManifest() {
  await migrateLegacyManifestUrl();
  const customCrmManifest = await getManifest();
  if (customCrmManifest) {
    const { customCrmManifestUrl } = await chromeStorageLocal.get({ customCrmManifestUrl: null });
    if (customCrmManifestUrl) {
      await saveManifestUrl({ manifestUrl: customCrmManifestUrl });
    }
    setAuthor(customCrmManifest?.author?.name ?? "");
  }
}

// TODO: re-do errors
// let errorLogs = [];
// window.onerror = (event, source, lineno, colno, error) => {
//   errorLogs.push({ event, source, lineno, colno, error })
// };

// Interact with RingCentral Embeddable Voice:
window.addEventListener('message', async (e) => {
  const data = e.data;
  const eventPayload = { data, popupContext } as any;
  let noShowNotification = false;
  try {
    if (data) {
      switch (data.type) {
        case 'rc-telephony-session-notify':
          await rcTelephonySessionNotifyHandler.onEvent(eventPayload);
          break;
        case 'rc-calling-settings-notify':
          await rcCallingSettingsNotifyHandler.onEvent(eventPayload);
          break;
        case 'rc-region-settings-notify':
          await rcRegionSettingsNotifyHandler.onEvent(eventPayload);
          break;
        case 'rc-adapter-side-drawer-open-notify':
          await rcAdapterSideDrawerOpenNotifyHandler.onEvent(eventPayload);
          break;
        case 'rc-dialer-status-notify':
          await rcDialerStatusNotifyHandler.onEvent(eventPayload);
          break;
        case 'rc-webphone-connection-status-notify':
          await rcWebphoneConnectionStatusNotifyHandler.onEvent(eventPayload);
          break;
        case 'rc-adapter-pushAdapterState':
          await rcAdapterPushAdapterStateHandler.onEvent(eventPayload);
          break;
        case 'rc-login-status-notify':
          await rcLoginStatusNotifyHandler.onEvent(eventPayload);
          if (await logRecorder.isRecordingLogs()) {
            logRecorder.logAction({ name: data.type, data });
          }
          break;
        case 'rc-login-popup-notify':
          await rcLoginPopupNotifyHandler.onEvent(eventPayload);
          break;
        case 'rc-call-init-notify':
          await rcCallInitNotifyHandler.onEvent(eventPayload);
          break;
        case 'rc-call-start-notify':
          await rcCallStartNotifyHandler.onEvent(eventPayload);
          break;
        case 'rc-ringout-call-notify':
          await rcRingoutCallNotifyHandler.onEvent(eventPayload);
          break;
        case "rc-active-call-notify":
          await rcActiveCallNotifyHandler.onEvent(eventPayload);
          if (await logRecorder.isRecordingLogs()) {
            logRecorder.logAction({ name: data.type, data });
          }
          break;
        case 'rc-analytics-track':
          await rcAnalyticsTrackNotifyHandler.onEvent(eventPayload);
          if (await logRecorder.isRecordingLogs()) {
            logRecorder.logAction({ name: data.type, data });
          }
          break;
        case 'rc-callLogger-auto-log-notify':
          await rcCallLoggerAutoLogNotifyHandler.onEvent(eventPayload);
          if (await logRecorder.isRecordingLogs()) {
            logRecorder.logAction({ name: data.type, data });
          }
          break;
        case 'rc-messageLogger-auto-log-notify':
          await rcMessageLoggerAutoLogNotifyHandler.onEvent(eventPayload);
          if (await logRecorder.isRecordingLogs()) {
            logRecorder.logAction({ name: data.type, data });
          }
          break;
        case 'rc-route-changed-notify':
          await rcRouteChangedNotifyHandler.onEvent(eventPayload);
          if (await logRecorder.isRecordingLogs()) {
            logRecorder.logAction({ name: data.type, data });
          }
          break;
        case 'rc-adapter-ai-assistant-settings-notify':
          await rcAdapterAiAssistantSettingsNotifyHandler.onEvent(eventPayload);
          break;
        case 'rc-post-message-request': {
          const buttonId = data.body?.button?.id;
          if (data.path === '/custom-button-click' && typeof buttonId === 'string'
              && buttonId.split('-')[0] === INSIGHTLY_GET_API_KEY_ACTION
              && (!e.source || e.source !== getWidgetFrame()?.contentWindow || e.origin !== window.location.origin)) {
            break;
          }
          await rcPostMessageRequestHandler.onEvent(eventPayload);
          if (data.path != '/callLogger/inputChanged' && await logRecorder.isRecordingLogs()) {
            logRecorder.logAction({ name: data.type, data });
          }
          break;
        }
        case "rc-adapter-phone-number-format-settings-notify":
          await rcAdapterPhoneNumberFormatSettingsNotifyHandler.onEvent(eventPayload);
          if (await logRecorder.isRecordingLogs()) {
            logRecorder.logAction({ name: data.type, data });
          }
          break;
        default:
          break;
      }
    }
  }
  catch (e) {
    window.postMessage({ type: 'rc-log-modal-loading-off' }, '*');
    console.log(e);
    if (e.response && e.response.data?.returnMessage && e.response?.status !== 404 && !noShowNotification) {
      showNotification(e.response.data.returnMessage);
    }
    else if (e.message.includes('timeout')) {
      showNotification({ level: 'warning', message: 'Timeout', ttl: 5000 });
    }
    else {
      console.error(e);
    }
    window.postMessage({ type: 'rc-log-modal-loading-off' }, '*');
    if (e?.response?.status === 401) {
      getWidgetFrame().contentWindow.postMessage({
        type: 'rc-adapter-navigate-to',
        path: '/settings',
      }, '*');
    }
  }
});

chrome.runtime.onMessage.addListener(async (request, sender, sendResponse) => {
  try {
    switch (request.type) {
      case 'oauthCallBack':
        await oauthCallBackHandler.onMessage({ request, sendResponse });
        if (!request.uifAttempt && await logRecorder.isRecordingLogs()) {
          logRecorder.logAction({ name: request.type, data: request });
        }
        break;
      case 'c2sms':
        await c2smsHandler.onMessage({ request, sendResponse });
        if (await logRecorder.isRecordingLogs()) {
          logRecorder.logAction({ name: request.type, data: request });
        }
        break;
      case 'c2d':
        await c2dHandler.onMessage({ request, sendResponse });
        if (await logRecorder.isRecordingLogs()) {
          logRecorder.logAction({ name: request.type, data: request });
        }
        break;
      case 'c2schedule':
        await c2scheduleHandler.onMessage({ request, sendResponse });
        if (await logRecorder.isRecordingLogs()) {
          logRecorder.logAction({ name: request.type, data: request });
        }
        break;
      case 'navigate':
        await navigateHandler.onMessage({ request, sendResponse });
        if (await logRecorder.isRecordingLogs()) {
          logRecorder.logAction({ name: request.type, data: request });
        }
        break;
      case 'insightlyAuth':
        await insightlyAuthHandler.onMessage({ request, sender });
        break;
      case 'ringsenseRefTrack':
        await ringsenseRefTrackHandler.onMessage({ request, sendResponse });
        break;
      case 'controlCall':
        await controlCallHandler.onMessage({ request, sendResponse });
        break;
      default:
        break;
    }
    sendResponse({ result: 'ok' });
  }
  catch (e) {
    window.postMessage({ type: 'rc-log-modal-loading-off' }, '*');
    console.log(e);
  }
});
