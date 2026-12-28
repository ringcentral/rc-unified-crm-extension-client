import userCore from '../../core/user';
import { CONSTANTS } from '../../misc/constant';
import { showNotification } from '../../lib/util';

type RecordData = Record<string, any>;

// A contact may have been selected before an asynchronous Note Action lookup.
export function conflictPolicyUnchanged(type: string, previous: RecordData, latest: RecordData): boolean {
  if (type === CONSTANTS.UNKNOWN_CONTACT_CONFLICT_TYPE) {
    return userCore.getUnknownContactPreferenceSetting(previous).value === userCore.getUnknownContactPreferenceSetting(latest).value;
  }
  if (type === CONSTANTS.MULTIPLE_CONTACTS_CONFLICT_TYPE) {
    return userCore.getMultipleContactsPreferenceSetting(previous).value === userCore.getMultipleContactsPreferenceSetting(latest).value;
  }
  return true;
}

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
