/** Dual-header compatibility helpers for the Expand phase (X-Folven-* primary, X-InkOS-* fallback). */

export const FOLVEN_ERROR_CODE_HEADER = 'X-Folven-Error-Code';
export const LEGACY_ERROR_CODE_HEADER = 'X-InkOS-Error-Code';

export const FOLVEN_CONVERTER_HEADER = 'X-Folven-Converter';
export const LEGACY_CONVERTER_HEADER = 'X-InkOS-Converter';

export const FOLVEN_SHARE_TOKEN_HEADER = 'X-Folven-Share-Token';
export const LEGACY_SHARE_TOKEN_HEADER = 'X-InkOS-Share-Token';

export const FOLVEN_SHARE_SESSION_HEADER = 'X-Folven-Share-Session';
export const LEGACY_SHARE_SESSION_HEADER = 'X-InkOS-Share-Session';

export const FOLVEN_OCR_SECRET_HEADER = 'X-Folven-OCR-Secret';
export const LEGACY_OCR_SECRET_HEADER = 'X-InkOS-OCR-Secret';

export function getDualHeader(headers: Pick<Headers, 'get'>, primary: string, legacy: string): string | null {
  return headers.get(primary) ?? headers.get(legacy);
}

export function getDualXhrHeader(xhr: Pick<XMLHttpRequest, 'getResponseHeader'>, primary: string, legacy: string): string | null {
  return xhr.getResponseHeader(primary) ?? xhr.getResponseHeader(legacy);
}

export function readErrorCodeHeader(headers: Pick<Headers, 'get'>): string | null {
  return getDualHeader(headers, FOLVEN_ERROR_CODE_HEADER, LEGACY_ERROR_CODE_HEADER);
}

export function readConverterHeader(headers: Pick<Headers, 'get'>): string | null {
  return getDualHeader(headers, FOLVEN_CONVERTER_HEADER, LEGACY_CONVERTER_HEADER);
}

export function setDualShareTokenHeader(headers: Headers, token: string): void {
  headers.set(FOLVEN_SHARE_TOKEN_HEADER, token);
  headers.set(LEGACY_SHARE_TOKEN_HEADER, token);
}

export function setDualShareSessionHeader(headers: Headers, sessionToken: string): void {
  headers.set(FOLVEN_SHARE_SESSION_HEADER, sessionToken);
  headers.set(LEGACY_SHARE_SESSION_HEADER, sessionToken);
}
