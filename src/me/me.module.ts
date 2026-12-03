import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { MembershipsModule } from '../memberships/memberships.module';
import { OrganizationInvitationsModule } from '../organization_invitations/organization-invitations.module';
import { OrganizationsModule } from '../organizations/organizations.module';
import { MeController } from './me.controller';
import { ProfileService } from './profile.service';
import { UserContextService } from './user-context.service';

@Module({
	/// AuthModule: repositorio de `users` y cambio de contraseña propio (AuthService).
	imports: [AuthModule, MembershipsModule, OrganizationsModule, OrganizationInvitationsModule],
	controllers: [MeController],
	providers: [UserContextService, ProfileService],
	exports: [UserContextService],
})
export class MeModule {}
