import { Body, Controller, Get, Patch } from '@nestjs/common';
import { Auth } from '../auth/decorators/auth.decorator';
import { GetUser } from '../auth/decorators/get-user.decorator';
import { User } from '../auth/entities/user.entity';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { ProfileService } from './profile.service';
import { UserContextService } from './user-context.service';

@Auth()
@Controller('me')
export class MeController {
	constructor(
		private readonly userContextService: UserContextService,
		private readonly profileService: ProfileService,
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
}
