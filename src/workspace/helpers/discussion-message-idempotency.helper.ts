import { createHash } from 'crypto';
import { DiscussionMessageType } from '../enums/discussion-message-type.enum';
import { DiscussionType } from '../enums/discussion-type.enum';

/** Identidad de una operacion (envio de mensaje o creacion de Discussion): clave del cliente y hash de lo que pidio. */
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

/** Los ids de contexto son conjuntos: ni el orden ni las mayusculas cambian la solicitud. */
export function fingerprintDiscussionCreation(discussion: {
	type: DiscussionType;
	title: string;
	initialMessageContent: string;
	moduleIds?: string[];
	componentIds?: string[];
	tagIds?: string[];
}): string {
	const idSet = (ids?: string[]) => (ids ?? []).map((id) => id.toLowerCase()).sort().join(',');
	return fingerprint([
		'discussion',
		discussion.type,
		discussion.title,
		discussion.initialMessageContent,
		idSet(discussion.moduleIds),
		idSet(discussion.componentIds),
		idSet(discussion.tagIds),
	]);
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
