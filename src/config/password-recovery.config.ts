/**
 * Parametros de la recuperacion de contraseña por email (`POST /auth/password-recovery/request` y
 * `POST /auth/password-recovery/reset`). Es el unico lugar donde se definen;
 * `docs/workspace-endpoints.md` ("Recuperacion de contraseña") los documenta y debe actualizarse si
 * cambian.
 *
 * Los limites por cuenta de este archivo se evaluan contra la tabla `password_recovery_codes`, asi
 * que se mantienen aunque el proceso se reinicie. Los limites por IP y por email de la request estan
 * en `src/config/auth-rate-limit.config.ts` (en memoria, igual que el resto de `/auth`).
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** Digitos del codigo enviado por email. */
export const PASSWORD_RECOVERY_CODE_LENGTH = 6;

/** Vigencia del codigo desde que se emite. */
export const PASSWORD_RECOVERY_CODE_TTL_MS = 10 * MINUTE_MS;

/** Codigos incorrectos permitidos por codigo emitido; el ultimo lo deja `LOCKED`. */
export const PASSWORD_RECOVERY_MAX_ATTEMPTS = 5;

/** Intervalo minimo entre dos codigos emitidos para la misma cuenta. */
export const PASSWORD_RECOVERY_RESEND_COOLDOWN_MS = MINUTE_MS;

/**
 * Cupos de codigos emitidos por cuenta (solo cuentan los emails que Brevo acepto: un envio fallido
 * se deshace y no deja fila). Al superarlos la solicitud se descarta en silencio: la respuesta HTTP
 * es la misma, para no revelar que la cuenta existe.
 */
export const PASSWORD_RECOVERY_ACCOUNT_WINDOWS = [
	{ limit: 5, windowMs: HOUR_MS },
	{ limit: 10, windowMs: 24 * HOUR_MS },
] as const;

/**
 * Las filas cerradas se conservan este tiempo (cupos de 24 h y auditoria) y despues se eliminan al
 * emitir un codigo nuevo para la misma cuenta. Debe ser mayor que la ventana mas larga de cupo.
 */
export const PASSWORD_RECOVERY_RETENTION_DAYS = 30;

/** Maximo de filas viejas que elimina cada emision (acota el trabajo). */
export const PASSWORD_RECOVERY_CLEANUP_BATCH = 100;

/**
 * Envios en curso por proceso. Las solicitudes se procesan despues de responder (ver
 * `PasswordRecoveryService.requestRecovery`); por encima de este numero se descartan.
 */
export const PASSWORD_RECOVERY_MAX_IN_FLIGHT = 50;

/**
 * Espera maxima, al apagar la aplicacion, de las solicitudes que se estan procesando. Cubre el
 * timeout de Brevo (10 s) con margen y queda por debajo de los 30 s que un orquestador suele esperar
 * entre SIGTERM y SIGKILL.
 */
export const PASSWORD_RECOVERY_SHUTDOWN_DRAIN_MS = 15_000;

/**
 * Contexto HKDF de la clave del HMAC de los codigos, derivada de `SECURITY_VERIFICATION_SECRET`. La
 * clave es distinta de la de los codigos de `security_verifications`: un codigo de una tabla nunca
 * verifica en la otra.
 */
export const PASSWORD_RECOVERY_CODE_KEY_INFO = 'teamflow/password-recovery-code/v1';

/** Clase de los advisory locks de la emision (`pg_advisory_xact_lock(clase, hashtext(userId))`). */
export const PASSWORD_RECOVERY_ADVISORY_LOCK_CLASS = 49_001;

/** Indice unico parcial: como maximo un codigo `PENDING` por usuario (garantia en la base). */
export const PASSWORD_RECOVERY_PENDING_INDEX = 'uq_password_recovery_codes_pending_user';
