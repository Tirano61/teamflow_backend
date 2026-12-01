import { Body, Controller, Delete, Post } from '@nestjs/common';
import { Auth } from '../../auth/decorators/auth.decorator';
import { GetAuthContext } from '../../auth/decorators/get-auth-context.decorator';
import { AuthContext } from '../../auth/interfaces/auth-context.interface';
import { DeleteUserDeviceDto } from '../dto/delete-user-device.dto';
import { UpsertUserDeviceDto } from '../dto/upsert-user-device.dto';
import { UserDeviceService } from '../services/user-device.service';

/// El usuario y la sesion salen del Access Token de sesion verificado (`authContext`): el cliente no
/// envia `sessionId`. Sin sesion valida no se llega al servicio (401 en `JwtStrategy`).
@Controller('workspace')
export class WorkspaceDeviceController {
	constructor(private readonly userDeviceService: UserDeviceService) { }

	@Post('devices')
	@Auth()
	registerDevice(
		@Body() dto: UpsertUserDeviceDto,
		@GetAuthContext() authContext: AuthContext,
	) {
		return this.userDeviceService.upsertUserDevice(dto, authContext);
	}

	@Delete('devices')
	@Auth()
	unregisterDevice(
		@Body() dto: DeleteUserDeviceDto,
		@GetAuthContext() authContext: AuthContext,
	) {
		return this.userDeviceService.removeUserDeviceByToken(dto.token, authContext);
	}
}
