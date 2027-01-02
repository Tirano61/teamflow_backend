import {
	BadRequestException,
	ConflictException,
	ForbiddenException,
	GoneException,
	HttpException,
	Injectable,
	InternalServerErrorException,
	Logger,
	NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import * as FileType from 'file-type';
import { Repository, SelectQueryBuilder } from 'typeorm';
import { CloudinaryService, CloudinaryUploadResult } from '../../cloudinary/cloudinary.service';
import { User } from '../../auth/entities/user.entity';
import { DiscussionAttachmentCreateDto } from '../dto/create-discussion-attachment.dto';
import { DiscussionMessageCreateDto } from '../dto/create-discussion-message.dto';
import { DiscussionMessageUpdateDto } from '../dto/update-discussion-message.dto';
import { Discussion } from '../entities/discussion.entity';
import { DiscussionMessage } from '../entities/discussion_message.entity';
import { DiscussionMessageIdempotencyKey } from '../entities/discussion-message-idempotency-key.entity';
import { DiscussionMessageType } from '../enums/discussion-message-type.enum';
import { resolveStoredAttachmentResourceType } from '../helpers/attachment-resource-type.helper';
import {
	fingerprintAttachmentMessage,
	fingerprintTextMessage,
	MessageIdempotencyClaim,
} from '../helpers/discussion-message-idempotency.helper';
import { DiscussionMessageListResponse } from '../interfaces/discussion-message-list-response.interface';
import { WorkspaceNotificationService } from './workspace-notification.service';
import { DiscussionService } from './discussion.service';
import { WorkspaceOrganizationAccessService } from './workspace-organization-access.service';

/** `replayed`: el mensaje lo creo un intento anterior con la misma clave de idempotencia. */
export interface DiscussionMessageCreationResult {
	message: DiscussionMessage;
	replayed: boolean;
}

/** Valor de `page` que pide los mensajes mas recientes sin conocer cuantas paginas hay. */
export const LATEST_MESSAGES_PAGE = 'last';
export type MessagePage = number | typeof LATEST_MESSAGES_PAGE;

@Injectable()
export class DiscussionMessageService {
	private readonly logger = new Logger(DiscussionMessageService.name);

	constructor(
		@InjectRepository(DiscussionMessage)
		private readonly discussionMessageRepository: Repository<DiscussionMessage>,
		@InjectRepository(DiscussionMessageIdempotencyKey)
		private readonly idempotencyKeyRepository: Repository<DiscussionMessageIdempotencyKey>,
		private readonly discussionService: DiscussionService,
		private readonly cloudinaryService: CloudinaryService,
		private readonly workflowNotificationService: WorkspaceNotificationService,
		private readonly orgAccessService: WorkspaceOrganizationAccessService,
	) { }

	private normalizeMessageContent(content: string): string {
		const normalized = content.trim();
		if (!normalized)
			throw new BadRequestException('Message content cannot be empty');
		return normalized;
	}

	private normalizeOptionalMessageContent(content?: string): string | null {
		if (content === undefined || content === null) return null;
		return this.normalizeMessageContent(content);
	}

	private assertTextMessageType(type?: DiscussionMessageType): void {
		if (type === undefined || type === DiscussionMessageType.TEXT) return;
		throw new BadRequestException(
			'Only TEXT is supported in this endpoint. Use the file upload endpoint for attachments.',
		);
	}

	private assertAttachmentFile(file: Express.Multer.File | undefined): void {
		if (!file || !file.buffer || file.buffer.length === 0) {
			throw new BadRequestException('file is required');
		}
	}

	private mapAttachmentResourceType(
		type: DiscussionMessageType,
	): 'image' | 'video' | 'raw' {
		switch (type) {
			case DiscussionMessageType.IMAGE:
				return 'image';
			case DiscussionMessageType.VIDEO:
				return 'video';
			case DiscussionMessageType.AUDIO:
				return 'video';
			case DiscussionMessageType.FILE:
				return 'raw';
			default:
				throw new BadRequestException('Invalid attachment type');
		}
	}

	private assertAttachmentTypeMatchesMime(
		type: DiscussionMessageType,
		mimeType: string,
	): void {
		if (type === DiscussionMessageType.IMAGE && !mimeType.startsWith('image/')) {
			throw new BadRequestException('type IMAGE requires an image MIME type');
		}

		if (type === DiscussionMessageType.AUDIO && !mimeType.startsWith('audio/')) {
			throw new BadRequestException('type AUDIO requires an audio MIME type');
		}

		if (type === DiscussionMessageType.VIDEO && !mimeType.startsWith('video/')) {
			throw new BadRequestException('type VIDEO requires a video MIME type');
		}
	}

	private assertIsMessageAuthor(
		user: User,
		message: DiscussionMessage,
	): void {
		const authorId = message.author?.id;
		if (authorId === user.id) return;
		throw new ForbiddenException('You can only modify your own messages');
	}

	private mapStoredAttachmentResourceType(
		message: DiscussionMessage,
	): 'image' | 'video' | 'raw' {
		return resolveStoredAttachmentResourceType(message.type, message.mimeType);
	}

	private normalizePagination(page: MessagePage, limit: number) {
		if (page !== LATEST_MESSAGES_PAGE && page < 1) throw new BadRequestException('page must be greater than 0');
		if (limit < 1)
			throw new BadRequestException('limit must be greater than 0');
		return {
			page,
			limit: Math.min(limit, 100),
		};
	}

	private async findDiscussionMessageById(
		organizationId: string,
		discussionId: string,
		messageId: string,
	): Promise<DiscussionMessage> {
		const message = await this.discussionMessageRepository.findOne({
			where: {
				id: messageId,
				discussion: { id: discussionId },
			},
			relations: ['author', 'discussion'],
		});

		if (!message) throw new NotFoundException('Discussion message not found');
		if (message.discussion.organizationId !== organizationId) {
			throw new NotFoundException('Discussion message not found');
		}
		return message;
	}

	/**
	 * Mensaje que ya creo la operacion `claim`, o `null` si todavia no se confirmo ninguna. Se llama
	 * siempre despues de validar la Membership ACTIVE y la Discussion de esta solicitud: la clave nunca
	 * reemplaza la autorizacion. Se lee el mensaje actual, no una copia de la respuesta original.
	 */
	private async findReplayedMessage(
		claim: MessageIdempotencyClaim,
		discussionId: string,
		userId: string,
	): Promise<DiscussionMessage | null> {
		const record = await this.idempotencyKeyRepository.findOne({
			where: {
				organizationId: claim.organizationId,
				userId,
				idempotencyKey: claim.key,
			},
		});
		if (!record) return null;

		if (record.requestFingerprint !== claim.fingerprint) {
			throw new ConflictException('Idempotency-Key was already used with a different request');
		}

		const message = await this.discussionMessageRepository.findOne({
			where: {
				id: record.messageId,
				discussion: { id: discussionId, organizationId: claim.organizationId },
			},
			relations: ['author', 'discussion'],
		});
		if (!message) {
			throw new GoneException('The message created with this Idempotency-Key was deleted');
		}
		return message;
	}

	/**
	 * Igual que `findReplayedMessage`, cuando el INSERT informo que la clave ya estaba registrada. Si
	 * no aparece, la fila cayo en cascada porque la Discussion se elimino en el medio.
	 */
	private async requireReplayedMessage(
		claim: MessageIdempotencyClaim,
		discussionId: string,
		userId: string,
	): Promise<DiscussionMessageCreationResult> {
		const message = await this.findReplayedMessage(claim, discussionId, userId);
		if (!message) throw new NotFoundException('Discussion not found');
		return { message, replayed: true };
	}

	/**
	 * Tras un error al guardar un adjunto ya subido: devuelve el mensaje si a pesar del error quedo
	 * confirmado (por ejemplo, se perdio la conexion durante el COMMIT). Busca bajo el bloqueo de
	 * actividad: si la transaccion original siguiera viva en PostgreSQL lo retendria, asi que al
	 * obtenerlo el resultado es definitivo.
	 */
	private async findPersistedAttachment(
		organizationId: string,
		discussionId: string,
		publicId: string,
	): Promise<DiscussionMessage | null> {
		return this.discussionService.withActivityLock(organizationId, discussionId, (manager) =>
			manager.getRepository(DiscussionMessage).findOne({
				where: { discussion: { id: discussionId }, cloudinaryPublicId: publicId },
			}),
		);
	}

	/**
	 * Decide que hacer con el archivo subido cuando fallo el guardado del mensaje. Nunca borra el
	 * archivo de un mensaje que pudo quedar confirmado: ante la duda queda huerfano y registrado.
	 */
	private async recoverFailedAttachmentSave(
		organizationId: string,
		discussionId: string,
		asset: CloudinaryUploadResult,
		error: unknown,
	): Promise<{ id: string }> {
		// Una HttpException sale de adentro de la transaccion (Discussion inexistente): hubo rollback.
		if (!(error instanceof HttpException)) {
			try {
				const persisted = await this.findPersistedAttachment(
					organizationId,
					discussionId,
					asset.publicId,
				);
				if (persisted) return persisted;
			} catch (lookupError) {
				if (!(lookupError instanceof NotFoundException)) {
					this.logger.warn(
						`Unknown attachment send result discussionId=${discussionId} publicId=${asset.publicId} resourceType=${asset.resourceType}: asset kept`,
					);
					throw error;
				}
			}
		}
		await this.discardUploadedAsset(asset);
		throw error;
	}

	/** Borra el archivo que subio esta misma solicitud y que ningun mensaje referencia. */
	private async discardUploadedAsset(asset: CloudinaryUploadResult): Promise<void> {
		try {
			await this.cloudinaryService.deleteAsset(asset.publicId, asset.resourceType);
		} catch (error) {
			const reason = error instanceof Error ? error.message : 'unknown';
			this.logger.warn(
				`Orphaned Cloudinary asset after failed send publicId=${asset.publicId} resourceType=${asset.resourceType} reason=${reason}`,
			);
		}
	}

	async createDiscussionMessage(
		organizationId: string,
		discussionId: string,
		dto: DiscussionMessageCreateDto,
		user: User,
		idempotencyKey?: string,
	): Promise<DiscussionMessageCreationResult> {
		await this.orgAccessService.requireActiveMembership(user.id, organizationId);

		// La busqueda de la Discussion (404 si no existe en la organizacion) es la que toma el
		// bloqueo de actividad; el INSERT y el estado de lectura del autor van en una sola sentencia.
		// Las validaciones del contenido siguen despues de la busqueda, en el mismo orden que antes.
		let claim: MessageIdempotencyClaim | undefined;
		const hydratedMessage = await this.discussionService.withActivityLock(
			organizationId,
			discussionId,
			async (manager, discussion) => {
				this.assertTextMessageType(dto.type);
				const content = this.normalizeMessageContent(dto.content);
				if (idempotencyKey) {
					claim = {
						organizationId,
						key: idempotencyKey,
						fingerprint: fingerprintTextMessage(discussionId, content),
					};
				}
				const message = this.discussionMessageRepository.create({
					discussion,
					author: user,
					type: DiscussionMessageType.TEXT,
					content,
					fileUrl: null,
					fileName: null,
					mimeType: null,
					fileSize: null,
					cloudinaryPublicId: null,
				});
				const inserted = await this.discussionService.insertMessageAsAuthor(
					manager,
					discussionId,
					user.id,
					message,
					claim,
				);
				return inserted && Object.assign(message, inserted);
			},
		);
		// Reintento de un envio ya confirmado: no es una creacion, no notifica.
		if (!hydratedMessage) return this.requireReplayedMessage(claim!, discussionId, user.id);
		// La respuesta se arma sin recargar el mensaje: `author` es el usuario autenticado (mismas
		// columnas que la relacion; `password` es select: false) y `discussion` son las columnas
		// recien leidas, que insertar un mensaje no modifica.

		try {
			await this.workflowNotificationService.notifyDiscussionMessageCreated(
				hydratedMessage.discussion,
				hydratedMessage,
				user,
			);
		} catch (error) {
			const reason = error instanceof Error ? error.message : 'unknown';
			this.logger.warn(
				`Push notify failed for discussion message discussionId=${discussionId} messageId=${hydratedMessage.id} reason=${reason}`,
			);
		}

		return { message: hydratedMessage, replayed: false };
	}

	async createDiscussionAttachmentMessage(
		organizationId: string,
		discussionId: string,
		dto: DiscussionAttachmentCreateDto,
		file: Express.Multer.File,
		user: User,
		idempotencyKey?: string,
	): Promise<DiscussionMessageCreationResult> {
		await this.discussionService.findDiscussionByIdForUser(
			organizationId,
			discussionId,
			user,
		);
		this.assertAttachmentFile(file);

		const detected = await FileType.fromBuffer(file.buffer);
		const detectedMimeType = detected?.mime?.toLowerCase() ?? null;

		if (dto.type !== DiscussionMessageType.FILE && !detectedMimeType) {
			throw new BadRequestException(
				'Unable to determine real MIME type for this file',
			);
		}

		const effectiveMimeType = (
			detectedMimeType ??
			file.mimetype?.toLowerCase() ??
			'application/octet-stream'
		).trim();

		this.assertAttachmentTypeMatchesMime(dto.type, effectiveMimeType);
		// Antes de subir: un contenido invalido no debe dejar un archivo huerfano.
		const content = this.normalizeOptionalMessageContent(dto.content);

		let claim: MessageIdempotencyClaim | undefined;
		if (idempotencyKey) {
			claim = {
				organizationId,
				key: idempotencyKey,
				fingerprint: fingerprintAttachmentMessage(discussionId, {
					type: dto.type,
					content,
					fileName: file.originalname,
					mimeType: effectiveMimeType,
					buffer: file.buffer,
				}),
			};
			// Reintento de un envio ya confirmado: responde sin volver a subir el archivo. Es solo un
			// atajo; la garantia es la clave unica que se registra al insertar.
			const message = await this.findReplayedMessage(claim, discussionId, user.id);
			if (message) return { message, replayed: true };
		}

		const uploadedAsset = await this.cloudinaryService.uploadDiscussionAttachment({
			buffer: file.buffer,
			filename: file.originalname,
			resourceType: this.mapAttachmentResourceType(dto.type),
		});

		const message = this.discussionMessageRepository.create({
			discussion: { id: discussionId } as Discussion,
			author: { id: user.id } as User,
			type: dto.type,
			content,
			fileUrl: uploadedAsset.url,
			fileName: file.originalname,
			mimeType: effectiveMimeType,
			fileSize: file.size,
			cloudinaryPublicId: uploadedAsset.publicId,
		});

		let saved: { id: string } | null;
		try {
			// Bajo el bloqueo de actividad (tomado despues de la subida, para no retenerlo durante
			// ella); el INSERT y el estado de lectura del autor van en una sola sentencia.
			saved = await this.discussionService.withActivityLock(
				organizationId,
				discussionId,
				(manager) =>
					this.discussionService.insertMessageAsAuthor(
						manager,
						discussionId,
						user.id,
						message,
						claim,
					),
			);
		} catch (error) {
			saved = await this.recoverFailedAttachmentSave(
				organizationId,
				discussionId,
				uploadedAsset,
				error,
			);
		}

		// Otro intento simultaneo con la misma clave se confirmo primero: el archivo de este intento
		// (un asset propio, distinto del que quedo en el mensaje) sobra.
		if (!saved) {
			await this.discardUploadedAsset(uploadedAsset);
			return this.requireReplayedMessage(claim!, discussionId, user.id);
		}

		// Antes de recargar el mensaje: ya esta confirmado y, si la recarga fallara, el reintento con la
		// misma clave no volveria a notificar. El push solo usa estos ids y el tipo.
		try {
			await this.workflowNotificationService.notifyDiscussionMessageCreated(
				{ id: discussionId, organizationId } as Discussion,
				{ id: saved.id, type: dto.type } as DiscussionMessage,
				user,
			);
		} catch (error) {
			const reason = error instanceof Error ? error.message : 'unknown';
			this.logger.warn(
				`Push notify failed for discussion attachment discussionId=${discussionId} messageId=${saved.id} reason=${reason}`,
			);
		}

		return {
			message: await this.findDiscussionMessageById(organizationId, discussionId, saved.id),
			replayed: false,
		};
	}

	async findDiscussionMessages(
		organizationId: string,
		discussionId: string,
		page: MessagePage,
		limit: number,
		user: User,
		type?: DiscussionMessageType,
	): Promise<DiscussionMessageListResponse<DiscussionMessage>> {
		// Solo autoriza: no hace falta hidratar la Discussion ni calcular si esta leida.
		await this.discussionService.requireDiscussionForUser(organizationId, discussionId, user);
		const pagination = this.normalizePagination(page, limit);

		const queryBuilder = this.discussionMessageRepository
			.createQueryBuilder('message')
			.leftJoinAndSelect('message.author', 'author')
			.where('message.discussion_id = :discussionId', { discussionId });

		if (type) {
			queryBuilder.andWhere('message.type = :type', { type });
		}

		if (pagination.page === LATEST_MESSAGES_PAGE) {
			return this.findLatestMessages(queryBuilder, pagination.limit);
		}

		const total = await queryBuilder.clone().getCount();

		const data = await queryBuilder
			.clone()
			.orderBy('message.createdAt', 'ASC')
			.addOrderBy('message.id', 'ASC')
			.offset((pagination.page - 1) * pagination.limit)
			.limit(pagination.limit)
			.getMany();

		return {
			data,
			page: pagination.page,
			limit: pagination.limit,
			total,
			totalPages: Math.ceil(total / pagination.limit),
		};
	}

	/**
	 * Ultima pagina y, si no esta completa, tambien la anterior, como una sola pagina numerada igual
	 * que la mas antigua que incluye: la anterior a `page` se sigue pidiendo por numero. El total sale
	 * de la misma sentencia que los mensajes: con dos, uno creado o eliminado en el medio correria el
	 * limite entre paginas y podria quedar sin leer.
	 */
	private async findLatestMessages(
		queryBuilder: SelectQueryBuilder<DiscussionMessage>,
		limit: number,
	): Promise<DiscussionMessageListResponse<DiscussionMessage>> {
		const { entities, raw } = await queryBuilder
			.addSelect('COUNT(*) OVER()', 'total')
			.orderBy('message.createdAt', 'DESC')
			.addOrderBy('message.id', 'DESC')
			.limit(limit * 2)
			.getRawAndEntities<{ total: string }>();

		const total = Number(raw[0]?.total ?? 0);
		const totalPages = Math.ceil(total / limit);
		const isLastPageFull = total % limit === 0;
		const page = Math.max(isLastPageFull ? totalPages : totalPages - 1, 1);

		return {
			data: entities.slice(0, total - (page - 1) * limit).reverse(),
			page,
			limit,
			total,
			totalPages,
		};
	}

	async updateDiscussionMessage(
		organizationId: string,
		discussionId: string,
		messageId: string,
		dto: DiscussionMessageUpdateDto,
		user: User,
	): Promise<DiscussionMessage> {
		await this.discussionService.findDiscussionByIdForUser(
			organizationId,
			discussionId,
			user,
		);
		const message = await this.findDiscussionMessageById(
			organizationId,
			discussionId,
			messageId,
		);
		this.assertIsMessageAuthor(user, message);

		if (message.type !== DiscussionMessageType.TEXT) {
			throw new BadRequestException('Only TEXT messages can be updated');
		}

		message.content = this.normalizeMessageContent(dto.content);
		await this.discussionMessageRepository.save(message);

		try {
			await this.workflowNotificationService.syncMessageUpdated(
				organizationId,
				discussionId,
				messageId,
				user,
			);
		} catch (error) {
			const reason = error instanceof Error ? error.message : 'unknown';
			this.logger.warn(
				`Silent sync failed for message update discussionId=${discussionId} messageId=${messageId} reason=${reason}`,
			);
		}

		return this.findDiscussionMessageById(
			organizationId,
			discussionId,
			messageId,
		);
	}

	async deleteDiscussionMessage(
		organizationId: string,
		discussionId: string,
		messageId: string,
		user: User,
	): Promise<{ deleted: true; messageId: string }> {
		await this.discussionService.findDiscussionByIdForUser(
			organizationId,
			discussionId,
			user,
		);
		const message = await this.findDiscussionMessageById(
			organizationId,
			discussionId,
			messageId,
		);
		this.assertIsMessageAuthor(user, message);

		if (message.cloudinaryPublicId) {
			const resourceType = this.mapStoredAttachmentResourceType(message);
			let deleteResult: { result: string } | null;
			try {
				deleteResult = await this.cloudinaryService.deleteAsset(
					message.cloudinaryPublicId,
					resourceType,
				);
			} catch (error) {
				const reason = error instanceof Error ? error.message : 'unknown';
				this.logger.error(
					`Cloudinary delete failed discussionId=${discussionId} messageId=${messageId} publicId=${message.cloudinaryPublicId} reason=${reason}`,
				);
				throw new InternalServerErrorException(
					'Could not delete attachment from Cloudinary',
				);
			}

			const deleteStatus = (deleteResult?.result ?? '').toLowerCase();
			if (deleteStatus && deleteStatus !== 'ok' && deleteStatus !== 'not found') {
				this.logger.error(
					`Unexpected Cloudinary delete response discussionId=${discussionId} messageId=${messageId} publicId=${message.cloudinaryPublicId} result=${deleteStatus}`,
				);
				throw new InternalServerErrorException(
					'Could not delete attachment from Cloudinary',
				);
			}
		}

		await this.discussionMessageRepository.remove(message);

		try {
			await this.workflowNotificationService.syncMessageDeleted(
				organizationId,
				discussionId,
				messageId,
				user,
			);
		} catch (error) {
			const reason = error instanceof Error ? error.message : 'unknown';
			this.logger.warn(
				`Silent sync failed for message delete discussionId=${discussionId} messageId=${messageId} reason=${reason}`,
			);
		}

		return {
			deleted: true,
			messageId,
		};
	}
}
