export enum InvitationStatus {
	PENDING = 'PENDING',
	ACCEPTED = 'ACCEPTED',
	EXPIRED = 'EXPIRED',
	CANCELLED = 'CANCELLED',
	/// El destinatario declino la invitacion (`POST /organization-invitations/:token/reject`).
	/// Estado final, igual que ACCEPTED, EXPIRED y CANCELLED: solo se llega desde PENDING.
	REJECTED = 'REJECTED',
}
