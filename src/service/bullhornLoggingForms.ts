import { getServerSideLoggingSettingPageRender } from '../components/admin/serverSideLoggingPage';
import { getUserMappingPageRender } from '../components/admin/userMappingPage/userMappingPage';
import { renderEditUserMappingPage } from '../components/admin/userMappingPage/editUserMappingPage';
import userCore from '../core/user';
import { getRcContactInfo, showNotification } from '../lib/util';
import { isPolicyForm, openAdminForm, resolvePolicyForm } from './bullhornAdminForm';
import { contactSessionCurrent, selectedUif, uifOrigin } from './bullhornAuth';
import { accountId, logging, replaceSubscription, setExclusions } from './bullhornLogging';
import { loggingCredentials, mappingRows, readPolicy, savePolicy } from './bullhornSettings';

type Fields = Record<string, any>;
type Action = 'open' | 'save' | 'exclude' | 'list' | 'edit' | 'remove' | 'submit' | 'reset' | 'filter' | 'search';
class AmbiguousAgents extends Error {}
const stale = () => new Error('Reload logging settings');

export async function handleLogging(action: Action, name: string | undefined, platform: Fields, form: Fields = {}, item?: string) {
  const origin = uifOrigin(name ?? platform?.name, platform);
  if (!origin && !isPolicyForm(form) && !await selectedUif()) return false;
  window.postMessage({ type: 'rc-log-modal-loading-on' }, '*');
  try {
    const config = platform?.serverSideLogging;
    if (!origin || !config) throw stale();
    const { binding, bindPage } = await openAdminForm(name, platform);
    if (!binding?.id) throw stale();
    const frame = document.querySelector<HTMLIFrameElement>('#rc-widget-adapter-frame')!.contentWindow!;
    async function display(page: Fields, path?: string) {
      if (!binding || !await contactSessionCurrent(binding)) throw stale();
      frame.postMessage({ type: 'rc-adapter-register-customized-page', page: bindPage(page) }, '*');
      if (path) frame.postMessage({ type: 'rc-adapter-navigate-to', path }, '*');
    }
    if (action === 'open') {
      const state = await logging(binding, platform, 'subscription');
      const other = state.subscribedByOtherAdmin;
      const effective = other ? other.setting : state;
      const fields = other ? [] : config.additionalFields ?? [];
      const values = fields.length ? await loggingCredentials(binding, await accountId(binding)) : {};
      const { userPermissions } = await chrome.storage.local.get('userPermissions');
      const page = getServerSideLoggingSettingPageRender({
        subscriptionLevel: other || state.subscribed ? effective.subscriptionLevel : 'Disable',
        doNotLogNumbers: effective.doNotLogNumbers, loggingByAdmin: effective.loggingByAdmin,
        sources: effective.sources ?? ['ex'], userPermissions, subscribedByOtherAdmin: other,
        enableUserMapping: !other && config.enableUserMapping, additionalFields: fields, additionalFieldValues: values,
      });
      if (other) {
        page.schema.properties.serverSideLoggingHolder.readOnly = true;
        page.uiSchema.serverSideLoggingHolder['ui:disabled'] = true;
        page.uiSchema.doNotLogNumbersHolder['ui:disabled'] = true;
      }
      await display(page, '/customized/' + page.id);
      return true;
    }
    const pageId = action === 'reset' ? 'developerSettingsPage' : ['save', 'exclude', 'list'].includes(action) ? 'serverSideLoggingSetting'
      : ['search', 'submit'].includes(action) ? 'editUserMappingPage' : 'userMappingPage';
    const snapshot = await resolvePolicyForm(origin, pageId, form);
    if (!snapshot || snapshot.binding.id !== binding.id) throw stale();

    if (action === 'save' || action === 'exclude') {
      if (action === 'save') {
        const holder = form.serverSideLoggingHolder;
        if (!holder?.serverSideLogging) throw stale();
        try {
          await replaceSubscription(binding, platform, holder);
        } finally {
          await userCore.refreshUserSettings({ binding });
        }
      } else {
        await setExclusions(binding, platform, form.doNotLogNumbersHolder.doNotLogNumbers ?? '');
      }
      if (!await contactSessionCurrent(binding)) throw stale();
      showNotification({ level: 'success', message: 'Logging settings saved.' });
      frame.postMessage({ type: 'rc-adapter-navigate-to', path: 'goBack' }, '*');
      return true;
    }

    if (!config.enableUserMapping) throw stale();
    const platformDisplayName = platform.displayName;
    const initial = snapshot.initial;
    if (action === 'filter') {
      await display(getUserMappingPageRender({ userMapping: initial.allUserMapping, platformDisplayName,
        searchWord: form.userSearch.search, filter: form.userSearch.filter }));
      return true;
    }
    const contacts = (await getRcContactInfo()).filter(rc => ['User', 'Department'].includes(rc.type))
      .map(({ id, name, firstName, lastName, email, extensionNumber, agentIds }) =>
        ({ id, name, firstName, lastName, email: email ?? '', extensionNumber, agentIds }));
    if (action === 'edit' || action === 'search') {
      const userMapping = action === 'edit' ? initial.allUserMapping.find(row => row.crmUser.id == item) : initial.userMapping;
      await display(renderEditUserMappingPage({ userMapping, platformDisplayName, rcExtensions: contacts,
        selectedRcExtensionId: action === 'search' ? form.rcExtensionList : undefined }),
      action === 'edit' ? '/customized/editUserMappingPage' : undefined);
      return true;
    }
    if ((await logging(binding, platform, 'subscription')).subscribedByOtherAdmin) throw stale();
    const rows = await mappingRows(binding, contacts, action === 'reset');
    if (action !== 'list') {
      await navigator.locks.request('bullhorn-admin-policy-save', async () => {
        const { userSettings, userMappings } = await readPolicy(binding);
        const target = action === 'submit' ? initial.crmUserId : item;
        const mappings = rows.map(row => {
          const crmUserId = String(row.crmUser.id);
          const changed = action !== 'reset' && crmUserId == target;
          const saved = userMappings?.find(entry => entry.crmUserId === crmUserId);
          if (!changed && saved && action !== 'reset') return saved;
          const rcExtensionId: string[] = changed ? (action === 'remove' ? [] : form.rcExtensionList).map(String)
            : row.rcUser.map(rc => String(rc.extensionId));
          const agents = (id: string): string[] => (contacts.find(rc => String(rc.id) === id)?.agentIds
            ?? row.rcUser.find(rc => String(rc.extensionId) === id)?.agentIds ?? []).map(String);
          const rcxAgentId = [...new Set(rcExtensionId.flatMap(agents))];
          if (changed && saved?.rcxAgentId.length && saved.rcExtensionId.some(id => rcExtensionId.includes(id))) {
            // The policy stores a flat agent list. Only discard IDs known to belong to removed extensions.
            const removed = saved.rcExtensionId.filter(id => !rcExtensionId.includes(id));
            const removedAgents = new Set(removed.flatMap(agents));
            const unresolved = saved.rcxAgentId.filter(id => !rcxAgentId.includes(id) && !removedAgents.has(id));
            if (removed.length && unresolved.length) throw new AmbiguousAgents();
            rcxAgentId.push(...unresolved);
          }
          return { crmUserId, rcExtensionId, rcxAgentId };
        });
        if (action !== 'reset') {
          if (!mappings.some(entry => entry.crmUserId == target)) throw stale();
          for (const saved of userMappings ?? []) {
            if (!mappings.some(entry => entry.crmUserId === saved.crmUserId)) mappings.push(saved);
          }
        }
        await savePolicy(binding, userSettings, mappings);
      });
    }
    if (action === 'reset') {
      if (await contactSessionCurrent(binding)) showNotification({ level: 'success', message: 'User mapping reinitialized.' });
      return true;
    }
    const userMapping = ['submit', 'remove'].includes(action) ? await mappingRows(binding, contacts, false) : rows;
    const page = getUserMappingPageRender({ userMapping, platformDisplayName });
    await display(page, action === 'submit' ? 'goBack' : action === 'list' ? '/customized/' + page.id : undefined);
  } catch (error) {
    showNotification({ level: 'warning', message: error instanceof AmbiguousAgents
      ? 'Mapping unchanged. RingCX agent IDs could not be matched to individual extensions.'
      : 'Could not complete this action. Reopen logging settings to check the current state.' });
  } finally {
    window.postMessage({ type: 'rc-log-modal-loading-off' }, '*');
  }
  return true;
}
