/**
 * Parametros del mecanismo de sesiones (`POST /auth/session/login`, `POST /auth/refresh`, ...).
 * Es el unico lugar donde se definen; `docs/workspace-endpoints.md` ("Sesiones") los documenta y
 * debe actualizarse si cambian.
 *
 * No hay variables de entorno nuevas: la clave de los Access Tokens de sesion se deriva de
 * `JWT_SECRET_KEY` (ver `src/auth/helpers/access-token.ts`).
 */

const MINUTE_SECONDS = 60;
const DAY_SECONDS = 24 * 60 * MINUTE_SECONDS;

/** Vida del Access Token de sesion (claim `exp`). */
export const ACCESS_TOKEN_TTL_SECONDS = 15 * MINUTE_SECONDS;

/** Vencimiento por inactividad: cada refresh valido lo extiende hasta este plazo. */
export const SESSION_IDLE_TTL_SECONDS = 30 * DAY_SECONDS;

/** Vencimiento absoluto desde el login: ningun refresh lo extiende. */
export const SESSION_ABSOLUTE_TTL_SECONDS = 90 * DAY_SECONDS;

/**
 * Las sesiones revocadas o vencidas se conservan este tiempo (para detectar la reutilizacion de un
 * Refresh Token reciente y para auditoria) y despues se eliminan al iniciar una sesion nueva del
 * mismo usuario. No hay procesos en segundo plano.
 */
export const SESSION_RETENTION_DAYS = 30;

/** Maximo de sesiones viejas que elimina cada login (acota el trabajo de una sola sentencia). */
export const SESSION_CLEANUP_BATCH = 100;

/** Claims `iss` / `aud` de los Access Tokens de sesion. */
export const ACCESS_TOKEN_ISSUER = 'teamflow-backend';
export const ACCESS_TOKEN_AUDIENCE = 'teamflow-api';

/**
 * `kid` del header de los Access Tokens de sesion; `JwtStrategy` rechaza sin verificar cualquier
 * token con otro `kid` o sin `kid` (como los JWT antiguos, retirados). El header esta firmado, asi
 * que cambiarlo invalida la firma.
 */
export const ACCESS_TOKEN_KEY_ID = 'tf-session-v1';

/** `typ` del header (RFC 9068). */
export const ACCESS_TOKEN_TYPE = 'at+jwt';

/** Contexto de la derivacion HKDF de la clave de firma de los Access Tokens de sesion. */
export const ACCESS_TOKEN_KEY_INFO = 'teamflow:auth-session:access-token:v1';

/** Algoritmo unico permitido al firmar y verificar Access Tokens. */
export const ACCESS_TOKEN_ALGORITHM = 'HS256' as const;

/**
 * Refresh Token: prefijo fijo + 32 bytes aleatorios en base64url (256 bits, 43 caracteres). El
 * prefijo permite reconocerlo (y redactarlo) en logs o escaneos de secretos.
 */
export const REFRESH_TOKEN_PREFIX = 'tfrt_';
export const REFRESH_TOKEN_RANDOM_BYTES = 32;
export const REFRESH_TOKEN_PATTERN = /^tfrt_[A-Za-z0-9_-]{43}$/;

/** Largo maximo de `device.label`. */
export const SESSION_DEVICE_LABEL_MAX_LENGTH = 100;
