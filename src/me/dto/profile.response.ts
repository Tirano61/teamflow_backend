/**
 * Perfil propio (`GET /me/profile` y `PATCH /me/profile`). Se arma campo a campo: nunca incluye la
 * contraseña, tokens, roles globales, `isActive` ni columnas que se agreguen a `users` mas adelante.
 */
export interface ProfileResponse {
	id: string;
	email: string;
	fullName: string;
	/** Alta de la cuenta, ISO 8601 (UTC). */
	createdAt: string;
}
