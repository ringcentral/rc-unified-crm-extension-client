import { appointmentCredentials, appointmentEvent, type AppointmentContext } from '../../../service/bullhornAppointments';
import { showNotification } from '../../../lib/util';
import appointmentEditPage from '../../../components/appointmentsPage/appointmentEditPage';
import appointmentsPage from '../../../components/appointmentsPage/appointmentsPage';

type UnknownRecord = Record<string, any>;

type EventOptions = {
  data: UnknownRecord;
  manifest: UnknownRecord;
};

function getWidgetFrameWindow(): Window {
  return document.querySelector<HTMLIFrameElement>('#rc-widget-adapter-frame')!.contentWindow!;
}

async function handle({ data, manifest }: EventOptions, context?: AppointmentContext): Promise<void> {
  window.postMessage({ type: 'rc-log-modal-loading-on' }, '*');
  try {
    const credentials = await appointmentCredentials(context);
    const saved = await appointmentEditPage.saveAppointmentEdits({
      manifest,
      ...credentials,
      formData: data.body.button.formData,
    }) as UnknownRecord | null;
    if (!saved?.successful) {
      showNotification({ level: saved?.returnMessage?.messageType, message: saved?.returnMessage?.message, ttl: saved?.returnMessage?.ttl ?? 3000, details: saved?.returnMessage?.details });
      return;
    }
    showNotification({ level: 'success', message: 'Appointment updated.', ttl: 3000 });

    // After save, refresh list and go back to tab
    const returnTab = data?.body?.button?.formData?.returnTab ?? 'upcoming';
    const returnSearch = data?.body?.button?.formData?.returnSearch ?? '';
    const returnFilter = data?.body?.button?.formData?.returnFilter ?? 'All';
    const updatedList = await appointmentsPage.getAppointmentsPageWithRecords({
      manifest,
      ...credentials,
      tab: returnTab,
      searchWithFilters: { search: returnSearch, filter: returnFilter },
      forceSync: false,
    });
    getWidgetFrameWindow().postMessage({
      type: 'rc-adapter-register-customized-page',
      page: updatedList,
    }, '*');
    getWidgetFrameWindow().postMessage({
      type: 'rc-adapter-navigate-to',
      path: `/customizedTabs/${updatedList.id}`,
    }, '*');
  } finally {
    window.postMessage({ type: 'rc-log-modal-loading-off' }, '*');
  }
}

export const onEvent = appointmentEvent('updateAppointment', handle);

export default {
  onEvent,
};
