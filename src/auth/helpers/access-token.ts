import { hkdfSync } from 'crypto';
import {
	ACCESS_TOKEN_KEY_ID,
	ACCESS_TOKEN_KEY_INFO,
} from '../../config/auth-session.config';

/**
 * Tipo de un JWT recibido en `Authorization: Bearer`:
 * - `session`: Access Token de `POST /auth/session/login` / `POST /auth/refresh`. Header con
 *   `kid: tf-session-v1`, firmado con la clave derivada de sesion. Claims `sub`, `sid`, `iat`,
 *   `exp`, `iss`, `aud`.
 * - `legacy`: JWT antiguo de `POST /auth/login` y del registro. Header sin `kid`, firmado con
 *   `JWT_SECRET_KEY`. Claims `id`, `iat`, sin expiracion. Temporal: ver "Retiro del formato
 *   antiguo" en docs/workspace-endpoints.md.
 *
 * La regla de discriminacion es el `kid` del header, que forma parte de lo firmado: cada tipo se
 * verifica con una clave distinta, de modo que cambiar o quitar el `kid` (o quitar `sid` del
 * payload) invalida la firma. Un token de sesion no puede verificarse como antiguo ni al reves.
 */
export type AccessTokenKind = 'session' | 'legacy';

/**
 * Lee el `kid` del header SIN verificar la firma: solo decide con que clave se verifica. Devuelve
 * `null` para headers ilegibles o con un `kid` desconocido (el token se rechaza).
 */
export function readAccessTokenKind(rawToken: string): AccessTokenKind | null {
	const headerSegment = rawToken.split('.', 1)[0];
	if (!headerSegment) return null;

	let header: unknown;
	try {
		header = JSON.parse(Buffer.from(headerSegment, 'base64url').toString('utf8'));
	} catch {
		return null;
	}

	if (!header || typeof header !== 'object' || Array.isArray(header)) return null;

	const kid = (header as { kid?: unknown }).kid;
	if (kid === undefined) return 'legacy';
	if (kid === ACCESS_TOKEN_KEY_ID) return 'session';
	return null;
}

/**
 * Clave HS256 de los Access Tokens de sesion: HKDF-SHA256 de `JWT_SECRET_KEY` con un contexto
 * propio. No cambia `JWT_SECRET_KEY` ni requiere configuracion nueva, y separa las claves: nada
 * firmado con la clave antigua verifica con esta.
 */
export function deriveSessionAccessTokenKey(jwtSecret: string): Buffer {
	return Buffer.from(
		hkdfSync('sha256', Buffer.from(jwtSecret, 'utf8'), Buffer.alloc(0), ACCESS_TOKEN_KEY_INFO, 32),
	);
}
