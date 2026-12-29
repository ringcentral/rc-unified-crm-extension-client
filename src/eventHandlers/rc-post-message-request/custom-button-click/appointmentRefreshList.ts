import { appointmentCredentials, appointmentEvent, type AppointmentContext } from '../../../service/bullhornAppointments';
import appointmentsPage from '../../../components/appointmentsPage/appointmentsPage';
import { extractAppointmentsListContext } from '../../../lib/appointmentUtils';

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
    const { tab, searchWithFilters } = extractAppointmentsListContext(data);
    const updated = await appointmentsPage.getAppointmentsPageWithRecords({
      manifest,
      ...credentials,
      tab,
      searchWithFilters,
      forceSync: true,
    });
    getWidgetFrameWindow().postMessage({
      type: 'rc-adapter-register-customized-page',
      page: updated,
    }, '*');
  } finally {
    window.postMessage({ type: 'rc-log-modal-loading-off' }, '*');
  }
}

export const onEvent = appointmentEvent('listAppointments', handle);

export default {
  onEvent,
};
