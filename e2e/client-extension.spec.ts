import { writeFile } from 'node:fs/promises';
import { expect, test, type Request, type Response } from '@playwright/test';
import {
  launchExtensionContext,
  readExtensionStorage,
  seedExtensionStorage,
  sendExtensionMessage,
} from './support/extensionHarness';
import { startFixtureServer } from './support/fixtureServer';
import { startJointServer, type JointSnapshot } from './support/jointServer';

const defaultExtensionState = {
  allowEmbeddingForAllPages: true,
  renderQuickAccessButton: true,
  c2dMatcherType: 'libPhone',
  selectedRegion: 'US',
  userPermissions: {
    c2sms: true,
  },
  userSettings: {
    quickAccessButtonSize: {
      value: 'small',
    },
  },
};

async function getPhoneNumberTextRect(page) {
  return page.evaluate(() => {
    const textNode = document.querySelector('#contact-phone').firstChild;
    const text = textNode.nodeValue;
    const phoneNumberStart = text.indexOf('+1');
    const range = document.createRange();
    range.setStart(textNode, phoneNumberStart);
    range.setEnd(textNode, text.length);
    const rect = range.getBoundingClientRect();
    return {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
    };
  });
}

async function showClickToDialWidgetForPhone(page) {
  const callButton = page.getByTitle('Call with RingCentral');
  await expect(callButton).toHaveCount(1);

  let moveAttempt = 0;
  await expect.poll(async () => {
    const xRatios = [0.2, 0.5, 0.8];
    const phoneRect = await getPhoneNumberTextRect(page);
    const xRatio = xRatios[moveAttempt % xRatios.length];
    moveAttempt += 1;
    await page.mouse.move(phoneRect.x + phoneRect.width * xRatio, phoneRect.y + phoneRect.height / 2);
    await page.waitForTimeout(100);
    return callButton.isVisible();
  }).toBe(true);
  return callButton;
}

/**
 * Seeds the embeddable widget's shared localforage store (`rc-widget`), which
 * holds both the SDK platform cache and the persisted DataFetcher module state.
 */
async function seedRingCentralWidgetStorage(page) {
  await page.evaluate(async () => {
    const storeName = 'keyvaluepairs';
    const openWidgetDb = (version?: number) => new Promise<IDBDatabase>((resolve, reject) => {
      const request = version ? indexedDB.open('rc-widget', version) : indexedDB.open('rc-widget');
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.createObjectStore(storeName);
        }
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    let db = await openWidgetDb();
    if (!db.objectStoreNames.contains(storeName)) {
      const nextVersion = db.version + 1;
      db.close();
      db = await openWidgetDb(nextVersion);
    }
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(storeName, 'readwrite');
      const store = transaction.objectStore(storeName);
      store.put(JSON.stringify({
        owner_id: 'e2e-owner',
        access_token: 'e2e-rc-access-token',
      }), 'sdk-rc-widgetplatform');
      store.put(JSON.stringify({
        storageData: JSON.stringify({
          cachedData: {
            extensionInfo: {
              id: 'e2e-extension',
              extensionNumber: '101',
              account: {
                id: 'e2e-account',
              },
              contact: {
                email: 'agent@example.com',
              },
            },
          },
        }),
      }), 'persist:DataFetcher');
      transaction.oncomplete = () => {
        db.close();
        resolve();
      };
      transaction.onerror = () => reject(transaction.error);
    });
  });
}

async function openPopupPage(extension) {
  const popupPage = await extension.context.newPage();
  await popupPage.goto(`chrome-extension://${extension.extensionId}/options.html`);
  await seedRingCentralWidgetStorage(popupPage);
  await popupPage.goto(`chrome-extension://${extension.extensionId}/popup.html`);
  await popupPage.locator('#rc-widget-adapter-frame').waitFor();
  await seedRingCentralWidgetStorage(popupPage);
  return popupPage;
}

async function registerPopupWindowForRuntimeMessages(popupPage) {
  return popupPage.evaluate(async () => {
    const currentWindow = await chrome.windows.getCurrent();
    await chrome.storage.local.set({ popupWindowId: currentWindow.id });
    return currentWindow.id;
  });
}

async function installWidgetMessageCapture(popupPage) {
  await popupPage.evaluate(() => {
    window.__e2eWidgetMessages = [];
    const frame = document.querySelector<HTMLIFrameElement & {
      __e2ePostMessagePatched?: boolean;
    }>('#rc-widget-adapter-frame');
    if (!frame?.contentWindow) {
      throw new Error('Widget frame is not ready');
    }
    if (frame.__e2ePostMessagePatched) {
      return;
    }
    const widgetWindow = frame.contentWindow;
    const originalPostMessage = widgetWindow.postMessage.bind(widgetWindow);
    widgetWindow.postMessage = ((message, targetOrigin, transfer) => {
      window.__e2eWidgetMessages.push({ message, targetOrigin });
      if (transfer) {
        return originalPostMessage(message, targetOrigin, transfer);
      }
      return originalPostMessage(message, targetOrigin);
    }) as typeof widgetWindow.postMessage;
    frame.__e2ePostMessagePatched = true;
  });
}

async function getWidgetMessages(popupPage) {
  return popupPage.evaluate(() => window.__e2eWidgetMessages ?? []);
}

function e2eCallLogManifest(serverOrigin, platform = {
  name: 'salesforce',
  displayName: 'Salesforce',
  contactTypes: [{ value: 'Lead', display: 'Lead' }],
}) {
  return {
    serverUrl: serverOrigin,
    platforms: {
      [platform.name]: {
        ...platform,
        page: {
          callLog: {
            additionalFields: [],
          },
          messageLog: {
            additionalFields: [],
          },
        },
      },
    },
  };
}

function e2eAppointmentManifest(serverOrigin) {
  const manifest = e2eCallLogManifest(serverOrigin);
  return {
    ...manifest,
    platforms: {
      salesforce: {
        ...manifest.platforms.salesforce,
        page: {
          ...manifest.platforms.salesforce.page,
          appointment: {
            supported: true,
            title: 'Service Visits',
            showConfirm: true,
            titleField: { isVisible: true, value: 'Title' },
            status: {
              isVisible: true,
              value: ['scheduled', 'confirmed', 'canceled', 'tentative'],
            },
          },
        },
      },
    },
  };
}

function e2eCallLogEvent() {
  return {
    type: 'rc-post-message-request',
    requestId: 'e2e-call-log-request',
    path: '/callLogger',
    body: {
      triggerType: 'callLogSync',
      redirect: false,
      call: {
        sessionId: 'e2e-session-1',
        telephonySessionId: 'e2e-telephony-1',
        direction: 'Inbound',
        result: 'Completed',
        action: 'log',
        startTime: '2026-07-06T07:00:00Z',
        duration: 90,
        from: {
          phoneNumber: '+16505550100',
          name: 'Jane Caller',
        },
        to: {
          phoneNumber: '+16505550200',
          name: 'App Connect Agent',
        },
      },
    },
  };
}

function e2eAppointmentFormData(overrides = {}) {
  return {
    thirdPartyAppointmentId: 'e2e-appt-1',
    title: 'E2E appointment',
    dateTime: '2026-07-08T09:00',
    duration: 'PT45M',
    summary: 'Appointment from extension E2E',
    participantName: 'E2E Caller',
    participantContactId: '2288275906',
    participantContactType: 'Lead',
    participantContactIds: ['2288275906'],
    participantContacts: [
      {
        id: '2288275906',
        type: 'Lead',
        name: 'E2E Caller',
      },
    ],
    status: 'scheduled',
    originalStatus: 'scheduled',
    returnTab: 'upcoming',
    returnSearch: '',
    returnFilter: 'All',
    ...overrides,
  };
}

function e2eAppointmentCreateEvent() {
  return {
    type: 'rc-post-message-request',
    requestId: 'e2e-appointment-create-request',
    path: '/custom-button-click',
    body: {
      button: {
        id: 'appointmentCreatePage',
        type: 'submit',
        formData: e2eAppointmentFormData({
          thirdPartyAppointmentId: undefined,
          title: 'Created E2E appointment',
        }),
      },
    },
  };
}

function e2eAppointmentEditEvent() {
  return {
    type: 'rc-post-message-request',
    requestId: 'e2e-appointment-edit-request',
    path: '/custom-button-click',
    body: {
      button: {
        id: 'appointmentEditPage',
        type: 'submit',
        formData: e2eAppointmentFormData({
          title: 'Updated E2E appointment',
          status: 'tentative',
        }),
      },
    },
  };
}

function e2eAppointmentStatusEvent(actionId, requestId) {
  return {
    type: 'rc-post-message-request',
    requestId,
    path: '/custom-button-click',
    body: {
      button: {
        id: `${actionId}-e2e-appt-1-action`,
        formData: {
          returnTab: 'upcoming',
          returnSearch: '',
          returnFilter: 'All',
        },
      },
    },
  };
}

function e2eManualCallLogFormEvent() {
  const event = e2eCallLogEvent();
  return {
    ...event,
    requestId: 'e2e-manual-call-log-request',
    body: {
      ...event.body,
      triggerType: 'logForm',
      call: {
        ...event.body.call,
        sessionId: 'e2e-manual-session-1',
        telephonySessionId: 'e2e-manual-telephony-1',
      },
      formData: {
        triggerType: 'createLog',
        contact: 'e2e-contact-1',
        contactType: 'Lead',
        contactName: 'E2E Caller',
        newContactName: '',
        newContactType: '',
        activityTitle: 'Manual follow-up call',
        note: 'Manual call note',
      },
    },
  };
}

function e2eCreateContactCallLogFormEvent() {
  const event = e2eManualCallLogFormEvent();
  return {
    ...event,
    requestId: 'e2e-create-contact-call-log-request',
    body: {
      ...event.body,
      call: {
        ...event.body.call,
        sessionId: 'e2e-create-contact-session-1',
        telephonySessionId: 'e2e-create-contact-telephony-1',
      },
      formData: {
        ...event.body.formData,
        contact: 'createNewContact',
        contactType: '',
        contactName: '',
        newContactName: 'Created E2E Contact',
        newContactType: 'Lead',
        activityTitle: 'Call with created contact',
        note: 'Create contact while logging',
      },
    },
  };
}

function e2ePendingRecordingCallLogEvent() {
  const event = e2eCallLogEvent();
  return {
    ...event,
    requestId: 'e2e-pending-recording-call-log-request',
    body: {
      ...event.body,
      call: {
        ...event.body.call,
        sessionId: 'e2e-pending-recording-session-1',
        telephonySessionId: 'e2e-pending-recording-telephony-1',
      },
    },
  };
}

function e2eMessageLogEvent() {
  return {
    type: 'rc-post-message-request',
    requestId: 'e2e-message-log-request',
    path: '/messageLogger',
    body: {
      triggerType: 'auto',
      redirect: false,
      conversation: {
        conversationId: 'e2e-conversation-1',
        conversationLogId: 'e2e-conversation-log-1',
        type: 'SMS',
        messages: [
          {
            id: 'e2e-message-1',
            creationTime: '2026-07-06T07:05:00Z',
            direction: 'Inbound',
            attachments: [],
          },
        ],
        correspondents: [
          {
            phoneNumber: '+16505550100',
            name: 'Jane Caller',
          },
        ],
      },
    },
  };
}

function e2eManualMessageLogFormEvent() {
  const event = e2eMessageLogEvent();
  return {
    ...event,
    requestId: 'e2e-manual-message-log-request',
    body: {
      ...event.body,
      triggerType: 'logForm',
      formData: {
        contact: 'e2e-contact-1',
        contactType: 'Lead',
        contactName: 'E2E Caller',
        newContactName: '',
        newContactType: '',
      },
    },
  };
}

function e2eContactSearchButtonEvent() {
  return {
    type: 'rc-post-message-request',
    requestId: 'e2e-contact-search-request',
    path: '/custom-button-click',
    body: {
      button: {
        id: 'contactSearchAdapterButtonCallLog',
        type: 'button',
        formData: {
          contactNameToSearch: 'Alex Search',
          contactPhoneNumber: '+16505550100',
        },
      },
    },
  };
}

function e2eContactSearchSelectionEvent() {
  return {
    type: 'rc-post-message-request',
    requestId: 'e2e-contact-search-selection-request',
    path: '/customizedPage/inputChanged',
    body: {
      keys: ['contactList'],
      page: {
        id: 'contactSearchResultCallLog',
        formData: {
          contactInfo: [
            {
              id: 'e2e-search-contact-1',
              type: 'Contact',
              name: 'Alex Search',
              isNewContact: true,
            },
          ],
        },
      },
      formData: {
        contactList: 'e2e-search-contact-1',
        contactPhoneNumber: '+16505550100',
      },
    },
  };
}

function e2eScheduleSubmitEvent() {
  return {
    type: 'rc-post-message-request',
    requestId: 'e2e-schedule-submit-request',
    path: '/custom-button-click',
    body: {
      page: {
        id: 'c2dSchedulePage',
      },
      formData: {
        phone: '+16505550100',
        contact: 'e2e-contact-1',
        note: 'Call later from E2E',
        callbackDateTime: '2026-07-07T10:00:00Z',
      },
    },
  };
}

function e2eExistingCallLogEvent() {
  const event = e2eCallLogEvent();
  return {
    ...event,
    requestId: 'e2e-existing-call-log-request',
    body: {
      ...event.body,
      call: {
        ...event.body.call,
        sessionId: 'e2e-existing-session-1',
        telephonySessionId: 'e2e-existing-telephony-1',
        duration: 120,
        recording: {
          link: 'https://recordings.example/recording-1',
          contentUri: 'https://recordings.example/content/recording-1',
        },
      },
    },
  };
}

async function seedCallLoggerState(extension, serverOrigin, overrides = {}) {
  const state = {
    ...defaultExtensionState,
    customCrmManifest: e2eCallLogManifest(serverOrigin),
    'platform-info': {
      platformName: 'salesforce',
      hostname: '127.0.0.1',
    },
    rcUnifiedCrmExtJwt: 'e2e-crm-jwt',
    crmAuthed: true,
    rcUserInfo: {
      rcAccountId: 'e2e-account',
      rcExtensionId: 'e2e-hashed-extension',
    },
    userSettings: {
      ...defaultExtensionState.userSettings,
      autoLogCall: {
        value: true,
      },
      allowExtensionNumberLogging: {
        value: true,
      },
    },
    ...overrides,
  };
  await seedExtensionStorage(extension, state);
  return state;
}

async function seedMessageLoggerState(extension, serverOrigin, overrides = {}) {
  const state = {
    ...defaultExtensionState,
    customCrmManifest: e2eCallLogManifest(serverOrigin),
    'platform-info': {
      platformName: 'salesforce',
      hostname: '127.0.0.1',
    },
    rcUnifiedCrmExtJwt: 'e2e-crm-jwt',
    crmAuthed: true,
    userSettings: {
      ...defaultExtensionState.userSettings,
      autoLogSMS: {
        value: true,
      },
      messageAutoPopup: {
        value: false,
      },
    },
    ...overrides,
  };
  await seedExtensionStorage(extension, state);
  return state;
}

async function seedOAuthState(extension, serverOrigin, overrides = {}) {
  const state = {
    ...defaultExtensionState,
    customCrmManifest: e2eCallLogManifest(serverOrigin),
    'platform-info': {
      platformName: 'salesforce',
      hostname: '127.0.0.1',
    },
    crmAuthed: false,
    rcUserInfo: {
      rcAccountId: 'e2e-account',
      rcExtensionId: 'e2e-hashed-extension',
    },
    userSettings: {
      ...defaultExtensionState.userSettings,
      showCalldownTab: {
        value: false,
      },
      showUserReportTab: {
        value: false,
      },
      showAppointmentsTab: {
        value: false,
      },
      serverSideLogging: {
        enable: false,
      },
    },
    ...overrides,
  };
  await seedExtensionStorage(extension, state);
  return state;
}

async function seedAppointmentState(extension, serverOrigin, overrides = {}) {
  const state = {
    ...defaultExtensionState,
    customCrmManifest: e2eAppointmentManifest(serverOrigin),
    'platform-info': {
      platformName: 'salesforce',
      hostname: '127.0.0.1',
    },
    rcUnifiedCrmExtJwt: 'e2e-crm-jwt',
    crmAuthed: true,
    userSettings: {
      ...defaultExtensionState.userSettings,
      showAppointmentsTab: {
        value: true,
      },
    },
    ...overrides,
  };
  await seedExtensionStorage(extension, state);
  return state;
}

async function refreshExtensionStateInPopup(popupPage, state) {
  await popupPage.evaluate(async (nextState) => {
    await chrome.storage.local.set(nextState);
  }, state);
}

const jointCallNotes = {
  POST: 'Joint test initial call note',
  PATCH: 'Joint test updated call note',
};

function jointActivityNoteMatches({ method, note }: JointSnapshot['activities'][number]) {
  return note.includes(jointCallNotes[method]);
}

function readJointRequestDetails(request: Request, url: URL) {
  const method = request.method();
  if (method === 'GET') {
    return { sessionId: url.searchParams.get('sessionIds') ?? undefined };
  }
  let payload;
  try {
    payload = request.postDataJSON();
  } catch {
    return { hasReadableBody: false };
  }
  const call = payload?.logInfo ?? payload;
  return {
    sessionId: call?.sessionId,
    telephonySessionId: call?.telephonySessionId,
    duration: call?.duration,
    hasNote: typeof payload?.note === 'string' && payload.note.length > 0,
  };
}

async function readJointServerTrace(response: Response) {
  const payload = await response.json().catch(() => null);
  const debug = payload?._debug;
  if (typeof debug?.requestId === 'string' && Array.isArray(debug.sum)) {
    return {
      requestId: debug.requestId,
      actions: debug.sum.map((entry) => entry.method).filter((name) => typeof name === 'string'),
    };
  }
}

test('creates and updates the same Pipedrive call log through the server @joint', async ({}, testInfo) => {
  const sessionId = 'e2e-joint-pipedrive-session';
  const telephonySessionId = 'e2e-joint-pipedrive-telephony';
  const storageKey = `rc-crm-call-log-${sessionId}`;
  const started = performance.now();
  const timeline: Array<{ ms: number; event: string; details?: unknown }> = [];
  const record = (event: string, details?: unknown) => {
    timeline.push({ ms: Math.round(performance.now() - started), event, details });
  };
  const traceServer = process.env.AC_JOINT_SERVER_TRACE === '1';
  const interactiveDebug = process.env.AC_JOINT_DEBUG === '1' && process.env.E2E_HEADLESS === '0';
  const pendingTraces: Promise<void>[] = [];
  let server: Awaited<ReturnType<typeof startJointServer>>;
  let extension: Awaited<ReturnType<typeof launchExtensionContext>>;
  let snapshot: JointSnapshot;

  try {
    server = await startJointServer();
    record('server ready', { platform: server.platform });
    extension = await launchExtensionContext();
    record('extension loaded');
    if (traceServer) {
      await extension.context.route(
        (url) => url.origin === server.origin && url.pathname === '/callLog',
        async (route) => route.continue({ headers: { ...await route.request().allHeaders(), 'is-debug': 'true' } }),
      );
    }
    const browserRequests = new Map<Request, { requestNumber: number; method: string; path: string }>();
    extension.context.on('request', (request) => {
      const url = new URL(request.url());
      if (url.origin !== server.origin || !['/callLog', '/contact'].includes(url.pathname)) return;
      const summary = { requestNumber: browserRequests.size + 1, method: request.method(), path: url.pathname };
      browserRequests.set(request, summary);
      record('browser request', { ...summary, ...readJointRequestDetails(request, url) });
    });
    extension.context.on('response', (response) => {
      const summary = browserRequests.get(response.request());
      if (!summary) return;
      const details = { ...summary, status: response.status(), serverTrace: undefined };
      record('browser response', details);
      if (traceServer && summary.path === '/callLog') {
        pendingTraces.push(readJointServerTrace(response).then((trace) => {
          details.serverTrace = trace;
        }));
      }
    });
    extension.context.on('requestfailed', (request) => {
      const summary = browserRequests.get(request);
      if (summary) record('browser request failed', summary);
    });

    const state = await seedCallLoggerState(extension, server.origin, {
      customCrmManifest: e2eCallLogManifest(server.origin, {
        name: server.platform,
        displayName: 'Pipedrive',
        contactTypes: [{ value: 'contact', display: 'Contact' }],
      }),
      'platform-info': { platformName: server.platform, hostname: '127.0.0.1' },
      rcUnifiedCrmExtJwt: server.token,
      rcUserInfo: { rcAccountId: server.accountId, rcExtensionId: server.hashedExtensionId },
    });
    const popupPage = await openPopupPage(extension);
    await refreshExtensionStateInPopup(popupPage, state);
    if (interactiveDebug) {
      test.setTimeout(0);
      await popupPage.pause();
    }

    const baseEvent = e2eCallLogEvent();
    async function sendCallLogEvent(method: 'POST' | 'PATCH', duration: number) {
      const event = {
        ...baseEvent,
        requestId: `e2e-joint-call-${method.toLowerCase()}`,
        body: {
          ...baseEvent.body,
          call: { ...baseEvent.body.call, sessionId, telephonySessionId, duration },
        },
      };
      await refreshExtensionStateInPopup(popupPage, { [sessionId]: jointCallNotes[method] });
      record('fixture event', { requestId: event.requestId, sessionId, telephonySessionId, duration });
      const [response] = await Promise.all([
        popupPage.waitForResponse((candidate) => {
          const request = candidate.request();
          const url = new URL(request.url());
          return url.origin === server.origin && url.pathname === '/callLog' && request.method() === method;
        }, { timeout: interactiveDebug ? 0 : 15_000 }),
        popupPage.evaluate((message) => window.postMessage(message, '*'), event),
      ]);
      expect(response.status()).toBe(200);
      const { successful, logId } = await response.json();
      record('mutation result', { method, successful, logId });
      expect(successful).toBe(true);
      expect(logId).toBeTruthy();
      return logId;
    }

    const createdId = await test.step('Create the call log and verify extension storage', async () => {
      const logId = await sendCallLogEvent('POST', 90);
      await expect.poll(async () => (await readExtensionStorage(extension, [storageKey]))[storageKey]?.logId, {
        timeout: interactiveDebug ? 0 : 15_000,
      }).toBe(logId);
      record('extension stored log ID', { logId });
      return String(logId);
    });
    await test.step('Update the same Pipedrive activity and verify persistence', async () => {
      const updatedId = await sendCallLogEvent('PATCH', 120);
      expect(String(updatedId)).toBe(createdId);
      const storage = await readExtensionStorage(extension, [storageKey]);
      expect(String(storage[storageKey]?.logId)).toBe(createdId);

      snapshot = await server.snapshot();
      expect(snapshot.records).toEqual([{ sessionId, telephonySessionId, logId: createdId }]);
      expect(snapshot.activities.map(activity => ({
        method: activity.method, id: activity.id, expectedNote: jointActivityNoteMatches(activity),
      }))).toEqual([
        { method: 'POST', id: createdId, expectedNote: true },
        { method: 'PATCH', id: createdId, expectedNote: true },
      ]);
      expect(snapshot.requests.filter(({ method }) => method !== 'GET')).toEqual([
        expect.objectContaining({ method: 'POST', status: 200, sessionId, successful: true, logId: createdId }),
        expect.objectContaining({ method: 'PATCH', status: 200, sessionId, successful: true, logId: createdId }),
      ]);
    });
  } finally {
    try {
      await Promise.all(pendingTraces);
      if (server && !snapshot) snapshot = await server.snapshot().catch(() => undefined);
      if (snapshot) {
        record('server snapshot', {
          requests: snapshot.requests,
          records: snapshot.records,
          activities: snapshot.activities.map(activity => ({
            method: activity.method,
            id: activity.id,
            expectedNote: jointActivityNoteMatches(activity),
          })),
        });
      } else if (server) {
        record('server snapshot unavailable');
      }
      const timelinePath = testInfo.outputPath('joint-timeline.json');
      await writeFile(timelinePath, `${JSON.stringify({
        revisions: JSON.parse(process.env.AC_JOINT_REVISIONS ?? 'null'),
        serverTrace: traceServer,
        timeline,
      }, null, 2)}\n`, 'utf8');
      await testInfo.attach('joint-timeline.json', {
        path: timelinePath,
        contentType: 'application/json',
      });
    } finally {
      await Promise.all([extension?.close(), server?.close()]);
    }
  }
});

test.describe('App Connect extension smoke', () => {
  let server;
  let extension;

  test.beforeAll(async () => {
    server = await startFixtureServer();
  });

  test.afterAll(async () => {
    await server?.close();
  });

  test.beforeEach(async () => {
    server.clearRequests();
    server.setUserSettings();
    extension = await launchExtensionContext();
    await seedExtensionStorage(extension, defaultExtensionState);
  });

  test.afterEach(async () => {
    await extension?.close();
  });

  test('injects the content experience and opens the extension popup from quick access', async () => {
    const page = await extension.context.newPage();

    await page.goto(`${server.origin}/contact/123`);

    const quickAccessButton = page.locator('#rc-crm-extension-quick-access-button button').first();
    await expect(quickAccessButton).toBeVisible();
    await expect(page.locator('#contact-phone')).toContainText('+1 (650) 555-0100');

    const popupPagePromise = extension.context.waitForEvent('page');
    await quickAccessButton.click();
    const popupPage = await popupPagePromise;

    await expect.poll(() => popupPage.url()).toContain(`chrome-extension://${extension.extensionId}/popup.html`);
    await expect.poll(async () => {
      const { popupWindowId } = await readExtensionStorage(extension, ['popupWindowId']);
      return typeof popupWindowId;
    }).toBe('number');
  });

  test('honors quick-access URL whitelist settings', async () => {
    await seedExtensionStorage(extension, {
      ...defaultExtensionState,
      allowEmbeddingForAllPages: false,
      'platform-info': {
        platformName: 'salesforce',
        hostname: '127.0.0.1',
      },
      customCrmManifest: {
        platforms: {
          salesforce: {
            embedUrls: ['*allowed*'],
          },
        },
      },
      userSettings: {
        ...defaultExtensionState.userSettings,
        quickAccessButtonEmbedMode: {
          value: 'whitelist',
        },
        quickAccessButtonUrls: {
          value: ['*allowed*'],
        },
      },
    });

    const blockedPage = await extension.context.newPage();
    await blockedPage.goto(`${server.origin}/blocked/contact/123`);
    await expect(blockedPage.locator('#rc-crm-extension-quick-access-button button')).toHaveCount(0);

    const allowedPage = await extension.context.newPage();
    await allowedPage.goto(`${server.origin}/allowed/contact/123`);
    await expect(allowedPage.locator('#rc-crm-extension-quick-access-button button').first()).toBeVisible();
  });

  test('opens the popup and caches click-to-dial intent from a local page', async () => {
    const page = await extension.context.newPage();

    await page.goto(`${server.origin}/contact/123`);
    await expect(page.locator('#contact-phone')).toContainText('+1 (650) 555-0100');

    const callButton = await showClickToDialWidgetForPhone(page);

    const popupPagePromise = extension.context.waitForEvent('page');
    await callButton.click();
    const popupPage = await popupPagePromise;

    await expect.poll(() => popupPage.url()).toContain(`chrome-extension://${extension.extensionId}/popup.html`);
    await expect.poll(async () => sendExtensionMessage(extension, { type: 'checkForClickToXCache' })).toMatchObject({
      type: 'c2d',
      phoneNumber: '+16505550100',
    });
  });

  test('reuses the existing popup and forwards the latest click-to-dial intent', async () => {
    const popupPage = await openPopupPage(extension);
    await registerPopupWindowForRuntimeMessages(popupPage);
    await installWidgetMessageCapture(popupPage);
    const popupPageCount = () => extension.context.pages()
      .filter((page) => page.url().includes(`chrome-extension://${extension.extensionId}/popup.html`))
      .length;
    const popupCountBefore = popupPageCount();

    await popupPage.evaluate(async () => {
      await chrome.runtime.sendMessage({ type: 'c2d', phoneNumber: '+16505550100' });
      await chrome.runtime.sendMessage({ type: 'c2d', phoneNumber: '+16505550199' });
    });

    await expect.poll(() => getWidgetMessages(popupPage)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        message: {
          type: 'rc-adapter-new-call',
          phoneNumber: '+16505550100',
          toCall: true,
        },
        targetOrigin: '*',
      }),
      expect.objectContaining({
        message: {
          type: 'rc-adapter-new-call',
          phoneNumber: '+16505550199',
          toCall: true,
        },
        targetOrigin: '*',
      }),
    ]));
    const callMessages = (await getWidgetMessages(popupPage))
      .filter(({ message }) => message.type === 'rc-adapter-new-call');
    expect(callMessages.at(-1).message.phoneNumber).toBe('+16505550199');
    expect(popupPageCount()).toBe(popupCountBefore);
    await expect.poll(async () => popupPage.evaluate(async () => {
      const cached = await chrome.runtime.sendMessage({ type: 'checkForClickToXCache' });
      return cached ?? null;
    })).toBeNull();
  });

  test('keeps the in-call note button above the dialer and opens the note drawer', async () => {
    const serverSideLogging = { enable: true, loggingLevel: 'Account' };
    server.setUserSettings({ serverSideLogging });
    const state = await seedCallLoggerState(extension, server.origin, {
      userSettings: { ...defaultExtensionState.userSettings, serverSideLogging },
    });
    const popupPage = await openPopupPage(extension);
    await popupPage.setViewportSize({ width: 400, height: 600 });
    await refreshExtensionStateInPopup(popupPage, state);

    await popupPage.evaluate(() => {
      window.postMessage({ type: 'rc-server-side-logging-enabled', enabled: true }, '*');
      window.postMessage({
        type: 'rc-active-call-notify',
        call: {
          telephonyStatus: 'CallConnected',
          direction: 'Outbound',
          source: 'Phone',
          sessionId: 'e2e-active-note-session',
          telephonySessionId: 'e2e-active-note-telephony',
          from: { phoneNumber: '+16505550200' },
          to: { phoneNumber: '+16505550100' },
        },
      }, '*');
    });

    const noteButton = popupPage.locator('#react-container button').first();
    await expect(noteButton).toBeVisible();
    await noteButton.click({ timeout: 5000 });
    await expect(popupPage.getByLabel('Note', { exact: true })).toBeVisible();
    await popupPage.getByLabel('Note', { exact: true }).fill('Notes taken during the call');
    await expect.poll(async () => (
      await readExtensionStorage(extension, ['e2e-active-note-session'])
    )['e2e-active-note-session']).toBe('Notes taken during the call');
  });

  test('authenticates expandable note lookups from the standalone root bundle', async () => {
    const state = await seedCallLoggerState(extension, server.origin);
    const popupPage = await openPopupPage(extension);
    await popupPage.setViewportSize({ width: 400, height: 600 });
    await refreshExtensionStateInPopup(popupPage, state);
    await installWidgetMessageCapture(popupPage);
    await extension.context.route(`${server.origin}/callLog?**`, (route) => {
      if (route.request().headers().authorization !== `Bearer ${state.rcUnifiedCrmExtJwt}`) {
        return route.fulfill({ status: 400, body: 'Please go to Settings and authorize CRM platform' });
      }
      return route.continue();
    });

    await popupPage.evaluate(() => {
      window.postMessage({
        type: 'rc-active-call-notify',
        call: {
          telephonyStatus: 'CallConnected',
          direction: 'Outbound',
          source: 'Phone',
          sessionId: 'e2e-active-note-session',
          telephonySessionId: 'e2e-active-note-telephony',
          from: { phoneNumber: '+16505550200' },
          to: { phoneNumber: '+16505550100' },
        },
      }, '*');
    });

    const noteButton = popupPage.locator('#react-container button').first();
    await expect(noteButton).toBeVisible();
    const [response] = await Promise.all([
      popupPage.waitForResponse((response) => new URL(response.url()).pathname === '/callLog'),
      noteButton.click({ timeout: 5000 }),
    ]);
    expect(response.request().headers().authorization).toBe(`Bearer ${state.rcUnifiedCrmExtJwt}`);
    expect(response.status()).toBe(200);
    await expect.poll(() => getWidgetMessages(popupPage)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        message: { type: 'rc-adapter-navigate-to', path: '/log/call/e2e-active-note-session?source=Phone' },
      }),
    ]));
  });

  test('logs an inbound call through the popup call logger flow', async () => {
    const state = await seedCallLoggerState(extension, server.origin);
    const popupPage = await openPopupPage(extension);
    await refreshExtensionStateInPopup(popupPage, state);

    await popupPage.evaluate((event) => window.postMessage(event, '*'), e2eCallLogEvent());

    await expect.poll(() => server.requests.find((request) => (
      request.method === 'POST' && request.path === '/callLog'
    ))).toBeTruthy();

    const callLogRequest = server.requests.find((request) => (
      request.method === 'POST' && request.path === '/callLog'
    ));
    expect(callLogRequest.body).toMatchObject({
      contactId: 'e2e-contact-1',
      contactType: 'Lead',
      contactName: 'E2E Caller',
      note: '',
      logInfo: {
        sessionId: 'e2e-session-1',
        telephonySessionId: 'e2e-telephony-1',
        direction: 'Inbound',
        from: {
          phoneNumber: '+16505550100',
        },
      },
      extensionNumber: '101',
      hashedExtensionId: 'e2e-hashed-extension',
    });
    expect(callLogRequest.body.logInfo.customSubject).toBe('Inbound Call from E2E Caller');

    await expect.poll(async () => {
      const storage = await readExtensionStorage(extension, ['rc-crm-call-log-e2e-session-1']);
      return storage['rc-crm-call-log-e2e-session-1'];
    }).toMatchObject({
      contact: {
        id: 'e2e-contact-1',
      },
      logId: 'e2e-call-log-1',
    });
  });

  test('updates an existing inbound call log instead of creating a duplicate', async () => {
    const state = await seedCallLoggerState(extension, server.origin, {
      'e2e-existing-session-1': 'Cached update note',
    });
    const popupPage = await openPopupPage(extension);
    await refreshExtensionStateInPopup(popupPage, state);

    await popupPage.evaluate((event) => window.postMessage(event, '*'), e2eExistingCallLogEvent());

    await expect.poll(() => server.requests.find((request) => (
      request.method === 'PATCH' && request.path === '/callLog'
    ))).toBeTruthy();
    expect(server.requests.find((request) => (
      request.method === 'POST' && request.path === '/callLog'
    ))).toBeUndefined();

    const updateRequest = server.requests.find((request) => (
      request.method === 'PATCH' && request.path === '/callLog'
    ));
    expect(updateRequest.body).toMatchObject({
      sessionId: 'e2e-existing-session-1',
      telephonySessionId: 'e2e-existing-telephony-1',
      note: 'Cached update note',
      recordingLink: 'https://recordings.example/recording-1',
      recordingDownloadLink: 'https://recordings.example/content/recording-1?accessToken=e2e-rc-access-token',
      duration: 120,
      direction: 'Inbound',
      extensionNumber: '101',
      hashedExtensionId: 'e2e-hashed-extension',
    });
  });

  test('uses a pending recording placeholder when creating a call log', async () => {
    const pendingRecording = {
      link: '(pending...)',
      contentUri: 'https://recordings.example/pending/recording-1',
      status: 'pending',
    };
    const state = await seedCallLoggerState(extension, server.origin, {
      'rec-link-e2e-pending-recording-session-1': pendingRecording,
    });
    const popupPage = await openPopupPage(extension);
    await refreshExtensionStateInPopup(popupPage, state);

    await popupPage.evaluate((event) => window.postMessage(event, '*'), e2ePendingRecordingCallLogEvent());

    await expect.poll(() => server.requests.find((request) => (
      request.method === 'POST'
      && request.path === '/callLog'
      && request.body?.logInfo?.sessionId === 'e2e-pending-recording-session-1'
    ))).toBeTruthy();

    const callLogRequest = server.requests.find((request) => (
      request.method === 'POST'
      && request.path === '/callLog'
      && request.body?.logInfo?.sessionId === 'e2e-pending-recording-session-1'
    ));
    expect(callLogRequest.body.logInfo.recording).toMatchObject(pendingRecording);
    expect(callLogRequest.body).toMatchObject({
      contactId: 'e2e-contact-1',
      contactType: 'Lead',
      contactName: 'E2E Caller',
    });
  });

  test('submits a manual call log form through the popup call logger flow', async () => {
    const state = await seedCallLoggerState(extension, server.origin);
    const popupPage = await openPopupPage(extension);
    await refreshExtensionStateInPopup(popupPage, state);

    await popupPage.evaluate((event) => window.postMessage(event, '*'), e2eManualCallLogFormEvent());

    await expect.poll(() => server.requests.find((request) => (
      request.method === 'POST'
      && request.path === '/callLog'
      && request.body?.logInfo?.sessionId === 'e2e-manual-session-1'
    ))).toBeTruthy();

    const callLogRequest = server.requests.find((request) => (
      request.method === 'POST'
      && request.path === '/callLog'
      && request.body?.logInfo?.sessionId === 'e2e-manual-session-1'
    ));
    expect(callLogRequest.body).toMatchObject({
      contactId: 'e2e-contact-1',
      contactType: 'Lead',
      contactName: 'E2E Caller',
      note: 'Manual call note',
      logInfo: {
        sessionId: 'e2e-manual-session-1',
        telephonySessionId: 'e2e-manual-telephony-1',
        customSubject: 'Manual follow-up call',
      },
      extensionNumber: '101',
      hashedExtensionId: 'e2e-hashed-extension',
    });

    await expect.poll(async () => {
      const storage = await readExtensionStorage(extension, ['rc-crm-call-log-e2e-manual-session-1']);
      return storage['rc-crm-call-log-e2e-manual-session-1'];
    }).toMatchObject({
      contact: {
        id: 'e2e-contact-1',
      },
      logId: 'e2e-call-log-1',
    });
  });

  test('creates a new contact before submitting a manual call log', async () => {
    const state = await seedCallLoggerState(extension, server.origin);
    const popupPage = await openPopupPage(extension);
    await refreshExtensionStateInPopup(popupPage, state);

    await popupPage.evaluate((event) => window.postMessage(event, '*'), e2eCreateContactCallLogFormEvent());

    await expect.poll(() => server.requests.find((request) => (
      request.method === 'POST' && request.path === '/contact'
    ))).toBeTruthy();
    await expect.poll(() => server.requests.find((request) => (
      request.method === 'POST'
      && request.path === '/callLog'
      && request.body?.logInfo?.sessionId === 'e2e-create-contact-session-1'
    ))).toBeTruthy();

    const contactRequestIndex = server.requests.findIndex((request) => (
      request.method === 'POST' && request.path === '/contact'
    ));
    const callLogRequestIndex = server.requests.findIndex((request) => (
      request.method === 'POST'
      && request.path === '/callLog'
      && request.body?.logInfo?.sessionId === 'e2e-create-contact-session-1'
    ));
    expect(contactRequestIndex).toBeGreaterThanOrEqual(0);
    expect(callLogRequestIndex).toBeGreaterThan(contactRequestIndex);

    const contactRequest = server.requests[contactRequestIndex];
    expect(contactRequest.body).toMatchObject({
      phoneNumber: '+16505550100',
      newContactName: 'Created E2E Contact',
      newContactType: 'Lead',
    });

    const callLogRequest = server.requests[callLogRequestIndex];
    expect(callLogRequest.body).toMatchObject({
      contactId: 'e2e-created-contact-1',
      contactType: 'Lead',
      contactName: 'Created E2E Contact',
      note: 'Create contact while logging',
      logInfo: {
        sessionId: 'e2e-create-contact-session-1',
        customSubject: 'Call with created contact',
      },
    });

    await expect.poll(async () => {
      const storage = await readExtensionStorage(extension, [
        'tempContactMatchTask-+16505550100',
        'rc-crm-call-log-e2e-create-contact-session-1',
      ]);
      return storage;
    }).toMatchObject({
      'tempContactMatchTask-+16505550100': [
        {
          id: 'e2e-created-contact-1',
          name: 'Created E2E Contact',
          type: 'Lead',
        },
      ],
      'rc-crm-call-log-e2e-create-contact-session-1': {
        contact: {
          id: 'e2e-created-contact-1',
        },
        logId: 'e2e-call-log-1',
      },
    });
  });

  test('searches for a contact and writes the selected contact back to the call log form', async () => {
    const state = await seedCallLoggerState(extension, server.origin, {
      cacheLogPageData: {
        id: 'e2e-search-session-1',
        manifest: e2eCallLogManifest(server.origin),
        logType: 'Call',
        triggerType: 'createLog',
        platformName: 'salesforce',
        direction: 'Inbound',
        source: 'Phone',
        contactPhoneNumber: '+16505550100',
        logInfo: {},
        contactInfo: [
          {
            id: 'e2e-contact-1',
            type: 'Lead',
            name: 'E2E Caller',
          },
        ],
      },
    });
    const popupPage = await openPopupPage(extension);
    await refreshExtensionStateInPopup(popupPage, state);
    await installWidgetMessageCapture(popupPage);

    await popupPage.evaluate((event) => window.postMessage(event, '*'), e2eContactSearchButtonEvent());

    await expect.poll(() => server.requests.find((request) => (
      request.method === 'GET' && request.path === '/custom/contact/search'
    ))).toBeTruthy();
    await expect.poll(() => getWidgetMessages(popupPage)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        message: expect.objectContaining({
          type: 'rc-adapter-register-customized-page',
          page: expect.objectContaining({
            id: 'contactSearchResultCallLog',
          }),
        }),
      }),
      expect.objectContaining({
        message: {
          type: 'rc-adapter-navigate-to',
          path: '/customized/contactSearchResultCallLog',
        },
        targetOrigin: '*',
      }),
    ]));

    await popupPage.evaluate((event) => window.postMessage(event, '*'), e2eContactSearchSelectionEvent());

    await expect.poll(async () => {
      const storage = await readExtensionStorage(extension, [
        'rc-crm-search-contact-+16505550100',
      ]);
      return storage['rc-crm-search-contact-+16505550100'];
    }).toEqual([
      {
        id: 'e2e-search-contact-1',
        type: 'Contact',
        name: 'Alex Search',
      },
    ]);
    await expect.poll(() => getWidgetMessages(popupPage)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        message: {
          type: 'rc-adapter-trigger-contact-match',
          phoneNumbers: ['+16505550100'],
        },
        targetOrigin: '*',
      }),
      expect.objectContaining({
        message: expect.objectContaining({
          type: 'rc-adapter-update-call-log-page',
          page: expect.objectContaining({
            formData: expect.objectContaining({
              contact: 'e2e-search-contact-1',
              contactType: 'Contact',
              contactName: 'Alex Search',
              returnToHistoryPage: true,
            }),
          }),
        }),
      }),
      expect.objectContaining({
        message: {
          type: 'rc-adapter-navigate-to',
          path: '/log/call/e2e-search-session-1?source=Phone',
        },
        targetOrigin: '*',
      }),
    ]));
  });

  test('auto logs an SMS message through the popup message logger flow', async () => {
    const state = await seedMessageLoggerState(extension, server.origin);
    const popupPage = await openPopupPage(extension);
    await refreshExtensionStateInPopup(popupPage, state);

    await popupPage.evaluate((event) => window.postMessage(event, '*'), e2eMessageLogEvent());

    await expect.poll(() => server.requests.find((request) => (
      request.method === 'POST' && request.path === '/messageLog'
    ))).toBeTruthy();

    const messageLogRequest = server.requests.find((request) => (
      request.method === 'POST' && request.path === '/messageLog'
    ));
    expect(messageLogRequest.body).toMatchObject({
      contactId: 'e2e-contact-1',
      contactType: 'Lead',
      contactName: 'E2E Caller',
      additionalSubmission: {},
      overridingFormat: [],
      logInfo: {
        conversationId: 'e2e-conversation-1',
        conversationLogId: 'e2e-conversation-log-1',
        type: 'SMS',
        correspondents: [
          {
            phoneNumber: '+16505550100',
          },
        ],
        messages: [
          {
            direction: 'Inbound',
            attachments: [],
          },
        ],
      },
    });

    await expect.poll(async () => {
      const storage = await readExtensionStorage(extension, [
        'rc-crm-conversation-pref-e2e-conversation-log-1',
        'rc-crm-conversation-log-e2e-conversation-log-1',
      ]);
      return storage;
    }).toMatchObject({
      'rc-crm-conversation-pref-e2e-conversation-log-1': {
        contact: {
          id: 'e2e-contact-1',
          type: 'Lead',
          name: 'E2E Caller',
        },
        additionalSubmission: {},
      },
      'rc-crm-conversation-log-e2e-conversation-log-1': {
        logged: true,
      },
    });
  });

  test('submits a manual message log form through the popup message logger flow', async () => {
    const state = await seedMessageLoggerState(extension, server.origin);
    const popupPage = await openPopupPage(extension);
    await refreshExtensionStateInPopup(popupPage, state);

    await popupPage.evaluate((event) => window.postMessage(event, '*'), e2eManualMessageLogFormEvent());

    await expect.poll(() => server.requests.find((request) => (
      request.method === 'POST'
      && request.path === '/messageLog'
      && request.body?.logInfo?.conversationLogId === 'e2e-conversation-log-1'
    ))).toBeTruthy();

    const messageLogRequest = server.requests.find((request) => (
      request.method === 'POST'
      && request.path === '/messageLog'
      && request.body?.logInfo?.conversationLogId === 'e2e-conversation-log-1'
    ));
    expect(messageLogRequest.body).toMatchObject({
      contactId: 'e2e-contact-1',
      contactType: 'Lead',
      contactName: 'E2E Caller',
      additionalSubmission: {},
      overridingFormat: [],
      logInfo: {
        conversationId: 'e2e-conversation-1',
        conversationLogId: 'e2e-conversation-log-1',
        type: 'SMS',
      },
    });

    await expect.poll(async () => {
      const storage = await readExtensionStorage(extension, [
        'rc-crm-conversation-pref-e2e-conversation-log-1',
        'rc-crm-conversation-log-e2e-conversation-log-1',
      ]);
      return storage;
    }).toMatchObject({
      'rc-crm-conversation-pref-e2e-conversation-log-1': {
        contact: {
          id: 'e2e-contact-1',
          type: 'Lead',
          name: 'E2E Caller',
        },
      },
      'rc-crm-conversation-log-e2e-conversation-log-1': {
        logged: true,
      },
    });
  });

  test('opens C2SMS and schedules a callback from click-to-schedule intent', async () => {
    const state = await seedCallLoggerState(extension, server.origin, {
      userSettings: {
        ...defaultExtensionState.userSettings,
        showCalldownTab: {
          value: true,
        },
      },
    });
    const popupPage = await openPopupPage(extension);
    await refreshExtensionStateInPopup(popupPage, state);
    await registerPopupWindowForRuntimeMessages(popupPage);
    await installWidgetMessageCapture(popupPage);

    await sendExtensionMessage(extension, {
      type: 'c2sms',
      phoneNumber: '+16505550100',
    });

    await expect.poll(() => getWidgetMessages(popupPage)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        message: {
          type: 'rc-adapter-new-sms',
          phoneNumber: '+16505550100',
          conversation: true,
          recipient: {},
        },
        targetOrigin: '*',
      }),
    ]));

    await sendExtensionMessage(extension, {
      type: 'c2schedule',
      phoneNumber: '+16505550100',
    });

    await expect.poll(() => server.requests.find((request) => (
      request.method === 'GET' && request.path === '/contact'
    ))).toBeTruthy();
    await expect.poll(() => getWidgetMessages(popupPage)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        message: expect.objectContaining({
          type: 'rc-adapter-register-customized-page',
          page: expect.objectContaining({
            id: 'c2dSchedulePage',
            formData: expect.objectContaining({
              phone: '+16505550100',
              contact: 'e2e-contact-1',
            }),
          }),
        }),
        targetOrigin: '*',
      }),
      expect.objectContaining({
        message: {
          type: 'rc-adapter-navigate-to',
          path: '/customized/c2dSchedulePage',
        },
        targetOrigin: '*',
      }),
    ]));

    await popupPage.evaluate((event) => window.postMessage(event, '*'), e2eScheduleSubmitEvent());

    await expect.poll(() => server.requests.find((request) => (
      request.method === 'POST' && request.path === '/calldown'
    ))).toBeTruthy();
    const scheduleRequest = server.requests.find((request) => (
      request.method === 'POST' && request.path === '/calldown'
    ));
    expect(scheduleRequest.query).toMatchObject({
      rcAccountId: 'e2e-account',
    });
    expect(scheduleRequest.body).toMatchObject({
      phoneNumber: '+16505550100',
      scheduledAt: '2026-07-07T10:00:00Z',
      contactId: 'e2e-contact-1',
      note: 'Call later from E2E',
    });

    await expect.poll(async () => {
      const storage = await readExtensionStorage(extension, ['calldownContactCache']);
      return storage.calldownContactCache?.['e2e-contact-1'];
    }).toMatchObject({
      contactName: 'E2E Caller',
      phoneNumber: '+16505550100',
      contactType: 'Lead',
    });
  });

  test('creates, updates, confirms, and cancels appointments through the popup appointment flow', async () => {
    server.setUserSettings({
      showAppointmentsTab: {
        value: true,
      },
    });
    const state = await seedAppointmentState(extension, server.origin);
    server.clearRequests();
    const popupPage = await openPopupPage(extension);
    await refreshExtensionStateInPopup(popupPage, state);
    await installWidgetMessageCapture(popupPage);

    await expect.poll(() => ({
      downloaded: server.requests.some((request) => (
        request.method === 'GET' && request.path === '/user/settings'
      )),
      uploaded: server.requests.some((request) => (
        request.method === 'POST' && request.path === '/user/settings'
      )),
    })).toEqual({ downloaded: true, uploaded: true });
    await expect.poll(async () => {
      const storage = await readExtensionStorage(extension, ['userSettings']);
      return storage.userSettings?.showAppointmentsTab?.value;
    }).toBe(true);
    server.clearRequests();

    await popupPage.evaluate((event) => window.postMessage(event, '*'), e2eAppointmentCreateEvent());

    await expect.poll(() => server.requests.find((request) => (
      request.method === 'POST' && request.path === '/appointments'
    ))).toBeTruthy();
    const createRequest = server.requests.find((request) => (
      request.method === 'POST' && request.path === '/appointments'
    ));
    expect(createRequest.body).toEqual({ payload: {
      title: 'Created E2E appointment', summary: 'Appointment from extension E2E',
      contacts: [{ id: '2288275906', type: 'Lead' }], status: 'scheduled', durationMinutes: 45,
      startTimeUtc: await popupPage.evaluate(() => new Date('2026-07-08T09:00').toISOString()),
    } });
    await expect.poll(() => server.requests.some((request) => (
      request.method === 'GET' && request.path === '/appointments'
    ))).toBe(true);

    server.clearRequests();
    await popupPage.evaluate((event) => window.postMessage(event, '*'), e2eAppointmentEditEvent());

    await expect.poll(() => server.requests.find((request) => (
      request.method === 'PATCH' && request.path === '/appointments/e2e-appt-1'
    ))).toBeTruthy();
    const editRequest = server.requests.find((request) => (
      request.method === 'PATCH' && request.path === '/appointments/e2e-appt-1'
    ));
    expect(editRequest.body).toEqual({ patch: {
      title: 'Updated E2E appointment', summary: 'Appointment from extension E2E',
      contacts: [{ id: '2288275906', type: 'Lead' }], durationMinutes: 45,
      startTimeUtc: await popupPage.evaluate(() => new Date('2026-07-08T09:00').toISOString()),
    } });
    await expect.poll(() => server.requests.find(request => (
      request.method === 'POST' && request.path === '/appointments/e2e-appt-1/status'
    ))?.body).toEqual({ status: 'tentative' });
    await expect.poll(() => server.requests.some((request) => (
      request.method === 'GET' && request.path === '/appointments'
    ))).toBe(true);

    server.clearRequests();
    await popupPage.evaluate((event) => window.postMessage(event, '*'), e2eAppointmentStatusEvent(
      'appointmentConfirm',
      'e2e-appointment-confirm-request',
    ));

    await expect.poll(() => server.requests.some((request) => (
      request.method === 'POST' && request.path === '/appointments/e2e-appt-1/confirm'
    ))).toBe(true);
    await expect.poll(() => server.requests.some((request) => (
      request.method === 'GET' && request.path === '/appointments'
    ))).toBe(true);

    server.clearRequests();
    await popupPage.evaluate((event) => window.postMessage(event, '*'), e2eAppointmentStatusEvent(
      'appointmentCancel',
      'e2e-appointment-cancel-request',
    ));

    await expect.poll(() => server.requests.some((request) => (
      request.method === 'POST' && request.path === '/appointments/e2e-appt-1/cancel'
    ))).toBe(true);
    await expect.poll(() => getWidgetMessages(popupPage)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        message: expect.objectContaining({
          type: 'rc-adapter-register-customized-page',
          page: expect.objectContaining({ id: 'appointmentsPage' }),
        }),
      }),
    ]));
  });

  test('does not call CRM logging APIs when CRM auth is missing', async () => {
    const state = await seedCallLoggerState(extension, server.origin, {
      crmAuthed: false,
      rcUnifiedCrmExtJwt: null,
    });
    const popupPage = await openPopupPage(extension);
    await refreshExtensionStateInPopup(popupPage, state);
    const requestCountBeforeCallLogger = server.requests.length;

    await popupPage.evaluate((event) => window.postMessage(event, '*'), e2eCallLogEvent());
    await popupPage.waitForTimeout(1000);

    const callLoggerRequests = server.requests
      .slice(requestCountBeforeCallLogger)
      .filter((request) => request.path === '/contact' || request.path === '/callLog');
    expect(callLoggerRequests).toEqual([]);
  });

  test('completes a third-party OAuth callback and stores CRM auth state', async () => {
    const state = await seedOAuthState(extension, server.origin);
    const popupPage = await openPopupPage(extension);
    await refreshExtensionStateInPopup(popupPage, state);

    await sendExtensionMessage(extension, {
      type: 'oauthCallBack',
      platform: 'thirdParty',
      callbackUri: 'https://callback.example/crm?code=e2e-code&state=platform%3Dsalesforce',
    });

    await expect.poll(async () => {
      const storage = await readExtensionStorage(extension, [
        'rcUnifiedCrmExtJwt',
        'crmAuthed',
        'crmUserInfo',
        'userSettings',
      ]);
      return storage;
    }).toMatchObject({
      rcUnifiedCrmExtJwt: 'e2e-oauth-jwt',
      crmAuthed: true,
      crmUserInfo: {
        name: 'E2E CRM User',
      },
      userSettings: expect.objectContaining({
        showCalldownTab: {
          value: false,
        },
      }),
    });

    const oauthRequest = server.requests.find((request) => (
      request.method === 'GET' && request.path === '/oauth-callback'
    ));
    expect(oauthRequest.query).toMatchObject({
      callbackUri: 'https://callback.example/crm?code=e2e-code&state=platform%3Dsalesforce',
      hostname: '127.0.0.1',
      rcAccountId: 'e2e-account',
      rcExtensionId: 'e2e-extension',
      userEmail: 'agent@example.com',
    });
    await expect.poll(() => server.requests.some((request) => (
      request.method === 'GET' && request.path === '/admin/settings'
    ))).toBe(true);
    await expect.poll(() => server.requests.some((request) => (
      request.method === 'POST' && request.path === '/user/settings'
    ))).toBe(true);
  });
});
