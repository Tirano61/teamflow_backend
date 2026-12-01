import {
	Injectable,
	InternalServerErrorException,
	Logger,
	NotFoundException,
	UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, SelectQueryBuilder } from 'typeorm';
import { AuthContext } from '../../auth/interfaces/auth-context.interface';
import { MembershipStatus } from '../../memberships/enums/membership-status.enum';
import { UserDevice } from '../entities/user_device.entity';
import { UpsertUserDeviceDto } from '../dto/upsert-user-device.dto';
import { DevicePlatform } from '../enums/device-platform.enum';

/** Dispositivo al que se envia un push, con el usuario por cuenta del cual se envia. */
export interface PushRecipientDevice {
	userId: string;
	token: string;
}

/**
 * Respuesta de `POST /workspace/devices`: la misma forma de siempre. No incluye `session_id`,
 * que el cliente no necesita.
 */
export interface RegisteredDeviceResponse {
	id: string;
	user: { id: string };
	fcmToken: string;
	platform: DevicePlatform;
	lastSeenAt: Date;
	createdAt: Date;
	updatedAt: Date;
}

interface UpsertedDeviceRow {
	id: string;
	user_id: string;
	fcm_token: string;
	platform: DevicePlatform;
	last_seen_at: Date;
	created_at: Date;
	updated_at: Date;
	previous_user_id: string | null;
}

/// Mismo mensaje que `JwtStrategy` cuando la sesion del Access Token no es valida.
const SESSION_NOT_VALID_MESSAGE = 'Token not valid';

/**
 * Registro atomico de un token FCM (`POST /workspace/devices`). Parametros: `$1` token, `$2` usuario,
 * `$3` plataforma, `$4` sesion del Access Token o `NULL` con un JWT antiguo.
 *
 * Con sesion, `session` la bloquea `FOR SHARE` si sigue vigente y es del usuario; si no, `source`
 * queda vacio y no se escribe nada. El bloqueo es lo que impide registrar un token en una sesion
 * que se esta revocando:
 * - si la revocacion (`UPDATE auth_sessions`) llego antes, este `FOR SHARE` espera a que confirme,
 *   vuelve a evaluar la fila ya revocada y la descarta: no se inserta nada (401);
 * - si el registro llego antes, la revocacion espera a que este confirme y despues borra los
 *   dispositivos de la sesion en una sentencia posterior (ver `AuthSessionsService`), que ya ve
 *   este registro.
 * Con un JWT antiguo `source` es una sola fila con `session_id = NULL`.
 *
 * `ON CONFLICT (fcm_token)` reasigna el token (usuario y sesion) en la misma sentencia: un token
 * tiene un unico registro y queda con la credencial que lo registro por ultima vez.
 */
export const UPSERT_USER_DEVICE_SQL = `
	WITH session AS (
		SELECT id FROM public.auth_sessions
		WHERE id = $4::uuid
			AND user_id = $2::uuid
			AND revoked_at IS NULL
			AND expires_at > now()
			AND absolute_expires_at > now()
		FOR SHARE
	), source AS (
		SELECT NULL::uuid AS session_id WHERE $4::uuid IS NULL
		UNION ALL
		SELECT id FROM session
	), previous AS (
		SELECT user_id FROM public.user_devices WHERE fcm_token = $1::text
	)
	INSERT INTO public.user_devices (user_id, session_id, fcm_token, platform, last_seen_at)
	SELECT $2::uuid, source.session_id, $1::text, $3::public.device_platform_enum, now()
	FROM source
	ON CONFLICT (fcm_token) DO UPDATE SET
		user_id = EXCLUDED.user_id,
		session_id = EXCLUDED.session_id,
		platform = EXCLUDED.platform,
		last_seen_at = EXCLUDED.last_seen_at,
		updated_at = now()
	RETURNING
		id, user_id, fcm_token, platform, last_seen_at, created_at, updated_at,
		(SELECT user_id FROM previous) AS previous_user_id
`;

/**
 * Sesion vigente: misma condicion que `JwtStrategy` y `AuthSessionsService` (no revocada, ni
 * vencida por inactividad ni por limite absoluto, segun el reloj de PostgreSQL).
 */
const ACTIVE_SESSION_SQL = `session.revoked_at IS NULL
	AND session.expires_at > now()
	AND session.absolute_expires_at > now()`;

@Injectable()
export class UserDeviceService {
	private readonly logger = new Logger(UserDeviceService.name);
	private readonly staleAfterDays: number | null;

	constructor(
		@InjectRepository(UserDevice)
		private readonly userDeviceRepository: Repository<UserDevice>,
		configService: ConfigService,
	) {
		this.staleAfterDays = this.parseStaleAfterDays(
			configService.get<string>('FCM_DEVICE_STALE_AFTER_DAYS'),
		);
	}

	/**
	 * `FCM_DEVICE_STALE_AFTER_DAYS` (opcional): si se define con un entero positivo, los envios
	 * automaticos omiten los dispositivos cuyo `last_seen_at` es mas antiguo que esa cantidad de
	 * dias. No borra registros. Sin definir (o invalido) no se filtra por antiguedad.
	 */
	private parseStaleAfterDays(raw: string | undefined): number | null {
		const value = raw?.trim();
		if (!value) return null;

		const days = Number(value);
		if (!Number.isInteger(days) || days <= 0) {
			this.logger.warn(
				'FCM_DEVICE_STALE_AFTER_DAYS must be a positive integer; stale device filtering is disabled.',
			);
			return null;
		}
		return days;
	}

	private normalizeToken(token: string): string {
		return token.trim();
	}

	/**
	 * Registra el token para el usuario autenticado en una sola sentencia atomica
	 * (`UPSERT_USER_DEVICE_SQL`). Si el token ya existia (mismo dispositivo con otra cuenta u otra
	 * sesion, o registro repetido), la fila se reasigna a este usuario y a esta sesion y se actualizan
	 * `platform` y `last_seen_at`. Dos registros concurrentes del mismo token no pueden duplicarlo:
	 * el ultimo en confirmar queda como dueno.
	 *
	 * La sesion sale siempre del Access Token verificado (`authContext`), nunca del cliente. Con un
	 * JWT antiguo el registro queda sin sesion. 401 si la sesion se revoco o vencio despues de que
	 * `JwtStrategy` validara la request.
	 */
	async upsertUserDevice(
		dto: UpsertUserDeviceDto,
		authContext: AuthContext,
	): Promise<RegisteredDeviceResponse> {
		const normalizedToken = this.normalizeToken(dto.token);
		const { userId } = authContext;
		const sessionId = authContext.kind === 'session' ? authContext.sessionId : null;

		const rows: UpsertedDeviceRow[] = await this.userDeviceRepository.query(
			UPSERT_USER_DEVICE_SQL,
			[normalizedToken, userId, dto.platform, sessionId],
		);

		const row = rows[0];
		if (!row) {
			if (sessionId) throw new UnauthorizedException(SESSION_NOT_VALID_MESSAGE);
			throw new InternalServerErrorException('Unable to register device token');
		}

		if (row.previous_user_id && row.previous_user_id !== userId) {
			this.logger.log(
				`Device token reassigned deviceId=${row.id} fromUserId=${row.previous_user_id} toUserId=${userId}`,
			);
		}

		// Misma forma de respuesta que antes: el registro con `user` reducido a `{ id }`.
		return {
			id: row.id,
			user: { id: row.user_id },
			fcmToken: row.fcm_token,
			platform: row.platform,
			lastSeenAt: row.last_seen_at,
			createdAt: row.created_at,
			updatedAt: row.updated_at,
		};
	}

	/**
	 * `DELETE /workspace/devices`, en una sola sentencia. El token debe ser del usuario autenticado.
	 * Con un Access Token de sesion, ademas, no puede ser de OTRA sesion vigente del usuario (esa se
	 * cierra con `DELETE /auth/sessions/:id`, que tambien borra sus dispositivos); si puede ser de la
	 * sesion actual, de un JWT antiguo (`session_id NULL`) o de una sesion propia ya revocada o
	 * vencida. Con un JWT antiguo, cualquier dispositivo del usuario (comportamiento anterior).
	 * 404 en cualquier otro caso, sin distinguir el motivo y sin tocar el registro.
	 */
	async removeUserDeviceByToken(token: string, authContext: AuthContext): Promise<void> {
		const normalizedToken = this.normalizeToken(token);
		const sessionId = authContext.kind === 'session' ? authContext.sessionId : null;

		const result: [unknown[], number] = await this.userDeviceRepository.query(
			`
				DELETE FROM public.user_devices AS device
				WHERE device.fcm_token = $1::text
					AND device.user_id = $2::uuid
					AND (
						$3::uuid IS NULL
						OR device.session_id IS NULL
						OR device.session_id = $3::uuid
						OR NOT EXISTS (
							SELECT 1 FROM public.auth_sessions AS session
							WHERE session.id = device.session_id AND ${ACTIVE_SESSION_SQL}
						)
					)
			`,
			[normalizedToken, authContext.userId, sessionId],
		);

		if (!result[1]) {
			throw new NotFoundException('Device token not found for current user');
		}
	}

	/**
	 * Solo dispositivos que pueden recibir push: los asociados a una sesion vigente. Quedan fuera los
	 * registros historicos sin sesion (`session_id NULL`, de los JWT antiguos) y los de sesiones
	 * revocadas o vencidas, aunque sigan en la tabla. Es un `INNER JOIN` por clave primaria dentro de
	 * la misma consulta: no agrega consultas por token.
	 */
	private onlyUsableDevices<T extends SelectQueryBuilder<UserDevice>>(query: T): T {
		query.innerJoin('device.session', 'session', ACTIVE_SESSION_SQL);
		return query;
	}

	async findPushDevicesByUserId(userId: string): Promise<PushRecipientDevice[]> {
		const query = this.userDeviceRepository
			.createQueryBuilder('device')
			.select('device.fcm_token', 'token')
			.where('device.user_id = :userId', { userId })
			.orderBy('device.updated_at', 'DESC');

		const devices = await this.onlyUsableDevices(query).getRawMany<{ token: string }>();
		return devices.map((device) => ({ userId, token: device.token }));
	}

	/**
	 * Destinatarios de un evento de `organizationId`, en una sola consulta: dispositivos de usuarios
	 * activos (`users.isActive`) con Membership `ACTIVE` en esa organization, excluyendo al actor, los
	 * registros historicos sin sesion y los dispositivos de sesiones revocadas o vencidas.
	 * La Membership se evalua en el momento del envio, asi que una suspension o salida previa ya
	 * excluye al usuario. `fcm_token` es unico, la Membership es unica por (user, organization) y la
	 * sesion se une por su clave primaria, por lo que no hay filas duplicadas.
	 */
	async findPushRecipientsForOrganization(
		organizationId: string,
		excludedUserId: string,
	): Promise<PushRecipientDevice[]> {
		const query = this.userDeviceRepository
			.createQueryBuilder('device')
			.innerJoin('device.user', 'user')
			.innerJoin(
				'user.memberships',
				'membership',
				'membership.organization_id = :organizationId AND membership.status = :activeStatus',
				{ organizationId, activeStatus: MembershipStatus.ACTIVE },
			)
			.select('device.fcm_token', 'token')
			.addSelect('user.id', 'userId')
			.where('user.isActive = true')
			.andWhere('user.id <> :excludedUserId', { excludedUserId });

		if (this.staleAfterDays !== null) {
			query.andWhere('device.last_seen_at >= now() - make_interval(days => :staleAfterDays)', {
				staleAfterDays: this.staleAfterDays,
			});
		}

		return this.onlyUsableDevices(query).getRawMany<PushRecipientDevice>();
	}

	/**
	 * Elimina registros que Firebase rechazo de forma definitiva. Cada token se borra solo si sigue
	 * perteneciendo al usuario para el que se envio: si en el medio se reasigno a otra cuenta, el
	 * registro nuevo no se toca.
	 */
	async removeRejectedDevices(devices: PushRecipientDevice[]): Promise<number> {
		if (!devices.length) return 0;

		const result: [unknown[], number] = await this.userDeviceRepository.query(
			`
				DELETE FROM public.user_devices AS device
				USING unnest($1::text[], $2::uuid[]) AS rejected(token, user_id)
				WHERE device.fcm_token = rejected.token AND device.user_id = rejected.user_id
			`,
			[devices.map((device) => device.token), devices.map((device) => device.userId)],
		);

		return result[1] ?? 0;
	}
}
