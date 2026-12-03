import { IsString, MaxLength, MinLength } from 'class-validator';
import { IsAccountPassword } from './account-password.rules';

/**
 * Tope de `currentPassword`. No se le aplican las reglas de una contraseña nueva: debe aceptar
 * cualquier contraseña vigente. bcrypt solo usa los primeros 72 bytes, asi que el tope solo evita
 * bodies absurdos.
 */
export const CURRENT_PASSWORD_MAX_LENGTH = 128;

/** Body de `POST /me/password`. */
export class ChangeOwnPasswordDto {
	@IsString()
	@MinLength(1)
	@MaxLength(CURRENT_PASSWORD_MAX_LENGTH)
	currentPassword: string;

	/// Mismas reglas que el registro.
	@IsAccountPassword()
	newPassword: string;
}
