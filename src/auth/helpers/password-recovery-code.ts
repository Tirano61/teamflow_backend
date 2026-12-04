import { createHmac, hkdfSync, randomInt, timingSafeEqual } from 'crypto';
import {
	PASSWORD_RECOVERY_CODE_KEY_INFO,
	PASSWORD_RECOVERY_CODE_LENGTH,
} from '../../config/password-recovery.config';

/** Codigo numerico uniforme de 6 digitos con CSPRNG (`crypto.randomInt`), con ceros a la izquierda. */
export function generatePasswordRecoveryCode(): string {
	return randomInt(0, 10 ** PASSWORD_RECOVERY_CODE_LENGTH)
		.toString()
		.padStart(PASSWORD_RECOVERY_CODE_LENGTH, '0');
}

/**
 * Clave del HMAC de los codigos: HKDF-SHA256 de `SECURITY_VERIFICATION_SECRET` con un contexto propio.
 * No hace falta configuracion nueva y la clave es distinta de la que firma los codigos de
 * `security_verifications`.
 */
export function derivePasswordRecoveryCodeKey(secret: string): Buffer {
	return Buffer.from(
		hkdfSync('sha256', Buffer.from(secret, 'utf8'), Buffer.alloc(0), PASSWORD_RECOVERY_CODE_KEY_INFO, 32),
	);
}

/**
 * HMAC-SHA256 (hex) del codigo ligado a la fila y al usuario. Un codigo de 6 digitos tiene 10^6
 * valores: sin clave, un hash filtrado se revertiria por fuerza bruta.
 */
export function hashPasswordRecoveryCode(
	key: Buffer,
	binding: { id: string; userId: string },
	code: string,
): string {
	return createHmac('sha256', key)
		.update(['password-recovery', binding.id, binding.userId, code].join(':'))
		.digest('hex');
}

/** Comparacion en tiempo constante de dos HMAC hex. */
export function passwordRecoveryCodeHashesMatch(expectedHex: string, actualHex: string): boolean {
	const expected = Buffer.from(expectedHex, 'hex');
	const actual = Buffer.from(actualHex, 'hex');
	return expected.length === actual.length && expected.length > 0 && timingSafeEqual(expected, actual);
}
