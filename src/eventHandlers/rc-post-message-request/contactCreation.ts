import { showNotification } from '../../lib/util';

type RecordData = Record<string, any>;

export function placeholderFields(options?: RecordData): RecordData {
  const fields: RecordData = {};
  for (const [key, value] of Object.entries(options ?? {})) {
    const selected = Array.isArray(value) ? value[0]?.const : value;
    if (selected !== undefined) fields[key] = selected;
  }
  return fields;
}

export function createdContact(result: RecordData): RecordData | null {
  const warning = result.returnMessage;
  if (warning?.message) {
    showNotification({ level: warning.messageType, message: warning.message, ttl: warning.ttl, details: warning.details });
  }
  return result.matched !== false && result.contactInfo?.id ? result.contactInfo : null;
}
