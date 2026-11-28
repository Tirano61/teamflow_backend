import { createHash, randomBytes } from 'crypto';
import {
	REFRESH_TOKEN_PATTERN,
	REFRESH_TOKEN_PREFIX,
	REFRESH_TOKEN_RANDOM_BYTES,
} from '../../config/auth-session.config';

/**
 * Refresh Token opaco: prefijo + 256 bits de `crypto.randomBytes` (CSPRNG) en base64url. Solo se
 * entrega al cliente; en la base queda su SHA-256.
 */
export function generateRefreshToken(): string {
	return `${REFRESH_TOKEN_PREFIX}${randomBytes(REFRESH_TOKEN_RANDOM_BYTES).toString('base64url')}`;
}

/**
 * SHA-256 en hex (64 caracteres). Un hash rapido sin sal es suficiente: el token tiene 256 bits
 * aleatorios, asi que no se puede atacar por diccionario como una contraseña.
 */
export function hashRefreshToken(refreshToken: string): string {
	return createHash('sha256').update(refreshToken, 'utf8').digest('hex');
}

export function isWellFormedRefreshToken(value: unknown): value is string {
	return typeof value === 'string' && REFRESH_TOKEN_PATTERN.test(value);
}
