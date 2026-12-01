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
 * Como se autentico la request: el usuario (`sub`) y la sesion (`sid`) del Access Token de sesion ya
 * verificado. `JwtStrategy` lo guarda en `request.authContext` junto a `request.user`. Toda request
 * autenticada tiene sesion: no existe otro formato de token.
 */
export interface AuthContext {
	userId: string;
	sessionId: string;
}

export const AUTH_CONTEXT_REQUEST_KEY = 'authContext';

export function setAuthContext(request: Record<string, any>, context: AuthContext): void {
	request[AUTH_CONTEXT_REQUEST_KEY] = context;
}

export function getAuthContext(request: Record<string, any>): AuthContext | undefined {
	return request[AUTH_CONTEXT_REQUEST_KEY] as AuthContext | undefined;
}
