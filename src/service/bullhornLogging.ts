import { parsePhoneNumber } from 'awesome-phonenumber';
import { RcAPI } from '../lib/rcAPI';
import { getRcAccessToken, getRcInfo, refreshRCToken, showNotification } from '../lib/util';
import { request, withCurrentSession, type ContactSession } from './bullhornAuth';
import { loggingCredentials, readPolicy, rememberTrialCoverage, savePolicy } from './bullhornSettings';

type Fields = Record<string, any>;
type Operation = 'subscription' | 'subscribe' | 'unsubscribe' | 'do-not-log-numbers' | 'update-crm-token' | 'ringcx/webhook-url/rotate';
const invalid = () => new Error('Invalid logging operation');
export class LoggingAuthorizationError extends Error {}

export async function accountId(binding: ContactSession) {
  const info = (await getRcInfo())?.value?.cachedData?.extensionInfo;
  if (!info?.account?.id || String(info.id) !== binding.owner) throw invalid();
  return String(info.account.id);
}

function status(data: Fields): Fields {
  if (data?.success === false || data?.successful === false || data?.error != null
    || typeof data?.subscribed !== 'boolean' || typeof data.crmAuthorized !== 'boolean'
    || !['Account', 'User'].includes(data.subscriptionLevel ?? 'Account')
    || ['loggingByAdmin', 'loggingWithUserAssigned', 'detailedCallLog'].some(key => typeof data[key] !== 'boolean')
    || (data.sources !== undefined && (!Array.isArray(data.sources) || data.sources.some(s => !['ex', 'cx'].includes(s))))) throw invalid();
  const other = data.subscribedByOtherAdmin;
  if (other && (!other.setting || !other.id)) throw invalid();
  const result = { subscriptionLevel: 'Account', doNotLogNumbers: '', crmAdapterUrl: '', sources: ['ex'], ...data };
  return other && !other.name?.trim()
    ? { ...result, subscribedByOtherAdmin: { ...other, name: 'another administrator' } } : result;
}

export async function logging(binding: ContactSession, platform: Fields, operation: Operation, fields?: Fields): Promise<Fields> {
  const account = await accountId(binding);
  const root = binding.origin + '/logging/';
  // Check the RC account at dispatch and completion, even while the widget is switching accounts.
  function guarded<T>(run: Parameters<typeof withCurrentSession<T>>[1]) {
    return withCurrentSession(binding, async session => {
      if ((session.account && session.account !== account) || account !== await accountId(binding)) throw invalid();
      return run(session);
    });
  }
  async function authorize(): Promise<string> {
    const rcClientId = platform.serverSideLogging?.rcClientId;
    if (!rcClientId?.trim()) throw invalid();
    await refreshRCToken();
    const interop = await guarded(async () => {
      const rcAccessToken = getRcAccessToken();
      if (!rcAccessToken) throw invalid();
      return { pending: new RcAPI().getInteropCode({ rcAccessToken, rcClientId }) };
    });
    const code = await interop.pending;
    if (typeof code !== 'string' || !code) throw invalid();
    const query = new URLSearchParams({ code, rcAccountId: account });
    const callback = await guarded(async () => ({
      pending: request(root + 'oauth/callback?' + query, { Accept: 'application/json' }),
    }));
    const response = await callback.pending;
    const data = await response.json();
    if (response.status !== 200 || data?.error != null || typeof data?.jwtToken !== 'string' || !data.jwtToken.trim()
      || !Number.isFinite(data.expiresIn) || data.expiresIn <= 0) throw invalid();
    await guarded(async session => chrome.storage.local.set({
      bullhornUifSession: { ...session, logging: { account, token: data.jwtToken } },
    }));
    return data.jwtToken;
  }

  const cached = await guarded(async session => session.logging);
  let token = cached?.account === account ? cached.token : await authorize();
  for (let attempt = 0; attempt < 2; attempt++) {
    const { pending } = await guarded(async session => {
      const body = operation === 'subscribe' || operation === 'update-crm-token'
        ? { ...(operation === 'subscribe' && fields), crmAdapterUrl: binding.origin, crmPlatform: 'bullhorn',
          crmToken: fields?.clear ? '' : session.token } : fields;
      const headers = { 'X-Access-Token': token, Accept: 'application/json', ...(body && { 'Content-Type': 'application/json' }) };
      return { pending: request(root + operation, headers, operation === 'subscription' ? 'GET' : 'POST', JSON.stringify(body)) };
    });
    const response = await pending;
    if (response.status === 401 && !attempt) {
      token = await authorize();
      continue;
    }
    if (response.status === 401) throw new LoggingAuthorizationError();
    const data = await response.json();
    return guarded(async () => {
      if (response.status === 200 && operation === 'subscription') return status(data);
      const result = data?.result;
      if (response.status !== 200 || data?.success !== true || !result) {
        if (typeof result?.message === 'string') showNotification({ level: 'warning', message: result.message });
        throw invalid();
      }
      if (operation === 'ringcx/webhook-url/rotate') {
        if (!result.ringcxWebhookUrl || !result.ringcxWebhookHeader?.name || !result.ringcxWebhookHeader.value) throw invalid();
      } else if (!result.message || (operation === 'subscribe' && result.subscribed !== true)
        || (operation === 'unsubscribe' && result.subscribed !== false)) throw invalid();
      return result;
    });
  }
  throw invalid();
}

export async function setExclusions(binding: ContactSession, platform: Fields, csv: string) {
  const { selectedRegion } = await chrome.storage.local.get({ selectedRegion: 'US' });
  const numbers = csv.split(',').map(s => s.trim()).filter(Boolean).map(value => {
    if (/^\d{1,6}$/.test(value)) return value;
    const phone = parsePhoneNumber(value, { regionCode: String(selectedRegion) });
    if (!phone.valid) throw invalid();
    return phone.number.e164;
  });
  if ((await logging(binding, platform, 'subscription')).subscribedByOtherAdmin) throw invalid();
  return logging(binding, platform, 'do-not-log-numbers', { doNotLogNumbers: numbers.join(',') });
}

export async function replaceSubscription(binding: ContactSession, platform: Fields, form?: Fields) {
  const current = await logging(binding, platform, 'subscription');
  if (current.subscribedByOtherAdmin || (!form && !current.subscribed)) {
    if (form) throw invalid();
    return;
  }
  const level = form ? form.serverSideLogging : current.subscriptionLevel;
  if (!['User', 'Account', 'Disable'].includes(level)) throw invalid();
  const { userSettings, userPermissions } = await chrome.storage.local.get(['userSettings', 'userPermissions']) as Fields;
  const detailedCallLog = !!userSettings?.addCallLogLegs?.value;
  if (!form && current.detailedCallLog === detailedCallLog) return;
  const loggingByAdmin = form ? form.activityRecordOwner === 'admin' : current.loggingByAdmin;
  const sources = userPermissions?.ringCX && userPermissions.ringSenseInsights ? (form ?? current).sources ?? ['ex'] : ['ex'];
  if (!Array.isArray(sources) || sources.some(s => !['ex', 'cx'].includes(s))) throw invalid();
  const account = await accountId(binding);
  if (form && platform.serverSideLogging.additionalFields?.length) {
    await loggingCredentials(binding, account, form);
  }
  // Always reconcile after a dispatch, including timeouts and business errors.
  try {
    // Keep each confirmed change even if replacement or the first status read fails.
    if (current.subscribed) {
      await logging(binding, platform, 'unsubscribe');
      await rememberTrialCoverage(binding, account, false);
    }
    if (level !== 'Disable') {
      const result = await logging(binding, platform, 'subscribe', { subscriptionLevel: level, sources, detailedCallLog, loggingByAdmin,
        loggingWithUserAssigned: !!platform.serverSideLogging.useAdminAssignedUserToken && !loggingByAdmin });
      await rememberTrialCoverage(binding, account, (result.subscriptionLevel ?? level) === 'User');
    }
  } finally {
    await reconcile();
  }

  async function reconcile() {
    // A failed subscribe can leave a successful unsubscribe behind.
    const actual = await logging(binding, platform, 'subscription');
    if (actual.subscribedByOtherAdmin) throw invalid();
    const callerLevel = actual.subscribed ? actual.subscriptionLevel : 'Disable';
    await rememberTrialCoverage(binding, account, callerLevel === 'User');
    // Only UIF knows whether other extensions still have active trials.
    function checkAggregate(setting?: Fields) {
      if (!setting || !['Account', 'User', 'Disable'].includes(setting.loggingLevel)
        || setting.enable !== (setting.loggingLevel !== 'Disable')
        || (actual.subscribed && setting.loggingLevel !== callerLevel && setting.loggingLevel !== 'Account')) throw invalid();
    }
    await navigator.locks.request('bullhorn-admin-policy-save', async () => {
      const policy = await readPolicy(binding);
      checkAggregate(policy.userSettings.serverSideLogging);
      const saved = await savePolicy(binding, policy.userSettings);
      checkAggregate(saved.userSettings.serverSideLogging);
    });
    if (callerLevel !== level) throw invalid();
  }
}
