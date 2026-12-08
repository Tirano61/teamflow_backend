import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsNotEmpty, IsString, Length } from 'class-validator';

export const ORGANIZATION_NAME_MIN_LENGTH = 2;
export const ORGANIZATION_NAME_MAX_LENGTH = 120;

const trimString = ({ value }: { value: unknown }) =>
	typeof value === 'string' ? value.trim() : value;

/**
 * Reglas unicas del nombre de una organization, compartidas por `POST /organizations` y
 * `PATCH /organizations/:organizationId`: string, no vacio y entre 2 y 120 caracteres, evaluados
 * sobre el nombre YA recortado (`"  a  "` no se acepta como un nombre de 5 caracteres y `"   "` es
 * un nombre vacio). El valor que llega al servicio es el recortado.
 */
export function IsOrganizationName(): PropertyDecorator {
	return applyDecorators(
		Transform(trimString),
		IsString(),
		IsNotEmpty(),
		Length(ORGANIZATION_NAME_MIN_LENGTH, ORGANIZATION_NAME_MAX_LENGTH),
	);
}
