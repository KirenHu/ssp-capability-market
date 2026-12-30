/** Declared SDK baseline, not a runtime version probe. */
export const SSP_BASELINE = '1.0.0';
export const PROTOCOL_VERSION = 16;
export const MAX_PROFILES = 50;
export const MAX_INFO_BYTES = 128 * 1024;
export const MAX_REDIS_WRITE_BYTES = 4096;
export const MAX_DATABASE_ENTRIES = 4096;
export const MAX_KEY_BYTES = 65536;
export const MAX_SCAN_KEYS = 4096;
export const MAX_SCAN_JSON_BYTES = 1024 * 1024;
export const MAX_CACHED_KEYS = 5000;
export const MAX_CACHED_KEY_BYTES = 2 * 1024 * 1024;
export const MAX_VALUE_BYTES = 65536;
export const MAX_LIST_ITEMS = 100;
export const MAX_STREAM_MESSAGES = 100;
/** UI preferences belong to the trusted Host session, never to a live socket.
 * Only selections survive a sidebar remount; values, credentials and cursors do not.
 */
export const PREVIEW_FORMATS = ['text', 'json', 'hex', 'base64'];
export const PREVIEW_VIEWS = ['string', 'hash', 'list', 'set', 'zset', 'stream'];
