import { Transform } from 'class-transformer';
import { IsEmail, IsString, Matches, MaxLength } from 'class-validator';
import { AUTH_RATE_LIMIT_EMAIL_MAX_LENGTH } from '../../config/auth-rate-limit.config';
import { normalizeEmailInput } from '../helpers/normalize-email';
import { IsAccountPassword } from './account-password.rules';

/// El ValidationPipe global no reemplaza el body por el DTO transformado: el servicio vuelve a
/// normalizar el email con `normalizeEmail`, igual que el login.
class PasswordRecoveryEmailDto {
	@Transform(({ value }) => normalizeEmailInput(value))
	@IsString()
	@MaxLength(AUTH_RATE_LIMIT_EMAIL_MAX_LENGTH)
	@IsEmail()
	email: string;
}

/** Body de `POST /auth/password-recovery/request`. */
export class RequestPasswordRecoveryDto extends PasswordRecoveryEmailDto {}

/** Body de `POST /auth/password-recovery/reset`. */
export class ResetPasswordWithCodeDto extends PasswordRecoveryEmailDto {
	@IsString()
	@Matches(/^\d{6}$/, { message: 'code must be a string of exactly 6 digits' })
	code: string;

	/// Mismas reglas que el registro y los demas cambios de contraseña.
	@IsAccountPassword()
	newPassword: string;
}
