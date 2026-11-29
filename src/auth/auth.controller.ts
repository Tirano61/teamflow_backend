import {
  Controller,
  Get,
  Post,
  Body,
  Req,
  Patch,
  Param,
  ParseUUIDPipe,
  Delete,
  HttpCode,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import { AuthService } from './auth.service';
import { AuthSessionsService } from './services/auth-sessions.service';
import { SessionLoginDto } from './dto/session-login.dto';
import { LogoutDto, RefreshTokenDto } from './dto/refresh-token.dto';
import { LogoutAuthGuard } from './guards/logout-auth/logout-auth.guard';
import { GetAuthContext } from './decorators/get-auth-context.decorator';
import {
  AuthContext,
  getAuthContext,
} from './interfaces/auth-context.interface';
import { AuthSessionRevokedReason } from './enums/auth-session.enums';
import { Request } from 'express';
import { CreateUserDto } from './dto/create_user.dto';
import { LoginUserDto } from './dto/login_user.dto';
import { UpdateUserRolesDto } from './dto/update_user_roles.dto';
import { UpdateUserPasswordDto } from './dto/update_user_password.dto';
import { GetUser } from './decorators/get-user.decorator';
import { User } from './entities/user.entity';
import { ValidRoles } from './interfaces/valid-roles';
import { Auth } from './decorators/auth.decorator';
import { AuthRateLimit } from './decorators/auth-rate-limit.decorator';

const LOGOUT_MESSAGE = 'Logout successful';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly authSessionsService: AuthSessionsService,
  ) {}

  @Post('register')
  @AuthRateLimit('signup')
  createUser(@Body() createUserDto: CreateUserDto) {
    return this.authService.createUser(createUserDto);
  }

  @Post('users')
  @AuthRateLimit('signup')
  createBasicUser(@Body() createUserDto: CreateUserDto) {
    return this.authService.createUser(createUserDto);
  }

  @Post('login')
  @AuthRateLimit('login')
  loginUser(@Body() loginUserDto: LoginUserDto) {
    return this.authService.loginUser(loginUserDto);
  }

  /// Login con sesiones: Access Token de 15 min + Refresh Token rotativo. Comparte el cupo de rate
  /// limiting de `POST /auth/login`.
  @Post('session/login')
  @AuthRateLimit('login')
  loginWithSession(@Body() sessionLoginDto: SessionLoginDto) {
    return this.authService.loginWithSession(sessionLoginDto);
  }

  /// No requiere Access Token: el Refresh Token del body es la credencial.
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @AuthRateLimit('refresh')
  refresh(@Body() refreshTokenDto: RefreshTokenDto) {
    return this.authSessionsService.refresh(refreshTokenDto.refreshToken);
  }

  /// Access Token valido (antiguo o de sesion) y/o `refreshToken` en el body. Revoca como maximo una
  /// sesion: la del Access Token de sesion (el `refreshToken` se ignora); con un JWT antiguo, la del
  /// `refreshToken` solo si es del mismo usuario; sin Access Token valido, la del `refreshToken`.
  /// Ver AuthSessionsService.logout.
  @Post('logout')
  @UseGuards(LogoutAuthGuard)
  @AuthRateLimit('refresh')
  async logout(
    @Req() request: Request,
    /// Tipado como `LogoutDto` (no union): la metadata del tipo es la que activa la validacion.
    @Body() logoutDto: LogoutDto,
  ) {
    const authContext = getAuthContext(request);

    /// Sin body (como lo llaman los clientes actuales) Express deja `body` en `undefined`.
    await this.authSessionsService.logout(authContext, logoutDto?.refreshToken);

    /// Sin Access Token valido no se informa `userId`: la respuesta no depende de si el Refresh
    /// Token existia o ya estaba revocado.
    if (!authContext) return { ok: true, message: LOGOUT_MESSAGE };

    return {
      ok: true,
      message: LOGOUT_MESSAGE,
      userId: authContext.userId,
    };
  }

  /// Revoca todas las sesiones del usuario, incluida la actual.
  @Post('logout-all')
  @HttpCode(HttpStatus.OK)
  @Auth()
  async logoutAll(@GetUser() user: User) {
    const revokedSessions = await this.authSessionsService.revokeAllForUser(
      user.id,
      AuthSessionRevokedReason.LOGOUT_ALL,
    );
    return { ok: true, revokedSessions };
  }

  @Get('sessions')
  @Auth()
  listSessions(
    @GetUser() user: User,
    @GetAuthContext() authContext: AuthContext,
  ) {
    return this.authSessionsService.listActiveSessions(
      user.id,
      authContext.sessionId,
    );
  }

  @Delete('sessions/:sessionId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Auth()
  async revokeSession(
    @GetUser() user: User,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
  ): Promise<void> {
    await this.authSessionsService.revokeOwnSessionOrFail(user.id, sessionId);
  }

  @Get('validate')
  @Auth() // Requiere token válido
  validateToken(@GetUser() user: User, @Req() request: Request) {
    // Extraer el token del header
    const token = request.headers.authorization?.replace('Bearer ', '');

    return {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      roles: user.roles,
      token: token,
    };
  }

  // @Get('private')
  // @UseGuards( AuthGuard() )
  // testingPrivateRout(
  //   @GetUser() user: User,
  //   @GetUser('email') userEmail: string,
  //   @GetRawHeaders() rawHeaders: string[]
  // ){
  //   return {
  //     ok: true,
  //     user: user,
  //     userEmail,
  //     rawHeaders
  //   }
  // }

  // @Get('private2')
  // //@SetMetadata('roles', ['admin', 'super-user'])
  // @RoleProtected( ValidRoles.admin )
  // @UseGuards( AuthGuard(), UserRoleGuard )
  // private2(
  //   @GetUser() user: User,
  // ){
  //   return{
  //     ok: true,
  //     user
  //   }
  // }

  /// Uso de Decorator composition
  @Get('private3')
  @Auth(ValidRoles.admin) /// El Auth se debe llamar en las rutas para comprobar el acceso, si es publica Auth()
  private3(@GetUser() user: User) {
    return {
      ok: true,
      user,
    };
  }

  @Get('users')
  @Auth(ValidRoles.admin)
  findAllUsers() {
    return this.authService.findAllUsers();
  }

  @Patch('users/:id/roles')
  @Auth(ValidRoles.admin)
  updateUserRoles(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() updateUserRolesDto: UpdateUserRolesDto,
  ) {
    return this.authService.updateUserRoles(id, updateUserRolesDto);
  }

  @Patch('users/:id/password')
  @Auth(ValidRoles.admin)
  updateUserPassword(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() updateUserPasswordDto: UpdateUserPasswordDto,
  ) {
    return this.authService.updateUserPassword(id, updateUserPasswordDto);
  }
}
