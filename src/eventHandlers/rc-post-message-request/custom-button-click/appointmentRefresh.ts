import { appointmentCredentials, appointmentEvent, type AppointmentContext } from '../../../service/bullhornAppointments';
import appointmentsPage from '../../../components/appointmentsPage/appointmentsPage';
import { refreshAppointment } from '../../../service/appointmentService';
import { extractAppointmentsListContext } from '../../../lib/appointmentUtils';

type UnknownRecord = Record<string, any>;

type EventOptions = {
  data: UnknownRecord;
  manifest: UnknownRecord;
  listButtonItemId?: unknown;
};

function getWidgetFrameWindow(): Window {
  return document.querySelector<HTMLIFrameElement>('#rc-widget-adapter-frame')!.contentWindow!;
}

async function handle({ data, manifest, listButtonItemId }: EventOptions, context?: AppointmentContext): Promise<void> {
  window.postMessage({ type: 'rc-log-modal-loading-on' }, '*');
  try {
    const appointmentId = listButtonItemId ?? data?.body?.button?.additionalInfo?.thirdPartyAppointmentId ?? '';
    const credentials = await appointmentCredentials(context);
    if (appointmentId) {
      await refreshAppointment({ serverUrl: manifest.serverUrl, ...credentials, appointmentId: String(appointmentId) });
    }
    const { tab, searchWithFilters } = extractAppointmentsListContext(data);
    const updated = await appointmentsPage.getAppointmentsPageWithRecords({
      manifest,
      ...credentials,
      tab,
      searchWithFilters,
      forceSync: false,
    });
    getWidgetFrameWindow().postMessage({
      type: 'rc-adapter-register-customized-page',
      page: updated,
    }, '*');
  } finally {
    window.postMessage({ type: 'rc-log-modal-loading-off' }, '*');
  }
}

export const onEvent = appointmentEvent('refreshAppointment', handle);

export default {
  onEvent,
};
