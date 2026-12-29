import axios from 'axios';
import { showNotification } from '../../src/lib/util';
import { syncBullhorn } from '../../src/service/bullhornSync';
import { listAppointments, updateAppointment, updateAppointmentStatus, refreshAppointment, createAppointment } from '../../src/service/appointmentService';
import { getAppointmentsPageWithRecords } from '../../src/components/appointmentsPage/appointmentsPage';
import { saveAppointmentEdits } from '../../src/components/appointmentsPage/appointmentEditPage';
import { onEvent as route } from '../../src/eventHandlers/rc-route-changed-notify';
import { onEvent as input } from '../../src/eventHandlers/rc-post-message-request/customizedPage/inputChanged/appointmentPage';
import { onEvent as newPage } from '../../src/eventHandlers/rc-post-message-request/custom-button-click/appointmentCreate';
import { onEvent as edit } from '../../src/eventHandlers/rc-post-message-request/custom-button-click/appointmentEdit';
import { onEvent as create } from '../../src/eventHandlers/rc-post-message-request/custom-button-click/appointmentCreateSave';
import { onEvent as cancel } from '../../src/eventHandlers/rc-post-message-request/custom-button-click/appointmentCancel';
import { onEvent as confirm } from '../../src/eventHandlers/rc-post-message-request/custom-button-click/appointmentConfirm';
import { readStorage, seedStorage } from '../setup/storageHelpers';
import { getWidgetPostMessages } from '../setup/widgetFrameMock';

vi.mock('axios', () => ({ default: { get: vi.fn(), post: vi.fn(), patch: vi.fn() } }));
vi.mock('../../src/lib/util', () => ({ showNotification: vi.fn(), responseMessage: vi.fn(), createDebounceHandler: () => (_, fn) => fn() }));
vi.mock('../../src/lib/analytics', () => ({ trackPage: vi.fn() }));
vi.mock('../../src/core/admin', () => ({ default: { refreshAdminSettings: vi.fn() } }));
vi.mock('../../src/core/user', () => ({ default: {
  refreshUserSettings: async () => ({}), getShowAppointmentsTabSetting: () => ({ value: true }),
} }));
vi.mock('../../src/service/manifestService', () => ({ getManifest: () => manifest }));
vi.mock('../../src/service/embeddableServices', () => ({ default: {} }));
vi.mock('../../src/components/calldownPage', () => ({ default: {} }));

const platform = { auth: { type: 'oauth' }, page: { appointment: { supported: true, titleField: { isVisible: true } } } };
const manifest = { serverUrl: 'https://legacy.example', platforms: { bullhorn: platform } };
const origin = 'https://cae.example';
const session = { origin, owner: '123', id: 'attempt', token: 'app' };
const contacts = { findContact: true, findContactWithName: true, createContact: true };
const flags = { ...contacts, listAppointments: true, updateAppointment: true, createAppointment: true, refreshAppointment: true,
  cancelAppointment: true, confirmAppointment: true };
const http = vi.fn<typeof fetch>();
const options = { serverUrl: manifest.serverUrl, appointmentId: '777', jwtToken: 'legacy' };
const appointment = { id: 777, thirdPartyAppointmentId: '777', title: 'Screen', description: '', status: 'scheduled',
  startTimeUtc: '2026-11-11T05:45:00.000Z', durationMinutes: 30, attendeeIds: ['3'], participantName: '',
  contactId: '42', contactType: 'Candidate' };
const row = { ...appointment, attendees: [{ id: '42', type: 'Candidate', name: 'Jane' }] };
const list = { successful: true, appointments: [row] };
const empty = { successful: true, appointments: [] };
const success = { successful: true, appointmentId: 777 };
const event = { manifest, platformName: 'bullhorn', listButtonItemId: '777',
  data: { body: { button: { additionalInfo: { appointmentAttempt: session.id } } } } };
const open = () => route({ data: { path: '/customizedTabs/appointmentsPage' } });
const pages = () => getWidgetPostMessages().map(({ message }) => message.page).filter(Boolean);
const respond = (...responses: unknown[]) => responses.forEach(data => http.mockResolvedValueOnce(Response.json(data)));
const revoked = () => Response.json({ successful: false, errorCode: 'CRM_SESSION_REVOKED' }, { status: 401 });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', http.mockReset());
  vi.stubGlobal('navigator', { locks: { request: (_, run) => run() } });
  vi.stubEnv('BULLHORN_UIF_ORIGIN', origin);
  localStorage.setItem('sdk-rc-widgetplatform', JSON.stringify({ owner_id: session.owner }));
  seedStorage({ 'platform-info': { platformName: 'bullhorn' }, bullhornUifSession: session,
    implementedInterfaces: flags, crmAuthed: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const method of [axios.get, axios.post, axios.patch]) expect(method).not.toHaveBeenCalled();
});

it('registers on connection and restoration, loads on open without legacy JWT and retains rows on warning', async () => {
  seedStorage({ implementedInterfaces: contacts });
  respond(flags, flags);
  await syncBullhorn(origin, true, session.id);
  expect(pages()[0].hidden).toBe(false);
  seedStorage({ implementedInterfaces: contacts });
  await syncBullhorn(origin, true);
  expect(pages()).toHaveLength(2);
  expect(pages()[0].schema.properties.appointments.oneOf).toEqual([]);
  expect(pages()[1].hidden).toBe(false);
  expect(http.mock.calls.map(([url]) => url)).toEqual(Array(2).fill(origin + '/implementedInterfaces?platform=bullhorn'));
  respond({ ...list, appointments: [{ ...row, startTimeUtc: null }] },
    { successful: false, returnMessage: { message: 'Error listing appointments', messageType: 'warning' } }, empty);
  await open();
  expect(pages()[2].schema.properties.appointments.oneOf[0].const).toBe('777');
  await open();
  expect(pages()).toHaveLength(3);
  expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ message: 'Error listing appointments' }));
  await open();
  expect(pages()[3].schema.properties.appointments.oneOf[0].const).toBe('noAppointments');
});

it.each(['missing', 'offline'])('disables cached appointments when discovery is %s', async mode => {
  if (mode === 'missing') respond(contacts);
  else http.mockRejectedValueOnce(new Error('offline'));
  await syncBullhorn(origin, true);
  expect(readStorage().implementedInterfaces).toEqual(contacts);
  expect(pages()[0].hidden).toBe(true);
  await open();
  await cancel(event);
  expect(http).toHaveBeenCalledTimes(1);
});

it('discards discovery after an attempt switch', async () => {
  http.mockImplementationOnce(async () => {
    seedStorage({ bullhornUifSession: { ...session, id: 'next' }, implementedInterfaces: contacts });
    return Response.json(flags);
  });
  await syncBullhorn(origin, true);
  expect(readStorage().implementedInterfaces).toEqual(contacts);
  expect(pages()).toEqual([]);
});

it.each(['hidden', 'disabled'])('discards a pending list when the tab becomes %s', async mode => {
  let finish: (response: Response) => void;
  http.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const pending = open();
  await vi.waitFor(() => expect(http).toHaveBeenCalledOnce());
  if (mode === 'hidden') seedStorage({ userSettings: { showAppointmentsTab: { value: false } } });
  else seedStorage({ implementedInterfaces: contacts });
  finish(Response.json(list));
  await pending;
  expect(pages()).toEqual([]);
  expect(showNotification).not.toHaveBeenCalled();
});

it('uses positive flags and local filters and rejects disabled or stale widget actions', async () => {
  seedStorage({ implementedInterfaces: { listAppointments: true } });
  respond(list);
  const page = await getAppointmentsPageWithRecords({ manifest, tab: 'all', searchWithFilters: { search: 'Jane', filter: 'Scheduled' } });
  expect(page.actions).toHaveLength(1);
  expect(page.schema.properties.appointments.oneOf[0].actions.map(a => a.id)).toEqual(['appointmentOpenAppointment', 'appointmentOpenContact']);
  await cancel(event);
  await edit(event);
  await confirm(event);
  seedStorage({ implementedInterfaces: flags, bullhornUifSession: { ...session, id: 'new' } });
  await cancel(event);
  seedStorage({ implementedInterfaces: {} });
  await open();
  seedStorage({ implementedInterfaces: flags, userSettings: { showAppointmentsTab: { value: false } } });
  await open();
  await chrome.storage.local.remove(['bullhornUifSession', 'userSettings']);
  await expect(listAppointments(options)).rejects.toThrow();
  expect(http).toHaveBeenCalledTimes(1);
});

it('creates with a UTC pair, rotates, reloads, prefills from links, patches summary only, refreshes and cancels once', async () => {
  http.mockResolvedValueOnce(Response.json(success, { headers: { 'x-refreshed-jwt-token': 'next' } }));
  respond(list, list, { ...success, appointment }, { ...success, appointment },
    { ...success, returnMessage: { message: 'Appointment cancelled successfully.', messageType: 'success', ttl: 5000 } }, empty);
  await create({ manifest, data: { body: { button: { formData: {
    appointmentAttempt: session.id, title: 'Screen', summary: '', dateTime: '2026-11-11T13:45+08:00', duration: 'PT30M',
    participantCandidates: [{ id: '42', contactType: 'Candidate', name: 'Jane' }], participantContactIds: ['42'],
  } } } } });
  expect(http.mock.calls[0]).toEqual([origin + '/appointments', expect.objectContaining({
    method: 'POST', credentials: 'omit', redirect: 'error', headers: { Authorization: 'Bearer app', 'Content-Type': 'application/json' },
  })]);
  const payload = JSON.parse(String(http.mock.calls[0][1].body)).payload;
  expect(payload).toEqual({ title: 'Screen', summary: '', startTimeUtc: appointment.startTimeUtc, durationMinutes: 30,
    contacts: [{ id: '42', type: 'Candidate' }] });
  expect(new Date(Date.parse(payload.startTimeUtc) + payload.durationMinutes * 60000).toISOString()).toBe('2026-11-11T06:15:00.000Z');
  expect(http.mock.calls[1][1].headers).toEqual({ Authorization: 'Bearer next' });
  await edit(event);
  const form = pages().at(-1).formData;
  expect(form.participantContactIds).toEqual(['42']);
  expect(form.emailMandatoryInAttendee).toBe(false);
  await saveAppointmentEdits({ manifest, formData: { ...form, summary: 'Changed', status: 'confirmed' } });
  expect(http.mock.calls[3][1].body).toBe(JSON.stringify({ patch: { summary: 'Changed' } }));
  await expect(refreshAppointment(options)).resolves.toMatchObject({ appointmentId: '777' });
  await cancel(event);
  expect(http.mock.calls.map(([url, init]) => [String(url).slice(origin.length), init.method])).toEqual([
    ['/appointments', 'POST'], ['/appointments', 'GET'], ['/appointments', 'GET'], ['/appointments/777', 'PATCH'],
    ['/appointments/777/refresh', 'GET'], ['/appointments/777/cancel', 'POST'], ['/appointments', 'GET'],
  ]);
  expect(http.mock.calls[5][1].body).toBeUndefined();
  expect(pages().at(-1).schema.properties.appointments.oneOf[0].const).toBe('noAppointments');
});

it('preserves unresolved selections and sends an empty array only on deliberate clearing', async () => {
  respond(list, { ...success, appointment }, { ...success, appointment });
  await edit(event);
  const form = pages()[0].formData;
  await saveAppointmentEdits({ manifest, formData: { ...form, summary: 'x', participantContactIds: ['free text'] } });
  await saveAppointmentEdits({ manifest, formData: { ...form, participantContactIds: [] } });
  expect(http.mock.calls.slice(1).map(([, init]) => JSON.parse(String(init.body)))).toEqual([
    { patch: { summary: 'x' } }, { patch: { contacts: [] } },
  ]);
});

it('does not replay writes, fall back on 404, confirm, or accept malformed success', async () => {
  http.mockResolvedValueOnce(new Response('', { status: 404 }))
    .mockResolvedValueOnce(Response.json({ error: 'Invalid appointment patch request' }, { status: 400 }));
  respond({ successful: true }, { successful: true, appointments: [{}] });
  await expect(updateAppointmentStatus({ ...options, appointmentId: 'a/b', status: 'cancelled' })).rejects.toThrow();
  expect(http.mock.calls[0][0]).toBe(origin + '/appointments/a%2Fb/cancel');
  await expect(updateAppointmentStatus({ ...options, status: 'confirmed' })).rejects.toThrow();
  await expect(updateAppointment({ ...options, patch: { durationMinutes: 0 } })).rejects.toThrow('Invalid appointment patch');
  await expect(createAppointment({ ...options, payload: {} })).rejects.toThrow();
  await expect(listAppointments(options)).rejects.toThrow();
  expect(http).toHaveBeenCalledTimes(4);
  expect(readStorage().bullhornUifSession).toEqual(session);
});

it('ignores delayed owner changes and a revocation for a replaced token', async () => {
  http.mockImplementationOnce(async () => {
    localStorage.setItem('sdk-rc-widgetplatform', JSON.stringify({ owner_id: 'other' }));
    return Response.json(success);
  });
  await create({ manifest, data: { body: { button: { formData: { appointmentAttempt: session.id,
    dateTime: appointment.startTimeUtc, duration: 'PT30M', title: 'Screen' } } } } });
  expect(http).toHaveBeenCalledTimes(1);
  expect(pages()).toEqual([]);
  expect(showNotification).not.toHaveBeenCalled();
  localStorage.setItem('sdk-rc-widgetplatform', JSON.stringify({ owner_id: session.owner }));
  http.mockImplementationOnce(async () => {
    seedStorage({ bullhornUifSession: { ...session, token: 'new' } });
    return revoked();
  }).mockResolvedValueOnce(revoked());
  await expect(listAppointments(options)).rejects.toThrow();
  expect(readStorage().bullhornUifSession.token).toBe('new');
  await expect(listAppointments(options)).rejects.toThrow();
  expect(readStorage().bullhornUifSession).toBeUndefined();
});

it('binds header actions and attendee search to the current attempt and accepts contacts without email', async () => {
  respond(flags);
  await syncBullhorn(origin, true);
  const header = pages()[0].actions[0];
  await newPage({ ...event, data: { body: { button: { ...header, type: 'customizedTabAction' } } } });
  const form = pages()[1];
  expect(form.schema.properties.status).toBeUndefined();
  expect(form.schema.required).not.toContain('participantContactIds');
  respond({ successful: true, contact: [{ id: 42, name: 'Jane', contactType: 'Candidate' }] });
  await input({ manifest, platformName: 'bullhorn', data: { body: {
    page: form, keys: ['participantContactIds'], formData: { ...form.formData, participantContactIds: ['Jane Doe'] },
  } } });
  await vi.waitFor(() => expect(pages()).toHaveLength(3));
  expect(http.mock.calls[1][0]).toBe(origin + '/custom/contact/search?name=Jane+Doe');
  expect(pages()[2].formData.participantCandidates[0]).toMatchObject({ id: '42', type: 'Candidate' });
  expect(pages()[2].formData.participantContactIds).toEqual([]);
});

it('keeps the session on plaintext JWT errors, outages, transport failures and unrelated 401s', async () => {
  http.mockResolvedValueOnce(new Response('Please go to Settings and authorize CRM platform', { status: 400 }))
    .mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(Response.json({ successful: false }, { status: 401 }));
  for (let n = 0; n < 4; n++) await open();
  expect(http).toHaveBeenCalledTimes(4);
  expect(pages()).toEqual([]);
  expect(showNotification).toHaveBeenCalledTimes(4);
  expect(readStorage().bullhornUifSession).toEqual(session);
});
