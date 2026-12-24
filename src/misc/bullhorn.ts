import { beginUif, uifOrigin, disconnectIfUifInvalid } from '../service/bullhornAuth';
import axios from 'axios';
import { showNotification } from '../lib/util';
import { trackCrmAuthFail } from '../lib/analytics';
import * as embeddableServices from '../service/embeddableServices';
import { getManifest } from '../service/manifestService';
import calldownPage from '../components/calldownPage';
import userCore from '../core/user';

type UnknownRecord = Record<string, any>;

// Opening the Bullhorn sign-in window again within this window is skipped, so a session that keeps
// failing validation does not pop a window every heartbeat.
export const BULLHORN_AUTO_RECONNECT_COOLDOWN_MS = 60 * 60 * 1000;
const LAST_AUTO_RECONNECT_KEY = 'bullhornLastAutoReconnectAt';

// The server answers 400 when the JWT is missing or no longer valid (for example expired) and 401
// when it rejects the session. Any other failure (network, timeout, 5xx) says nothing about the
// CRM connection, so the user stays connected and the next heartbeat tries again.
function isHeartbeatAuthError(error: UnknownRecord): boolean {
    const status = error?.response?.status;
    return status === 400 || status === 401;
}

async function disconnectAfterFailedHeartbeat({ platform, reason }: UnknownRecord): Promise<void> {
    if (!uifOrigin(platform.name, platform)) {
        await chrome.storage.local.remove('rcUnifiedCrmExtJwt');
        await chrome.storage.local.remove('crmAuthed');
    }

    // Clear call back page after CRM disconnect
    try {
        const { userSettings } = await chrome.storage.local.get({ userSettings: {} });
        if (userCore.getShowCalldownTabSetting(userSettings).value) {
            const emptyCalldownPage = calldownPage.getCalldownPageRender();
            emptyCalldownPage.hidden = true; // Hide the tab when CRM is disconnected
            emptyCalldownPage.unreadCount = 0;
            (document.querySelector("#rc-widget-adapter-frame") as any).contentWindow.postMessage({
                type: 'rc-adapter-register-customized-page',
                page: emptyCalldownPage
            }, '*');
        }
    } catch (e) { /* ignore */ }

    const serviceManifest = await (embeddableServices as any).getServiceManifest();
    (document.querySelector("#rc-widget-adapter-frame") as any).contentWindow.postMessage({
        type: 'rc-adapter-register-third-party-service',
        service: serviceManifest
    }, '*');
    trackCrmAuthFail({ reason });

    const now = Date.now();
    const { [LAST_AUTO_RECONNECT_KEY]: lastAutoReconnectAt } = await chrome.storage.local.get({ [LAST_AUTO_RECONNECT_KEY]: 0 }) as UnknownRecord;
    if (now - Number(lastAutoReconnectAt || 0) < BULLHORN_AUTO_RECONNECT_COOLDOWN_MS) {
        showNotification({
            level: 'warning',
            message: 'Bullhorn is disconnected. Please connect to Bullhorn again.',
            ttl: 10000
        });
        return;
    }
    await chrome.storage.local.set({ [LAST_AUTO_RECONNECT_KEY]: now });
    showNotification({
        level: 'warning',
        message: 'Bullhorn token expired. Auto-reconnecting to Bullhorn...',
        ttl: 3000
    });
    showNotification({
        level: 'warning',
        message: 'If auto connect failed, please reconnect manually.',
        details: [{
            title: 'Steps to reconnect',
            items: [
                {
                    id: '1',
                    type: 'text',
                    text: '1. In user settings, click Logout.'
                },
                {
                    id: '2',
                    type: 'text',
                    text: '2. Refresh Bullhorn page.'
                },
                {
                    id: '3',
                    type: 'text',
                    text: '3. Reload the extension and Connect to Bullhorn again.'
                }
            ]
        }],
        ttl: 10000
    });
    await tryConnectToBullhorn({ platform });
}

// Runs every 30 minutes while the extension is open. A failed check disconnects Bullhorn, so later
// checks find no JWT and stop there instead of failing, tracking and reopening sign-in every time.
async function bullhornHeartbeat({ platform }: UnknownRecord): Promise<void> {
    const origin = uifOrigin(platform.name, platform);
    if (origin) {
        if (await disconnectIfUifInvalid(origin)) {
            scheduleUifHeartbeat();
            await disconnectAfterFailedHeartbeat({ platform, reason: 'heartbeat_invalid' });
        }
        return;
    }
    const { rcUnifiedCrmExtJwt } = await chrome.storage.local.get({ rcUnifiedCrmExtJwt: null }) as UnknownRecord;
    if (!rcUnifiedCrmExtJwt) {
        console.log('skipping bullhorn heartbeat: Bullhorn is not connected');
        return;
    }
    console.log('checking bullhorn heartbeat...')
    const manifest = await getManifest() as UnknownRecord;
    let response: UnknownRecord;
    try {
        response = await axios.get(`${manifest.serverUrl}/authValidation`);
    }
    catch (e) {
        if (!isHeartbeatAuthError(e as UnknownRecord)) {
            console.warn('bullhorn heartbeat could not reach the server, keeping the connection', (e as UnknownRecord)?.message);
            return;
        }
        await disconnectAfterFailedHeartbeat({ platform, reason: 'heartbeat_unauthorized' });
        return;
    }
    if (response.data?.successful) {
        console.log('bullhorn heartbeat successful');
        return;
    }
    await disconnectAfterFailedHeartbeat({ platform, reason: 'heartbeat_invalid' });
}

async function tryConnectToBullhorn({ platform }: UnknownRecord): Promise<void> {
    const origin = uifOrigin(platform.name, platform);
    let { crm_extension_bullhorn_user_urls } = await chrome.storage.local.get({ crm_extension_bullhorn_user_urls: null }) as UnknownRecord;
    if (!crm_extension_bullhorn_user_urls?.oauthUrl) {
        const { crm_extension_bullhornUsername } = await chrome.storage.local.get({ crm_extension_bullhornUsername: null });
        showNotification({
            level: 'warning',
            message: 'Login failure. If you already have Bullhorn page open, please refresh Bullhorn page and try again.',
            details: [
                {
                    title: 'Details',
                    items: [
                        {
                            id: '1',
                            type: 'text',
                            text: `To connect to Bullhorn successfully, please open up the Bullhorn app and reload the page in your browser. Then click the "Connect" button again.`
                        }
                    ]
                }
            ],
            ttl: 30000
        });
        if (origin && !crm_extension_bullhornUsername) return;
        const { data } = await axios.get(`https://rest.bullhornstaffing.com/rest-services/loginInfo?username=${encodeURIComponent(String(crm_extension_bullhornUsername))}`);
        crm_extension_bullhorn_user_urls = data;
        await chrome.storage.local.set({ crm_extension_bullhorn_user_urls });
    }
    if (!crm_extension_bullhorn_user_urls?.oauthUrl) return;
    const { oauthUrl, restUrl } = crm_extension_bullhorn_user_urls;
    const uifAttempt = origin && await beginUif(origin, oauthUrl, restUrl);
    if (origin && !uifAttempt) return;
    chrome.runtime.sendMessage({
        type: 'openThirdPartyAuthWindow',
        ...(uifAttempt ? { uifAttempt } : {}),
        oAuthUri: `${oauthUrl}/authorize?response_type=code&action=Login` +
            `&client_id=${encodeURIComponent(platform.auth.oauth.clientId)}` +
            '&state=platform=bullhorn' +
            '&redirect_uri=https://ringcentral.github.io/ringcentral-embeddable/redirect.html'
    });
}

let timer: ReturnType<typeof setInterval>;

export function scheduleUifHeartbeat(platform?: UnknownRecord) {
    clearInterval(timer);
    if (platform) {
        void bullhornHeartbeat({ platform });
        timer = setInterval(() => void bullhornHeartbeat({ platform }), 1800000);
    }
}

export { bullhornHeartbeat, tryConnectToBullhorn };
export default {
    scheduleUifHeartbeat,
    bullhornHeartbeat,
    tryConnectToBullhorn,
};
