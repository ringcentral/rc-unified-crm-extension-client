import { captureContactSession, completeUif, contactSessionCurrent, request, selectedUif, withCurrentSession } from './bullhornAuth';
import type { ContactSession } from './bullhornAuth';
import { getManifest } from './manifestService';
import { showNotification } from '../lib/util';

type Data = Record<string, any>;
export type AppointmentContext = { binding: ContactSession; flags: Data };
type Action = 'listAppointments' | 'createAppointment' | 'updateAppointment' | 'refreshAppointment'
  | 'cancelAppointment' | 'findContactWithName' | 'unsupported';

export async function appointmentFlags(): Promise<Data> {
  return (await chrome.storage.local.get('implementedInterfaces')).implementedInterfaces ?? {};
}

class AppointmentUnavailable extends Error {}

export async function appointmentContext(context?: AppointmentContext, action: Action = 'listAppointments',
  manifest?: Data): Promise<AppointmentContext | undefined> {
  const origin = context?.binding.origin || await selectedUif();
  if (!origin) return;
  const binding = context?.binding ?? await captureContactSession(origin);
  const flags = await appointmentFlags();
  const settings = (await chrome.storage.local.get('userSettings')).userSettings as Data;
  const config: Data = manifest ?? await getManifest() as Data;
  if (!config?.platforms?.bullhorn?.page?.appointment?.supported || settings?.showAppointmentsTab?.value === false
    || flags.listAppointments !== true || action === 'unsupported' || flags[action] !== true
    || !await contactSessionCurrent(binding)) throw new AppointmentUnavailable('Appointment action unavailable');
  return { binding, flags };
}

export class AppointmentFailure extends Error {
  constructor(readonly warning?: Data) {
    super(typeof warning?.message === 'string' && warning.message || 'Could not complete the appointment request.');
  }
}

export async function reportAppointmentFailure(error: unknown, context?: AppointmentContext) {
  if (error instanceof AppointmentUnavailable || !context || !await contactSessionCurrent(context.binding)) return;
  const failure = error instanceof AppointmentFailure ? error : new AppointmentFailure();
  showNotification({ level: 'warning', message: failure.message, ttl: failure.warning?.ttl ?? 5000,
    details: failure.warning?.details });
}

export async function appointmentCredentials(context?: AppointmentContext) {
  if (context) return { context };
  const { rcUnifiedCrmExtJwt } = await chrome.storage.local.get('rcUnifiedCrmExtJwt');
  return { jwtToken: rcUnifiedCrmExtJwt as string };
}

// Carry the OAuth attempt through the widget without exposing credentials.
export function appointmentEvent<T extends { data: Data; manifest: Data; platformName?: string }>(action: Action,
  run: (options: T, context?: AppointmentContext) => Promise<void>) {
  return async (options: T) => {
    const body = options.data?.body;
    const button = body?.button;
    const attempt = (button?.type === 'customizedTabAction' ? button.id.split(':')[1] : undefined)
      ?? button?.additionalInfo?.appointmentAttempt ?? button?.formData?.appointmentAttempt
      ?? button?.page?.formData?.appointmentAttempt ?? body?.formData?.appointmentAttempt ?? body?.page?.formData?.appointmentAttempt;
    let context: AppointmentContext;
    try {
      context = await appointmentContext(undefined, action, options.manifest);
    } catch {
      return;
    }
    if (attempt !== context?.binding.id) return;
    try {
      await run(options, context);
    } catch (error) {
      if (!context) throw error;
      await reportAppointmentFailure(error, context);
    }
  };
}

// FreeSolo search text and unselected candidates are never attendee assignments.
export function selectedContacts(form: Data): Data[] | undefined {
  if (!Array.isArray(form.participantContactIds)) return;
  const candidates = [...(form.participantCandidates ?? []), ...(form.participantContacts ?? [])];
  const result: Data[] = [];
  for (const value of form.participantContactIds) {
    const id = String(value).trim();
    const contact = candidates.find(candidate => String(candidate.id) === id);
    if (!id || !contact) return;
    result.push({ id, type: contact.type ?? contact.contactType });
  }
  return result;
}

function idString(id: unknown): string {
  if ((typeof id !== 'string' || !id.trim()) && !Number.isFinite(id)) throw new AppointmentFailure();
  return String(id);
}

function record(row: Data, expected?: string) {
  const id = idString(row?.id);
  if (id !== idString(row.thirdPartyAppointmentId) || (expected && id !== expected)
    || typeof row.title !== 'string' || typeof row.description !== 'string'
    || typeof row.participantName !== 'string' || typeof row.contactType !== 'string'
    || !(typeof row.contactId === 'string' || Number.isFinite(row.contactId))
    || !Array.isArray(row.attendeeIds) || (!expected && !Array.isArray(row.attendees))
    || (row.attendees !== undefined && !Array.isArray(row.attendees))
    || !['scheduled', 'cancelled'].includes(row.status)
    || !(row.startTimeUtc === null || (typeof row.startTimeUtc === 'string' && Number.isFinite(Date.parse(row.startTimeUtc))))
    || !(row.durationMinutes === null || (Number.isInteger(row.durationMinutes) && row.durationMinutes >= 0))) {
    throw new AppointmentFailure();
  }
  return {
    ...row, id, thirdPartyAppointmentId: id, contactId: String(row.contactId),
    attendeeIds: row.attendeeIds.map(idString),
    ...(row.attendees ? { attendees: row.attendees.map(a => ({ ...a, id: idString(a?.id) })) } : {}),
  };
}

function decode(data: Data, action: Action, id?: string): Data {
  if (data?.successful === false && typeof data.returnMessage?.message === 'string') return data;
  if (data?.successful !== true) throw new AppointmentFailure();
  if (action === 'findContactWithName') {
    if (!Array.isArray(data.contact)) throw new AppointmentFailure();
    return data;
  }
  if (action === 'listAppointments') {
    if (!Array.isArray(data.appointments)) throw new AppointmentFailure();
    return { appointments: data.appointments.map(row => record(row)) };
  }
  const appointmentId = idString(data.appointmentId);
  if (id && appointmentId !== id) throw new AppointmentFailure();
  if (action === 'cancelAppointment' && (data.returnMessage?.messageType !== 'success'
    || !data.returnMessage.message)) throw new AppointmentFailure();
  return { ...data, appointmentId, ...(action === 'updateAppointment' || action === 'refreshAppointment'
    ? { appointment: record(data.appointment, id) } : {}) };
}

export async function uifAppointment({ binding }: AppointmentContext, action: Exclude<Action, 'unsupported'>, id?: string, body?: Data): Promise<Data> {
  const search = action === 'findContactWithName';
  let path = search ? '/custom/contact/search?' + new URLSearchParams({ name: body.name }) : '/appointments';
  if (!search && action !== 'createAppointment' && action !== 'listAppointments') {
    if (id === '.' || id === '..') throw new AppointmentFailure();
    path += '/' + encodeURIComponent(idString(id));
    if (action === 'cancelAppointment') path += '/cancel';
    if (action === 'refreshAppointment') path += '/refresh';
  }
  const method = action === 'updateAppointment' ? 'PATCH'
    : action === 'createAppointment' || action === 'cancelAppointment' ? 'POST' : 'GET';
  const json = !search && body ? JSON.stringify(body) : undefined;
  const { sent, pending } = await withCurrentSession(binding, async ({ token }) => ({
    sent: token,
    pending: request(binding.origin + path, {
      Authorization: 'Bearer ' + token, ...(json ? { 'Content-Type': 'application/json' } : {}),
    }, method, json),
  }));
  const response = await pending;
  const text = await response.text();
  let data: Data;
  try {
    data = JSON.parse(text);
  } catch {
    if (response.status === 400 && text.trim() === 'Please go to Settings and authorize CRM platform') {
      throw new AppointmentFailure({ message: text });
    }
    throw new AppointmentFailure();
  }
  if (response.status === 400) throw new AppointmentFailure({ message: data?.error });
  const result = await completeUif(binding, sent, response,
    response.status === 401 && data?.successful === false && data.errorCode === 'CRM_SESSION_REVOKED',
    () => decode(data, action, id));
  if (!await contactSessionCurrent(binding)) throw new Error('Bullhorn session changed');
  if (result.successful === false) throw new AppointmentFailure(result.returnMessage);
  return result;
}
