/** Plataforma declarada por el cliente al iniciar la sesion. No se verifica: es solo informativa. */
export enum AuthSessionPlatform {
	ANDROID = 'ANDROID',
	IOS = 'IOS',
	WEB = 'WEB',
	UNKNOWN = 'UNKNOWN',
}

/** Motivo de `revoked_at`. */
export enum AuthSessionRevokedReason {
	/** `POST /auth/logout` (con el Access Token de la sesion o con su Refresh Token). */
	LOGOUT = 'LOGOUT',
	/** `POST /auth/logout-all`. */
	LOGOUT_ALL = 'LOGOUT_ALL',
	/** `DELETE /auth/sessions/:sessionId`. */
	USER_REVOKED = 'USER_REVOKED',
	/** `PATCH /auth/users/:id/password`, `POST /me/password` y `POST /auth/password-recovery/reset`. */
	PASSWORD_CHANGED = 'PASSWORD_CHANGED',
}
