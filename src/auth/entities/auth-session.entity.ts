import {
	Check,
	Column,
	CreateDateColumn,
	Entity,
	Index,
	JoinColumn,
	ManyToOne,
	PrimaryGeneratedColumn,
} from 'typeorm';
import { User } from './user.entity';
import {
	AuthSessionPlatform,
	AuthSessionRevokedReason,
} from '../enums/auth-session.enums';
import { SESSION_DEVICE_LABEL_MAX_LENGTH } from '../../config/auth-session.config';

/**
 * Sesion persistida del flujo `POST /auth/session/login`. Todo Access Token aceptado pertenece a una
 * sesion vigente de esta tabla.
 *
 * No guarda Refresh Tokens ni JWT en claro, contraseñas, IP, User-Agent ni identificadores de
 * hardware. Los hashes tienen `select: false` y `toJSON()` los omite, para que no salgan en una
 * respuesta HTTP aunque la entidad se devuelva por error. Las fechas son `timestamptz` y las
 * decisiones de vencimiento usan el reloj de PostgreSQL (`now()`).
 */
@Entity('auth_sessions')
@Check('CHK_auth_sessions_expiration_order', '"expires_at" <= "absolute_expires_at"')
@Check(
	'CHK_auth_sessions_revocation_pair',
	'("revoked_at" IS NULL) = ("revoked_reason" IS NULL)',
)
export class AuthSession {
	@PrimaryGeneratedColumn('uuid')
	id!: string;

	@ManyToOne(() => User, { nullable: false, onDelete: 'CASCADE' })
	@JoinColumn({ name: 'user_id' })
	user!: User;

	/// Listado, logout global, revocacion por cambio de contraseña, limpieza y borrado en cascada.
	@Index('IDX_auth_sessions_user_id')
	@Column('uuid', { name: 'user_id' })
	userId!: string;

	/// SHA-256 (hex) del Refresh Token vigente. Unico: el refresh localiza la sesion por este valor.
	@Index('UQ_auth_sessions_refresh_token_hash', { unique: true })
	@Column('char', { name: 'refresh_token_hash', length: 64, select: false })
	refreshTokenHash!: string;

	/// SHA-256 del Refresh Token inmediatamente anterior (ya usado). Solo sirve para reconocer su
	/// reutilizacion y para que el logout con ese token revoque la sesion; nunca renueva credenciales.
	@Index('IDX_auth_sessions_previous_refresh_token_hash', {
		where: '"previous_refresh_token_hash" IS NOT NULL',
	})
	@Column('char', {
		name: 'previous_refresh_token_hash',
		length: 64,
		nullable: true,
		select: false,
	})
	previousRefreshTokenHash!: string | null;

	@CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
	createdAt!: Date;

	/// Ultimo login o refresh valido (no se actualiza en cada request autenticada).
	@Column('timestamptz', { name: 'last_used_at', default: () => 'now()' })
	lastUsedAt!: Date;

	/// Vencimiento por inactividad: `min(ultimo uso + 30 dias, absolute_expires_at)`.
	@Column('timestamptz', { name: 'expires_at' })
	expiresAt!: Date;

	/// Vencimiento absoluto: login + 90 dias.
	@Column('timestamptz', { name: 'absolute_expires_at' })
	absoluteExpiresAt!: Date;

	@Column('timestamptz', { name: 'revoked_at', nullable: true })
	revokedAt!: Date | null;

	@Column({
		name: 'revoked_reason',
		type: 'enum',
		enum: AuthSessionRevokedReason,
		enumName: 'auth_session_revoked_reason_enum',
		nullable: true,
	})
	revokedReason!: AuthSessionRevokedReason | null;

	@Column({
		type: 'enum',
		enum: AuthSessionPlatform,
		enumName: 'auth_session_platform_enum',
		default: AuthSessionPlatform.UNKNOWN,
	})
	platform!: AuthSessionPlatform;

	@Column('varchar', {
		name: 'device_label',
		length: SESSION_DEVICE_LABEL_MAX_LENGTH,
		nullable: true,
	})
	deviceLabel!: string | null;

	toJSON() {
		const { refreshTokenHash, previousRefreshTokenHash, ...safe } = this;
		void refreshTokenHash;
		void previousRefreshTokenHash;
		return safe;
	}
}
