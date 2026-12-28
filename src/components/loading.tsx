import { RcLoading } from '@ringcentral/juno';
import React, { useState, useEffect } from 'react';

export default () => {
    // null is idle. Legacy loading messages share an undefined owner.
    const [owner, setOwner] = useState<string | undefined | null>(null);

    function onEvent(e: MessageEvent) {
        if (!e?.data?.type) {
            return;
        }
        const ownerId = typeof e.data.ownerId === 'string' ? e.data.ownerId : undefined;
        if (e.data.type === 'rc-log-modal-loading-on') {
            setOwner(ownerId);
        }
        if (e.data.type === 'rc-log-modal-loading-off') {
            setOwner(active => active === ownerId ? null : active);
        }
    }

    useEffect(() => {
        window.addEventListener('message', onEvent);
        return () => {
            window.removeEventListener('message', onEvent)
        }
    }, [])

    return (
        <div>
            <RcLoading loading={owner !== null} />
        </div>
    )
}
