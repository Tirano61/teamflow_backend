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
  GoneException,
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
import { UpdateUserRolesDto } from './dto/update_user_roles.dto';
import { UpdateUserPasswordDto } from './dto/update_user_password.dto';
import { GetUser } from './decorators/get-user.decorator';
import { User } from './entities/user.entity';
import { ValidRoles } from './interfaces/valid-roles';
import { Auth } from './decorators/auth.decorator';
import { AuthRateLimit } from './decorators/auth-rate-limit.decorator';
import {
  RequestPasswordRecoveryDto,
  ResetPasswordWithCodeDto,
} from './dto/password-recovery.dto';
import {
  PASSWORD_RECOVERY_REQUESTED_MESSAGE,
  PasswordRecoveryService,
} from './services/password-recovery.service';

const LOGOUT_MESSAGE = 'Logout successful';
const LEGACY_LOGIN_GONE_MESSAGE =
  'This login endpoint is no longer available. Use POST /auth/session/login';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly authSessionsService: AuthSessionsService,
    private readonly passwordRecoveryService: PasswordRecoveryService,
  ) {}

  /// Crea el usuario sin emitir credenciales: despues inicia sesion con `POST /auth/session/login`.
  @Post('register')
  @AuthRateLimit('signup')
  createUser(@Body() createUserDto: CreateUserDto) {
    return this.authService.createUser(createUserDto);
  }

  /// Retirado: emitia JWT sin expiracion ni sesion. Responde 410 sin leer el body (no autentica ni
  /// emite nada). No es un alias de `POST /auth/session/login`, porque un cliente antiguo no sabria
  /// renovar el Access Token. Sin rate limiting: no consulta la base ni compara contraseñas.
  @Post('login')
  loginUser(): never {
    throw new GoneException(LEGACY_LOGIN_GONE_MESSAGE);
  }

  /// Login con sesiones: Access Token de 15 min + Refresh Token rotativo.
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

  /// Access Token valido y/o `refreshToken` en el body. Revoca como maximo una sesion: la del Access
  /// Token (el `refreshToken` se ignora) o, sin Access Token valido, la del `refreshToken`. Ver
  /// AuthSessionsService.logout.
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

  /// Publico. Siempre 202 con el mismo cuerpo, exista o no la cuenta: la busqueda, los cupos por
  /// cuenta y el envio del codigo por email corren despues de responder.
  @Post('password-recovery/request')
  @HttpCode(HttpStatus.ACCEPTED)
  @AuthRateLimit('password-recovery-request')
  requestPasswordRecovery(@Body() dto: RequestPasswordRecoveryDto) {
    this.passwordRecoveryService.requestRecovery(dto.email);
    return { ok: true, message: PASSWORD_RECOVERY_REQUESTED_MESSAGE };
  }

  /// Publico. Cambia la contraseña con el codigo del email y revoca todas las sesiones; no emite
  /// tokens: el cliente vuelve al login.
  @Post('password-recovery/reset')
  @HttpCode(HttpStatus.OK)
  @AuthRateLimit('password-recovery-reset')
  resetPasswordWithCode(@Body() dto: ResetPasswordWithCodeDto) {
    return this.passwordRecoveryService.resetPassword(dto);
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

  /// Valida el Access Token de sesion y devuelve el usuario. No devuelve el token recibido.
  @Get('validate')
  @Auth()
  validateToken(@GetUser() user: User) {
    return {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      roles: user.roles,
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
