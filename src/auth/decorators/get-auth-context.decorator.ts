import {
	createParamDecorator,
	ExecutionContext,
	InternalServerErrorException,
} from '@nestjs/common';
import { getAuthContext } from '../interfaces/auth-context.interface';

/**
 * Contexto de autenticacion de la request (`kind`, `userId`, `sessionId`). Requiere `@Auth()`.
 * Con `optional = true` devuelve `undefined` si la request no se autentico con un Access Token.
 */
export const GetAuthContext = createParamDecorator(
	(optional: boolean | undefined, ctx: ExecutionContext) => {
		const context = getAuthContext(ctx.switchToHttp().getRequest());
		if (!context && !optional)
			throw new InternalServerErrorException('Auth context not found (request)');

		return context;
	},
);
