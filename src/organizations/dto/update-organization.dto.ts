import { Transform } from 'class-transformer';
import { IsNotEmpty, IsString, Length } from 'class-validator';

const trimString = ({ value }: { value: unknown }) =>
	typeof value === 'string' ? value.trim() : value;

/**
 * Body de `PATCH /organizations/:organizationId`. Solo `name` es editable: cualquier otra propiedad
 * (`id`, `slug`, `createdBy`, `createdAt`, ...) responde 400 por el `ValidationPipe` global
 * (`forbidNonWhitelisted`).
 *
 * Mismas reglas que `CreateOrganizationDto` (string, no vacio, entre 2 y 120 caracteres), aplicadas
 * al nombre ya recortado: `"  a  "` no se acepta como un nombre de 5 caracteres.
 */
export class UpdateOrganizationDto {
	@Transform(trimString)
	@IsString()
	@IsNotEmpty()
	@Length(2, 120)
	name: string;
}
