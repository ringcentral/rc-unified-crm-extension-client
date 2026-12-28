// Widget records may include RC download URLs and nested media credentials.
export function publicField(key: string, value: unknown) {
  if (/token|secret|password|authorization|downloadurl|contenturi|recordingdownloadlink|apikey/i.test(key)) return;
  if (typeof value !== 'string') return value;
  if (/link|uri|url/i.test(key)) return sensitiveUrl(value) ? undefined : value;
  return value.replace(/https?(?::|%(?:25)*3a)[^\s<>"']+/gi, url => sensitiveUrl(url) ? '' : url);
}

function sensitiveUrl(value: string) {
  let url = value;
  for (let i = 0; i < 3; i++) {
    if (/(?:token|authorization|api[_-]?key|signature|password|secret|jwt|sig)=|https?:\/\/[^/\s]+@/i.test(url)) return true;
    if (!/%[0-9a-f]{2}/i.test(url)) return false;
    try { url = decodeURIComponent(url); } catch { return true; }
  }
  return true;
}
