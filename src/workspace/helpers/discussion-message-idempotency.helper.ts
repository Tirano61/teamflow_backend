import { createHash } from 'crypto';
import { DiscussionMessageType } from '../enums/discussion-message-type.enum';

/** Identidad de una operacion de envio: la clave del cliente y el hash de lo que pidio. */
export interface MessageIdempotencyClaim {
	organizationId: string;
	key: string;
	fingerprint: string;
}

/**
 * Hash de la solicitud ya normalizada: la misma clave solo puede repetirse con el mismo destino y
 * contenido. Se serializa como arreglo JSON para que ningun valor pueda correrse de campo.
 */
function fingerprint(parts: Array<string | number | null>): string {
	return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function fingerprintTextMessage(discussionId: string, content: string): string {
	return fingerprint(['message', discussionId.toLowerCase(), content]);
}

export function fingerprintAttachmentMessage(
	discussionId: string,
	attachment: {
		type: DiscussionMessageType;
		content: string | null;
		fileName: string;
		mimeType: string;
		buffer: Buffer;
	},
): string {
	return fingerprint([
		'attachment',
		discussionId.toLowerCase(),
		attachment.type,
		attachment.content,
		attachment.fileName,
		attachment.mimeType,
		attachment.buffer.length,
		createHash('sha256').update(attachment.buffer).digest('hex'),
	]);
}
