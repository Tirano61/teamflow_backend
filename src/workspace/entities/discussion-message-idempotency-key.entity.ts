import {
	Column,
	CreateDateColumn,
	Entity,
	Index,
	JoinColumn,
	ManyToOne,
	PrimaryColumn,
} from 'typeorm';
import { User } from '../../auth/entities/user.entity';
import { Discussion } from './discussion.entity';

/**
 * Operacion de envio de un mensaje ya confirmada, identificada por el `Idempotency-Key` del cliente.
 * La fila se inserta en la misma sentencia que el mensaje: existe si y solo si el envio se confirmo.
 * No hay estados intermedios ("en proceso") que puedan quedar trabados tras una caida.
 *
 * La clave es unica por organization y usuario: la misma clave de otro usuario o en otra organization
 * es otra operacion. No guarda contenido, tokens ni la respuesta: solo un hash de la solicitud.
 */
@Entity('discussion_message_idempotency_keys')
export class DiscussionMessageIdempotencyKey {
	/// Siempre la organization de `discussion`. Sin FK a proposito: un INSERT tomaria un lock sobre
	/// `organizations` despues del de la Discussion, en el orden inverso al de la eliminacion de una
	/// organization (deadlock). La limpieza llega por la FK de `discussion`.
	@PrimaryColumn('uuid', { name: 'organization_id' })
	organizationId!: string;

	@PrimaryColumn('uuid', { name: 'user_id' })
	userId!: string;

	@PrimaryColumn('uuid', { name: 'idempotency_key' })
	idempotencyKey!: string;

	@ManyToOne(() => User, { nullable: false, onDelete: 'CASCADE' })
	@JoinColumn({ name: 'user_id' })
	user!: User;

	@Index('IDX_discussion_message_idempotency_keys_discussion_id')
	@Column('uuid', { name: 'discussion_id' })
	discussionId!: string;

	@ManyToOne(() => Discussion, { nullable: false, onDelete: 'CASCADE' })
	@JoinColumn({ name: 'discussion_id' })
	discussion!: Discussion;

	/// Mensaje creado. Sin FK a proposito: si el autor elimina el mensaje la fila debe sobrevivir,
	/// para que un reintento tardio no lo vuelva a crear (responde 410).
	@Column('uuid', { name: 'message_id' })
	messageId!: string;

	/// SHA-256 (hex) de la solicitud normalizada. Ver `discussion-message-idempotency.helper.ts`.
	@Column('char', { name: 'request_fingerprint', length: 64 })
	requestFingerprint!: string;

	@CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
	createdAt!: Date;
}
