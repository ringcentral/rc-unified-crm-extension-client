import { appointmentContext, uifAppointment, type AppointmentContext } from './bullhornAppointments';
import axios from 'axios';

type AppointmentRecord = Record<string, unknown>;
type AppointmentListResponse =
  | AppointmentRecord[]
  | {
    items?: AppointmentRecord[];
    appointments?: AppointmentRecord[];
    data?: AppointmentRecord[] | {
      items?: AppointmentRecord[];
      appointments?: AppointmentRecord[];
    };
    records?: AppointmentRecord[];
  }
  | null
  | undefined;

interface AppointmentRequestBase {
  context?: AppointmentContext;
  serverUrl: string;
  jwtToken?: string;
}

interface ListAppointmentsOptions extends AppointmentRequestBase {
  range?: string;
  mineOnly?: boolean;
  forceSync?: boolean;
}

interface AppointmentIdOptions extends AppointmentRequestBase {
  appointmentId: string;
}

interface UpdateAppointmentStatusOptions extends AppointmentIdOptions {
  status: string;
}

interface UpdateAppointmentOptions extends AppointmentIdOptions {
  patch: AppointmentRecord;
}

interface CreateAppointmentOptions extends AppointmentRequestBase {
  payload: AppointmentRecord;
}

// Lightweight client for the (future) Scheduling backend.
// Keep all API shape assumptions centralized here so UI code stays stable.
function normalizeAppointmentsResponse(data: AppointmentListResponse): AppointmentRecord[] {
  // Backend response shapes we've seen/expect:
  // - { items: [...] }
  // - { appointments: [...] }
  // - { data: [...] }
  // - [...] (array)
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.items)) return data.items;
  if (Array.isArray(data?.appointments)) return data.appointments;
  if (Array.isArray(data?.data)) return data.data;
  if (Array.isArray(data?.records)) return data.records;
  // Some backends wrap again: { data: { items: [...] } }
  if (!Array.isArray(data?.data) && Array.isArray(data?.data?.items)) return data.data.items;
  if (!Array.isArray(data?.data) && Array.isArray(data?.data?.appointments)) return data.data.appointments;
  return [];
}

function getJwtAuthorizationConfig(jwtToken?: string) {
  return jwtToken
    ? { headers: { Authorization: `Bearer ${jwtToken}` } }
    : {};
}

// Keep response-only aliases and form state out of mutation requests.
function appointmentMutationFields(record: AppointmentRecord, includeStatus = false): AppointmentRecord {
  const fields = ['title', 'summary', 'startTimeUtc', 'durationMinutes', 'contacts'];
  if (includeStatus) fields.push('status');
  const result = Object.fromEntries(fields
    .filter(field => record[field] !== undefined)
    .map(field => [field, record[field]]));
  if (Array.isArray(result.contacts)) {
    result.contacts = result.contacts.map(contact => {
      if (!contact || typeof contact !== 'object') return contact;
      const reference = contact as AppointmentRecord;
      const type = reference.type ?? reference.contactType;
      return { id: reference.id, ...(type ? { type } : {}) };
    });
  }
  return result;
}

export async function listAppointments({
  context,
  serverUrl,
  jwtToken,
  range = 'upcoming',
  mineOnly = true,
  forceSync = false,
}: ListAppointmentsOptions): Promise<AppointmentRecord[]> {
  const uif = await appointmentContext(context);
  if (uif) return (await uifAppointment(uif, 'listAppointments')).appointments;
  try {
    const { data } = await axios.get(`${serverUrl}/appointments`, {
      ...getJwtAuthorizationConfig(jwtToken),
      params: {
        range,
        mineOnly: mineOnly ? 'true' : 'false',
        forceSync: forceSync ? 'true' : 'false',
      },
    });
    return normalizeAppointmentsResponse(data);
  } catch (e) {
    return [];
  }
}

export async function updateAppointmentStatus({
  context,
  serverUrl,
  jwtToken,
  appointmentId,
  status,
}: UpdateAppointmentStatusOptions): Promise<unknown | null> {
  // Expect backend to accept either /confirm|/cancel or a generic status endpoint.
  // We try the canonical paths first; if they don't exist yet, fallback to a generic post.
  const normalized = String(status || '').toLowerCase();
  const uif = await appointmentContext(context,
    ['canceled', 'cancelled'].includes(normalized) ? 'cancelAppointment' : 'unsupported');
  if (uif) return uifAppointment(uif, 'cancelAppointment', appointmentId);
  try {
    if (normalized === 'confirmed') {
      const { data } = await axios.post(`${serverUrl}/appointments/${appointmentId}/confirm`, null, getJwtAuthorizationConfig(jwtToken));
      return data;
    }
    if (normalized === 'canceled' || normalized === 'cancelled') {
      const { data } = await axios.post(`${serverUrl}/appointments/${appointmentId}/cancel`, null, getJwtAuthorizationConfig(jwtToken));
      return data;
    }
  } catch (e) {
    // continue to fallback
  }
  try {
    const { data } = await axios.post(`${serverUrl}/appointments/${appointmentId}/status`, { status: normalized }, getJwtAuthorizationConfig(jwtToken));
    return data;
  } catch (e) {
    return null;
  }
}

export async function updateAppointment({
  context,
  serverUrl,
  jwtToken,
  appointmentId,
  patch,
}: UpdateAppointmentOptions): Promise<unknown | null> {
  const uif = await appointmentContext(context, 'updateAppointment');
  if (uif) return uifAppointment(uif, 'updateAppointment', appointmentId, { patch: appointmentMutationFields(patch) });
  try {
    const { data } = await axios.patch(`${serverUrl}/appointments/${appointmentId}`, { patch: appointmentMutationFields(patch) }, getJwtAuthorizationConfig(jwtToken));
    return data;
  } catch (e) {
    return null;
  }
}

export async function refreshAppointment({
  context,
  serverUrl,
  jwtToken,
  appointmentId,
}: AppointmentIdOptions): Promise<unknown | null> {
  const uif = await appointmentContext(context, 'refreshAppointment');
  if (uif) return uifAppointment(uif, 'refreshAppointment', appointmentId);
  try {
    const { data } = await axios.get(`${serverUrl}/appointments/${appointmentId}/refresh`, getJwtAuthorizationConfig(jwtToken));
    return data;
  } catch (e) {
    return null;
  }
}

export async function createAppointment({
  context,
  serverUrl,
  jwtToken,
  payload,
}: CreateAppointmentOptions): Promise<unknown | null> {
  const uif = await appointmentContext(context, 'createAppointment');
  if (uif) return uifAppointment(uif, 'createAppointment', undefined, { payload: appointmentMutationFields(payload) });
  try {
    const { data } = await axios.post(`${serverUrl}/appointments`, { payload: appointmentMutationFields(payload, true) }, getJwtAuthorizationConfig(jwtToken));
    return data;
  } catch (e) {
    return null;
  }
}

const appointmentService = {
  listAppointments,
  updateAppointmentStatus,
  updateAppointment,
  refreshAppointment,
  createAppointment,
};

export default appointmentService;
