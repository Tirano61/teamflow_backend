import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { User } from '../auth/entities/user.entity';
import { ProfileResponse } from './dto/profile.response';
import { UpdateProfileDto } from './dto/update-profile.dto';

export const EMPTY_PROFILE_UPDATE_MESSAGE = 'At least one profile field must be provided';

/**
 * Perfil propio del usuario autenticado (`/me/profile`). El usuario siempre es el de la sesion
 * (`@GetUser()`, cargado por `JwtStrategy` en esta misma request): no hay `userId` en la ruta ni en
 * el body. No toca sesiones, organizaciones ni membresias.
 */
@Injectable()
export class ProfileService {
	constructor(
		@InjectRepository(User)
		private readonly userRepository: Repository<User>,
	) {}

	getProfile(user: User): ProfileResponse {
		return toProfileResponse(user);
	}

	/**
	 * Solo `fullName` es editable. Un nombre igual al actual (despues de recortar espacios) no escribe
	 * nada y devuelve el perfil sin cambios. No revoca sesiones.
	 */
	async updateProfile(user: User, updateProfileDto: UpdateProfileDto | undefined): Promise<ProfileResponse> {
		const fullName = updateProfileDto?.fullName;
		if (fullName === undefined) throw new BadRequestException(EMPTY_PROFILE_UPDATE_MESSAGE);

		/// El DTO ya valido el valor recortado; se recorta tambien aca para no depender de como el
		/// ValidationPipe global devuelva el body.
		const normalizedFullName = fullName.trim();
		if (normalizedFullName === user.fullName) return toProfileResponse(user);

		await this.userRepository.update(
			{ id: user.id },
			{ fullName: normalizedFullName, updated_at: () => 'now()' },
		);

		return toProfileResponse({ ...user, fullName: normalizedFullName });
	}
}

function toProfileResponse(user: Pick<User, 'id' | 'email' | 'fullName' | 'created_at'>): ProfileResponse {
	return {
		id: user.id,
		email: user.email,
		fullName: user.fullName,
		createdAt: user.created_at.toISOString(),
	};
}
