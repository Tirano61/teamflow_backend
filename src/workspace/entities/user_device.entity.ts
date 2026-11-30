import {
	Column,
	CreateDateColumn,
	Entity,
	Index,
	JoinColumn,
	ManyToOne,
	PrimaryGeneratedColumn,
	UpdateDateColumn,
} from 'typeorm';
import { AuthSession } from '../../auth/entities/auth-session.entity';
import { User } from '../../auth/entities/user.entity';
import { DevicePlatform } from '../enums/device-platform.enum';

@Entity('user_devices')
export class UserDevice {
	@PrimaryGeneratedColumn('uuid')
	id!: string;

	@ManyToOne(() => User, (user) => user.userDevices, {
		nullable: false,
		onDelete: 'CASCADE',
	})
	@JoinColumn({ name: 'user_id' })
	user!: User;

	/**
	 * Sesion con la que se registro el token por ultima vez (`POST /workspace/devices` con un Access
	 * Token de sesion). `NULL` si se registro con un JWT antiguo, que no tiene sesion.
	 *
	 * `ON DELETE CASCADE` y no `SET NULL`: un `NULL` significa "registro de un JWT antiguo" y ese
	 * registro recibe push. Si borrar una sesion (la limpieza de sesiones vencidas al iniciar sesion)
	 * pusiera el campo en `NULL`, un dispositivo de una sesion muerta volveria a recibir push.
	 */
	@ManyToOne(() => AuthSession, { nullable: true, onDelete: 'CASCADE' })
	@JoinColumn({ name: 'session_id' })
	session?: AuthSession | null;

	/// Borrado de los dispositivos de una sesion al revocarla y busqueda de la FK en cascada.
	@Index('IDX_user_devices_session_id')
	@Column('uuid', { name: 'session_id', nullable: true })
	sessionId!: string | null;

	@Column('text', { name: 'fcm_token', unique: true })
	fcmToken!: string;

	@Column({
		type: 'enum',
		enum: DevicePlatform,
		enumName: 'device_platform_enum',
		default: DevicePlatform.ANDROID,
	})
	platform!: DevicePlatform;

	@Column({ name: 'last_seen_at', type: 'timestamptz' })
	lastSeenAt!: Date;

	@CreateDateColumn({ name: 'created_at' })
	createdAt!: Date;

	@UpdateDateColumn({ name: 'updated_at' })
	updatedAt!: Date;
}
