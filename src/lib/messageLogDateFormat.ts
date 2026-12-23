// The server resolves a missing, `default` (stored by earlier versions) or
// unknown value to the first format, so the settings UI shows that one.
const MESSAGE_LOG_DATE_FORMATS = [
    'YYYY-MM-DD hh:mm:ss A',
    'YYYY-MM-DD HH:mm:ss',
    'MM/DD/YYYY hh:mm:ss A',
    'MM/DD/YYYY HH:mm:ss',
    'DD/MM/YYYY hh:mm:ss A',
    'DD/MM/YYYY HH:mm:ss'
];

function normalizeMessageLogDateFormat(value: unknown): string {
    return MESSAGE_LOG_DATE_FORMATS.find((format) => format === value) ?? MESSAGE_LOG_DATE_FORMATS[0];
}

export { normalizeMessageLogDateFormat };
