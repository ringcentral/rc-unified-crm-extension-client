import manifest from '../manifest.json';
import mixpanel from 'mixpanel-browser';

type AnalyticsPayload = Record<string, any>;

declare const process: {
    env: Record<string, string | undefined>;
};

let useAnalytics = !!process.env.MIXPANEL_TOKEN;
if (useAnalytics) {
    try {
        mixpanel.init(process.env.MIXPANEL_TOKEN, { persistence: 'localStorage' });
    }
    catch (e) {
        useAnalytics = false;
    }
}

const appName = 'App Connect';
const eventAddedVia = 'client';
const version = manifest.version;
let author = '';
let platformName = '';
let rawIdentity: AnalyticsPayload = {};
let identifiedExtensionId: string | undefined;
let identityRevision = 0;

export function getAnalyticsIdentityRevision(): number {
    return identityRevision;
}

function normalizeRawId(value: unknown): string | undefined {
    if (typeof value === 'number') {
        return Number.isSafeInteger(value) && value > 0 ? String(value) : undefined;
    }
    return typeof value === 'string' && /^[1-9]\d{0,31}$/.test(value) ? value : undefined;
}

function rawProperties() {
    if (process.env.MIXPANEL_RAW_IDS_ENABLED === 'false') return { analyticsIdentityStatus: 'disabled' };
    const { rcAccountIdRaw, rcExtensionIdRaw } = rawIdentity;
    return {
        ...rawIdentity,
        analyticsIdentityStatus: rcAccountIdRaw && rcExtensionIdRaw ? 'complete' :
            rcAccountIdRaw || rcExtensionIdRaw ? 'partial' : 'missing'
    };
}

async function restoreStoredIdentity() {
    const revision = identityRevision;
    const { analyticsIdentity, rcUserInfo, rcLoginStatus } = await chrome.storage.local.get(['analyticsIdentity', 'rcUserInfo', 'rcLoginStatus']) as {
        analyticsIdentity?: AnalyticsPayload; rcUserInfo?: AnalyticsPayload; rcLoginStatus?: boolean;
    };
    if (revision !== identityRevision) return;
    if (rcLoginStatus !== true || !analyticsIdentity ||
        analyticsIdentity.extensionId !== rcUserInfo?.rcExtensionId ||
        analyticsIdentity.rcAccountId !== rcUserInfo?.rcAccountId) {
        rawIdentity = {};
        if (rcLoginStatus === false || analyticsIdentity) reset();
        return;
    }
    if (identifiedExtensionId === analyticsIdentity.extensionId &&
        rawIdentity.rcExtensionIdRaw === normalizeRawId(analyticsIdentity.rcExtensionIdRaw) &&
        rawIdentity.rcAccountIdRaw === normalizeRawId(analyticsIdentity.rcAccountIdRaw)) return;
    identify(analyticsIdentity);
}

function setAuthor(authorName: string) {
    if (!useAnalytics) {
        return;
    }
    author = authorName;
}

function reset() {
    rawIdentity = {};
    platformName = '';
    identifiedExtensionId = undefined;
    identityRevision++;
    if (!useAnalytics) {
        return;
    }
    mixpanel.reset();
}

function identify({ platformName: nextPlatformName, rcAccountId, extensionId, rcAccountIdRaw, rcExtensionIdRaw }: AnalyticsPayload = {}) {
    if (!extensionId) { reset(); return; }
    if (identifiedExtensionId && identifiedExtensionId !== extensionId) reset();
    identityRevision++;
    identifiedExtensionId = extensionId;
    const account = normalizeRawId(rcAccountIdRaw);
    const extension = normalizeRawId(rcExtensionIdRaw);
    rawIdentity = {
        ...(account ? { rcAccountIdRaw: account } : {}),
        ...(extension ? { rcExtensionIdRaw: extension } : {})
    };
    if (!useAnalytics) {
        return;
    }
    mixpanel.identify(extensionId);
    mixpanel.people.set({
        ...(nextPlatformName ? { crmPlatform: nextPlatformName } : {}),
        rcAccountId,
        version,
        author,
        ...(process.env.MIXPANEL_RAW_IDS_ENABLED === 'false' ? {} : rawIdentity)
    });
    platformName = nextPlatformName ?? '';
}

function group({ rcAccountId }: AnalyticsPayload = {}) {
    if (!useAnalytics) {
        return;
    }
    mixpanel.add_group('rcAccountId', rcAccountId);
    mixpanel.set_group('rcAccountId', rcAccountId);
}

function track(event: string, properties: AnalyticsPayload = {}) {
    if (!useAnalytics) {
        return;
    }
    const eventProperties = { ...properties };
    delete eventProperties.rcAccountIdRaw;
    delete eventProperties.rcExtensionIdRaw;
    mixpanel.track(event, { appName, via: eventAddedVia, version, collectedFrom: 'client', ...eventProperties, analyticsSchemaVersion: 2, ...rawProperties() });
}

/** Plugin telemetry only includes manifest metadata, never configuration values or OAuth URLs. */
function trackPluginEvent(event: string, { pluginId, plugin = {}, pluginAccess, surface, settingsScope, success, errorCode, operation }: AnalyticsPayload = {}) {
    try {
        track(event, {
            pluginId, pluginVersion: plugin.version, pluginAccess: pluginAccess ?? plugin.access,
            executionMode: plugin.isAsync ? 'async' : 'sync', adapterName: platformName,
            surface, settingsScope, success, errorCode, operation,
        });
    } catch {
        console.warn('Plugin analytics emission failed');
    }
}

function trackPage(name: string, properties: AnalyticsPayload = {}) {
    if (!useAnalytics) {
        return;
    }
    try {
        const eventProperties = { ...properties };
        delete eventProperties.rcAccountIdRaw;
        delete eventProperties.rcExtensionIdRaw;
        const pathSegments = name.split('/');
        const rootPath = `/${pathSegments[1]}`;
        const childPath = name.split(rootPath)[1];
        mixpanel.track_pageview(
            {
                appName,
                via: eventAddedVia,
                version,
                author,
                path: window.location.pathname,
                childPath,
                search: window.location.search,
                url: window.location.href,
                ...eventProperties,
                analyticsSchemaVersion: 2,
                ...rawProperties()
            },
            {
                event_name: `Viewed ${rootPath}`
            });
    }
    catch (e) {
        console.log(e)
    }
}


function trackFirstTimeSetup() {
    track('First time setup', {
        appName,
        via: eventAddedVia,
        version,
        author
    });
}
function trackRcLogin(properties: { crmAnalyticsIdentityStatus?: string } = {}) {
    track('Login with RingCentral account', {
        appName,
        via: eventAddedVia,
        version,
        author,
        ...properties
    });
}
function trackRcLogout() {
    track('Logout with RingCentral account', {
        appName,
        via: eventAddedVia,
        version,
        author
    });
}
function trackCrmLogin(authorizedPlatformName = platformName) {
    track('Login with CRM account', {
        appName,
        via: eventAddedVia,
        version,
        author,
        crmPlatform: authorizedPlatformName
    });
}
function trackCrmLogout() {
    track('Logout with CRM account', {
        appName,
        via: eventAddedVia,
        version,
        author,
        crmPlatform: platformName
    });
}
function trackPlacedCall() {
    track('A new call placed', {
        appName,
        via: eventAddedVia,
        version,
        author,
        crmPlatform: platformName
    });
}
function trackAnsweredCall() {
    track('A new call answered', {
        appName,
        via: eventAddedVia,
        version,
        author,
        crmPlatform: platformName
    });
}
function trackConnectedCall() {
    track('A new call connected', {
        appName,
        via: eventAddedVia,
        version,
        author,
        crmPlatform: platformName
    });
}
function trackCallEnd({ durationInSeconds, direction, result, callWith, callingMode }: AnalyticsPayload = {}) {
    track('A call is ended', {
        direction,
        durationInSeconds,
        result,
        callWith,
        callingMode,
        appName,
        via: eventAddedVia,
        version,
        author,
        crmPlatform: platformName
    });
}
function trackSentSMS() {
    track('A new SMS sent', {
        appName,
        via: eventAddedVia,
        version,
        author,
        crmPlatform: platformName
    });
}
function trackSyncCallLog({ hasNote }: AnalyticsPayload = {}) {
    track('Sync call log', {
        hasNote,
        appName,
        via: eventAddedVia,
        version,
        author,
        crmPlatform: platformName
    })
}
function trackSyncMessageLog() {
    track('Sync message log', {
        appName,
        via: eventAddedVia,
        version,
        author,
        crmPlatform: platformName
    })
}
function trackEditSettings({ changedItem, status }: AnalyticsPayload = {}) {
    track('Edit settings', {
        changedItem,
        status,
        appName,
        via: eventAddedVia,
        version,
        author,
        crmPlatform: platformName
    })
}

function trackCreateMeeting() {
    track('Create meeting', {
        appName,
        via: eventAddedVia,
        version,
        author
    })
}
function trackOpenFeedback() {
    track('Open feedback', {
        appName,
        via: eventAddedVia,
        version,
        author,
        crmPlatform: platformName
    })
}
function trackSubmitFeedback() {
    track('Submit feedback', {
        appName,
        via: eventAddedVia,
        version,
        author
    })
}
function createNewContact() {
    track('Create a new contact', {
        appName,
        via: eventAddedVia,
        version,
        author,
        crmPlatform: platformName
    })
}
function contactPop() {
    track('Contact pop', {
        appName,
        via: eventAddedVia,
        version,
        author,
        crmPlatform: platformName
    })
}

function trackFactoryReset() {
    track('Factory reset', {
        appName,
        via: eventAddedVia,
        version,
        author,
        crmPlatform: platformName
    })
}
function trackUpdateCallRecordingLink({ processState }: AnalyticsPayload = {}) {
    track('Call recording update', {
        appName,
        via: eventAddedVia,
        version,
        author,
        processState,
        crmPlatform: platformName
    })
}

async function trackMissingServiceWorker() {
    await restoreStoredIdentity();
    const platformInfo = await chrome.storage.local.get('platform-info') as AnalyticsPayload;
    const platformName = platformInfo['platform-info'].platformName;
    const userInfo = await chrome.storage.local.get('rcUserInfo') as AnalyticsPayload;
    const rcAccountId = userInfo.rcUserInfo.rcAccountId;
    const rcExtensionId = userInfo.rcUserInfo.rcExtensionId;
    track('Service worker missing', {
        crmPlatform: platformName,
        appName,
        via: eventAddedVia,
        version,
        author,
        rcAccountId,
        rcExtensionId
    })
}

async function trackChromeAPIError(errorMessage?: string) {
    await restoreStoredIdentity();
    track('Chrome API error ', {
        appName,
        via: eventAddedVia,
        version,
        author,
        errorMessage,
    })
}

async function trackCRMSetupError() {
    track('CRM setup error', {
        appName,
        via: eventAddedVia,
        version,
        author,
        crmPlatform: platformName
    })
}

// reason: what detected the failure, e.g. heartbeat_invalid, heartbeat_unauthorized or api_auth_required.
function trackCrmAuthFail({ reason }: AnalyticsPayload = {}) {
    track('CRM Auth failed', {
        appName,
        via: eventAddedVia,
        version,
        author,
        crmPlatform: platformName,
        reason
    });
}

function trackRingSensePage() {
    track('Visit ACE from AppConnect', {
        appName,
        via: eventAddedVia,
        version,
        author,
        crmPlatform: platformName
    });
}

const analytics = {
    setAuthor,
    reset,
    identify,
    group,
    trackPluginEvent,
    trackPage,
    trackFirstTimeSetup,
    trackRcLogin,
    trackRcLogout,
    trackCrmLogin,
    trackCrmLogout,
    trackPlacedCall,
    trackAnsweredCall,
    trackConnectedCall,
    trackCallEnd,
    trackSentSMS,
    trackSyncCallLog,
    trackSyncMessageLog,
    trackEditSettings,
    trackCreateMeeting,
    trackOpenFeedback,
    trackSubmitFeedback,
    createNewContact,
    contactPop,
    trackFactoryReset,
    trackUpdateCallRecordingLink,
    trackMissingServiceWorker,
    trackChromeAPIError,
    trackCRMSetupError,
    trackCrmAuthFail,
    trackRingSensePage,
};

export {
    setAuthor,
    reset,
    identify,
    group,
    trackPluginEvent,
    trackPage,
    trackFirstTimeSetup,
    trackRcLogin,
    trackRcLogout,
    trackCrmLogin,
    trackCrmLogout,
    trackPlacedCall,
    trackAnsweredCall,
    trackConnectedCall,
    trackCallEnd,
    trackSentSMS,
    trackSyncCallLog,
    trackSyncMessageLog,
    trackEditSettings,
    trackCreateMeeting,
    trackOpenFeedback,
    trackSubmitFeedback,
    createNewContact,
    contactPop,
    trackFactoryReset,
    trackUpdateCallRecordingLink,
    trackMissingServiceWorker,
    trackChromeAPIError,
    trackCRMSetupError,
    trackCrmAuthFail,
    trackRingSensePage,
};

export default analytics;
