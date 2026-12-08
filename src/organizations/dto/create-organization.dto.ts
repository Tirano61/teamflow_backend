import { IsOrganizationName } from './organization-name.decorator';

/**
 * Body de `POST /organizations`. Mismas reglas que `UpdateOrganizationDto` (ver
 * `IsOrganizationName`): el nombre se recorta antes de validar su longitud.
 */
export class CreateOrganizationDto {
	@IsOrganizationName()
	name: string;
}
