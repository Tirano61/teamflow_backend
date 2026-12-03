import { Body, Controller, Get, HttpCode, HttpStatus, Patch, Post } from '@nestjs/common';
import { AuthService } from '../auth/auth.service';
import { Auth } from '../auth/decorators/auth.decorator';
import { AuthRateLimit } from '../auth/decorators/auth-rate-limit.decorator';
import { GetAuthContext } from '../auth/decorators/get-auth-context.decorator';
import { GetUser } from '../auth/decorators/get-user.decorator';
import { ChangeOwnPasswordDto } from '../auth/dto/change-own-password.dto';
import { User } from '../auth/entities/user.entity';
import { AuthContext } from '../auth/interfaces/auth-context.interface';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { ProfileService } from './profile.service';
import { UserContextService } from './user-context.service';

@Auth()
@Controller('me')
export class MeController {
	constructor(
		private readonly userContextService: UserContextService,
		private readonly profileService: ProfileService,
		private readonly authService: AuthService,
	) {}

	@Get('context')
	getContext(@GetUser() user: User) {
		return this.userContextService.getContext(user);
	}

	@Get('profile')
	getProfile(@GetUser() user: User) {
		return this.profileService.getProfile(user);
	}

	@Patch('profile')
	updateProfile(@GetUser() user: User, @Body() updateProfileDto: UpdateProfileDto) {
		return this.profileService.updateProfile(user, updateProfileDto);
	}

	/// Revoca todas las sesiones del usuario, incluida la actual, y no emite credenciales nuevas: el
	/// cliente vuelve al login. El rate limiting corre despues de `@Auth()` (guard de la clase), asi
	/// que cuenta por el usuario del Access Token.
	@Post('password')
	@HttpCode(HttpStatus.OK)
	@AuthRateLimit('password-change')
	changePassword(
		@GetAuthContext() authContext: AuthContext,
		@Body() changeOwnPasswordDto: ChangeOwnPasswordDto,
	) {
		return this.authService.changeOwnPassword(authContext, changeOwnPasswordDto);
	}
}
