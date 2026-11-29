import { Transform, Type } from 'class-transformer';
import {
	IsEnum,
	IsNotEmpty,
	IsOptional,
	IsString,
	Matches,
	MaxLength,
	ValidateNested,
} from 'class-validator';
import { SESSION_DEVICE_LABEL_MAX_LENGTH } from '../../config/auth-session.config';
import { AuthSessionPlatform } from '../enums/auth-session.enums';
import { LoginUserDto } from './login_user.dto';

/// Sin caracteres de control (saltos de linea, NUL, etc.): la etiqueta se muestra en listados.
const PRINTABLE_LABEL_PATTERN = /^[^\p{Cc}]*$/u;

export class SessionDeviceDto {
	@IsEnum(AuthSessionPlatform)
	platform: AuthSessionPlatform;

	/// Descripcion libre que elige el cliente ("Tablet", "Chrome en notebook"). Se recorta; vacia
	/// equivale a ausente. No se piden identificadores de hardware.
	@IsOptional()
	@Transform(({ value }) =>
		typeof value === 'string' ? value.trim() || undefined : value,
	)
	@IsString()
	@IsNotEmpty()
	@MaxLength(SESSION_DEVICE_LABEL_MAX_LENGTH)
	@Matches(PRINTABLE_LABEL_PATTERN, {
		message: 'device.label must not contain control characters',
	})
	label?: string;
}

/** `POST /auth/session/login`: mismas credenciales y validacion que `POST /auth/login`. */
export class SessionLoginDto extends LoginUserDto {
	@IsOptional()
	@ValidateNested()
	@Type(() => SessionDeviceDto)
	device?: SessionDeviceDto;
}
