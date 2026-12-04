import {
	BadRequestException,
	Injectable,
	InternalServerErrorException,
	Logger,
	OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, randomUUID } from 'crypto';
import { DataSource, EntityManager, Repository } from 'typeorm';
import {
	PASSWORD_RECOVERY_ACCOUNT_WINDOWS,
	PASSWORD_RECOVERY_ADVISORY_LOCK_CLASS,
	PASSWORD_RECOVERY_CLEANUP_BATCH,
	PASSWORD_RECOVERY_CODE_TTL_MS,
	PASSWORD_RECOVERY_MAX_ATTEMPTS,
	PASSWORD_RECOVERY_MAX_IN_FLIGHT,
	PASSWORD_RECOVERY_RESEND_COOLDOWN_MS,
	PASSWORD_RECOVERY_RETENTION_DAYS,
	PASSWORD_RECOVERY_SHUTDOWN_DRAIN_MS,
} from '../../config/password-recovery.config';
import { describeErrorForLog } from '../../filters/error-log.util';
import { MailService } from '../../mail/mail.service';
import { NEW_PASSWORD_MUST_DIFFER_MESSAGE } from '../auth.service';
import { ResetPasswordWithCodeDto } from '../dto/password-recovery.dto';
import { User } from '../entities/user.entity';
import { AuthSessionRevokedReason } from '../enums/auth-session.enums';
import { PasswordRecoveryCodeStatus as Status } from '../enums/password-recovery-code-status.enum';
import { normalizeEmail } from '../helpers/normalize-email';
import { hashPassword, verifyPassword } from '../helpers/password-hashing';
import {
	derivePasswordRecoveryCodeKey,
	generatePasswordRecoveryCode,
	hashPasswordRecoveryCode,
	passwordRecoveryCodeHashesMatch,
} from '../helpers/password-recovery-code';
import { buildPasswordRecoveryEmail } from '../templates/password-recovery-email.template';
import { AuthSessionsService } from './auth-sessions.service';

/// Unica respuesta de la solicitud, exista o no la cuenta.
export const PASSWORD_RECOVERY_REQUESTED_MESSAGE =
	'If the email belongs to an active account, a recovery code will be sent to it';
/// Unico rechazo del reset para email inexistente, cuenta inactiva, sin codigo, codigo incorrecto,
/// vencido, usado, reemplazado o bloqueado.
export const INVALID_RECOVERY_CODE_MESSAGE = 'Invalid or expired recovery code';
export const PASSWORD_RESET_MESSAGE = 'Password reset successfully. Sign in with the new password';

const RETENTION_MS = PASSWORD_RECOVERY_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const LONGEST_ACCOUNT_WINDOW_MS = Math.max(
	...PASSWORD_RECOVERY_ACCOUNT_WINDOWS.map((window) => window.windowMs),
);

interface RecoveryAccount {
	id: string;
	email: string;
	fullName: string | null;
	isActive: boolean;
}

/// Resultado de la fase 1 de una solicitud: el codigo solo existe en memoria hasta enviarlo.
type IssueOutcome = { kind: 'issued'; id: string; code: string } | { kind: 'throttled' };

/// Los rechazos del reset se devuelven en lugar de lanzarse dentro de la transaccion, para que se
/// confirme lo que el intento escribio (intento fallido, LOCKED, EXPIRED) y despues se responda.
type ResetOutcome = { kind: 'reset' } | { kind: 'rejected' } | { kind: 'same-password' };

interface PendingCodeRow {
	id: string;
	code_hash: string;
	expires_at: Date;
}

/**
 * Recuperacion de contraseña por email, sin sesion ni organization:
 * - `requestRecovery`: responde enseguida y en segundo plano emite un codigo de 6 digitos y lo envia
 *   con Brevo (si la cuenta existe, esta activa y no supero sus cupos).
 * - `resetPassword`: verifica el codigo, cambia la contraseña y revoca todas las sesiones en una
 *   transaccion.
 *
 * El codigo se guarda como HMAC (clave derivada de `SECURITY_VERIFICATION_SECRET`), nunca en claro, y
 * no aparece en respuestas ni logs.
 */
@Injectable()
export class PasswordRecoveryService implements OnModuleDestroy {
	private readonly logger = new Logger('PasswordRecovery');
	/// Solicitudes en curso por email normalizado (hasheado): una segunda solicitud del mismo email
	/// mientras la primera se procesa se descarta.
	private readonly inFlight = new Map<string, Promise<void>>();
	/// La aplicacion se esta cerrando: no se inician solicitudes nuevas.
	private closing = false;
	private codeKey?: Buffer;

	constructor(
		@InjectRepository(User)
		private readonly userRepository: Repository<User>,
		private readonly authSessionsService: AuthSessionsService,
		private readonly mailService: MailService,
		private readonly configService: ConfigService,
		private readonly dataSource: DataSource,
	) {}

	/**
	 * `POST /auth/password-recovery/request`. No espera nada que dependa de la cuenta: la respuesta
	 * sale igual y en el mismo tiempo exista o no el email (evita la enumeracion por contenido y por
	 * tiempo). Busqueda, cupos, emision y envio corren despues, en `processRequest`.
	 */
	requestRecovery(rawEmail: string): void {
		const email = normalizeEmail(rawEmail);
		const key = createHash('sha256').update(email).digest('hex');

		if (this.closing) {
			this.logger.warn('Password recovery request discarded: the application is shutting down');
			return;
		}
		if (this.inFlight.has(key)) return;
		if (this.inFlight.size >= PASSWORD_RECOVERY_MAX_IN_FLIGHT) {
			this.logger.warn('Password recovery request discarded: too many requests in progress');
			return;
		}

		const job = Promise.resolve()
			.then(() => this.processRequest(email))
			.catch((error: unknown) => {
				const { message, stack } = describeErrorForLog(error);
				this.logger.error(`Password recovery request failed: ${message}`, stack);
			})
			.finally(() => this.inFlight.delete(key));
		this.inFlight.set(key, job);
	}

	/** Espera las solicitudes en segundo plano (al cerrar la aplicacion y en las pruebas). */
	async waitForPendingRequests(): Promise<void> {
		while (this.inFlight.size > 0) {
			await Promise.allSettled([...this.inFlight.values()]);
		}
	}

	/**
	 * Apagado ordenado (`app.close()` o SIGTERM/SIGINT con `enableShutdownHooks`, ver `main.ts`):
	 * deja de aceptar solicitudes y espera las que estan en curso, como maximo
	 * `PASSWORD_RECOVERY_SHUTDOWN_DRAIN_MS`. Corre antes de que TypeORM cierre la conexion. Lo que no
	 * termine a tiempo queda como si el proceso se cortara (ver la documentacion: un codigo `SENDING`
	 * nunca se activa).
	 */
	async onModuleDestroy(): Promise<void> {
		this.closing = true;
		if (this.inFlight.size === 0) return;

		let timer: NodeJS.Timeout | undefined;
		const timedOut = new Promise<'timeout'>((resolve) => {
			timer = setTimeout(() => resolve('timeout'), PASSWORD_RECOVERY_SHUTDOWN_DRAIN_MS);
		});
		const result = await Promise.race([this.waitForPendingRequests(), timedOut]);
		clearTimeout(timer);
		if (result === 'timeout') {
			this.logger.warn(
				`Shutting down with ${this.inFlight.size} password recovery request(s) still in progress`,
			);
		}
	}

	/**
	 * `POST /auth/password-recovery/reset`.
	 *
	 * 1. Busca la cuenta por email normalizado y calcula el hash bcrypt de la contraseña nueva. Los dos
	 *    pasos ocurren siempre, exista o no la cuenta, para no responder mas rapido en un caso.
	 * 2. En UNA transaccion: bloquea el codigo `PENDING` del usuario (`FOR UPDATE`, serializa los
	 *    intentos concurrentes), lo compara en tiempo constante y, si falla, registra el intento
	 *    (`LOCKED` al llegar al maximo, `EXPIRED` si vencio). Sin cuenta o sin codigo corre la misma
	 *    sentencia sobre un id inexistente: mismas consultas en todos los rechazos.
	 * 3. Codigo correcto: bloquea la fila del usuario, rechaza una contraseña igual a la vigente (sin
	 *    consumir el codigo), reemplaza el hash, consume el codigo, invalida cualquier otro abierto y
	 *    revoca todas las sesiones (y sus dispositivos FCM) con `revokeAllForUser`. Si algo falla, no
	 *    cambia nada.
	 *
	 * No emite tokens ni crea sesiones: el cliente vuelve al login.
	 */
	async resetPassword(dto: ResetPasswordWithCodeDto): Promise<{ ok: true; message: string }> {
		const codeKey = this.getCodeKey();
		if (!codeKey) throw new InternalServerErrorException('Password recovery is not configured');

		const email = normalizeEmail(dto.email);
		const account = await this.userRepository.findOne({ where: { email }, select: { id: true } });
		const newPasswordHash = await hashPassword(dto.newPassword);
		/// Sin cuenta se usa un id aleatorio: las consultas no encuentran filas.
		const userId = account?.id ?? randomUUID();

		const outcome = await this.dataSource.transaction(async (manager): Promise<ResetOutcome> => {
			const [pending] = await manager.query<PendingCodeRow[]>(
				`SELECT id, code_hash, expires_at FROM password_recovery_codes
				WHERE user_id = $1 AND status = $2
				FOR UPDATE`,
				[userId, Status.PENDING],
			);

			/// El reloj se lee despues de obtener el lock: un codigo que vencio mientras esperaba se rechaza.
			const now = new Date();
			const presentedHash = hashPasswordRecoveryCode(
				codeKey,
				{ id: pending?.id ?? userId, userId },
				dto.code,
			);
			const expired = pending ? pending.expires_at.getTime() <= now.getTime() : false;
			const matches = pending ? passwordRecoveryCodeHashesMatch(pending.code_hash, presentedHash) : false;

			if (!pending || expired || !matches) {
				await this.recordFailedAttempt(manager, pending?.id ?? randomUUID(), expired, now);
				return { kind: 'rejected' };
			}

			const [user] = await manager.query<Array<{ password: string; isActive: boolean }>>(
				`SELECT password, "isActive" FROM users WHERE id = $1 FOR UPDATE`,
				[userId],
			);
			if (!user?.isActive) return { kind: 'rejected' };

			/// bcrypt solo usa los primeros 72 bytes: dos textos distintos pueden ser la misma clave.
			if (await verifyPassword(dto.newPassword, user.password)) return { kind: 'same-password' };

			await manager.query(`UPDATE users SET password = $2, updated_at = now() WHERE id = $1`, [
				userId,
				newPasswordHash,
			]);
			await manager.query(
				`UPDATE password_recovery_codes SET status = $2, consumed_at = $3, updated_at = now()
				WHERE id = $1`,
				[pending.id, Status.CONSUMED, now],
			);
			/// Un codigo emitido que todavia se esta enviando tampoco debe servir despues del reset.
			await manager.query(
				`UPDATE password_recovery_codes SET status = $2, invalidated_at = $3, updated_at = now()
				WHERE user_id = $1 AND status IN ($4, $5)`,
				[userId, Status.SUPERSEDED, now, Status.PENDING, Status.SENDING],
			);
			await this.authSessionsService.revokeAllForUser(
				userId,
				AuthSessionRevokedReason.PASSWORD_CHANGED,
				manager,
			);
			return { kind: 'reset' };
		});

		if (outcome.kind === 'rejected') throw new BadRequestException(INVALID_RECOVERY_CODE_MESSAGE);
		if (outcome.kind === 'same-password')
			throw new BadRequestException(NEW_PASSWORD_MUST_DIFFER_MESSAGE);
		return { ok: true, message: PASSWORD_RESET_MESSAGE };
	}

	/**
	 * Solicitud en segundo plano. Tres fases cortas, sin transacciones abiertas durante el envio (el
	 * pool de conexiones es chico y Brevo puede tardar hasta 10 s):
	 * 1. Transaccion con advisory lock del usuario: cupos por cuenta, limpieza y alta del codigo en
	 *    `SENDING` (todavia no sirve).
	 * 2. Envio con Brevo, fuera de transaccion.
	 * 3. Exito: transaccion con el mismo lock que reemplaza el `PENDING` anterior y activa el nuevo.
	 *    Falla o resultado incierto: el codigo pasa a `DELIVERY_FAILED` y nunca se activa; el anterior
	 *    sigue valido.
	 */
	private async processRequest(email: string): Promise<void> {
		const account = (await this.userRepository.findOne({
			where: { email },
			select: { id: true, email: true, fullName: true, isActive: true },
		})) as RecoveryAccount | null;
		if (!account || !account.isActive) return;

		const codeKey = this.getCodeKey();
		if (!codeKey) return;

		const issued = await this.dataSource.transaction((manager) =>
			this.issueCode(manager, account.id, codeKey),
		);

		if (issued.kind === 'throttled') {
			this.logger.warn('Password recovery request ignored: per-account limit reached');
			return;
		}

		const delivered = await this.sendCode(account, issued.code);
		if (delivered) {
			await this.dataSource.transaction((manager) => this.activateCode(manager, account.id, issued.id));
			return;
		}

		await this.dataSource.query(
			`UPDATE password_recovery_codes SET status = $2, invalidated_at = $3, updated_at = now()
			WHERE id = $1 AND status = $4`,
			[issued.id, Status.DELIVERY_FAILED, new Date(), Status.SENDING],
		);
		this.logger.warn('Password recovery email could not be delivered: the code was invalidated');
	}

	private async issueCode(
		manager: EntityManager,
		userId: string,
		codeKey: Buffer,
	): Promise<IssueOutcome> {
		await this.lockAccount(manager, userId);
		const now = new Date();

		/// Toda fila cuenta, cualquiera sea su status: tambien las fallidas (el email pudo haber salido)
		/// y las que siguen enviandose.
		const recent = await manager.query<Array<{ created_at: Date }>>(
			`SELECT created_at FROM password_recovery_codes
			WHERE user_id = $1 AND created_at > $2
			ORDER BY created_at DESC`,
			[userId, new Date(now.getTime() - LONGEST_ACCOUNT_WINDOW_MS)],
		);

		const latest = recent[0]?.created_at.getTime();
		if (latest !== undefined && now.getTime() - latest < PASSWORD_RECOVERY_RESEND_COOLDOWN_MS)
			return { kind: 'throttled' };
		for (const window of PASSWORD_RECOVERY_ACCOUNT_WINDOWS) {
			const since = now.getTime() - window.windowMs;
			const issuedInWindow = recent.filter((row) => row.created_at.getTime() > since).length;
			if (issuedInWindow >= window.limit) return { kind: 'throttled' };
		}

		/// Limpieza acotada de filas viejas de este usuario, de cualquier status: a esa edad un PENDING
		/// esta vencido y un SENDING es de un envio interrumpido.
		await manager.query(
			`DELETE FROM password_recovery_codes WHERE id IN (
				SELECT id FROM password_recovery_codes
				WHERE user_id = $1 AND created_at < $2
				LIMIT $3
			)`,
			[userId, new Date(now.getTime() - RETENTION_MS), PASSWORD_RECOVERY_CLEANUP_BATCH],
		);

		/// Un codigo anterior que sigue en SENDING (envio en curso en otra instancia, respuesta tardia de
		/// Brevo o un proceso que murio) queda reemplazado por este: si su envio termina despues, ya no
		/// se activa. El PENDING anterior, en cambio, sigue valido hasta que este se entregue.
		await manager.query(
			`UPDATE password_recovery_codes SET status = $2, invalidated_at = $3, updated_at = now()
			WHERE user_id = $1 AND status = $4`,
			[userId, Status.SUPERSEDED, now, Status.SENDING],
		);

		const id = randomUUID();
		const code = generatePasswordRecoveryCode();
		await manager.query(
			`INSERT INTO password_recovery_codes
				(id, user_id, status, code_hash, failed_attempts, max_attempts, expires_at, created_at)
			VALUES ($1, $2, $3, $4, 0, $5, $6, $7)`,
			[
				id,
				userId,
				Status.SENDING,
				hashPasswordRecoveryCode(codeKey, { id, userId }, code),
				PASSWORD_RECOVERY_MAX_ATTEMPTS,
				new Date(now.getTime() + PASSWORD_RECOVERY_CODE_TTL_MS),
				now,
			],
		);
		return { kind: 'issued', id, code };
	}

	/**
	 * Activa el codigo solo si sigue en `SENDING`: un codigo mas nuevo o un reset pudieron haberlo
	 * reemplazado mientras se enviaba (respuesta tardia de Brevo). En ese caso no toca nada, tampoco el
	 * `PENDING` vigente.
	 *
	 * La comprobacion es una lectura sin lock bajo el advisory lock de la cuenta, que ya excluye otras
	 * emisiones y activaciones; el unico que puede cambiarlo en paralelo es un reset exitoso, que antes
	 * bloquea el `PENDING` anterior. Despues se cierra ese `PENDING` y se activa el nuevo, en el mismo
	 * orden de locks que el reset (codigo pendiente y despues los demas), para no formar ciclos.
	 */
	private async activateCode(manager: EntityManager, userId: string, codeId: string): Promise<void> {
		await this.lockAccount(manager, userId);
		const [own] = await manager.query<Array<{ status: Status }>>(
			`SELECT status FROM password_recovery_codes WHERE id = $1`,
			[codeId],
		);
		if (own?.status !== Status.SENDING) return;

		const now = new Date();
		await manager.query(
			`UPDATE password_recovery_codes
			SET status = CASE WHEN expires_at <= $2 THEN $3 ELSE $4 END::password_recovery_code_status_enum,
				invalidated_at = $2, updated_at = now()
			WHERE user_id = $1 AND status = $5`,
			[userId, now, Status.EXPIRED, Status.SUPERSEDED, Status.PENDING],
		);
		await manager.query(
			`UPDATE password_recovery_codes SET status = $2, updated_at = now()
			WHERE id = $1 AND status = $3`,
			[codeId, Status.PENDING, Status.SENDING],
		);
	}

	/**
	 * Intento rechazado: suma un fallo (`LOCKED` al llegar al maximo) o marca `EXPIRED`. Con un id que
	 * no existe no cambia nada, pero se ejecuta igual (mismas consultas en todos los rechazos).
	 */
	private async recordFailedAttempt(
		manager: EntityManager,
		codeId: string,
		expired: boolean,
		now: Date,
	): Promise<void> {
		await manager.query(
			`UPDATE password_recovery_codes
			SET failed_attempts = CASE WHEN $2 THEN failed_attempts ELSE failed_attempts + 1 END,
				status = CASE
					WHEN $2 THEN $4
					WHEN failed_attempts + 1 >= max_attempts THEN $5
					ELSE status
				END::password_recovery_code_status_enum,
				invalidated_at = CASE WHEN $2 OR failed_attempts + 1 >= max_attempts THEN $3 ELSE invalidated_at END,
				updated_at = now()
			WHERE id = $1 AND status = $6`,
			[codeId, expired, now, Status.EXPIRED, Status.LOCKED, Status.PENDING],
		);
	}

	/// Serializa la emision y la activacion de codigos del mismo usuario (entre requests y entre
	/// instancias). No bloquea filas de `users`: el login y los cambios de contraseña no esperan.
	private async lockAccount(manager: EntityManager, userId: string): Promise<void> {
		await manager.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [
			PASSWORD_RECOVERY_ADVISORY_LOCK_CLASS,
			userId,
		]);
	}

	/// `true` si Brevo acepto el email. MailService ya registro la causa de una falla (sin
	/// destinatario ni contenido).
	private async sendCode(account: RecoveryAccount, code: string): Promise<boolean> {
		const content = buildPasswordRecoveryEmail({
			recipientName: account.fullName ?? '',
			code,
			expiresInMinutes: PASSWORD_RECOVERY_CODE_TTL_MS / 60_000,
		});
		try {
			await this.mailService.sendMail({
				to: account.fullName
					? { email: account.email, name: account.fullName }
					: { email: account.email },
				...content,
			});
			return true;
		} catch {
			return false;
		}
	}

	/// `undefined` si falta `SECURITY_VERIFICATION_SECRET`: la recuperacion queda deshabilitada.
	private getCodeKey(): Buffer | undefined {
		if (this.codeKey) return this.codeKey;
		const secret = this.configService.get<string>('SECURITY_VERIFICATION_SECRET')?.trim();
		if (!secret) {
			this.logger.error('SECURITY_VERIFICATION_SECRET is not configured: password recovery is disabled');
			return undefined;
		}
		this.codeKey = derivePasswordRecoveryCodeKey(secret);
		return this.codeKey;
	}
}
