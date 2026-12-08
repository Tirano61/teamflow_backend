import { IsOrganizationName } from './organization-name.decorator';

/**
 * Body de `PATCH /organizations/:organizationId`. Solo `name` es editable: cualquier otra propiedad
 * (`id`, `slug`, `createdBy`, `createdAt`, ...) responde 400 por el `ValidationPipe` global
 * (`forbidNonWhitelisted`).
 *
 * Mismas reglas que `CreateOrganizationDto` (string, no vacio, entre 2 y 120 caracteres), aplicadas
 * al nombre ya recortado: `"  a  "` no se acepta como un nombre de 5 caracteres.
 */
export class UpdateOrganizationDto {
	@IsOrganizationName()
	name: string;
}
