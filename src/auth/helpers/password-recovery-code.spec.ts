import { createHash, createHmac } from 'crypto';
import {
	derivePasswordRecoveryCodeKey,
	generatePasswordRecoveryCode,
	hashPasswordRecoveryCode,
	passwordRecoveryCodeHashesMatch,
} from './password-recovery-code';

describe('password recovery code helpers', () => {
	it('generates 6-digit numeric codes, keeping leading zeros, with a spread distribution', () => {
		const codes = Array.from({ length: 5000 }, () => generatePasswordRecoveryCode());
		for (const code of codes) expect(code).toMatch(/^\d{6}$/);
		/// 5000 codigos de 10^6 posibles: casi todos distintos y algunos con ceros a la izquierda.
		expect(new Set(codes).size).toBeGreaterThan(4950);
		expect(codes.some((code) => code.startsWith('0'))).toBe(true);
		const firstDigits = new Set(codes.map((code) => code[0]));
		expect(firstDigits.size).toBe(10);
	});

	it('derives a key different from the raw secret and from other contexts', () => {
		const secret = 'p49-secret';
		const key = derivePasswordRecoveryCodeKey(secret);
		expect(key).toHaveLength(32);
		expect(key.equals(derivePasswordRecoveryCodeKey(secret))).toBe(true);
		expect(key.equals(Buffer.from(secret))).toBe(false);
		expect(key.equals(derivePasswordRecoveryCodeKey('other-secret'))).toBe(false);
	});

	it('binds the HMAC to the row and the user and never equals a plain hash of the code', () => {
		const key = derivePasswordRecoveryCodeKey('p49-secret');
		const binding = { id: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222' };
		const hash = hashPasswordRecoveryCode(key, binding, '012345');

		expect(hash).toMatch(/^[0-9a-f]{64}$/);
		expect(hash).not.toContain('012345');
		expect(hash).not.toBe(createHash('sha256').update('012345').digest('hex'));
		/// La misma clave cruda de security_verifications no reproduce el hash.
		expect(hash).not.toBe(createHmac('sha256', 'p49-secret').update('012345').digest('hex'));

		expect(passwordRecoveryCodeHashesMatch(hash, hashPasswordRecoveryCode(key, binding, '012345'))).toBe(true);
		expect(passwordRecoveryCodeHashesMatch(hash, hashPasswordRecoveryCode(key, binding, '012346'))).toBe(false);
		expect(
			passwordRecoveryCodeHashesMatch(hash, hashPasswordRecoveryCode(key, { ...binding, id: binding.userId }, '012345')),
		).toBe(false);
		expect(
			passwordRecoveryCodeHashesMatch(hash, hashPasswordRecoveryCode(key, { ...binding, userId: binding.id }, '012345')),
		).toBe(false);
		expect(passwordRecoveryCodeHashesMatch(hash, '')).toBe(false);
		expect(passwordRecoveryCodeHashesMatch('', '')).toBe(false);
	});
});
