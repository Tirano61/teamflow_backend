import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { PASSWORD_RECOVERY_PENDING_INDEX } from '../../config/password-recovery.config';
import { PasswordRecoveryCodeStatus } from '../enums/password-recovery-code-status.enum';
import { User } from './user.entity';

/**
 * Codigo de recuperacion de contraseña enviado por email (`POST /auth/password-recovery/request`).
 * Es una tabla propia, separada de `security_verifications` (que exige organization y usuario
 * autenticado): los dos tipos de codigo no son intercambiables.
 *
 * No guarda el codigo, el email, la IP ni el User-Agent: solo un HMAC del codigo ligado a la fila y
 * al usuario. Las filas cerradas se conservan `PASSWORD_RECOVERY_RETENTION_DAYS` (cupos por cuenta).
 */
@Entity('password_recovery_codes')
@Index('idx_password_recovery_codes_user_created', ['userId', 'createdAt'])
/// Como maximo un codigo PENDING (el unico utilizable) por usuario.
@Index(PASSWORD_RECOVERY_PENDING_INDEX, ['userId'], {
	unique: true,
	where: `"status" = 'PENDING'`,
})
export class PasswordRecoveryCode {
	/// Se genera en la aplicacion antes del INSERT porque forma parte del input del HMAC.
	@PrimaryColumn('uuid')
	id: string;

	@Column({ name: 'user_id', type: 'uuid' })
	userId: string;

	@ManyToOne(() => User, { nullable: false, onDelete: 'CASCADE' })
	@JoinColumn({ name: 'user_id' })
	user: User;

	@Column({
		type: 'enum',
		enum: PasswordRecoveryCodeStatus,
		enumName: 'password_recovery_code_status_enum',
		/// El servicio siempre fija el status; por defecto, uno que el reset no acepta.
		default: PasswordRecoveryCodeStatus.SENDING,
	})
	status: PasswordRecoveryCodeStatus;

	/// HMAC-SHA256 (hex) del codigo de 6 digitos. `select: false`: solo se lee al verificar.
	@Column({ name: 'code_hash', type: 'char', length: 64, select: false })
	codeHash: string;

	@Column({ name: 'failed_attempts', type: 'int', default: 0 })
	failedAttempts: number;

	@Column({ name: 'max_attempts', type: 'int' })
	maxAttempts: number;

	/// Emision + `PASSWORD_RECOVERY_CODE_TTL_MS`.
	@Column({ name: 'expires_at', type: 'timestamptz' })
	expiresAt: Date;

	@Column({ name: 'consumed_at', type: 'timestamptz', nullable: true })
	consumedAt: Date | null;

	/// Momento en que paso a SUPERSEDED, EXPIRED o LOCKED.
	@Column({ name: 'invalidated_at', type: 'timestamptz', nullable: true })
	invalidatedAt: Date | null;

	/// Lo fija la aplicacion (mismo reloj que `expiresAt` y los cupos por cuenta).
	@Column({ name: 'created_at', type: 'timestamptz' })
	createdAt: Date;

	@Column({ name: 'updated_at', type: 'timestamptz', default: () => 'now()' })
	updatedAt: Date;
}
