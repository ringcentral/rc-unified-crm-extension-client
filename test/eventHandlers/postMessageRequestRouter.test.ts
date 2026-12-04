import authCore from '../../src/core/auth.ts';
import authorizeHandler from '../../src/eventHandlers/rc-post-message-request/authorize.ts';
import customizedPageInputChangedHandler from '../../src/eventHandlers/rc-post-message-request/customizedPage/inputChanged/index.ts';
import contactsMatchHandler from '../../src/eventHandlers/rc-post-message-request/contacts/match.ts';
import contactsViewHandler from '../../src/eventHandlers/rc-post-message-request/contacts/view.ts';
import callLoggerIndexHandler from '../../src/eventHandlers/rc-post-message-request/callLogger/index.ts';
import callLoggerInputChangedHandler from '../../src/eventHandlers/rc-post-message-request/callLogger/inputChanged/index.ts';
import callLoggerMatchHandler from '../../src/eventHandlers/rc-post-message-request/callLogger/match/index.ts';
import messageLoggerIndexHandler from '../../src/eventHandlers/rc-post-message-request/messageLogger/index.ts';
import messageLoggerInputChangedHandler from '../../src/eventHandlers/rc-post-message-request/messageLogger/inputChanged/index.ts';
import messageLoggerMatchHandler from '../../src/eventHandlers/rc-post-message-request/messageLogger/match/index.ts';
import messageLoggerOpenLogHandler from '../../src/eventHandlers/rc-post-message-request/messageLogger/openLog/index.ts';
import settingsHandler from '../../src/eventHandlers/rc-post-message-request/settings.ts';
import customButtonClickHandler from '../../src/eventHandlers/rc-post-message-request/custom-button-click/index.ts';
import { getManifest, getPlatformList } from '../../src/service/manifestService.ts';
import { getPlatformInfo } from '../../src/service/platformService.ts';
import { responseMessage, showNotification } from '../../src/lib/util.ts';
import { loadModule } from '../helpers/loadModule';
import { readStorage, seedStorage } from '../setup/storageHelpers';

vi.mock('../../src/core/auth.ts', () => ({
  default: {
    syncCrmAuthedFromStorage: vi.fn(),
    checkAndOpenPlatformSelectionPage: vi.fn(),
  },
}));

vi.mock('../../src/service/manifestService.ts', () => ({
  getManifest: vi.fn(),
  getPlatformList: vi.fn(),
}));

vi.mock('../../src/service/platformService.ts', () => ({
  getPlatformInfo: vi.fn(),
}));

vi.mock('../../src/lib/util.ts', () => ({
  showNotification: vi.fn(),
  responseMessage: vi.fn(),
}));

vi.mock('../../src/eventHandlers/rc-post-message-request/authorize.ts', () => ({
  default: { onEvent: vi.fn() },
}));

vi.mock('../../src/eventHandlers/rc-post-message-request/customizedPage/inputChanged/index.ts', () => ({
  default: { onEvent: vi.fn() },
}));

vi.mock('../../src/eventHandlers/rc-post-message-request/contacts/match.ts', () => ({
  default: { onEvent: vi.fn() },
}));

vi.mock('../../src/eventHandlers/rc-post-message-request/contacts/view.ts', () => ({
  default: { onEvent: vi.fn() },
}));

vi.mock('../../src/eventHandlers/rc-post-message-request/callLogger/index.ts', () => ({
  default: { onEvent: vi.fn() },
}));

vi.mock('../../src/eventHandlers/rc-post-message-request/callLogger/inputChanged/index.ts', () => ({
  default: { onEvent: vi.fn() },
}));

vi.mock('../../src/eventHandlers/rc-post-message-request/callLogger/match/index.ts', () => ({
  default: { onEvent: vi.fn() },
}));

vi.mock('../../src/eventHandlers/rc-post-message-request/messageLogger/index.ts', () => ({
  default: { onEvent: vi.fn() },
}));

vi.mock('../../src/eventHandlers/rc-post-message-request/messageLogger/inputChanged/index.ts', () => ({
  default: { onEvent: vi.fn() },
}));

vi.mock('../../src/eventHandlers/rc-post-message-request/messageLogger/match/index.ts', () => ({
  default: { onEvent: vi.fn() },
}));

vi.mock('../../src/eventHandlers/rc-post-message-request/messageLogger/openLog/index.ts', () => ({
  default: { onEvent: vi.fn() },
}));

vi.mock('../../src/eventHandlers/rc-post-message-request/settings.ts', () => ({
  default: { onEvent: vi.fn() },
}));

vi.mock('../../src/eventHandlers/rc-post-message-request/custom-button-click/index.ts', () => ({
  default: { onEvent: vi.fn() },
}));

async function loadPostMessageRouter() {
  vi.resetModules();
  return loadModule('../../src/eventHandlers/rc-post-message-request/index.ts');
}

function manifest() {
  return {
    serverUrl: 'https://server.example',
    platforms: {
      salesforce: {
        name: 'salesforce',
        displayName: 'Salesforce',
      },
    },
  };
}

function childHandlers() {
  return [
    authorizeHandler.onEvent,
    customizedPageInputChangedHandler.onEvent,
    contactsMatchHandler.onEvent,
    contactsViewHandler.onEvent,
    callLoggerIndexHandler.onEvent,
    callLoggerInputChangedHandler.onEvent,
    callLoggerMatchHandler.onEvent,
    messageLoggerIndexHandler.onEvent,
    messageLoggerInputChangedHandler.onEvent,
    messageLoggerMatchHandler.onEvent,
    messageLoggerOpenLogHandler.onEvent,
    settingsHandler.onEvent,
    customButtonClickHandler.onEvent,
  ];
}

describe('rc-post-message-request router', () => {
  beforeEach(() => {
    vi.mocked(authCore.syncCrmAuthedFromStorage).mockReset().mockResolvedValue(true);
    vi.mocked(authCore.checkAndOpenPlatformSelectionPage).mockReset();
    vi.mocked(getManifest).mockReset().mockResolvedValue(manifest());
    vi.mocked(getPlatformInfo).mockReset().mockResolvedValue({ platformName: 'salesforce' });
    vi.mocked(getPlatformList).mockReset().mockResolvedValue([{ id: 'salesforce' }]);
    vi.mocked(showNotification).mockReset();
    vi.mocked(responseMessage).mockReset();
    for (const handler of childHandlers()) {
      vi.mocked(handler).mockReset();
    }
  });

  it('blocks call/message logger routes when CRM is not authenticated', async () => {
    vi.mocked(authCore.syncCrmAuthedFromStorage).mockResolvedValueOnce(false);
    const router = await loadPostMessageRouter();

    await router.onEvent({
      data: {
        path: '/callLogger',
        requestId: 'request-1',
      },
    });

    expect(showNotification).toHaveBeenCalledWith({
      level: 'warning',
      message: 'Please go to user settings page and connect to your Salesforce account.',
      ttl: 60000,
    });
    expect(responseMessage).toHaveBeenCalledWith('request-1', { data: 'ok' });
    expect(callLoggerIndexHandler.onEvent).not.toHaveBeenCalled();
  });

  it('shows the connect warning only once per session for background logger events', async () => {
    vi.mocked(authCore.syncCrmAuthedFromStorage).mockResolvedValue(false);
    const router = await loadPostMessageRouter();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);

    try {
      const backgroundEvents = [
        ['/callLogger', 'callLogSync'],
        ['/callLogger', 'presenceUpdate'],
        ['/messageLogger', 'auto'],
      ];
      for (const [index, [path, triggerType]] of backgroundEvents.entries()) {
        await router.onEvent({ data: { path, requestId: `bg-${index}`, body: { triggerType } } });
      }
      // Background replays after the cooldown still do not repeat the warning.
      nowSpy.mockReturnValue(1_000_000 + 60_000);
      await router.onEvent({ data: { path: '/messageLogger', requestId: 'bg-late', body: { triggerType: 'auto' } } });

      expect(showNotification).toHaveBeenCalledTimes(1);
      expect(showNotification).toHaveBeenCalledWith({
        level: 'warning',
        message: 'Please go to user settings page and connect to your Salesforce account.',
        ttl: 60000,
      });
      for (const requestId of ['bg-0', 'bg-1', 'bg-2', 'bg-late']) {
        expect(responseMessage).toHaveBeenCalledWith(requestId, { data: 'ok' });
      }
      expect(callLoggerIndexHandler.onEvent).not.toHaveBeenCalled();
      expect(messageLoggerIndexHandler.onEvent).not.toHaveBeenCalled();

      // A user action after the cooldown still reminds the user.
      await router.onEvent({ data: { path: '/callLogger', requestId: 'user-1', body: { triggerType: 'createLog' } } });
      expect(showNotification).toHaveBeenCalledTimes(2);
    }
    finally {
      nowSpy.mockRestore();
    }
  });

  it('shows the connect warning once for a burst of user-triggered logger requests', async () => {
    vi.mocked(authCore.syncCrmAuthedFromStorage).mockResolvedValue(false);
    const router = await loadPostMessageRouter();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);

    try {
      await router.onEvent({ data: { path: '/messageLogger', requestId: 'r1', body: { triggerType: 'manual' } } });
      await router.onEvent({ data: { path: '/callLogger', requestId: 'r2', body: { triggerType: 'createLog' } } });
      expect(showNotification).toHaveBeenCalledTimes(1);
      expect(responseMessage).toHaveBeenCalledWith('r2', { data: 'ok' });

      nowSpy.mockReturnValue(1_000_000 + 5000);
      await router.onEvent({ data: { path: '/messageLogger', requestId: 'r3', body: { triggerType: 'manual' } } });
      expect(showNotification).toHaveBeenCalledTimes(2);
    }
    finally {
      nowSpy.mockRestore();
    }
  });

  it('routes authorize requests with manifest and platform context', async () => {
    const router = await loadPostMessageRouter();
    const data = {
      path: '/authorize',
      requestId: 'request-2',
      body: {},
    };

    await router.onEvent({ data });

    expect(authorizeHandler.onEvent).toHaveBeenCalledWith({
      data,
      manifest: manifest(),
      platformInfo: { platformName: 'salesforce' },
      platformName: 'salesforce',
      platform: manifest().platforms.salesforce,
    });
  });

  it('opens platform selection from the platform-selection route', async () => {
    const router = await loadPostMessageRouter();

    await router.onEvent({
      data: {
        path: '/platform-selection',
        requestId: 'request-3',
      },
    });

    expect(window.postMessage).toHaveBeenCalledWith({ type: 'rc-log-modal-loading-on' }, '*');
    expect(authCore.checkAndOpenPlatformSelectionPage).toHaveBeenCalledWith({
      platformList: [{ id: 'salesforce' }],
    });
    expect(window.postMessage).toHaveBeenCalledWith({ type: 'rc-log-modal-loading-off' }, '*');
  });

  it('acknowledges CRM-dependent routes without dispatching when no CRM is selected', async () => {
    vi.mocked(getPlatformInfo).mockResolvedValue(undefined);
    vi.mocked(authCore.syncCrmAuthedFromStorage).mockResolvedValue(false);
    const router = await loadPostMessageRouter();
    const crmPaths = [
      '/authorize',
      '/contacts/match',
      '/contacts/view',
      '/callLogger',
      '/callLogger/inputChanged',
      '/callLogger/match',
      '/messageLogger',
      '/messageLogger/inputChanged',
      '/messageLogger/match',
      '/settings',
    ];

    for (const path of crmPaths) {
      await router.onEvent({ data: { path, requestId: `no-crm-${path}` } });
      expect(responseMessage).toHaveBeenCalledWith(`no-crm-${path}`, { data: 'ok' });
    }

    expect(showNotification).not.toHaveBeenCalled();
    for (const handler of childHandlers()) {
      expect(handler).not.toHaveBeenCalled();
    }
  });

  it('keeps the Settings CRM selection flow working after the user chose no CRM', async () => {
    seedStorage({ noCrmChosen: true });
    vi.mocked(getPlatformInfo).mockResolvedValue(undefined);
    vi.mocked(authCore.syncCrmAuthedFromStorage).mockResolvedValue(false);
    const router = await loadPostMessageRouter();

    await router.onEvent({ data: { path: '/platform-selection', requestId: 'sel-1' } });
    await router.onEvent({ data: { path: '/custom-button-click', requestId: 'sel-2' } });
    await router.onEvent({ data: { path: '/customizedPage/inputChanged', requestId: 'sel-3' } });

    expect(authCore.checkAndOpenPlatformSelectionPage).toHaveBeenCalledExactlyOnceWith({
      platformList: [{ id: 'salesforce' }],
    });
    expect(customButtonClickHandler.onEvent).toHaveBeenCalledTimes(1);
    expect(customizedPageInputChangedHandler.onEvent).toHaveBeenCalledTimes(1);
    expect(readStorage().noCrmChosen).toBe(true);
  });

  it('routes all post-message child paths with shared request context', async () => {
    const router = await loadPostMessageRouter();
    const routes = [
      ['/customizedPage/inputChanged', customizedPageInputChangedHandler.onEvent],
      ['/contacts/match', contactsMatchHandler.onEvent],
      ['/contacts/view', contactsViewHandler.onEvent],
      ['/callLogger', callLoggerIndexHandler.onEvent],
      ['/callLogger/inputChanged', callLoggerInputChangedHandler.onEvent],
      ['/callLogger/match', callLoggerMatchHandler.onEvent],
      ['/messageLogger', messageLoggerIndexHandler.onEvent],
      ['/messageLogger/inputChanged', messageLoggerInputChangedHandler.onEvent],
      ['/messageLogger/match', messageLoggerMatchHandler.onEvent],
      ['/messageLogger/openLog', messageLoggerOpenLogHandler.onEvent],
      ['/settings', settingsHandler.onEvent],
      ['/custom-button-click', customButtonClickHandler.onEvent],
    ];

    for (const [path, childHandler] of routes) {
      const data = {
        path,
        requestId: `request-${path}`,
      };
      await router.onEvent({ data });
      expect(childHandler).toHaveBeenLastCalledWith({
        data,
        manifest: manifest(),
        platformInfo: { platformName: 'salesforce' },
        platformName: 'salesforce',
        platform: manifest().platforms.salesforce,
      });
    }
  });

  it('acknowledges unknown paths without dispatching a child handler', async () => {
    const router = await loadPostMessageRouter();

    await router.onEvent({
      data: {
        path: '/unknown',
        requestId: 'request-4',
      },
    });

    expect(responseMessage).toHaveBeenCalledWith('request-4', { data: 'ok' });
    for (const handler of childHandlers()) {
      expect(handler).not.toHaveBeenCalled();
    }
  });
});
