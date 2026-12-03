import {
	Injectable,
	Logger,
	NotFoundException,
	UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import {
	ACCESS_TOKEN_ALGORITHM,
	ACCESS_TOKEN_AUDIENCE,
	ACCESS_TOKEN_ISSUER,
	ACCESS_TOKEN_KEY_ID,
	ACCESS_TOKEN_TTL_SECONDS,
	ACCESS_TOKEN_TYPE,
	SESSION_ABSOLUTE_TTL_SECONDS,
	SESSION_CLEANUP_BATCH,
	SESSION_IDLE_TTL_SECONDS,
	SESSION_RETENTION_DAYS,
} from '../../config/auth-session.config';
import { AuthSession } from '../entities/auth-session.entity';
import { User } from '../entities/user.entity';
import {
	AuthSessionPlatform,
	AuthSessionRevokedReason,
} from '../enums/auth-session.enums';
import { deriveSessionAccessTokenKey } from '../helpers/access-token';
import { AuthContext } from '../interfaces/auth-context.interface';
import {
	generateRefreshToken,
	hashRefreshToken,
} from '../helpers/refresh-token';

/// Unica respuesta de `POST /auth/refresh` para token inexistente, ya usado, sesion revocada o
/// vencida y usuario inactivo: el cliente no puede distinguir los casos.
export const INVALID_REFRESH_TOKEN_MESSAGE = 'Refresh token is not valid';
/// Unica respuesta del login para email inexistente, contraseña incorrecta, usuario inactivo y
/// contraseña reemplazada mientras se verificaba.
export const INVALID_CREDENTIALS_MESSAGE = 'Credentials are not valid';
export const SESSION_NOT_FOUND_MESSAGE = 'Session not found';

export interface SessionDeviceInput {
	platform?: AuthSessionPlatform;
	label?: string | null;
}

/** Credenciales emitidas por el login con sesion y por cada refresh. */
export interface IssuedSessionCredentials {
	accessToken: string;
	accessTokenExpiresAt: string;
	refreshToken: string;
	refreshTokenExpiresAt: string;
	sessionId: string;
}

/**
 * Motivo interno de un refresh rechazado. Solo se usa en logs y pruebas; la respuesta HTTP es
 * siempre la misma (401 `Refresh token is not valid`).
 * - `INVALID`: ningun Refresh Token vigente o inmediatamente anterior tiene ese hash.
 * - `REUSED`: es el token anterior de la sesion, ya rotado (reintento, carrera entre pestañas o
 *   uso por un tercero: no se puede distinguir).
 * - `REVOKED`, `EXPIRED`, `USER_INACTIVE`: el token es el vigente pero la sesion no.
 */
export type RefreshFailureReason =
	| 'INVALID'
	| 'REUSED'
	| 'REVOKED'
	| 'EXPIRED'
	| 'USER_INACTIVE';

export type RefreshResult =
	| { ok: true; credentials: IssuedSessionCredentials; userId: string }
	| { ok: false; reason: RefreshFailureReason; sessionId?: string };

export interface ActiveSessionView {
	id: string;
	platform: AuthSessionPlatform;
	label: string | null;
	createdAt: string;
	lastUsedAt: string;
	expiresAt: string;
	absoluteExpiresAt: string;
	current: boolean;
}

interface ExecuteResult<T> {
	rows: T[];
	affected: number;
}

@Injectable()
export class AuthSessionsService {
	private readonly logger = new Logger('AuthSessions');
	private readonly accessTokenKey: Buffer;

	constructor(
		@InjectRepository(AuthSession)
		private readonly sessionRepository: Repository<AuthSession>,
		@InjectRepository(User)
		private readonly userRepository: Repository<User>,
		private readonly dataSource: DataSource,
		private readonly jwtService: JwtService,
		configService: ConfigService,
	) {
		const jwtSecret = configService.get<string>('JWT_SECRET_KEY');
		if (!jwtSecret) {
			throw new Error('JWT_SECRET_KEY no está definido en la configuración');
		}
		this.accessTokenKey = deriveSessionAccessTokenKey(jwtSecret);
	}

	/**
	 * Crea la sesion de un usuario ya autenticado y emite su primer par de credenciales. En la misma
	 * sentencia elimina hasta `SESSION_CLEANUP_BATCH` sesiones del usuario revocadas o vencidas hace
	 * mas de `SESSION_RETENTION_DAYS` (limpieza acotada, sin tareas en segundo plano). Una sesion
	 * activa nunca cumple la condicion. `SKIP LOCKED`: el login no espera ni compite por filas que
	 * otra transaccion tenga bloqueadas (por ejemplo, dos logins simultaneos del mismo usuario); esas
	 * filas quedan para el proximo login. Un viaje a la base. Los `user_devices` que todavia apunten
	 * a esas sesiones (las vencidas; las revocadas ya no tienen) se borran por la FK en cascada.
	 *
	 * La sesion solo se crea si, al insertarla, el usuario sigue activo y (con `verifiedPasswordHash`,
	 * como hace el login) su contraseña sigue siendo la que se verifico. La fila del usuario se lee
	 * `FOR SHARE`, incompatible con el `UPDATE users` de un cambio de contraseña:
	 * - si el cambio ya actualizo la fila, el login espera a que confirme, re-evalua la condicion
	 *   sobre el hash nuevo y no inserta nada (401 `Credentials are not valid`);
	 * - si el login llega primero, el cambio espera a que la sesion se confirme y despues la revoca
	 *   junto con las demas (la revocacion toma su snapshot despues de esa espera).
	 * Asi una contraseña reemplazada nunca deja una sesion activa, aunque el login la haya verificado
	 * (bcrypt) justo antes del cambio.
	 */
	async createSession(
		userId: string,
		device: SessionDeviceInput | undefined,
		verifiedPasswordHash?: string,
	): Promise<IssuedSessionCredentials> {
		const refreshToken = generateRefreshToken();

		const { rows } = await this.execute<{ id: string; expires_at: Date }>(
			`WITH stale AS (
				SELECT id FROM auth_sessions
				WHERE user_id = $1
					AND (revoked_at < now() - ($5::int * interval '1 day')
						OR expires_at < now() - ($5::int * interval '1 day'))
				LIMIT $8
				FOR UPDATE SKIP LOCKED
			), purged AS (
				DELETE FROM auth_sessions WHERE id IN (SELECT id FROM stale)
			), owner AS (
				SELECT id FROM users
				WHERE id = $1
					AND "isActive" = true
					AND ($9::text IS NULL OR password = $9::text)
				FOR SHARE
			)
			INSERT INTO auth_sessions
				(user_id, refresh_token_hash, platform, device_label, last_used_at, expires_at, absolute_expires_at)
			SELECT
				owner.id, $2, $3, $4, now(),
				LEAST(now() + ($6::int * interval '1 second'), now() + ($7::int * interval '1 second')),
				now() + ($7::int * interval '1 second')
			FROM owner
			RETURNING id, expires_at`,
			[
				userId,
				hashRefreshToken(refreshToken),
				device?.platform ?? AuthSessionPlatform.UNKNOWN,
				device?.label ?? null,
				SESSION_RETENTION_DAYS,
				SESSION_IDLE_TTL_SECONDS,
				SESSION_ABSOLUTE_TTL_SECONDS,
				SESSION_CLEANUP_BATCH,
				verifiedPasswordHash ?? null,
			],
		);

		const session = rows[0];
		if (!session) throw new UnauthorizedException(INVALID_CREDENTIALS_MESSAGE);

		return this.buildCredentials(userId, session.id, refreshToken, session.expires_at);
	}

	/**
	 * Rotacion de un solo uso. Una unica sentencia `UPDATE ... WHERE refresh_token_hash = <hash
	 * recibido> ... RETURNING` reemplaza el hash y extiende el vencimiento, de modo que no hay una
	 * ventana entre leer y escribir. Ante dos refresh simultaneos con el mismo token, PostgreSQL
	 * (READ COMMITTED) bloquea la fila: el segundo espera, re-evalua el WHERE sobre la version ya
	 * rotada y no encuentra coincidencia, asi que exactamente uno obtiene credenciales. Lo mismo con
	 * un logout o una revocacion concurrente: si confirma antes, el refresh no actualiza nada.
	 *
	 * El token anterior queda en `previous_refresh_token_hash` solo para reconocer su reutilizacion
	 * (motivo `REUSED`); nunca vuelve a emitir credenciales y la sesion no se revoca
	 * automaticamente, porque un reintento legitimo o dos pestañas no se pueden distinguir de un
	 * robo.
	 */
	async rotate(refreshToken: string): Promise<RefreshResult> {
		const presentedHash = hashRefreshToken(refreshToken);
		const nextRefreshToken = generateRefreshToken();

		const { rows } = await this.execute<{
			id: string;
			user_id: string;
			expires_at: Date;
		}>(
			`UPDATE auth_sessions AS s
			SET refresh_token_hash = $2,
				previous_refresh_token_hash = s.refresh_token_hash,
				last_used_at = now(),
				expires_at = LEAST(now() + ($3::int * interval '1 second'), s.absolute_expires_at)
			FROM users AS u
			WHERE s.refresh_token_hash = $1
				AND u.id = s.user_id
				AND u."isActive" = true
				AND s.revoked_at IS NULL
				AND s.expires_at > now()
				AND s.absolute_expires_at > now()
			RETURNING s.id, s.user_id, s.expires_at`,
			[presentedHash, hashRefreshToken(nextRefreshToken), SESSION_IDLE_TTL_SECONDS],
		);

		const rotated = rows[0];
		if (rotated) {
			return {
				ok: true,
				userId: rotated.user_id,
				credentials: this.buildCredentials(
					rotated.user_id,
					rotated.id,
					nextRefreshToken,
					rotated.expires_at,
				),
			};
		}

		return this.diagnoseRejectedRefresh(presentedHash);
	}

	/** `POST /auth/refresh`: igual que `rotate` pero con un 401 unico ante cualquier rechazo. */
	async refresh(refreshToken: string): Promise<IssuedSessionCredentials> {
		const result = await this.rotate(refreshToken);
		if (!result.ok) throw new UnauthorizedException(INVALID_REFRESH_TOKEN_MESSAGE);
		return result.credentials;
	}

	/**
	 * Usuario de un Access Token de sesion, en un solo viaje: la sesion debe existir, pertenecer a
	 * `sub`, no estar revocada ni vencida. `isActive` lo evalua quien llama. `null` si no es valida.
	 */
	findUserForSessionAccessToken(userId: string, sessionId: string): Promise<User | null> {
		return this.userRepository
			.createQueryBuilder('user')
			.innerJoin(AuthSession, 'session', 'session.userId = user.id')
			.where('session.id = :sessionId', { sessionId })
			.andWhere('user.id = :userId', { userId })
			.andWhere('session.revokedAt IS NULL')
			.andWhere('session.expiresAt > now()')
			.andWhere('session.absoluteExpiresAt > now()')
			.getOne();
	}

	/**
	 * Si la sesion existe, pertenece al usuario y sigue vigente (mismas condiciones que
	 * `findUserForSessionAccessToken`). Lectura sin locks; con `manager` corre en esa transaccion.
	 */
	async isSessionActive(
		userId: string,
		sessionId: string,
		manager?: EntityManager,
	): Promise<boolean> {
		const { rows } = await this.execute<{ active: boolean }>(
			`SELECT EXISTS (
				SELECT 1 FROM auth_sessions
				WHERE id = $1 AND user_id = $2
					AND revoked_at IS NULL
					AND expires_at > now()
					AND absolute_expires_at > now()
			) AS active`,
			[sessionId, userId],
			manager,
		);
		return rows[0]?.active === true;
	}

	/**
	 * Revoca una sesion del usuario si sigue activa y borra sus dispositivos FCM. Idempotente.
	 * Devuelve si la revoco esta llamada.
	 */
	async revokeSession(
		userId: string,
		sessionId: string,
		reason: AuthSessionRevokedReason,
	): Promise<boolean> {
		const rows = await this.revokeAndRemoveDevices<{ id: string }>(
			`UPDATE auth_sessions SET revoked_at = now(), revoked_reason = $3
			WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
			RETURNING id`,
			[sessionId, userId, reason],
			(revoked) => revoked.map((row) => row.id),
		);
		return rows.length > 0;
	}

	/**
	 * Revoca la sesion a la que pertenece un Refresh Token, sea el vigente o el inmediatamente
	 * anterior: un logout que corre a la par de un refresh de otra pestaña (que ya roto el token)
	 * igual cierra la sesion. Tener el token prueba que la sesion es de quien lo presenta. Borra los
	 * dispositivos FCM de la sesion.
	 */
	async revokeByRefreshToken(
		refreshToken: string,
		reason: AuthSessionRevokedReason,
	): Promise<boolean> {
		const hash = hashRefreshToken(refreshToken);
		const rows = await this.revokeAndRemoveDevices<{ id: string }>(
			`UPDATE auth_sessions SET revoked_at = now(), revoked_reason = $2
			WHERE (refresh_token_hash = $1 OR previous_refresh_token_hash = $1)
				AND revoked_at IS NULL
			RETURNING id`,
			[hash, reason],
			(revoked) => revoked.map((row) => row.id),
		);
		return rows.length > 0;
	}

	/**
	 * `POST /auth/logout`. Revoca como maximo UNA sesion y nunca una que las credenciales no
	 * identifiquen sin ambiguedad:
	 * - Access Token valido: solo su sesion (`sid` de `sub`). Un `refreshToken` adicional se ignora,
	 *   aunque sea de otra sesion u otro usuario.
	 * - Sin Access Token valido: la sesion del `refreshToken` (su posesion prueba que es propia).
	 * Los dispositivos FCM de la sesion revocada se borran en la misma transaccion; los de otras
	 * sesiones y los registros historicos sin sesion (`session_id NULL`) no se tocan.
	 * Idempotente: la respuesta no informa si habia algo para revocar.
	 */
	async logout(
		authContext: AuthContext | undefined,
		refreshToken: string | undefined,
	): Promise<void> {
		if (authContext) {
			await this.revokeSession(
				authContext.userId,
				authContext.sessionId,
				AuthSessionRevokedReason.LOGOUT,
			);
			return;
		}

		if (!refreshToken) return;

		await this.revokeByRefreshToken(refreshToken, AuthSessionRevokedReason.LOGOUT);
	}

	/**
	 * Revoca todas las sesiones activas del usuario y borra sus dispositivos FCM. Con `manager` corre
	 * dentro de esa transaccion (cambio de contraseña). Devuelve cuantas se revocaron.
	 * Los registros FCM historicos sin sesion (`session_id NULL`) no se borran aca: ya no reciben
	 * push (ver `UserDeviceService`) y su limpieza fisica es una decision aparte.
	 */
	async revokeAllForUser(
		userId: string,
		reason: AuthSessionRevokedReason,
		manager?: EntityManager,
	): Promise<number> {
		const rows = await this.revokeAndRemoveDevices<{ id: string }>(
			`UPDATE auth_sessions SET revoked_at = now(), revoked_reason = $2
			WHERE user_id = $1
				AND revoked_at IS NULL
				AND expires_at > now()
				AND absolute_expires_at > now()
			RETURNING id`,
			[userId, reason],
			(revoked) => revoked.map((row) => row.id),
			manager,
		);
		return rows.length;
	}

	/**
	 * `DELETE /auth/sessions/:sessionId`. `revoked` si era una sesion activa propia (y se borran sus
	 * dispositivos FCM), `already_inactive` si es propia pero ya estaba revocada o vencida,
	 * `not_found` si no existe o es de otro usuario (no se distinguen).
	 */
	async revokeOwnSession(
		userId: string,
		sessionId: string,
	): Promise<'revoked' | 'already_inactive' | 'not_found'> {
		const rows = await this.revokeAndRemoveDevices<{ owned: number; revoked_id: string | null }>(
			`WITH target AS (
				SELECT id FROM auth_sessions WHERE id = $1 AND user_id = $2
			), revoked AS (
				UPDATE auth_sessions AS s SET revoked_at = now(), revoked_reason = $3
				FROM target
				WHERE s.id = target.id
					AND s.revoked_at IS NULL
					AND s.expires_at > now()
					AND s.absolute_expires_at > now()
				RETURNING s.id
			)
			SELECT (SELECT count(*) FROM target)::int AS owned,
				(SELECT id FROM revoked) AS revoked_id`,
			[sessionId, userId, AuthSessionRevokedReason.USER_REVOKED],
			(result) => (result[0]?.revoked_id ? [result[0].revoked_id] : []),
		);

		const { owned, revoked_id } = rows[0];
		if (revoked_id) return 'revoked';
		if (owned > 0) return 'already_inactive';
		return 'not_found';
	}

	async revokeOwnSessionOrFail(userId: string, sessionId: string): Promise<void> {
		const result = await this.revokeOwnSession(userId, sessionId);
		if (result === 'not_found') throw new NotFoundException(SESSION_NOT_FOUND_MESSAGE);
	}

	/** Sesiones activas del usuario, de la usada mas recientemente a la mas antigua. */
	async listActiveSessions(
		userId: string,
		currentSessionId: string,
	): Promise<ActiveSessionView[]> {
		const sessions = await this.sessionRepository
			.createQueryBuilder('session')
			.where('session.userId = :userId', { userId })
			.andWhere('session.revokedAt IS NULL')
			.andWhere('session.expiresAt > now()')
			.andWhere('session.absoluteExpiresAt > now()')
			.orderBy('session.lastUsedAt', 'DESC')
			.addOrderBy('session.createdAt', 'DESC')
			.getMany();

		return sessions.map((session) => ({
			id: session.id,
			platform: session.platform,
			label: session.deviceLabel,
			createdAt: session.createdAt.toISOString(),
			lastUsedAt: session.lastUsedAt.toISOString(),
			expiresAt: session.expiresAt.toISOString(),
			absoluteExpiresAt: session.absoluteExpiresAt.toISOString(),
			current: session.id === currentSessionId,
		}));
	}

	private async diagnoseRejectedRefresh(presentedHash: string): Promise<RefreshResult> {
		/// Solo en el camino de error: un viaje extra para registrar el motivo (sin el token).
		const { rows } = await this.execute<{
			id: string;
			user_id: string;
			is_current: boolean;
			revoked: boolean;
			expired: boolean;
			user_active: boolean;
		}>(
			`SELECT s.id, s.user_id,
				s.refresh_token_hash = $1 AS is_current,
				s.revoked_at IS NOT NULL AS revoked,
				(s.expires_at <= now() OR s.absolute_expires_at <= now()) AS expired,
				u."isActive" AS user_active
			FROM auth_sessions AS s
			INNER JOIN users AS u ON u.id = s.user_id
			WHERE s.refresh_token_hash = $1 OR s.previous_refresh_token_hash = $1
			LIMIT 1`,
			[presentedHash],
		);

		const session = rows[0];
		if (!session) return { ok: false, reason: 'INVALID' };

		let reason: RefreshFailureReason;
		if (session.revoked) reason = 'REVOKED';
		else if (session.expired) reason = 'EXPIRED';
		else if (!session.user_active) reason = 'USER_INACTIVE';
		else if (!session.is_current) reason = 'REUSED';
		else reason = 'INVALID';

		if (reason === 'REUSED') {
			this.logger.warn(
				`Refresh token reuse: an already rotated refresh token was presented for session ${session.id} (user ${session.user_id}). The session was not revoked.`,
			);
		}

		return { ok: false, reason, sessionId: session.id };
	}

	private buildCredentials(
		userId: string,
		sessionId: string,
		refreshToken: string,
		refreshTokenExpiresAt: Date,
	): IssuedSessionCredentials {
		const issuedAt = Math.floor(Date.now() / 1000);
		const expiresAt = issuedAt + ACCESS_TOKEN_TTL_SECONDS;

		const accessToken = this.jwtService.sign(
			{ sid: sessionId, iat: issuedAt },
			{
				secret: this.accessTokenKey,
				algorithm: ACCESS_TOKEN_ALGORITHM,
				expiresIn: ACCESS_TOKEN_TTL_SECONDS,
				issuer: ACCESS_TOKEN_ISSUER,
				audience: ACCESS_TOKEN_AUDIENCE,
				subject: userId,
				keyid: ACCESS_TOKEN_KEY_ID,
				header: { alg: ACCESS_TOKEN_ALGORITHM, typ: ACCESS_TOKEN_TYPE },
			},
		);

		return {
			accessToken,
			accessTokenExpiresAt: new Date(expiresAt * 1000).toISOString(),
			refreshToken,
			refreshTokenExpiresAt: refreshTokenExpiresAt.toISOString(),
			sessionId,
		};
	}

	/**
	 * Ejecuta una revocacion (`revokeSql`) y borra los dispositivos FCM (`user_devices`) de las
	 * sesiones que revoco, en una transaccion (la de `manager` si se pasa). Devuelve las filas de
	 * `revokeSql`.
	 *
	 * Son DOS sentencias a proposito. `POST /workspace/devices` bloquea la sesion `FOR SHARE` antes
	 * de escribir (ver `UPSERT_USER_DEVICE_SQL`), asi que si un registro de la misma sesion esta en
	 * curso, el `UPDATE` de la revocacion espera a que confirme. En READ COMMITTED cada sentencia
	 * toma su snapshot al empezar: un `DELETE` en la misma sentencia que el `UPDATE` (un CTE) no
	 * veria ese registro recien confirmado y lo dejaria apuntando a una sesion revocada. El `DELETE`
	 * posterior toma su snapshot despues de esa espera y si lo ve. Un registro que llega despues del
	 * `UPDATE` espera a que esta transaccion confirme y encuentra la sesion revocada (401).
	 *
	 * Orden de locks: fila de la sesion y despues filas de `user_devices`, igual que el registro, por
	 * lo que no se forman ciclos (deadlocks) entre registros y revocaciones.
	 */
	private async revokeAndRemoveDevices<T>(
		revokeSql: string,
		parameters: unknown[],
		revokedSessionIds: (rows: T[]) => string[],
		manager?: EntityManager,
	): Promise<T[]> {
		const run = async (transactionManager: EntityManager): Promise<T[]> => {
			const { rows } = await this.execute<T>(revokeSql, parameters, transactionManager);
			const sessionIds = revokedSessionIds(rows);

			if (sessionIds.length) {
				await this.execute(
					`DELETE FROM user_devices WHERE session_id = ANY($1::uuid[])`,
					[sessionIds],
					transactionManager,
				);
			}
			return rows;
		};

		return manager ? run(manager) : this.dataSource.transaction(run);
	}

	/**
	 * SQL con resultado estructurado: para UPDATE/DELETE el `query()` comun de TypeORM devuelve
	 * `[filas, cantidad]` y para el resto solo las filas; aca siempre `{ rows, affected }`.
	 */
	private async execute<T = unknown>(
		sql: string,
		parameters: unknown[],
		manager?: EntityManager,
	): Promise<ExecuteResult<T>> {
		const transactionalRunner = manager?.queryRunner;
		const runner = transactionalRunner ?? this.dataSource.createQueryRunner();
		try {
			const result = await runner.query(sql, parameters, true);
			const rows = (result.records ?? []) as T[];
			return { rows, affected: result.affected ?? rows.length };
		} finally {
			if (!transactionalRunner) await runner.release();
		}
	}
}
