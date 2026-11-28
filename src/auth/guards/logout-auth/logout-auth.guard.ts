import { ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

/**
 * Guard de `POST /auth/logout`. Autentica igual que `@Auth()` (JWT antiguo o de sesion) con una
 * excepcion: si el body trae `refreshToken`, un Access Token ausente, vencido o invalido no rechaza
 * la request, porque el Refresh Token alcanza para cerrar su propia sesion. Sin `refreshToken` el
 * comportamiento (y los mensajes 401) son los de siempre.
 *
 * El formato de `refreshToken` lo valida despues `LogoutDto`.
 */
@Injectable()
export class LogoutAuthGuard extends AuthGuard('jwt') {
	handleRequest<TUser = unknown>(
		error: unknown,
		user: TUser | false,
		_info: unknown,
		context: ExecutionContext,
	): TUser {
		if (user) return user;

		const request = context.switchToHttp().getRequest();
		if (typeof request.body?.refreshToken === 'string') return null as TUser;

		throw error || new UnauthorizedException();
	}
}
