import { current } from '../../../service/bullhornCalls';
import logService from '../../../service/logService';
import { trackUpdateCallRecordingLink } from '../../../lib/analytics';
import { removePendingRecordingSessionId } from '../../../lib/logUtil';

async function onEvent({ callSession, data, manifest, platformInfo, platformName, platform, existingCalls }) {
    if (data.body.call?.recording?.link) {
        trackUpdateCallRecordingLink({ processState: 'start' });
    }
    // If there is existing call log, update it
    if (existingCalls?.length > 0 && existingCalls[0]?.matched) {
        const saved = await logService.syncCallData({
            ...(callSession !== undefined && { callSession }),
            serverUrl: manifest.serverUrl,
            dataBody: data.body
        });
        if ((callSession && !saved) || !await current({ callSession })) return;
        if (data.body.call?.recording?.link) {
            trackUpdateCallRecordingLink({ processState: 'finish' });
            // remove pending recording link mark from storage
            await removePendingRecordingSessionId({ ...(callSession !== undefined && { callSession }), sessionId: data.body.call.sessionId });
        }
    }
}

export { onEvent };
export default {
    onEvent,
};
