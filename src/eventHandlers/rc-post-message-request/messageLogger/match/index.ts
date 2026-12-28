import { captureContactSession, contactSessionCurrent, selectedUif, uifOrigin } from '../../../../service/bullhornAuth';
import { matchMessages, messageKey } from '../../../../service/bullhornMessages';
import { responseMessage, isObjectEmpty } from '../../../../lib/util';

type UnknownRecord = Record<string, any>;

type EventOptions = {
  data: UnknownRecord;
  manifest?: UnknownRecord;
  platformInfo?: UnknownRecord;
  platformName?: string;
  platform?: UnknownRecord;
};

export async function onEvent({ data, manifest, platformInfo, platformName, platform }: EventOptions): Promise<void> {
  const name = platformName ?? platformInfo?.platformName;
  const origin = name ? uifOrigin(name, manifest?.platforms?.[name] ?? platform) : await selectedUif();
  const binding = origin ? await captureContactSession(origin) : null;
  const { conversationLogIds = [], conversationId, messageIds } = data.body;
  const key = (bucket: string) => messageKey(binding, 'rc-crm-conversation-log-' + bucket);
  const saved = await chrome.storage.local.get(conversationLogIds.map(key));
  const daily = Object.fromEntries(conversationLogIds
    .filter((bucket: string) => saved[key(bucket)] && !isObjectEmpty(saved[key(bucket)]))
    .map((bucket: string) => [bucket, [{ id: 'dummyId' }]]));
  const explicit = binding && (typeof conversationId === 'string' || typeof conversationId === 'number')
    && Array.isArray(messageIds) && messageIds.length;
  const matches = explicit ? await matchMessages(binding, conversationId, messageIds) : undefined;
  const current = binding ? await contactSessionCurrent(binding) : !await selectedUif();
  if (!current) return responseMessage(data.requestId, { data: {} });
  if (!explicit) return responseMessage(data.requestId, { data: daily });
  responseMessage(data.requestId, { data: { ...(matches ?? { successful: false }),
    ...(conversationLogIds.length && { conversationLogs: daily }) } });
}

export default { onEvent };
