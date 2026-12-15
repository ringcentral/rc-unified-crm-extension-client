import { writeFile } from 'node:fs/promises';
import { test, type Page, type Request, type Response } from '@playwright/test';
import { launchExtensionContext } from './extensionHarness';
import { startJointServer } from './jointServer';

type JointServer = Awaited<ReturnType<typeof startJointServer>>;
type JointExtension = Awaited<ReturnType<typeof launchExtensionContext>>;

export interface JointFixture {
  server: Omit<JointServer, 'close'>;
  extension: Omit<JointExtension, 'close'>;
  actionTimeout: number;
  pauseForDebug: (page: Page) => Promise<void>;
  record: (event: string, details?: Record<string, string | number | boolean | undefined>) => void;
}

function readJointRequestDetails(request: Request, url: URL) {
  if (request.method() === 'GET') {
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

export const jointTest = test.extend<{ joint: JointFixture; pipedriveCallActivityType?: string }>({
  pipedriveCallActivityType: [undefined, { option: true }],

  joint: async ({ pipedriveCallActivityType }, use, testInfo) => {
    const started = performance.now();
    const timeline: Array<{ ms: number; event: string; details?: unknown }> = [];
    const traceServer = process.env.AC_JOINT_SERVER_TRACE === '1';
    const interactiveDebug = process.env.AC_JOINT_DEBUG === '1' && process.env.E2E_HEADLESS === '0';
    const pendingTraces: Promise<void>[] = [];
    let server: JointServer;
    let extension: JointExtension;

    function record(event: string, details?: unknown) {
      timeline.push({ ms: Math.round(performance.now() - started), event, details });
    }

    async function pauseForDebug(page: Page) {
      if (interactiveDebug) {
        testInfo.setTimeout(0);
        await page.pause();
      }
    }

    try {
      server = await startJointServer({ pipedriveCallActivityType });
      record('server ready', { platform: server.platform, configuredActivityType: pipedriveCallActivityType });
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

      await use({ server, extension, actionTimeout: interactiveDebug ? 0 : 15_000, pauseForDebug, record });
    } finally {
      try {
        await Promise.all(pendingTraces);
        const snapshot = await server?.snapshot().catch(() => undefined);
        if (snapshot) {
          record('server snapshot', {
            requests: snapshot.requests,
            records: snapshot.records,
            activities: snapshot.activities.map(({ method, id, note, activityType }) => ({
              method, id, hasNote: Boolean(note), activityType,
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
  },
});
