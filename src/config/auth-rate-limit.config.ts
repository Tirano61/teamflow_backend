import { ThrottlerModuleOptions } from '@nestjs/throttler';

/**
 * Limites de intentos de los endpoints publicos de autenticacion. Es el unico lugar donde se
 * definen los valores; `docs/workspace-endpoints.md` ("Rate limiting de autenticacion") los
 * documenta y debe actualizarse si cambian.
 *
 * Rutas por scope: `signup` limita `POST /auth/register`; `login`, `POST /auth/session/login`;
 * `refresh` agrupa `POST /auth/refresh` y `POST /auth/logout` (comparten contadores);
 * `password-change`, `POST /me/password` (ruta autenticada: el limite se evalua despues de validar
 * el Access Token); `password-recovery-request` y `password-recovery-reset`, las dos rutas de
 * `/auth/password-recovery`. El `POST /auth/login` retirado responde 410 sin autenticar y no esta
 * limitado.
 *
 * Dimensiones:
 * - `ipBurst` / `ipSustained`: por IP del cliente (ver `src/config/trust-proxy.config.ts`). Cambiar
 *   el email no evade este limite.
 * - `identity`: por email normalizado, sin importar la IP. Frena el ataque distribuido contra una
 *   misma cuenta. Contrapartida: quien conozca un email puede agotar su cupo y demorar el login
 *   legitimo de esa cuenta durante la ventana (no hay bloqueo permanente). En una ruta autenticada
 *   (`password-change`) es el usuario del Access Token: el body no se usa para identificar.
 *
 * Al superar un limite la ruta responde 429 durante `ttlMs` (el bloqueo dura lo mismo que la
 * ventana) e incluye `Retry-After` en segundos. Las respuestas exitosas no cambian.
 *
 * Almacenamiento en memoria del proceso: los contadores se pierden al reiniciar y, con varias
 * instancias, cada una cuenta por separado (el limite efectivo se multiplica por la cantidad de
 * instancias). Para compartirlos habria que usar un storage comun (por ejemplo Redis).
 */
export type AuthRateLimitScope =
	| 'login'
	| 'signup'
	| 'refresh'
	| 'password-change'
	| 'password-recovery-request'
	| 'password-recovery-reset';

export interface AuthRateLimitWindow {
	limit: number;
	ttlMs: number;
}

export interface AuthRateLimitPolicy {
	ipBurst: AuthRateLimitWindow;
	ipSustained: AuthRateLimitWindow;
	/** `null`: la dimension por email no aplica a este scope. */
	identity: AuthRateLimitWindow | null;
}

const MINUTE_MS = 60_000;

export const AUTH_RATE_LIMITS: Record<AuthRateLimitScope, AuthRateLimitPolicy> = {
	/// POST /auth/session/login
	login: {
		ipBurst: { limit: 20, ttlMs: MINUTE_MS },
		ipSustained: { limit: 100, ttlMs: 15 * MINUTE_MS },
		identity: { limit: 10, ttlMs: 15 * MINUTE_MS },
	},
	/// POST /auth/register. Sin dimension por email: el registro no autentica
	/// una cuenta existente; el riesgo es la creacion masiva y el sondeo de emails, que limita la IP.
	signup: {
		ipBurst: { limit: 10, ttlMs: MINUTE_MS },
		ipSustained: { limit: 30, ttlMs: 60 * MINUTE_MS },
		identity: null,
	},
	/// POST /auth/refresh y POST /auth/logout (cupo compartido). Solo por IP: el Refresh Token tiene
	/// 256 bits, asi que no se puede adivinar; el limite frena el abuso de carga sin cortar
	/// renovaciones legitimas (un cliente renueva una vez cada 15 minutos, aunque varias pestañas o
	/// dispositivos compartan IP). Sin dimension por identidad: el body no identifica al usuario.
	refresh: {
		ipBurst: { limit: 60, ttlMs: MINUTE_MS },
		ipSustained: { limit: 600, ttlMs: 15 * MINUTE_MS },
		identity: null,
	},
	/// POST /me/password. Frena la prueba de contraseñas actuales con un Access Token robado: cada
	/// intento compara con bcrypt. Por usuario autenticado (no por email), asi que cambiar de IP no
	/// da mas intentos sobre la misma cuenta; y por IP, para quien rote cuentas. Un cambio exitoso
	/// revoca la sesion, de modo que el cupo por usuario sobra para el uso legitimo.
	'password-change': {
		ipBurst: { limit: 10, ttlMs: MINUTE_MS },
		ipSustained: { limit: 30, ttlMs: 15 * MINUTE_MS },
		identity: { limit: 5, ttlMs: 15 * MINUTE_MS },
	},
	/// POST /auth/password-recovery/request. Cada solicitud puede enviar un email (Brevo): por IP frena
	/// el envio masivo a muchas cuentas y por email (exista o no la cuenta, para no revelarla) el
	/// acoso a una. Los cupos por cuenta que sobreviven a un reinicio estan en la base
	/// (`src/config/password-recovery.config.ts`).
	'password-recovery-request': {
		ipBurst: { limit: 5, ttlMs: MINUTE_MS },
		ipSustained: { limit: 20, ttlMs: 60 * MINUTE_MS },
		identity: { limit: 5, ttlMs: 60 * MINUTE_MS },
	},
	/// POST /auth/password-recovery/reset. Cada intento calcula un hash bcrypt. Por email frena la
	/// prueba de codigos contra una cuenta desde muchas IPs; el limite que no se pierde al reiniciar es
	/// el de intentos por codigo (5, en la base).
	'password-recovery-reset': {
		ipBurst: { limit: 10, ttlMs: MINUTE_MS },
		ipSustained: { limit: 50, ttlMs: 15 * MINUTE_MS },
		identity: { limit: 10, ttlMs: 15 * MINUTE_MS },
	},
};

export const AUTH_RATE_LIMIT_THROTTLERS = {
	ipBurst: 'auth-ip-burst',
	ipSustained: 'auth-ip-sustained',
	identity: 'auth-identity',
} as const;

export const AUTH_RATE_LIMIT_MESSAGE = 'Too many attempts, please try again later';

/** Un `email` mas largo no es valido (RFC 5321); se rastrea por IP en lugar de por email. */
export const AUTH_RATE_LIMIT_EMAIL_MAX_LENGTH = 320;

export function buildAuthThrottlerOptions(
	getIdentityTracker: (req: Record<string, any>) => string,
): ThrottlerModuleOptions {
	/// Los valores por defecto son los de login; cada ruta los fija explicitamente con
	/// `@AuthRateLimit(scope)`.
	const defaults = AUTH_RATE_LIMITS.login;

	return {
		/// Sin encabezados X-RateLimit-* en las respuestas exitosas: el guard solo agrega
		/// `Retry-After` en el 429.
		setHeaders: false,
		errorMessage: AUTH_RATE_LIMIT_MESSAGE,
		throttlers: [
			{
				name: AUTH_RATE_LIMIT_THROTTLERS.ipBurst,
				limit: defaults.ipBurst.limit,
				ttl: defaults.ipBurst.ttlMs,
			},
			{
				name: AUTH_RATE_LIMIT_THROTTLERS.ipSustained,
				limit: defaults.ipSustained.limit,
				ttl: defaults.ipSustained.ttlMs,
			},
			{
				name: AUTH_RATE_LIMIT_THROTTLERS.identity,
				limit: defaults.identity!.limit,
				ttl: defaults.identity!.ttlMs,
				getTracker: getIdentityTracker,
			},
		],
	};
}
