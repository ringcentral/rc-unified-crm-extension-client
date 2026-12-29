import { appointmentContext, AppointmentFailure, selectedContacts } from '../../service/bullhornAppointments';
import { getPlatformInfo } from '../../service/platformService';
import { updateAppointment, updateAppointmentStatus } from '../../service/appointmentService';
import { formatAttendeeNames, normalizeAttendees } from '../../lib/appointmentUtils';

type UnknownRecord = Record<string, any>;

function singularizeAppointmentTitle(title) {
  const t = String(title || '').trim();
  if (!t) return 'Appointment';
  if (/appointments$/i.test(t)) return t.replace(/appointments$/i, 'Appointment');
  if (t.length > 1 && /s$/i.test(t)) return t.slice(0, -1);
  return t;
}

function normalizeStatusKey(s) {
  const v = String(s || '').trim().toLowerCase();
  if (!v) return '';
  return v;
}

function toTitleCaseStatusLabel(s) {
  const raw = String(s || '').trim();
  if (!raw) return '';
  // Prefer human-provided label when it already looks like a label.
  if (/[A-Z]/.test(raw) || raw.includes(' ')) return raw;
  return raw
    .replaceAll('_', ' ')
    .split(' ')
    .filter(Boolean)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function buildStatusOneOf(statusConfig) {
  const configured = Array.isArray(statusConfig?.value) ? statusConfig.value : [];
  const values = configured.length > 0 ? configured : ['Scheduled', 'Confirmed', 'Canceled'];

  const seen = new Set();
  const oneOf = [];
  for (const v of values) {
    const key = normalizeStatusKey(v);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    oneOf.push({ const: key, title: toTitleCaseStatusLabel(v) });
  }
  return oneOf.length > 0 ? oneOf : [{ const: 'scheduled', title: 'Scheduled' }];
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function toLocalDateTimeMin(ms) {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function toLocalDateValue(dt) {
  const d = new Date(dt);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function toLocalTimeValue(dt) {
  const d = new Date(dt);
  if (Number.isNaN(d.getTime())) return '';
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function toLocalDateTimeValue(dt) {
  const date = toLocalDateValue(dt);
  const time = toLocalTimeValue(dt);
  if (!date || !time) return '';
  return `${date}T${time}`;
}

const DURATION_REGEX = /^P(?=\d|T\d)(?:(\d+)D)?(?:T(?=\d)(?:(\d+)H)?(?:(\d+)M)?)?$/i;

function durationIsoFromMinutes(totalMinutesRaw) {
  const totalMinutes = Number(totalMinutesRaw);
  if (!Number.isFinite(totalMinutes) || totalMinutes < 0) return 'PT0M';
  const minutesInt = Math.floor(totalMinutes);
  const hours = Math.floor(minutesInt / 60);
  const minutes = minutesInt % 60;
  const parts = [];
  if (hours > 0) parts.push(`${hours}H`);
  if (minutes > 0 || parts.length === 0) parts.push(`${minutes}M`);
  return `PT${parts.join('')}`;
}

function durationMinutesFromIso(value) {
  if (!value) return NaN;
  const v = String(value).trim();
  if (!v) return NaN;
  const match = v.match(DURATION_REGEX);
  if (!match) return NaN;
  const [, days, hours, minutes] = match;
  const d = Number.parseInt(days ?? '0', 10);
  const h = Number.parseInt(hours ?? '0', 10);
  const m = Number.parseInt(minutes ?? '0', 10);
  if (!Number.isFinite(d) || !Number.isFinite(h) || !Number.isFinite(m)) return NaN;
  if (d < 0 || h < 0 || m < 0) return NaN;
  return (d * 24 * 60) + (h * 60) + m;
}

function toUtcIsoFromLocalDateTime({ date, time }) {
  if (!date || !time) return undefined;
  const d = new Date(`${date}T${time}`);
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toISOString();
}

function toUtcIsoFromLocalDateTimeValue(value) {
  const v = String(value ?? '').trim();
  if (!v) return undefined;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toISOString();
}

function normalizeParticipantNameForSubmit(value) {
  // Accept multi-line input but submit a single-line value.
  return String(value ?? '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
    .join(', ');
}

function tokenizeParticipantNames(value) {
  return String(value ?? '')
    .split('\n')
    .flatMap((line) => line.split(','))
    .map((s) => s.trim())
    .filter(Boolean);
}

function dedupeContactsByIdType(contacts) {
  const map = new Map();
  for (const c of contacts || []) {
    const id = String(c?.id ?? '').trim();
    const type = String(c?.type ?? '').trim();
    const name = String(c?.name ?? '').trim();
    const email = String(c?.email ?? '').trim();
    const emailChecked = c?.emailChecked === true;
    if (!id) continue;
    // Treat the same contact as unique by id (type is sometimes missing/unstable).
    const existing = map.get(id);
    if (!existing) {
      map.set(id, {
        id, type, name,
        ...(email ? { email } : {}),
        ...(emailChecked ? { emailChecked: true } : {}),
      });
      continue;
    }
    if (!existing.type && type) existing.type = type;
    if (!existing.name && name) existing.name = name;
    if (!existing.email && email) existing.email = email;
    if (emailChecked) existing.emailChecked = true;
  }
  return Array.from(map.values());
}

function normalizeContactList(value) {
  const raw = Array.isArray(value) ? value : [];
  return raw
    .map((c) => ({
      id: String(c?.id ?? '').trim(),
      type: String(c?.type ?? '').trim(),
      name: String(c?.name ?? '').trim(),
      ...(c?.email ? { email: String(c.email).trim() } : {}),
      ...(c?.emailChecked ? { emailChecked: true } : {}),
    }))
    .filter((c) => c.id);
}

function uniqueIds(values) {
  const out = [];
  const seen = new Set();
  for (const v of values || []) {
    const s = String(v ?? '').trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function resolveParticipantsForSubmit(formData) {
  const selectedFromIds = uniqueIds(Array.isArray(formData?.participantContactIds) ? formData.participantContactIds : []);
  const candidates = dedupeContactsByIdType([
    ...normalizeContactList(formData?.participantCandidates),
    ...normalizeContactList(formData?.participantContacts),
    ...(formData?.participantContactId
      ? [{
        id: String(formData?.participantContactId ?? '').trim(),
        type: String(formData?.participantContactType ?? '').trim(),
        name: String(formData?.participantName ?? '').trim(),
      }]
      : []),
  ]);
  const selected = selectedFromIds.length > 0 ? selectedFromIds : uniqueIds(candidates.map((c) => c.id));
  const byId = new Map(candidates.map((c) => [String(c.id), c]));
  const selectedContacts = selected.map((id) => byId.get(id)).filter(Boolean);
  const manualNames = selected.filter((id) => !byId.has(id));

  const participantName = [
    ...selectedContacts.map((c) => c.name).filter(Boolean),
    ...manualNames,
  ].join(', ');

  const primary =
    selectedContacts.find((c) => String(c?.id) === String(formData?.participantContactId ?? '').trim())
    || selectedContacts[0]
    || null;

  return {
    participantName,
    participantContacts: selectedContacts,
    primaryParticipant: primary,
  };
}

function reconcileParticipantContactsForSubmit({ participantName, participantContacts }) {
  const normalizedContacts = dedupeContactsByIdType((participantContacts || [])
    .map((c) => ({
      id: String(c?.id ?? '').trim(),
      type: String(c?.type ?? '').trim(),
      name: String(c?.name ?? '').trim(),
    }))
    .filter((c) => c.id));

  const tokens = tokenizeParticipantNames(participantName);
  if (tokens.length === 0) {
    return [];
  }

  const counts = new Map();
  for (const token of tokens) {
    const key = token.toLowerCase();
    counts.set(key, (counts.get(key) || 0) + 1);
  }

  const matched = [];
  for (const contact of normalizedContacts) {
    const key = String(contact?.name ?? '').trim().toLowerCase();
    const remaining = key ? (counts.get(key) || 0) : 0;
    if (remaining > 0) {
      matched.push(contact);
      counts.set(key, remaining - 1);
    }
  }

  // If names were manually edited into values we cannot map back to ids,
  // don't send stale contacts that were removed from the visible field.
  return matched;
}

function getAppointmentEditPageRender({
  appointment,
  appointmentTitle = 'Appointments',
  titleFieldConfig,
  statusConfig,
  initialFormData,
}: UnknownRecord = {}): UnknownRecord {
  const titleFieldVisible = titleFieldConfig?.isVisible;
  const titleFieldTitle = String(titleFieldConfig?.value || 'Title');

  const source = initialFormData || appointment || {};
  const thirdPartyAppointmentIdRaw = source?.thirdPartyAppointmentId ?? '';
  const thirdPartyAppointmentId =
    thirdPartyAppointmentIdRaw && String(thirdPartyAppointmentIdRaw).toUpperCase() !== 'N/A'
      ? String(thirdPartyAppointmentIdRaw)
      : '';
  const id = thirdPartyAppointmentId || String(source?.id ?? source?.externalId ?? '');

  const statusVisible = statusConfig?.isVisible !== false;
  const statusOneOf = buildStatusOneOf(statusConfig);
  const defaultStatus = statusOneOf?.[0]?.const || 'scheduled';

  const attendees = normalizeAttendees(source?.attendees ?? source?.attendeeIds);
  const participantContactsFromAttendees = dedupeContactsByIdType(attendees.map((a) => ({
    id: String(a?.id ?? '').trim(),
    type: String(a?.type ?? '').trim(),
    name: String(a?.name ?? '').trim(),
  })).filter((c) => c.id));
  const first = participantContactsFromAttendees[0] ?? { id: '', type: '', name: '' };

  const participantContactsFromDraft = Array.isArray(source?.participantContacts)
    ? dedupeContactsByIdType(source.participantContacts
      .map((c) => ({
        id: String(c?.id ?? '').trim(),
        type: String(c?.type ?? '').trim(),
        name: String(c?.name ?? '').trim(),
      }))
      .filter((c) => c.id))
    : [];

  const participantCandidatesFromSource = Array.isArray(source?.participantCandidates)
    ? dedupeContactsByIdType(source.participantCandidates
      .map((c) => ({
        id: String(c?.id ?? '').trim(),
        type: String(c?.type ?? '').trim(),
        name: String(c?.name ?? '').trim(),
      }))
      .filter((c) => c.id))
    : [];

  const participantName =
    (participantContactsFromDraft.length > 0
      ? participantContactsFromDraft.map((c) => c.name).filter(Boolean).join('\n')
      : '') ||
    (participantContactsFromAttendees.length > 0
      ? participantContactsFromAttendees.map((c) => c.name).filter(Boolean).join('\n')
      : '') ||
    String(source?.participantName ?? '').trim() ||
    formatAttendeeNames(attendees) ||
    '';
  const start = source?.startTimeUtc ?? source?.startTime ?? source?.start ?? null;
  const durationMinutes = Number(source?.durationMinutes ?? source?.duration ?? 30) || 30;
  const endDateTimeDefault = start
    ? toLocalDateTimeValue(new Date(new Date(start).getTime() + durationMinutes * 60 * 1000))
    : '';

  const entityTitle = singularizeAppointmentTitle(appointmentTitle);
  const defaults: UnknownRecord = {
    ...(source.appointmentAttempt ? { appointmentAttempt: source.appointmentAttempt } : {}),
    thirdPartyAppointmentId: String(id),
    originalStatus: normalizeStatusKey(source?.status) || defaultStatus,
    returnTab: String(source?.returnTab ?? 'upcoming'),
    returnSearch: String(source?.returnSearch ?? ''),
    returnFilter: String(source?.returnFilter ?? 'All'),
    ...(titleFieldVisible ? { title: source?.title ?? source?.subject ?? '' } : {}),
    endDateTime: endDateTimeDefault,
    participantCandidates: dedupeContactsByIdType([
      ...participantCandidatesFromSource,
      ...participantContactsFromDraft,
      ...participantContactsFromAttendees,
    ]),
    participantContactIds: uniqueIds(
      Array.isArray(source?.participantContactIds) ? source.participantContactIds : (
        participantContactsFromDraft.length > 0
          ? participantContactsFromDraft.map((c) => c.id)
          : participantContactsFromAttendees.map((c) => c.id)
      ),
    ),
    participantName,
    summary: source?.summary ?? source?.description ?? '',
    dateTime: start ? toLocalDateTimeValue(start) : '',
    duration: durationIsoFromMinutes(durationMinutes),
    participantContacts: participantContactsFromDraft.length > 0 ? participantContactsFromDraft : participantContactsFromAttendees,
    participantContactId: String(source?.participantContactId ?? '').trim() || first.id,
    participantContactType: String(source?.participantContactType ?? '').trim() || first.type,
    emailMandatoryInAttendee: source?.emailMandatoryInAttendee,
    ...(statusVisible ? { status: normalizeStatusKey(source?.status) || defaultStatus } : {}),
  };
  const merged: UnknownRecord = { ...defaults, ...(initialFormData || {}) };
  if (statusVisible) {
    merged.status = normalizeStatusKey(merged.status) || defaultStatus;
  }
  // Backward-compat: callers may still provide appointmentDate + appointmentTime.
  if (!merged.dateTime && merged.appointmentDate && merged.appointmentTime) {
    merged.dateTime = `${merged.appointmentDate}T${merged.appointmentTime}`;
  }

  const candidateContacts = dedupeContactsByIdType([
    ...normalizeContactList(merged.participantCandidates),
    ...normalizeContactList(merged.participantContacts),
    ...participantContactsFromAttendees,
  ]);
  const candidateIds = candidateContacts.map((c) => String(c.id));
  const candidateNames = candidateContacts.map((c) => String(c.name || c.id));

  merged.participantContactIds = uniqueIds(
    Array.isArray(merged.participantContactIds) && (merged.appointmentAttempt || merged.participantContactIds.length > 0)
      ? merged.participantContactIds
      : normalizeContactList(merged.participantContacts).map((c) => c.id),
  );

  if (merged.appointmentAttempt && !initialFormData) {
    merged.originalAppointment = JSON.stringify({
      title: merged.title, summary: merged.summary, dateTime: merged.dateTime,
      duration: merged.duration, ids: merged.participantContactIds,
    });
  }
  const nowMin = toLocalDateTimeMin(Date.now());

  return {
    id: 'appointmentEditPage',
    title: `Edit ${entityTitle}`,
    type: 'page',
    schema: {
      type: 'object',
      required: [],
      properties: {
        // Hidden but required for save.
        thirdPartyAppointmentId: { type: 'string', title: '' },
        originalStatus: { type: 'string', title: '' },
        // Used to return to the same list view after update (no local cache).
        ...(merged.appointmentAttempt ? { appointmentAttempt: { type: 'string' }, originalAppointment: { type: 'string' } } : {}),
        returnTab: { type: 'string', title: '' },
        returnSearch: { type: 'string', title: '' },
        returnFilter: { type: 'string', title: '' },
        emailMandatoryInAttendee: { type: 'boolean', title: '' },
        ...(titleFieldVisible
          ? {
            titleLabel: { type: 'string', title: '', description: titleFieldTitle },
            title: { type: 'string', title: '' },
          }
          : {}),
        dateTime: { type: 'string', format: 'date-time', title: 'Start Date and Time', minimum: nowMin },
        endDateTime: { type: 'string', format: 'date-time', title: 'End Date and Time', minimum: merged.dateTime || nowMin },
        durationLabel: { type: 'string', title: '', description: 'Duration' },
        duration: { type: 'string', title: '', format: 'duration' },
        summaryLabel: { type: 'string', title: '', description: 'Summary' },
        summary: { type: 'string', title: '' },
        participantsLabel: { type: 'string', title: '', description: 'Participants' },
        // Visible: participants list (AutocompleteWidget with freeSolo search + multi-select).
        participantContactIds: {
          type: 'array',
          title: '',
          items: {
            type: 'string',
          },
        },
        participantCandidates: { type: 'array', title: '' },
        participantName: { type: 'string', title: '' },
        // Hidden fields: selected contact identity
        participantContactId: { type: 'string', title: '' },
        participantContactType: { type: 'string', title: '' },
        // Hidden field: multi-selected contacts (normalized list)
        participantContacts: { type: 'array', title: '' },
        ...(statusVisible
          ? {
            statusLabel: { type: 'string', title: '', description: 'Status' },
            status: {
              type: 'string',
              title: '',
              oneOf: statusOneOf,
            },
          }
          : {}),
      },
    },
    uiSchema: {
      // Use the embeddable page header submit button (top-right) like the call log page.
      submitButtonOptions: {
        submitText: 'Update',
      },
      thirdPartyAppointmentId: { 'ui:widget': 'hidden' },
      originalStatus: { 'ui:widget': 'hidden' },
      ...(merged.appointmentAttempt ? { appointmentAttempt: { 'ui:widget': 'hidden' }, originalAppointment: { 'ui:widget': 'hidden' } } : {}),
      returnTab: { 'ui:widget': 'hidden' },
      returnSearch: { 'ui:widget': 'hidden' },
      returnFilter: { 'ui:widget': 'hidden' },
      emailMandatoryInAttendee: { 'ui:widget': 'hidden' },
      ...(titleFieldVisible
        ? {
          titleLabel: { 'ui:field': 'typography', 'ui:variant': 'caption1', 'ui:style': { marginBottom: '-8px' } },
          title: {
            'ui:placeholder': titleFieldTitle,
            'ui:options': { label: false },
          },
        }
        : {}),
      ...(statusVisible
        ? {
          statusLabel: { 'ui:field': 'typography', 'ui:variant': 'caption1', 'ui:style': { marginBottom: '-8px' } },
          status: { 'ui:widget': 'select', 'ui:options': { label: false } },
        }
        : {}),
      participantCandidates: { 'ui:widget': 'hidden' },
      participantName: { 'ui:widget': 'hidden' },
      participantContactId: { 'ui:widget': 'hidden' },
      participantContactType: { 'ui:widget': 'hidden' },
      participantContacts: { 'ui:widget': 'hidden' },
      participantContactIds: {
        'ui:widget': 'AutocompleteWidget',
        'ui:placeholder': 'Type a name to search participants...',
        'ui:options': {
          multiple: true,
          freeSolo: true,
          enumOptions: candidateContacts.map((c) => {
            const noEmail = merged.emailMandatoryInAttendee && c.emailChecked && !c.email;
            return {
              value: String(c.id),
              label: noEmail
                ? `${String(c.name || c.id)} — No email address`
                : String(c.name || c.id),
            };
          }),
          grid: { xs: 12, sm: 12 },
          label: false,
        },
      },
      summary: {
        'ui:widget': 'textarea',
        'ui:options': { label: false },
      },
      summaryLabel: { 'ui:field': 'typography', 'ui:variant': 'caption1', 'ui:style': { marginBottom: '-8px' } },
      participantsLabel: { 'ui:field': 'typography', 'ui:variant': 'caption1', 'ui:style': { marginBottom: '-8px' } },
      'ui:order': [
        'thirdPartyAppointmentId',
        'originalStatus',
        ...(merged.appointmentAttempt ? ['appointmentAttempt', 'originalAppointment'] : []),
        'returnTab',
        'returnSearch',
        'returnFilter',
        'emailMandatoryInAttendee',
        ...(titleFieldVisible ? ['titleLabel', 'title'] : []),
        'dateTime',
        'endDateTime',
        'durationLabel',
        'duration',
        'summaryLabel',
        'summary',
        'participantsLabel',
        'participantContactIds',
        'participantCandidates',
        'participantName',
        'participantContactId',
        'participantContactType',
        'participantContacts',
        ...(statusVisible ? ['statusLabel', 'status'] : []),
      ],
      dateTime: {
        'ui:options': { grid: { xs: 12, sm: 12 }, min: nowMin },
      },
      endDateTime: {
        'ui:options': { grid: { xs: 12, sm: 12 }, min: merged.dateTime || nowMin },
      },
      durationLabel: {
        'ui:field': 'typography',
        'ui:variant': 'caption1',
        'ui:style': { marginBottom: '-8px' },
      },
      duration: {
        'ui:widget': 'duration',
        'ui:readonly': true,
        'ui:disabled': true,
        'ui:options': { grid: { xs: 12, sm: 12 }, label: false },
      },
    },
    formData: merged,
  };
}

async function saveAppointmentEdits({ manifest, jwtToken, formData, context: suppliedContext }: UnknownRecord): Promise<unknown | null> {
  const appointmentId = formData?.thirdPartyAppointmentId;
  if (!appointmentId) return null;

  const { platformName } = await getPlatformInfo() || {};
  const config = manifest?.platforms?.[platformName]?.page?.appointment ?? {};
  const context = await appointmentContext(suppliedContext, 'updateAppointment', manifest);
  const startTimeUtc = toUtcIsoFromLocalDateTimeValue(formData?.dateTime);
  const durationMinutesTotal = durationMinutesFromIso(formData?.duration);
  const safeDurationMinutes = Number.isFinite(durationMinutesTotal) ? durationMinutesTotal : 60;

  if (context) {
    const original = JSON.parse(formData.originalAppointment ?? '{}');
    const patch: UnknownRecord = {};
    if (formData.summary !== undefined && formData.summary !== original.summary) patch.summary = formData.summary;
    if (formData.title !== undefined && formData.title !== original.title) patch.title = formData.title.trim();
    if (formData.dateTime !== original.dateTime || formData.duration !== original.duration) {
      if (!startTimeUtc || !(durationMinutesTotal > 0)) throw new AppointmentFailure({ message: 'Choose a valid start time and a positive duration.' });
      Object.assign(patch, { startTimeUtc, durationMinutes: durationMinutesTotal });
    }
    const contacts = selectedContacts(formData);
    if (contacts && (contacts.length || original.ids?.length)
      && (contacts.length !== original.ids?.length || contacts.some(c => !original.ids?.includes(c.id)))) {
      patch.contacts = contacts;
    }
    if (!Object.keys(patch).length) throw new AppointmentFailure({ message: 'No appointment changes to save.' });
    return updateAppointment({ context, serverUrl: manifest.serverUrl, appointmentId, patch });
  }

  const resolvedFromIds = resolveParticipantsForSubmit(formData);
  const resolvedContacts =
    resolvedFromIds.participantContacts.length > 0
      ? resolvedFromIds.participantContacts
      : reconcileParticipantContactsForSubmit({
        participantName: formData?.participantName,
        participantContacts: Array.isArray(formData?.participantContacts) ? formData.participantContacts : [],
      });
  const patch: UnknownRecord = {
    summary: formData?.summary ?? '',
    contacts: resolvedContacts,
    ...(startTimeUtc ? { startTimeUtc, durationMinutes: safeDurationMinutes > 0 ? safeDurationMinutes : 60 } : {}),
  };
  const title = String(formData?.title ?? '').trim();
  if (config.titleField?.isVisible !== false && title) patch.title = title;

  const saved = await updateAppointment({
    serverUrl: manifest.serverUrl,
    jwtToken,
    appointmentId,
    patch,
  }) as UnknownRecord | null;
  if (!saved || saved.successful === false) return saved;

  const status = normalizeStatusKey(formData?.status);
  const originalStatus = normalizeStatusKey(formData?.originalStatus);
  if (config.status?.isVisible !== false && status && status !== originalStatus) {
    const statusSaved = await updateAppointmentStatus({
      serverUrl: manifest.serverUrl, jwtToken, appointmentId, status,
    });
    return statusSaved || {
      successful: false,
      returnMessage: {
        messageType: 'warning',
        message: 'Appointment details were saved, but its status could not be updated.',
        ttl: 3000,
      },
    };
  }
  return saved;
}

export { getAppointmentEditPageRender, saveAppointmentEdits };

const appointmentEditPage = {
  getAppointmentEditPageRender,
  saveAppointmentEdits,
};

export default appointmentEditPage;
