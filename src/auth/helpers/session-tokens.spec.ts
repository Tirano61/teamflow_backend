import { createHash } from 'crypto';
import * as jwt from 'jsonwebtoken';
import { redactSecrets } from '../../filters/error-log.util';
import { deriveSessionAccessTokenKey, hasSessionAccessTokenKeyId } from './access-token';
import {
	generateRefreshToken,
	hashRefreshToken,
	isWellFormedRefreshToken,
} from './refresh-token';

describe('refresh tokens', () => {
	it('are tfrt_ + 32 random bytes in base64url (256 bits) and never repeat', () => {
		const tokens = new Set<string>();
		for (let i = 0; i < 2000; i++) {
			const token = generateRefreshToken();
			expect(token).toMatch(/^tfrt_[A-Za-z0-9_-]{43}$/);
			expect(Buffer.from(token.slice('tfrt_'.length), 'base64url')).toHaveLength(32);
			tokens.add(token);
		}
		expect(tokens.size).toBe(2000);
	});

	it('are stored as their SHA-256 hex digest', () => {
		const token = generateRefreshToken();
		const hash = hashRefreshToken(token);
		expect(hash).toMatch(/^[0-9a-f]{64}$/);
		expect(hash).toBe(createHash('sha256').update(token).digest('hex'));
		expect(hash).not.toContain(token.slice(5));
	});

	it('are recognized only in their exact format', () => {
		expect(isWellFormedRefreshToken(generateRefreshToken())).toBe(true);
		for (const value of ['', 'tfrt_', `tfrt_${'a'.repeat(42)}`, `tfrt_${'a'.repeat(44)}`, `TFRT_${'a'.repeat(43)}`, ` tfrt_${'a'.repeat(43)}`, `tfrt_${'a'.repeat(42)}+`, 123, null, undefined]) {
			expect(isWellFormedRefreshToken(value)).toBe(false);
		}
	});
});

describe('access token key id', () => {
	const sessionKey = deriveSessionAccessTokenKey('secret');

	it('accepts only the session kid; legacy tokens (no kid) and other kids are refused', () => {
		expect(hasSessionAccessTokenKeyId(jwt.sign({ sid: 'x' }, sessionKey, { keyid: 'tf-session-v1' }))).toBe(true);
		/// JWT antiguo `{ id, iat }` sin `kid`.
		expect(hasSessionAccessTokenKeyId(jwt.sign({ id: 'x' }, 'secret'))).toBe(false);
		/// Sin `kid` aunque este firmado con la clave de sesion.
		expect(hasSessionAccessTokenKeyId(jwt.sign({ sid: 'x' }, sessionKey))).toBe(false);
		expect(hasSessionAccessTokenKeyId(jwt.sign({ id: 'x' }, 'secret', { keyid: 'other' }))).toBe(false);
		expect(hasSessionAccessTokenKeyId(jwt.sign({ id: 'x' }, 'secret', { keyid: '' }))).toBe(false);
		expect(hasSessionAccessTokenKeyId(jwt.sign({ id: 'x' }, 'secret', { keyid: 'TF-SESSION-V1' }))).toBe(false);
	});

	it('rejects unreadable headers', () => {
		for (const raw of ['', '.', 'not-base64!.x.y', `${Buffer.from('[1]').toString('base64url')}.x.y`, `${Buffer.from('null').toString('base64url')}.x.y`, `${Buffer.from('{bad').toString('base64url')}.x.y`, `${Buffer.from('{"kid":["tf-session-v1"]}').toString('base64url')}.x.y`]) {
			expect(hasSessionAccessTokenKeyId(raw)).toBe(false);
		}
	});

	it('derives a separate 32 byte key from JWT_SECRET_KEY', () => {
		expect(sessionKey).toHaveLength(32);
		expect(deriveSessionAccessTokenKey('secret').equals(sessionKey)).toBe(true);
		expect(deriveSessionAccessTokenKey('secret2').equals(sessionKey)).toBe(false);
		expect(sessionKey.equals(Buffer.from('secret'))).toBe(false);

		const legacyToken = jwt.sign({ id: 'x' }, 'secret');
		expect(() => jwt.verify(legacyToken, sessionKey)).toThrow();
		const sessionToken = jwt.sign({ sid: 'x' }, sessionKey, { keyid: 'tf-session-v1' });
		expect(() => jwt.verify(sessionToken, 'secret')).toThrow();
	});
});

describe('log redaction', () => {
	it('removes refresh tokens in any form', () => {
		const token = generateRefreshToken();
		const samples = [
			`body ${JSON.stringify({ refreshToken: token })}`,
			`refreshToken=${token}`,
			`refresh_token: ${token}`,
			`truncated ${token.slice(0, 20)}`,
		];
		for (const sample of samples) {
			const redacted = redactSecrets(sample);
			expect(redacted).not.toContain(token.slice(5, 20));
		}
		expect(redactSecrets(`refreshToken=${token}`)).toBe('refreshToken=[REDACTED]');
		expect(redactSecrets(token)).toBe('[REDACTED_REFRESH_TOKEN]');
	});
});
