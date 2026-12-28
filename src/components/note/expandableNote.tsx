import { callContext, current } from '../../service/bullhornCalls';
import {
    RcDrawer,
    RcIconButton,
    RcTextarea
} from '@ringcentral/juno';
import { Note, Check } from '@ringcentral/juno-icon';
import React, { type CSSProperties, useState, useEffect, useRef } from 'react';
import { cacheCallNote } from '../../core/log';
import { getCachedLogPageData } from '../../lib/logUtil';
import logPage from '../../components/logPage';
import logCore from '../../core/log';

type UnknownRecord = Record<string, any>;

export default () => {
    const componentStyle: CSSProperties = {
        position: 'relative',
        zIndex: '100',
    }
    const drawerStyle: CSSProperties = {
        display: 'flex',
        justifyContent: 'flex-start',
        flexDirection: 'column',
        alignItems: 'flex-start'
    };
    const noteAreaStyle: CSSProperties = {
        height: '150px',
        width: '90%',
        margin: '5% 5% 0% 5%'
    }
    const buttonStyle: CSSProperties = {
        position: 'fixed',
        zIndex: '10',
        bottom: '10px',
        right: '10px',
    };

    const [isOpen, setIsOpen] = useState(false);
    const [isDrawerOpen, setIsDrawerOpen] = useState(false);
    const [isServerSideLoggingEnabled, setIsServerSideLoggingEnabled] = useState(false);
    const [note, setNote] = useState('');
    const [sessionId, setSessionId] = useState('');

    const activeLookup = useRef(0);

    async function openLogPage() {
        const lookup = ++activeLookup.current;
        const ctx = await callContext();
        if (lookup !== activeLookup.current) return;
        const owner = ctx.callSession ? { ownerId: crypto.randomUUID() } : {};
        window.postMessage({ type: 'rc-log-modal-loading-on', ...owner }, '*');
        try {
            const cachedLogPageData: UnknownRecord = await getCachedLogPageData();
            if (lookup !== activeLookup.current || !cachedLogPageData || (ctx.callSession && cachedLogPageData.id !== sessionId)) {
                return;
            }
            const existingCalls = (await logCore.getLog({
                ...ctx,
                serverUrl: cachedLogPageData.manifest.serverUrl,
                logType: 'Call',
                sessionIds: sessionId,
                requireDetails: !!ctx.callSession
            })).callLogs;
            if (!existingCalls || !await current(ctx) || lookup !== activeLookup.current || (ctx.callSession && !existingCalls.length)) {
                return;
            }
            let logPageRender = null;
            if (existingCalls.length > 0 && existingCalls.find((l: UnknownRecord) => l.sessionId == sessionId)?.matched) {
                const logInfo = existingCalls[0].logData;
                const loggedContactId = existingCalls[0].contact?.id ?? null;
                logPageRender = logPage.getLogPageRender({
                    id: sessionId,
                    manifest: cachedLogPageData.manifest,
                    logType: 'Call',
                    triggerType: 'editLog',
                    platformName: cachedLogPageData.platformName,
                    direction: cachedLogPageData.direction,
                    contactInfo: cachedLogPageData.contactInfo,
                    logInfo,
                    loggedContactId
                });
            }
            else {
                logPageRender = logPage.getLogPageRender(cachedLogPageData);
            }
            (document.querySelector("#rc-widget-adapter-frame") as HTMLIFrameElement).contentWindow.postMessage({
                type: 'rc-adapter-update-call-log-page',
                page: logPageRender,
            }, '*');
            (document.querySelector("#rc-widget-adapter-frame") as HTMLIFrameElement).contentWindow.postMessage({
                type: 'rc-adapter-navigate-to',
                path: `/log/call/${cachedLogPageData.id}`,
            }, '*');
            setIsDrawerOpen(false);
        } finally {
            if (lookup === activeLookup.current) {
                window.postMessage({ type: 'rc-log-modal-loading-off', ...owner }, '*');
            }
        }
    }

    async function onEvent(e: MessageEvent) {
        if (!e || !e.data || !e.data.type) {
            return;
        }
        switch (e.data.type) {
            case 'rc-expandable-call-note-open':
                if (!isOpen) {
                    setIsOpen(true);
                    setNote('');
                    if (e.data.sessionId) {
                        setSessionId(e.data.sessionId);
                    }
                }
                break;
            case 'rc-expandable-call-note-terminate':
                setIsDrawerOpen(false);
                setIsOpen(false);
                break;
            case 'rc-server-side-logging-enabled':
                setIsServerSideLoggingEnabled(e.data.enabled);
                break;
            default:
                break;
        }
    }
    useEffect(() => {
        window.addEventListener('message', onEvent);
        return () => {
            window.removeEventListener('message', onEvent)
        }
    }, [])

    function onChangeNote(e: React.ChangeEvent<HTMLTextAreaElement>) {
        setNote(e.target.value);
        cacheCallNote({ sessionId, note: e.target.value });
    }

    return (
        <div>
            {
                isOpen && (
                    <div style={componentStyle} >
                        <RcIconButton
                            symbol={Note}
                            style={buttonStyle}
                            color='action.primary'
                            variant='contained'
                            onClick={async () => {
                                // if SSCL is enabled, open simple note drawer
                                if (isServerSideLoggingEnabled) {
                                    setIsDrawerOpen(true)
                                }
                                // if not, open whole log form page
                                else {
                                    await openLogPage();
                                }
                            }}
                        />
                        <RcDrawer
                            radius='zero'
                            style={drawerStyle}
                            anchor="bottom"
                            open={isDrawerOpen}
                            onClose={() => { setIsDrawerOpen(false) }}
                        >
                            <RcTextarea
                                style={noteAreaStyle}
                                label='Note'
                                onChange={onChangeNote}
                                value={note}
                                size='large'
                            />
                            <RcIconButton
                                symbol={Check}
                                style={buttonStyle}
                                color='action.primary'
                                variant='contained'
                                onClick={() => { setIsDrawerOpen(false) }}
                            />
                        </RcDrawer>
                    </div>
                )
            }
        </div>
    )
}
