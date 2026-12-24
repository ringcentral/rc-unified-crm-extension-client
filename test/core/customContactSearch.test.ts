import axios from 'axios';
import { showNotification } from '../../src/lib/util.ts';
import { loadModule } from '../helpers/loadModule';
import { seedStorage } from '../setup/storageHelpers';

vi.mock('axios', () => ({
  default: {
    get: vi.fn(),
  },
}));

vi.mock('../../src/lib/util.ts', () => ({
  showNotification: vi.fn(),
}));

async function loadCustomContactSearch() {
  vi.resetModules();
  return loadModule('../../src/core/customContactSearch.ts');
}

describe('customContactSearch', () => {
  beforeEach(() => {
    vi.mocked(axios.get).mockReset();
    vi.mocked(showNotification).mockReset();
  });

  it('builds the custom contact search page with form data', async () => {
    const customContactSearch = await loadCustomContactSearch();

    expect(customContactSearch.getCustomContactSearch({
      contactSearchAdapterButton: 'searchButton',
      contactPhoneNumber: '16505550100',
      appointment: true,
      formData: { appointmentId: 'appt-1' },
    })).toMatchObject({
      id: 'searchContact',
      schema: {
        properties: {
          contactNameToSearch: { type: 'string' },
          searchButton: { type: 'string' },
        },
      },
      formData: {
        contactPhoneNumber: '16505550100',
        appointment: true,
        appointmentId: 'appt-1',
      },
    });
  });

  it('notifies user when custom contact search returns no contacts', async () => {
    seedStorage({ rcUnifiedCrmExtJwt: 'jwt-1' });
    vi.mocked(axios.get).mockResolvedValueOnce({
      data: {
        contact: [],
        returnMessage: {
          messageType: 'warning',
          message: 'No contacts',
          ttl: 3000,
        },
      },
    });
    const customContactSearch = await loadCustomContactSearch();

    await expect(customContactSearch.getCustomContactSearchData({
      serverUrl: 'https://server.example',
      contactSearch: 'Jane',
      pageId: 'resultPage',
    })).resolves.toBeUndefined();

    expect(axios.get).toHaveBeenCalledWith('https://server.example/custom/contact/search', {
      headers: {
        Authorization: 'Bearer jwt-1',
      },
      params: {
        name: 'Jane',
      },
    });
    expect(showNotification).toHaveBeenCalledWith({
      level: 'warning',
      message: 'No contacts',
      ttl: 3000,
    });
  });

  it('uses distinct selection values without replacing numeric Bullhorn IDs', async () => {
    const contact = [{ id: 7, type: 'Contact' }, { id: 7, type: 'Lead' }];
    vi.mocked(axios.get).mockResolvedValueOnce({ data: { contact } });
    const core = await loadCustomContactSearch();
    const page = await core.getCustomContactSearchData({
      serverUrl: 'https://server.example', pageId: 'search', platformName: 'bullhorn',
    });
    expect(page.schema.properties.contactList.oneOf.map(option => option.const))
      .toEqual(['["Contact",7]', '["Lead",7]']);
    expect(page.formData.contactInfo).toEqual(contact);
  });

  it.each([
    { successful: true, contact: [] },
    { successful: false },
    { successful: false, contact: [{ id: 1 }] },
    {},
  ])('warns without building a page for %j', async (data) => {
    vi.mocked(axios.get).mockResolvedValueOnce({ data });
    const core = await loadCustomContactSearch();
    await expect(core.getCustomContactSearchData({ serverUrl: 'https://server.example', pageId: 'search' }))
      .resolves.toBeUndefined();
    expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ message: expect.any(String) }));
  });

  it('uses the connection warning for a plain-text JWT rejection', async () => {
    vi.mocked(axios.get).mockRejectedValueOnce({ response: { status: 400, data: 'Invalid JWT token' } });
    const core = await loadCustomContactSearch();
    await expect(core.getCustomContactSearchData({ serverUrl: 'https://server.example', pageId: 'search' }))
      .resolves.toBeUndefined();
    const { t } = await import('../../src/i18n/index.ts');
    expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ message: t('notifications.warning.connectToCrm') }));
  });

  it('surfaces HTTP errors once without using any returned contacts', async () => {
    vi.mocked(axios.get).mockRejectedValueOnce({
      response: { status: 401, data: { errorCode: 'CRM_SESSION_REVOKED', returnMessage: { message: 'Reconnect' } } },
    });
    const core = await loadCustomContactSearch();
    await expect(core.getCustomContactSearchData({ serverUrl: 'https://server.example', pageId: 'search' }))
      .resolves.toBeUndefined();
    expect(axios.get).toHaveBeenCalledTimes(1);
    expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ message: 'Reconnect' }));
  });

  it('returns appointment contact list with contacts without email disabled by default', async () => {
    seedStorage({ rcUnifiedCrmExtJwt: 'jwt-1' });
    vi.mocked(axios.get).mockResolvedValueOnce({
      data: {
        contact: [
          { id: 'c1', name: 'Has Email', type: 'Lead', email: 'person@example.test' },
          { id: 'c2', name: 'No Email', type: 'Lead' },
        ],
      },
    });
    const customContactSearch = await loadCustomContactSearch();

    await expect(customContactSearch.getCustomContactSearchData({
      serverUrl: 'https://server.example',
      contactSearch: 'Jane',
      pageId: 'resultPage',
      contactPhoneNumber: '16505550100',
      appointment: true,
    })).resolves.toMatchObject({
      id: 'resultPage',
      schema: {
        properties: {
          appointmentContactEmailWarning: expect.any(Object),
          contactList: {
            type: 'array',
            items: {
              enum: ['c1', 'c2'],
              enumNames: ['Has Email', 'No Email'],
              enumDisabled: ['c2'],
            },
          },
        },
      },
      uiSchema: {
        contactList: {
          'ui:widget': 'checkboxes',
          'ui:enumDisabled': ['c2'],
        },
      },
      formData: {
        search: 'Jane',
        contactPhoneNumber: '16505550100',
        contactInfo: [
          { id: 'c1', name: 'Has Email', type: 'Lead', email: 'person@example.test' },
          { id: 'c2', name: 'No Email', type: 'Lead' },
        ],
      },
    });
  });
});
