import { AccessTokenKind } from '../helpers/access-token';

/** Payload de un Access Token de sesion (ademas de `iat`/`exp`/`iss`/`aud`). */
export interface SessionAccessTokenPayload {
	sub: string;
	sid: string;
	iat?: number;
	exp?: number;
	iss?: string;
	aud?: string | string[];
}

/**
 * Como se autentico la request. `JwtStrategy` lo guarda en `request.authContext` junto a
 * `request.user`. `sessionId` solo existe con Access Tokens de sesion.
 */
export type AuthContext =
	| { kind: Extract<AccessTokenKind, 'session'>; userId: string; sessionId: string }
	| { kind: Extract<AccessTokenKind, 'legacy'>; userId: string; sessionId?: undefined };

export const AUTH_CONTEXT_REQUEST_KEY = 'authContext';

export function setAuthContext(request: Record<string, any>, context: AuthContext): void {
	request[AUTH_CONTEXT_REQUEST_KEY] = context;
}

export function getAuthContext(request: Record<string, any>): AuthContext | undefined {
	return request[AUTH_CONTEXT_REQUEST_KEY] as AuthContext | undefined;
}
