import axios from 'axios';
import { getPlatformInfo } from '../service/platformService';
import { clearNoCrmChosen, getNoCrmChosen } from '../service/noCrmService';
import { getManifest, getPlatformList } from '../service/manifestService';
import authCore from '../core/auth';
import userCore from '../core/user';
import { showNotification, getRcAccessToken, getRcInfo, setRcAdditionalSubmission } from '../lib/util';
import reportPage from '../components/reportPage/reportPage';
import calldownPage from '../components/calldownPage';
import appointmentsPage from '../components/appointmentsPage/appointmentsPage';
import { triggerPendingRecordingCheck } from '../lib/logUtil';
import { syncBullhorn } from '../service/bullhornSync';
import { resetUif, restoreUif, uifOrigin } from '../service/bullhornAuth';
import { bullhornHeartbeat, scheduleUifHeartbeat } from '../misc/bullhorn';
import { reset, identify, group, trackRcLogin, trackRcLogout } from '../lib/analytics';
import releaseNotesPage from '../components/releaseNotesPage';
import adminCore from '../core/admin';
import embeddableServices from '../service/embeddableServices';
import logService from '../service/logService';
import { resolveAnalyticsRcUserInfo } from '../service/analyticsRcUserInfo';
import pluginService from '../service/pluginService';
import { clearRawAnalyticsRequestHeaders, setRawAnalyticsRequestHeaders } from '../lib/analyticsRequestHeaders';

type UnknownRecord = Record<string, any>;

type EventOptions = {
  data: UnknownRecord;
};

let firstTimeLogoutAbsorbed = false;
let loginStatusRevision = 0;

function getWidgetFrameWindow(): Window {
  return document.querySelector<HTMLIFrameElement>('#rc-widget-adapter-frame')!.contentWindow!;
}

function clearAnalyticsHeaders() {
  clearRawAnalyticsRequestHeaders();
  for (const name of ['rc-extension-id', 'rc-account-id', 'rc-analytics-account-id', 'rc-analytics-extension-id']) {
    delete axios.defaults.headers.common[name];
  }
}

async function applyAnalyticsIdentity(rcUserInfo: UnknownRecord, extensionInfo: UnknownRecord, platformName: string, manifest: UnknownRecord) {
  const identity = {
    extensionId: rcUserInfo.rcExtensionId,
    rcAccountId: rcUserInfo.rcAccountId,
    platformName,
    rcAccountIdRaw: extensionInfo.account?.id,
    rcExtensionIdRaw: extensionInfo.id,
  };
  await chrome.storage.local.set({ rcUserInfo, analyticsIdentity: identity });
  identify(identity);
  group({ rcAccountId: rcUserInfo.rcAccountId });
  clearAnalyticsHeaders();
  axios.defaults.headers.common['rc-extension-id'] = rcUserInfo.rcExtensionId;
  axios.defaults.headers.common['rc-account-id'] = rcUserInfo.rcAccountId;
  setRawAnalyticsRequestHeaders(manifest.serverUrl, identity.rcAccountIdRaw, identity.rcExtensionIdRaw);
  axios.defaults.headers.common['developer-author-name'] = manifest?.author?.name ?? '';
}

export async function onEvent({ data }: EventOptions): Promise<void> {
  const revision = ++loginStatusRevision;
  const isCurrent = () => revision === loginStatusRevision;
  // ------------------------------
  // ------Process CRM login-------
  // ------------------------------

  // 1. Get meta info
  const platformInfo = await getPlatformInfo();
  const manifest = await getManifest() as UnknownRecord;
  const platformName = platformInfo?.platformName ?? '';
  const platform = manifest?.platforms?.[platformName];
  let { rcUnifiedCrmExtJwt } = await chrome.storage.local.get('rcUnifiedCrmExtJwt') as { rcUnifiedCrmExtJwt?: string };
  const { rcUserInfo: previousRcUserInfo } = await chrome.storage.local.get('rcUserInfo') as { rcUserInfo?: UnknownRecord };
  let rcInfo: UnknownRecord | undefined;
  let crmAnalyticsIdentityStatus: 'not_configured' | 'resolved' | 'recovered' | 'lookup_failed' = 'not_configured';
  // get login status from widget
  const { userPermissions } = await chrome.storage.local.get({ userPermissions: {} }) as { userPermissions: UnknownRecord };
  if (data.loggedIn) {
    userPermissions.aiNote = data.features && data.features.smartNote;
    userPermissions.ringSenseInsights = data.features && data.features.ringSenseInsights;
    userPermissions.ringCX = data.features && data.features.ringCX;
    userPermissions.sms = data.features && data.features.sms;
    rcInfo = await getRcInfo() as UnknownRecord;
    const { analyticsIdentity: storedAnalyticsIdentity } = await chrome.storage.local.get('analyticsIdentity') as { analyticsIdentity?: UnknownRecord };
    const extensionInfoForAnalytics = rcInfo?.value?.cachedData?.extensionInfo;
    if (storedAnalyticsIdentity && (String(storedAnalyticsIdentity.rcExtensionIdRaw) !== String(extensionInfoForAnalytics?.id) ||
        String(storedAnalyticsIdentity.rcAccountIdRaw) !== String(extensionInfoForAnalytics?.account?.id))) {
      reset();
      clearAnalyticsHeaders();
      await chrome.storage.local.remove('analyticsIdentity');
    }
    const smsSendingEnabled = rcInfo?.value?.cachedData?.extensionFeatures?.records?.find((ef: UnknownRecord) => ef.id === 'SMSSending')?.available ?? false;
    if (smsSendingEnabled) {
      userPermissions.c2sms = true;
    }
    await chrome.storage.local.set({ userPermissions });

    if (manifest?.serverUrl) {
      try {
        const extensionInfo = rcInfo.value.cachedData.extensionInfo;
        const { userInfo: currentRcUserInfo, recovered } = await resolveAnalyticsRcUserInfo({
          serverUrl: manifest.serverUrl,
          extensionInfo,
          isCurrent,
        });
        if (!isCurrent()) return;
        const rcIdentityChanged = !!previousRcUserInfo?.rcAccountId
          && !!previousRcUserInfo?.rcExtensionId
          && (previousRcUserInfo.rcAccountId !== currentRcUserInfo.rcAccountId
            || previousRcUserInfo.rcExtensionId !== currentRcUserInfo.rcExtensionId);
        if (rcIdentityChanged) {
          await clearNoCrmChosen();
          await authCore.clearLocalCrmAuthState();
          rcUnifiedCrmExtJwt = undefined;
        }
        if (!isCurrent()) return;
        await applyAnalyticsIdentity(currentRcUserInfo, extensionInfo, platformName, manifest);
        crmAnalyticsIdentityStatus = recovered ? 'recovered' : 'resolved';
      }
      catch (e) {
        if (!isCurrent()) return;
        crmAnalyticsIdentityStatus = 'lookup_failed';
        clearAnalyticsHeaders();
        if (previousRcUserInfo && !storedAnalyticsIdentity) {
          reset();
        }
        console.error('Failed to compare RingCentral user identity', e);
      }
    }
  }
  console.log('rc-login-status-notify:', data.loggedIn, data.loginNumber, data.contractedCountryCode);

  const uif = uifOrigin(platformName, platform);
  if (uif) {
    if (data.loggedIn) {
      const connected = await restoreUif(rcInfo?.value?.cachedData?.extensionInfo?.id);
      if (!isCurrent()) return;
      const { crmUserInfo } = await chrome.storage.local.get('crmUserInfo') as UnknownRecord;
      authCore.setAuth(!!connected, connected ? crmUserInfo?.name : undefined);
      scheduleUifHeartbeat(connected ? platform : undefined);
      await syncBullhorn(uif, !!connected);
      if (!isCurrent()) return;
    } else {
      scheduleUifHeartbeat();
      // Ignore the widget's initial logged-out signal while the SDK restores its owner.
      if (revision > 1 || !getRcAccessToken()) await resetUif();
    }
  }
  let crmAuthed = !uif && !!rcUnifiedCrmExtJwt;
  // 2. If logged in
  if (data.loggedIn) {
    // 2.1. Keep Select CRM available in Settings even when automatic selection is skipped.
    if (!platformInfo) {
      if (await getNoCrmChosen()) {
        await embeddableServices.preconfigureServiceManifest();
      }
      else {
        const platformList = await getPlatformList();
        await authCore.checkAndOpenPlatformSelectionPage({ platformList });
      }
    }
    document.getElementById('rc-widget')!.style.zIndex = '0';
    if (!uif) await chrome.storage.local.set({ crmAuthed });
    // 2.2. Manifest case: use RC login to login CRM as well
    if (!uif && !crmAuthed && !!platform?.autoLoginCRMWithRingCentralLogin) {
      if (manifest) {
        const returnedToken = await authCore.apiKeyLogin({ serverUrl: manifest.serverUrl, apiKey: getRcAccessToken(), useLicense: platform.useLicense });
        try {
          await userCore.updateSSCLToken({ serverUrl: manifest.serverUrl, platform, token: returnedToken });
        }
        catch (e) {
          console.log(e);
        }
        crmAuthed = !!returnedToken;
        await chrome.storage.local.set({ crmAuthed });
      }
    }
    // 2.3. If CRM authenticated
    if (crmAuthed) {
      let userSettings: UnknownRecord = {};
      // 2.3.1. Set every 15min, user settings will refresh
      setInterval(async function () {
        userSettings = await userCore.refreshUserSettings({}) as UnknownRecord;
        await chrome.storage.local.set({ userSettings });
      }, 900000);
      // 2.3.2. init report tab
      const userReportStats = await userCore.getUserReportStats({ dateRange: 'Last 24 hours' });
      if (userCore.getShowUserReportTabSetting(userSettings).value) {
        const reportPageRender = reportPage.getReportsPageRender({ userStats: userReportStats, userSettings });
        getWidgetFrameWindow().postMessage({
          type: 'rc-adapter-register-customized-page',
          page: reportPageRender,
        }, '*');
      }
      // 2.3.3. init calldown tab
      // Call Back tab (register only if enabled by admin)
      if (userCore.getShowCalldownTabSetting(userSettings).value) {
        const { rcUnifiedCrmExtJwt } = await chrome.storage.local.get('rcUnifiedCrmExtJwt') as { rcUnifiedCrmExtJwt?: string };
        void rcUnifiedCrmExtJwt;
        const calldownPageRender = await calldownPage.getCalldownPageWithRecords({ manifest, filterStatus: 'All', userSettings });
        getWidgetFrameWindow().postMessage({
          type: 'rc-adapter-register-customized-page',
          page: calldownPageRender,
        }, '*');
      }

      // 2.3.3.b init appointments tab
      // Register a placeholder tab immediately so it shows up without requiring reload,
      // then attempt to load records (which may fail transiently right after login).
      // Only register if the CRM manifest has not explicitly disabled appointment support.
      try {
        const apptCfg = manifest?.platforms?.[platformName]?.page?.appointment ?? {};
        if (apptCfg.supported) {
          // Read persisted user settings so the hidden flag reflects the user's saved preference,
          // rather than the empty {} default (which would always default showAppointmentsTab to true).
          const { userSettings: storedUserSettings } = await chrome.storage.local.get({ userSettings: {} }) as { userSettings: UnknownRecord };
          const placeholder = appointmentsPage.getAppointmentsPageRender({
            manifest,
            platformName,
            selectedTab: 'upcoming',
            appointmentTitle: apptCfg?.title ?? 'Appointments',
            showConfirm: apptCfg?.showConfirm !== false,
            userSettings: storedUserSettings,
          });
          getWidgetFrameWindow().postMessage({
            type: 'rc-adapter-register-customized-page',
            page: placeholder,
          }, '*');
        }
      } catch (e) { void e; /* ignore */ }
      // Do NOT fetch appointments here. List API will run only when user opens the tab or refreshes.

      // 2.3.4. Set every 5min, check if there's any pending recording link
      setInterval(async function () {
        await triggerPendingRecordingCheck({ serverUrl: manifest.serverUrl });
      }, 300000);

      // Unique: Bullhorn
      if (platform?.name === 'bullhorn') {
        bullhornHeartbeat({ platform });
        // every 30 min,
        setInterval(function () {
          bullhornHeartbeat({ platform });
        }, 1800000);
      }
    }
    // 2.4. If CRM not authed
    else if (!uif && !rcUnifiedCrmExtJwt) {
      authCore.setAuth(false);
    }

    try {
      rcInfo ??= await getRcInfo() as UnknownRecord;
      await setRcAdditionalSubmission({ rcInfo, platform });
      if (platformInfo && platform && authCore.isAdminManagedOAuthEnabled(platform)) {
        await authCore.checkManagedOAuthBeforeCrmVisible({ manifest, platformName, platform });
      }
    }
    catch (e) {
      console.error(e);
    }
  }

  // ------------------------------
  // -------Process RC login-------
  // ------------------------------
  let { rcLoginStatus } = await chrome.storage.local.get('rcLoginStatus') as { rcLoginStatus?: boolean };
  // case 1: fresh login
  if (rcLoginStatus === undefined) {
    if (data.loggedIn) {
      trackRcLogin({ crmAnalyticsIdentityStatus });
      rcLoginStatus = true;
      await chrome.storage.local.set({ ['rcLoginStatus']: rcLoginStatus });
      if (!uif && manifest?.serverUrl) {
        const userSettingsByAdmin = await userCore.preloadUserSettingsFromAdmin({ serverUrl: manifest.serverUrl });
        void userSettingsByAdmin;
      }
    }
  }
  // case 2: login status changed
  else {
    // case 2.1: logged in
    if (data.loggedIn && !rcLoginStatus) {
      trackRcLogin({ crmAnalyticsIdentityStatus });
      rcLoginStatus = true;
      await chrome.storage.local.set({ ['rcLoginStatus']: rcLoginStatus });
    }
    // case 2.2: logged out
    if (!data.loggedIn && rcLoginStatus) {
      // first time open the extension, it'll somehow send a logout event anyway
      if (!firstTimeLogoutAbsorbed) {
        firstTimeLogoutAbsorbed = true;
      }
      else {
        trackRcLogout();
        rcLoginStatus = false;
        await chrome.storage.local.set({ ['rcLoginStatus']: rcLoginStatus });
      }
    }
  }
  if (!data.loggedIn) {
    reset();
    clearAnalyticsHeaders();
    await chrome.storage.local.remove('analyticsIdentity');
  }
  // Check version and show release notes
  const registeredVersionInfo = await chrome.storage.local.get('rc-crm-extension-version') as UnknownRecord;
  if (registeredVersionInfo['rc-crm-extension-version']) {
    const releaseNotesPageRender = await releaseNotesPage.getReleaseNotesPageRender({ manifest, platformName, registeredVersion: registeredVersionInfo['rc-crm-extension-version'] });
    if (releaseNotesPageRender) {
      await chrome.storage.local.set({ 'rc-crm-extension-version': manifest.version });
      getWidgetFrameWindow().postMessage({
        type: 'rc-adapter-register-customized-page',
        page: releaseNotesPageRender,
      });
      getWidgetFrameWindow().postMessage({
        type: 'rc-adapter-navigate-to',
        path: `/customized/${releaseNotesPageRender.id}`, // '/meeting', '/dialer', '//history', '/settings'
      }, '*');
      showNotification({ level: 'success', message: `Updated to the latest version ${manifest.version}`, ttl: 60000 });
    }
  }

  // ------------------------------
  // --------Sync settings---------
  // ------------------------------

  if (crmAuthed && data.loggedIn) {
    await adminCore.refreshAdminSettings();
    const changedSettings = await pluginService.checkAndUpdatePluginVersion();
    await userCore.refreshUserSettings({ changedSettings });
    await userCore.refreshUserInfo({ serverUrl: manifest.serverUrl });
    await userCore.updateSSCLToken({ serverUrl: manifest.serverUrl, platform, token: rcUnifiedCrmExtJwt });
    getWidgetFrameWindow().postMessage({
      type: 'rc-adapter-update-authorization-status',
      authorized: crmAuthed,
    }, '*');
    setInterval(function () {
      logService.forceCallLogMatcherCheck();
    }, 600000); // 10min
  }
}

export default {
  onEvent,
};
