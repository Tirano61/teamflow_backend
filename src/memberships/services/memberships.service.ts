import {
	BadRequestException,
	ConflictException,
	ForbiddenException,
	Injectable,
	NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { OrganizationMemberResponse } from '../dto/organization-member.response';
import { Membership } from '../entities/membership.entity';
import { MembershipStatus } from '../enums/membership-status.enum';
import { OrganizationRole } from '../enums/organization-role.enum';

/**
 * Alcance de administracion de miembros segun el rol del requester.
 * El mismo set define que memberships puede administrar (rol y status) y que roles puede asignar:
 * - OWNER: ADMIN | DEVELOPER | MEMBER
 * - ADMIN: DEVELOPER | MEMBER
 * OWNER nunca aparece como objetivo ni como valor asignable (membership protegido).
 */
const ROLE_SCOPE_BY_REQUESTER_ROLE: Partial<Record<OrganizationRole, OrganizationRole[]>> = {
	[OrganizationRole.OWNER]: [
		OrganizationRole.ADMIN,
		OrganizationRole.DEVELOPER,
		OrganizationRole.MEMBER,
	],
	[OrganizationRole.ADMIN]: [OrganizationRole.DEVELOPER, OrganizationRole.MEMBER],
};

/**
 * Statuses que devuelve el directorio general de miembros.
 * Responde "quien forma parte actualmente de la organization", asi que solo incluye `ACTIVE`:
 * ni `SUSPENDED` ni `LEFT` forman parte actualmente.
 */
const DIRECTORY_MEMBER_STATUSES: MembershipStatus[] = [MembershipStatus.ACTIVE];

/**
 * Statuses que devuelve el listado administrativo de memberships.
 * Agrega `SUSPENDED` porque OWNER/ADMIN necesitan seguir viendo al miembro que suspendieron
 * para poder reactivarlo o cambiarle el role despues.
 * `LEFT` queda fuera a proposito: quien abandono voluntariamente no se administra desde aca
 * (no se reactiva ni se le cambia el role); vuelve solo aceptando una nueva invitacion.
 * Un historial de antiguos miembros seria otra vista.
 */
const MANAGEMENT_MEMBER_STATUSES: MembershipStatus[] = [
	MembershipStatus.ACTIVE,
	MembershipStatus.SUSPENDED,
];

/**
 * Statuses que puede fijar la administracion de miembros (suspend / reactivate).
 * `LEFT` no esta: solo lo fija el propio usuario con `leaveOrganization` y solo lo revierte
 * la aceptacion de una nueva invitacion (LEFT -> ACTIVE).
 */
export type ManagedMembershipStatus = MembershipStatus.ACTIVE | MembershipStatus.SUSPENDED;

/**
 * Transiciones administrativas validas de status de Membership y sus mensajes de conflicto.
 * Suspender solo aplica sobre ACTIVE y reactivar solo sobre SUSPENDED:
 * cualquier otra combinacion (incluida una Membership LEFT) es una transicion invalida (409).
 */
const MEMBERSHIP_STATUS_TRANSITIONS: Record<
	ManagedMembershipStatus,
	{
		expectedCurrentStatus: MembershipStatus;
		actionPastParticiple: string;
		concurrencyMessage: string;
	}
> = {
	[MembershipStatus.SUSPENDED]: {
		expectedCurrentStatus: MembershipStatus.ACTIVE,
		actionPastParticiple: 'suspended',
		concurrencyMessage: 'Membership is no longer active and cannot be suspended',
	},
	[MembershipStatus.ACTIVE]: {
		expectedCurrentStatus: MembershipStatus.SUSPENDED,
		actionPastParticiple: 'reactivated',
		concurrencyMessage: 'Membership is no longer suspended and cannot be reactivated',
	},
};

@Injectable()
export class MembershipsService {
	constructor(
		@InjectRepository(Membership)
		private readonly membershipRepository: Repository<Membership>,
	) {}

	async findMembership(userId: string, organizationId: string): Promise<Membership | null> {
		// `find` en lugar de `findOne`: con relaciones, el `take: 1` de `findOne` obliga a TypeORM
		// a emitir una consulta previa `SELECT DISTINCT` de ids (un viaje extra a la base).
		// `uq_memberships_user_organization` garantiza como maximo una fila.
		const [membership] = await this.membershipRepository.find({
			where: {
				user: { id: userId },
				organization: { id: organizationId },
			},
			relations: ['user', 'organization'],
		});
		return membership ?? null;
	}

	async requireMembership(userId: string, organizationId: string): Promise<Membership> {
		const membership = await this.findMembership(userId, organizationId);
		if (!membership) {
			throw new ForbiddenException('User does not belong to this organization');
		}
		return membership;
	}

	async requireActiveMembership(userId: string, organizationId: string): Promise<Membership> {
		const membership = await this.requireMembership(userId, organizationId);
		if (membership.status !== MembershipStatus.ACTIVE) {
			throw new ForbiddenException('Membership is not active');
		}
		return membership;
	}

	private assertActiveOwnerOrAdmin(membership: Membership, forbiddenMessage: string): void {
		if (membership.status !== MembershipStatus.ACTIVE) {
			throw new ForbiddenException('Membership is not active');
		}

		const allowedRoles = [OrganizationRole.OWNER, OrganizationRole.ADMIN];
		if (!allowedRoles.includes(membership.role)) {
			throw new ForbiddenException(forbiddenMessage);
		}
	}

	/**
	 * Permiso para eliminar la organization (y para solicitar la verificacion de seguridad
	 * `DELETE_ORGANIZATION`): solo OWNER ACTIVE. ADMIN, DEVELOPER y MEMBER no alcanzan.
	 */
	assertCanDeleteOrganization(membership: Membership): void {
		if (membership.status !== MembershipStatus.ACTIVE) {
			throw new ForbiddenException('Membership is not active');
		}

		if (membership.role !== OrganizationRole.OWNER) {
			throw new ForbiddenException('Only OWNER can delete the organization');
		}
	}

	/**
	 * Permiso para editar los datos de la organization (hoy solo el nombre): solo OWNER ACTIVE.
	 * ADMIN, DEVELOPER y MEMBER no alcanzan, igual que para eliminarla.
	 */
	assertCanUpdateOrganization(membership: Membership): void {
		if (membership.status !== MembershipStatus.ACTIVE) {
			throw new ForbiddenException('Membership is not active');
		}

		if (membership.role !== OrganizationRole.OWNER) {
			throw new ForbiddenException('Only OWNER can update the organization');
		}
	}

	assertCanInvite(membership: Membership): void {
		this.assertActiveOwnerOrAdmin(membership, 'Only OWNER or ADMIN can create invitations');
	}

	/**
	 * Permiso para operaciones administrativas sobre invitaciones ya creadas
	 * (listar y cancelar). Mismo criterio que `assertCanInvite`: OWNER o ADMIN ACTIVE.
	 */
	assertCanManageInvitations(membership: Membership): void {
		this.assertActiveOwnerOrAdmin(membership, 'Only OWNER or ADMIN can manage invitations');
	}

	/**
	 * Permiso para el listado administrativo de memberships: OWNER o ADMIN ACTIVE.
	 * DEVELOPER y MEMBER solo tienen el directorio general, que no necesita este permiso.
	 */
	assertCanManageMembers(membership: Membership): void {
		this.assertActiveOwnerOrAdmin(
			membership,
			'Only OWNER or ADMIN can manage organization members',
		);
	}

	/**
	 * Permiso de entrada para administrar roles de miembros: OWNER o ADMIN ACTIVE.
	 * Las diferencias entre OWNER y ADMIN se resuelven despues, segun el membership
	 * objetivo y el rol solicitado.
	 */
	assertCanManageMemberRoles(membership: Membership): void {
		this.assertActiveOwnerOrAdmin(membership, 'Only OWNER or ADMIN can change member roles');
	}

	/**
	 * Permiso de entrada para suspender o reactivar miembros: OWNER o ADMIN ACTIVE.
	 * Un OWNER/ADMIN suspendido no puede administrar miembros.
	 * Las diferencias entre OWNER y ADMIN se resuelven despues, segun el membership objetivo.
	 */
	assertCanManageMemberStatus(membership: Membership): void {
		this.assertActiveOwnerOrAdmin(
			membership,
			'Only OWNER or ADMIN can suspend or reactivate members',
		);
	}

	async listActiveOrganizationMemberships(userId: string): Promise<Membership[]> {
		return this.membershipRepository.find({
			where: {
				user: { id: userId },
				status: MembershipStatus.ACTIVE,
			},
			relations: ['organization', 'organization.createdBy'],
			order: { createdAt: 'DESC' },
		});
	}

	/**
	 * Query base de los dos listados de miembros. Siempre scoped por `organizationId` y
	 * filtrada por `status`, nunca por role: ningun role queda oculto en ninguno de los dos.
	 * El requester llega validado como Membership ACTIVE de esa misma organization.
	 */
	private async listOrganizationMembershipsByStatus(
		organizationId: string,
		statuses: MembershipStatus[],
	): Promise<OrganizationMemberResponse[]> {
		const memberships = await this.membershipRepository.find({
			where: {
				organization: { id: organizationId },
				status: In(statuses),
			},
			relations: ['user'],
			order: { createdAt: 'ASC' },
		});

		return memberships.map((membership) => this.toOrganizationMemberResponse(membership));
	}

	/**
	 * Directorio general: quienes forman parte actualmente de la organization.
	 * Devuelve solo memberships `ACTIVE`, de cualquier role, y es identico para todos los
	 * requesters ACTIVE (OWNER, ADMIN, DEVELOPER o MEMBER). No es un listado administrativo.
	 */
	async listOrganizationDirectoryMembers(
		organizationId: string,
	): Promise<OrganizationMemberResponse[]> {
		return this.listOrganizationMembershipsByStatus(organizationId, DIRECTORY_MEMBER_STATUSES);
	}

	/**
	 * Listado administrativo: memberships `ACTIVE` + `SUSPENDED`, de cualquier role.
	 * Reservado a OWNER/ADMIN ACTIVE (`assertCanManageMembers`).
	 * Ver un membership aca no implica poder administrarlo: un ADMIN ve al OWNER y a otros
	 * ADMIN, pero no puede cambiarles el role ni el status.
	 * Devolver un Membership SUSPENDED tampoco le otorga acceso tenant a ese usuario: ese
	 * acceso sigue exigiendo Membership ACTIVE en cada recurso scoped por organization.
	 */
	async listOrganizationMembersForManagement(
		organizationId: string,
	): Promise<OrganizationMemberResponse[]> {
		return this.listOrganizationMembershipsByStatus(organizationId, MANAGEMENT_MEMBER_STATUSES);
	}

	async ensureUserNotInOrganization(userId: string, organizationId: string): Promise<void> {
		const existing = await this.findMembership(userId, organizationId);
		if (existing) {
			throw new BadRequestException('User already belongs to this organization');
		}
	}

	/**
	 * Vista segura de un Membership: nunca devuelve la entidad `user` completa.
	 */
	toOrganizationMemberResponse(membership: Membership): OrganizationMemberResponse {
		return {
			id: membership.id,
			role: membership.role,
			status: membership.status,
			joinedAt: membership.joinedAt,
			user: {
				id: membership.user.id,
				email: membership.user.email,
				fullName: membership.user.fullName,
			},
		};
	}

	/**
	 * Diferencias OWNER vs ADMIN sobre el membership objetivo: el requester solo puede administrar
	 * memberships cuyo rol actual este dentro de su alcance. Compartido por cambio de rol,
	 * suspension y reactivacion.
	 */
	private assertCanManageTargetMembership(
		requesterMembership: Membership,
		targetMembership: Membership,
	): void {
		const allowedRoles = ROLE_SCOPE_BY_REQUESTER_ROLE[requesterMembership.role] ?? [];

		if (!allowedRoles.includes(targetMembership.role)) {
			throw new ForbiddenException(
				`${requesterMembership.role} cannot modify a membership with role ${targetMembership.role}`,
			);
		}
	}

	/**
	 * Regla explicita e independiente de la jerarquia: ningun usuario puede suspender ni
	 * reactivar su propia Membership, sin importar su role. No se delega en que las reglas
	 * OWNER/ADMIN lo impidan de forma indirecta.
	 * Se compara por `user.id`, que es lo que identifica al requester; por el unique
	 * (user, organization) eso equivale a comparar el `membershipId`.
	 */
	private assertNotOwnMembership(
		requesterMembership: Membership,
		targetMembership: Membership,
	): void {
		if (targetMembership.user.id === requesterMembership.user.id) {
			throw new ForbiddenException(
				'A user cannot suspend or reactivate their own membership',
			);
		}
	}

	/**
	 * Ademas del alcance sobre el membership objetivo, el requester solo puede asignar
	 * roles dentro de ese mismo alcance.
	 */
	private assertCanAssignRole(
		requesterMembership: Membership,
		targetMembership: Membership,
		newRole: OrganizationRole,
	): void {
		this.assertCanManageTargetMembership(requesterMembership, targetMembership);

		const allowedRoles = ROLE_SCOPE_BY_REQUESTER_ROLE[requesterMembership.role] ?? [];

		if (!allowedRoles.includes(newRole)) {
			throw new ForbiddenException(
				`${requesterMembership.role} cannot assign the ${newRole} role`,
			);
		}
	}

	/**
	 * Busqueda tenant-safe del membership objetivo: nunca por `membershipId` solo.
	 * La organization del path siempre forma parte del filtro (anti-IDOR) y el 404
	 * es identico al de un membershipId inexistente.
	 */
	private async findTenantMembershipOrFail(
		organizationId: string,
		membershipId: string,
	): Promise<Membership> {
		const membership = await this.membershipRepository.findOne({
			where: {
				id: membershipId,
				organization: { id: organizationId },
			},
			relations: ['user'],
		});

		if (!membership) {
			throw new NotFoundException('Membership not found in this organization');
		}

		return membership;
	}

	/**
	 * Cambia el rol de un miembro existente de la organization.
	 * Tenant-safe: el Membership objetivo se busca siempre por `membershipId` + `organizationId`.
	 * El requester ya llega validado como OWNER/ADMIN ACTIVE de esa misma organization.
	 */
	async changeMembershipRole(
		organizationId: string,
		membershipId: string,
		requesterMembership: Membership,
		newRole: OrganizationRole,
	): Promise<OrganizationMemberResponse> {
		/// Defensa en profundidad: el DTO ya rechaza OWNER, pero la regla tambien vive aca.
		if (newRole === OrganizationRole.OWNER) {
			throw new BadRequestException('OWNER role cannot be assigned from this endpoint');
		}

		/// Nunca se busca solo por `membershipId`: la organization del path es parte del filtro (anti-IDOR).
		const targetMembership = await this.findTenantMembershipOrFail(organizationId, membershipId);

		if (targetMembership.status !== MembershipStatus.ACTIVE) {
			throw new ConflictException(
				`Membership role cannot be changed because its status is ${targetMembership.status}`,
			);
		}

		/// OWNER protegido: no se degrada ni se reasigna desde aca, ni siquiera por el propio OWNER.
		/// La transferencia de ownership es una fase aparte.
		if (targetMembership.role === OrganizationRole.OWNER) {
			throw new ForbiddenException('OWNER membership cannot be modified from this endpoint');
		}

		this.assertCanAssignRole(requesterMembership, targetMembership, newRole);

		/// Idempotente: pedir el rol que el miembro ya tiene responde 200 y no escribe.
		if (targetMembership.role === newRole) {
			return this.toOrganizationMemberResponse(targetMembership);
		}

		/// Update condicional por rol y status previos: evita pisar un cambio concurrente.
		const updateResult = await this.membershipRepository.update(
			{
				id: targetMembership.id,
				role: targetMembership.role,
				status: MembershipStatus.ACTIVE,
			},
			{ role: newRole },
		);

		if (updateResult.affected === 0) {
			throw new ConflictException('Membership was modified concurrently, retry the operation');
		}

		targetMembership.role = newRole;
		return this.toOrganizationMemberResponse(targetMembership);
	}

	/**
	 * Suspende o reactiva un Membership existente de la organization.
	 * Solo cambia `status`: role, joinedAt, user y organization quedan intactos.
	 * Tenant-safe: el Membership objetivo se busca siempre por `membershipId` + `organizationId`.
	 * El requester ya llega validado como OWNER/ADMIN ACTIVE de esa misma organization.
	 */
	async changeMembershipStatus(
		organizationId: string,
		membershipId: string,
		requesterMembership: Membership,
		newStatus: ManagedMembershipStatus,
	): Promise<OrganizationMemberResponse> {
		const transition = MEMBERSHIP_STATUS_TRANSITIONS[newStatus];

		const targetMembership = await this.findTenantMembershipOrFail(organizationId, membershipId);

		/// Auto-modificacion prohibida explicitamente, antes de cualquier regla jerarquica o de
		/// estado: nadie suspende ni reactiva su propia Membership (403, no 409).
		this.assertNotOwnMembership(requesterMembership, targetMembership);

		/// OWNER protegido: no se suspende ni se reactiva desde aca, ni siquiera por el propio OWNER.
		if (targetMembership.role === OrganizationRole.OWNER) {
			throw new ForbiddenException(
				'OWNER membership cannot be suspended or reactivated from this endpoint',
			);
		}

		/// Permisos antes que estado: un requester sin alcance sobre el membership objetivo
		/// recibe 403 y no descubre en que status esta ese membership.
		this.assertCanManageTargetMembership(requesterMembership, targetMembership);

		/// Transicion invalida (ACTIVE -> ACTIVE o SUSPENDED -> SUSPENDED): 409, igual que
		/// cancelar una invitacion que ya no esta PENDING.
		if (targetMembership.status !== transition.expectedCurrentStatus) {
			throw new ConflictException(
				`Membership cannot be ${transition.actionPastParticiple} because its status is ${targetMembership.status}`,
			);
		}

		/// Update condicional por el status esperado: si otro request cambio el estado en el medio,
		/// no lo pisa silenciosamente. El role no se toca en el UPDATE.
		const updateResult = await this.membershipRepository.update(
			{ id: targetMembership.id, status: transition.expectedCurrentStatus },
			{ status: newStatus },
		);

		if (updateResult.affected === 0) {
			throw new ConflictException(transition.concurrencyMessage);
		}

		targetMembership.status = newStatus;
		return this.toOrganizationMemberResponse(targetMembership);
	}

	/**
	 * Abandono voluntario de la organization: `ACTIVE -> LEFT` sobre la Membership del propio
	 * usuario autenticado. No es una accion administrativa: no recibe `membershipId` ni `userId`,
	 * el usuario afectado sale exclusivamente del JWT y la organization del path (anti-IDOR).
	 * No elimina la Membership: `LEFT` conserva identidad e historial (discussions, mensajes,
	 * `createdBy`, `author`) y permite volver a invitar al usuario mas adelante.
	 * Solo cambia `status`: role, joinedAt, user y organization quedan intactos.
	 */
	async leaveOrganization(
		userId: string,
		organizationId: string,
	): Promise<OrganizationMemberResponse> {
		/// Sin Membership en esa organization: 403 identico al de cualquier recurso tenant,
		/// sin revelar si la organization existe.
		const membership = await this.requireMembership(userId, organizationId);

		/// Transicion invalida (SUSPENDED -> LEFT o LEFT -> LEFT): 409, igual que suspender un
		/// membership ya suspendido. Un SUSPENDED no puede "salir" para esquivar la suspension y
		/// abandonar no es idempotente.
		if (membership.status !== MembershipStatus.ACTIVE) {
			throw new ConflictException(
				`Membership cannot be left because its status is ${membership.status}`,
			);
		}

		/// OWNER protegido: la organization no puede quedar sin OWNER y la transferencia de
		/// ownership todavia no existe, asi que el OWNER no puede abandonar por este flujo.
		if (membership.role === OrganizationRole.OWNER) {
			throw new ConflictException(
				'OWNER cannot leave the organization: ownership must be transferred first',
			);
		}

		/// Update condicional por role y status previos (mismo enfoque que suspend/reactivate y
		/// cambio de role): si otro request suspendio o cambio el role en el medio, no se pisa.
		const updateResult = await this.membershipRepository.update(
			{ id: membership.id, role: membership.role, status: MembershipStatus.ACTIVE },
			{ status: MembershipStatus.LEFT },
		);

		if (updateResult.affected === 0) {
			throw new ConflictException('Membership was modified concurrently, retry the operation');
		}

		membership.status = MembershipStatus.LEFT;
		return this.toOrganizationMemberResponse(membership);
	}
}
