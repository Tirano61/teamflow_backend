import { applyDecorators } from '@nestjs/common';
import { IsString, Matches, MaxLength, MinLength } from 'class-validator';

export const ACCOUNT_PASSWORD_MIN_LENGTH = 6;
export const ACCOUNT_PASSWORD_MAX_LENGTH = 50;

const ACCOUNT_PASSWORD_PATTERN =
	/(?:(?=.*\d)|(?=.*\W+))(?![.\n])(?=.*[A-Z])(?=.*[a-z]).*$/;

const ACCOUNT_PASSWORD_PATTERN_MESSAGE =
	'The password must have a Uppercase, lowercase letter and a number';

/**
 * Reglas de toda contraseña nueva: registro (`POST /auth/register`), cambio por un admin
 * (`PATCH /auth/users/:id/password`) y cambio propio (`POST /me/password`). Un unico lugar para que
 * no diverjan; los mensajes de validacion son los mismos que antes.
 *
 * Se aplican en el orden inverso al de lectura, igual que los decoradores apilados que reemplaza
 * (`@IsString @MinLength @MaxLength @Matches`), para conservar el orden de los mensajes de error.
 */
export function IsAccountPassword() {
	return applyDecorators(
		Matches(ACCOUNT_PASSWORD_PATTERN, { message: ACCOUNT_PASSWORD_PATTERN_MESSAGE }),
		MaxLength(ACCOUNT_PASSWORD_MAX_LENGTH),
		MinLength(ACCOUNT_PASSWORD_MIN_LENGTH),
		IsString(),
	);
}
