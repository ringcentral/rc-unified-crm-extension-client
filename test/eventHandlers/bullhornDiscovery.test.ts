import axios from 'axios';
import selectPlatform from '../../src/eventHandlers/rc-post-message-request/custom-button-click/auth/selectPlatform';
import createLog from '../../src/eventHandlers/rc-post-message-request/callLogger/createLog';
import messageLogger from '../../src/eventHandlers/rc-post-message-request/messageLogger';
import callInput from '../../src/eventHandlers/rc-post-message-request/callLogger/inputChanged';
import messageInput from '../../src/eventHandlers/rc-post-message-request/messageLogger/inputChanged';
import callSearch from '../../src/eventHandlers/rc-post-message-request/custom-button-click/contactSearch/contactSearchAdapterButtonCallLog';
import messageSearch from '../../src/eventHandlers/rc-post-message-request/custom-button-click/contactSearch/contactSearchAdapterButtonMessageLog';
import { readStorage } from '../setup/storageHelpers';
import { getWidgetPostMessages } from '../setup/widgetFrameMock';

vi.mock('axios', () => ({ default: { get: vi.fn() } }));
vi.mock('../../src/lib/util', () => ({
  getRcInfo: async () => ({}),
  responseMessage: vi.fn(),
}));
vi.mock('../../src/service/embeddableServices', () => ({ default: { getServiceManifest: async () => ({}) } }));
vi.mock('../../src/core/auth', () => ({
  default: {
    checkManagedOAuthBeforeCrmVisible: async () => ({ blocked: false }),
    onUserClickConnectButton: async () => {
      expect(readStorage()['platform-info'].platformName).toBe('bullhorn');
      expect(readStorage().implementedInterfaces).toEqual(expect.objectContaining({ findContact: true }));
      await chrome.storage.local.set({ rcUnifiedCrmExtJwt: 'test-jwt' });
    },
  },
}));
vi.mock('../../src/core/contact', () => ({
  default: { getContact: async () => ({ matched: true, contactInfo: [{ id: 7, name: 'Jane', type: 'Contact' }] }) },
}));

function widgetPage(type: string, id?: string) {
  return getWidgetPostMessages().find(({ message }) => message.type === type && (!id || message.page.id === id))?.message.page;
}

describe('Bullhorn first-time capability discovery', () => {
  it.each([
    { findContact: true, findContactWithName: true },
    { findContact: true },
  ])('gates both name searches with the discovered flags %j', async (flags) => {
    expect(readStorage()).toEqual({});
    const serverUrl = 'https://server.example/cae';
    const platform = { page: {}, name: 'bullhorn', environment: { type: 'fixed', url: 'https://crm.example' } };
    const get = vi.mocked(axios.get).mockReset();
    get.mockResolvedValueOnce({ data: { serverUrl, platforms: { bullhorn: platform } } })
      .mockImplementationOnce(async () => {
        expect(readStorage()['platform-info']).toBeUndefined();
        expect(readStorage().rcUnifiedCrmExtJwt).toBeUndefined();
        return { data: flags };
      })
      .mockResolvedValue({ data: { successful: true, contact: [{ id: 8, type: 'Lead', name: 'Alex Lee' }] } });

    await selectPlatform.onEvent({
      manifest: {},
      listButtonItemId: 'connector=public',
      data: { body: { button: { formData: { platformList: [{ id: 'connector', name: 'bullhorn' }] } } } },
    });
    expect(get).toHaveBeenNthCalledWith(2, `${serverUrl}/implementedInterfaces?platform=bullhorn`);
    const storage = readStorage();
    expect(storage.implementedInterfaces).toEqual(flags);
    expect(storage.rcUnifiedCrmExtJwt).toBe('test-jwt');
    const context = { manifest: storage.customCrmManifest, platformName: storage['platform-info'].platformName, platform };
    const phoneNumber = '+14155556010';
    const call = { sessionId: 'call', direction: 'Inbound', from: { phoneNumber } };
    const conversation = { conversationId: 'sms', type: 'SMS', correspondents: [{ phoneNumber }] };
    await createLog.onEvent({
      ...context, data: { body: { call, redirect: true } }, triggerTypeInUse: 'createLog',
      contactPhoneNumber: phoneNumber, userSettings: {}, isAutoLog: false, isCallAutoPopup: false, isExtensionNumber: false,
    });
    await messageLogger.onEvent({
      ...context, data: { body: { conversation, redirect: true, triggerType: 'manual' } },
    });

    let requests = 2;
    for (const [kind, update, input, search] of [
      ['Call', 'rc-adapter-update-call-log-page', callInput, callSearch],
      ['Message', 'rc-adapter-update-messages-log-page', messageInput, messageSearch],
    ] as const) {
      const page = widgetPage(update);
      const option = page.schema.properties.contact.oneOf.find(item => item.const === 'searchContact');
      if (!flags.findContactWithName) {
        expect(option).toBeUndefined();
        continue;
      }
      expect(option).toBeDefined();
      const formData = { ...page.formData, contact: option.const };
      await input.onEvent({ ...context, data: { body: { page, call, conversation, keys: ['contact'], formData } } });
      const searchPage = getWidgetPostMessages().map(({ message }) => message.page)
        .find(p => p?.id === 'searchContact' && p.schema.properties[`contactSearchAdapterButton${kind}Log`]);
      const button = { formData: { ...searchPage.formData, contactNameToSearch: 'Alex Lee' } };
      await search.onEvent({ ...context, data: { body: { button } } });
      requests += 1;
      expect(get).toHaveBeenNthCalledWith(requests, `${serverUrl}/custom/contact/search`, {
        params: { name: 'Alex Lee' }, headers: { Authorization: 'Bearer test-jwt' },
      });
      expect(widgetPage('rc-adapter-register-customized-page', `contactSearchResult${kind}Log`).formData.contactInfo)
        .toEqual([{ id: 8, type: 'Lead', name: 'Alex Lee' }]);
    }
    expect(get).toHaveBeenCalledTimes(requests);
  });
});
