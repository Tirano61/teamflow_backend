import { hkdfSync } from 'crypto';
import {
	ACCESS_TOKEN_KEY_ID,
	ACCESS_TOKEN_KEY_INFO,
} from '../../config/auth-session.config';

/**
 * Indica si el header de un JWT recibido en `Authorization: Bearer` declara el `kid` de los Access
 * Tokens de sesion (`POST /auth/session/login` / `POST /auth/refresh`). Lo lee SIN verificar la firma:
 * solo decide si vale la pena verificarlo. `false` para headers ilegibles, sin `kid` (el formato
 * antiguo `{ id, iat }` de `POST /auth/login`, retirado en el Prompt 41) o con otro `kid`; esos tokens
 * se rechazan sin verificar.
 *
 * El header forma parte de lo firmado: cambiar o quitar el `kid` de un token de sesion invalida su
 * firma, asi que no hay forma de degradarlo a otro formato.
 */
export function hasSessionAccessTokenKeyId(rawToken: string): boolean {
	const headerSegment = rawToken.split('.', 1)[0];
	if (!headerSegment) return false;

	let header: unknown;
	try {
		header = JSON.parse(Buffer.from(headerSegment, 'base64url').toString('utf8'));
	} catch {
		return false;
	}

	if (!header || typeof header !== 'object' || Array.isArray(header)) return false;

	return (header as { kid?: unknown }).kid === ACCESS_TOKEN_KEY_ID;
}

/**
 * Clave HS256 de los Access Tokens de sesion: HKDF-SHA256 de `JWT_SECRET_KEY` con un contexto
 * propio. No cambia `JWT_SECRET_KEY` (que tambien firma los cursores de Discussions) ni requiere
 * configuracion nueva, y separa las claves: nada firmado directamente con `JWT_SECRET_KEY` verifica
 * con esta.
 */
export function deriveSessionAccessTokenKey(jwtSecret: string): Buffer {
	return Buffer.from(
		hkdfSync('sha256', Buffer.from(jwtSecret, 'utf8'), Buffer.alloc(0), ACCESS_TOKEN_KEY_INFO, 32),
	);
}
