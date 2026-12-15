import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const childEnvironmentKeys = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR']);

export interface JointSnapshot {
  requests: {
    method: 'GET' | 'POST' | 'PATCH';
    path: '/callLog';
    status: number;
    sessionId?: string;
    telephonySessionId?: string;
    successful?: boolean;
    logId?: string;
  }[];
  activities: { method: 'POST' | 'PATCH'; id: string; note: string; activityType?: string }[];
  records: { sessionId: string; telephonySessionId: string; logId: string }[];
}

type JointServerMessage = {
  type: 'ready';
  origin: string;
  token: string;
  platform: 'pipedrive';
  accountId: string;
  hashedExtensionId: string;
} | {
  type: 'snapshot';
  requestId: string;
  snapshot: JointSnapshot;
} | {
  type: 'error';
  requestId?: string;
  message: string;
};

function waitForServer<T extends 'ready' | 'snapshot'>(child: ChildProcess, type: T, requestId?: string) {
  return new Promise<Extract<JointServerMessage, { type: T }>>((resolve, reject) => {
    function cleanup() {
      clearTimeout(timeout);
      child.off('message', onMessage);
      child.off('error', onError);
      child.off('close', onClose);
    }

    function onError(error: Error) {
      cleanup();
      reject(error);
    }

    function onClose(code: number | null, signal: NodeJS.Signals | null) {
      onError(new Error(`Joint Server exited (${code ?? signal}) while waiting for ${type}.`));
    }

    function onMessage(message: JointServerMessage) {
      if (message.type === 'error' && (!message.requestId || message.requestId === requestId)) {
        onError(new Error(message.message));
      } else if (message.type === type && (message.type !== 'snapshot' || message.requestId === requestId)) {
        cleanup();
        resolve(message as Extract<JointServerMessage, { type: T }>);
      }
    }

    const timeout = setTimeout(() => onError(new Error(`Timed out waiting for Joint Server ${type}.`)), type === 'ready' ? 30_000 : 10_000);
    child.on('message', onMessage);
    child.once('error', onError);
    child.once('close', onClose);
    if (requestId) child.send({ type: 'snapshot', requestId }, (error) => { if (error) onError(error); });
  });
}

export async function startJointServer({ pipedriveCallActivityType }: { pipedriveCallActivityType?: string } = {}) {
  const serverDir = process.env.AC_JOINT_SERVER_DIR;
  if (!serverDir) throw new Error('Run the joint browser scenario with npm run test:e2e:joint.');
  const debug = process.env.AC_JOINT_DEBUG === '1';
  const args = pipedriveCallActivityType === undefined ? [] : [pipedriveCallActivityType];
  const child = fork(path.join(serverDir, '.ts-build', 'tests', 'e2e', 'support', 'jointServer.js'), args, {
    cwd: serverDir,
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => childEnvironmentKeys.has(key.toUpperCase()))),
    execArgv: debug ? ['--inspect=127.0.0.1:0', '--enable-source-maps'] : [],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));

  async function close() {
    if (child.connected) child.send({ type: 'shutdown' }, () => {});
    const timeout = setTimeout(() => child.kill(), 3000);
    try {
      await exited;
    } finally {
      clearTimeout(timeout);
    }
  }

  try {
    const ready = await waitForServer(child, 'ready');
    return {
      ...ready,
      async snapshot() {
        const result = await waitForServer(child, 'snapshot', randomUUID());
        return result.snapshot;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
