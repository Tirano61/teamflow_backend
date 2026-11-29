import { IsOptional, IsString, Matches } from 'class-validator';
import { REFRESH_TOKEN_PATTERN } from '../../config/auth-session.config';

/// El mensaje no incluye el valor recibido.
const MALFORMED_REFRESH_TOKEN_MESSAGE = 'refreshToken is malformed';

/** `POST /auth/refresh`. El token viaja solo en el body (nunca en la URL). */
export class RefreshTokenDto {
	@IsString()
	@Matches(REFRESH_TOKEN_PATTERN, { message: MALFORMED_REFRESH_TOKEN_MESSAGE })
	refreshToken: string;
}

/**
 * `POST /auth/logout`. Sin body (o `{}`) con un Access Token valido, como antes. `refreshToken`
 * permite cerrar la sesion aunque el Access Token haya vencido.
 */
export class LogoutDto {
	@IsOptional()
	@IsString()
	@Matches(REFRESH_TOKEN_PATTERN, { message: MALFORMED_REFRESH_TOKEN_MESSAGE })
	refreshToken?: string;
}
