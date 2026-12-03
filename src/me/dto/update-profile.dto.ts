import { Transform } from 'class-transformer';
import { IsString, Matches, MaxLength, MinLength, ValidateIf } from 'class-validator';

/**
 * Tope de `fullName` en la edicion del perfil. La columna es `text` (sin limite) y el registro solo
 * exige 1 caracter; 100 alcanza para un nombre y apellidos y evita textos arbitrarios en la UI. Un
 * nombre existente mas largo se sigue mostrando, pero no se puede guardar otro igual de largo.
 */
export const PROFILE_FULL_NAME_MAX_LENGTH = 100;

/// Caracteres de control (saltos de linea, tabulaciones, NUL, etc.).
const NO_CONTROL_CHARACTERS = /^\P{Cc}*$/u;

const trimString = ({ value }: { value: unknown }) =>
	typeof value === 'string' ? value.trim() : value;

/**
 * Body de `PATCH /me/profile`. Solo `fullName` es editable; cualquier otra propiedad (`id`, `email`,
 * `password`, `roles`, `isActive`, ...) responde 400 por el `ValidationPipe` global
 * (`forbidNonWhitelisted`).
 */
export class UpdateProfileDto {
	/// Opcional en el body, pero si se envia debe ser un string valido: `null` no se acepta.
	@ValidateIf((_, value) => value !== undefined)
	@Transform(trimString)
	@IsString()
	@MinLength(1, { message: 'fullName must not be empty' })
	@MaxLength(PROFILE_FULL_NAME_MAX_LENGTH)
	@Matches(NO_CONTROL_CHARACTERS, {
		message: 'fullName must not contain control characters',
	})
	fullName?: string;
}
