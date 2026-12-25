type Contact = { id?: unknown; type?: unknown };

// Bullhorn IDs are unique only within an entity type. Keep UI values out of CRM records.
export function contactValue(contact: Contact, platformName?: string) {
  return platformName === 'bullhorn' ? JSON.stringify([contact.type, contact.id]) : contact.id;
}

// Older forms and the create/search actions still carry plain values.
export function logContactId(value: unknown, platformName: string) {
  if (platformName === 'bullhorn' && typeof value === 'string' && value.startsWith('[')) {
    try {
      const pair = JSON.parse(value);
      if (Array.isArray(pair) && pair.length === 2 && (typeof pair[1] === 'number' || typeof pair[1] === 'string')) {
        return pair[1];
      }
    } catch {
      return value;
    }
  }
  return value;
}

export function sameContact(a: Contact, b: Contact, platformName?: string) {
  return a.id === b.id && (platformName !== 'bullhorn' || a.type === b.type);
}
