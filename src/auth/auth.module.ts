import { Module } from '@nestjs/common';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from './entities/user.entity';
import { AuthSession } from './entities/auth-session.entity';
import { AuthSessionsService } from './services/auth-sessions.service';
import { PasswordRecoveryCode } from './entities/password-recovery-code.entity';
import { PasswordRecoveryService } from './services/password-recovery.service';
import { MailModule } from '../mail/mail.module';
import { LogoutAuthGuard } from './guards/logout-auth/logout-auth.guard';
import { PassportModule } from '@nestjs/passport';
import { JwtModule } from '@nestjs/jwt';
import { ConfigModule } from '@nestjs/config';
import { JwtStrategy } from './strategies/jwt.strategy';
import { ThrottlerModule } from '@nestjs/throttler';
import { buildAuthThrottlerOptions } from '../config/auth-rate-limit.config';
import { getIdentityTracker } from './guards/auth-rate-limit/auth-rate-limit.guard';

@Module({
  controllers: [AuthController],
  providers: [
    AuthService,
    AuthSessionsService,
    PasswordRecoveryService,
    JwtStrategy,
    LogoutAuthGuard,
  ],
  imports: [
    ConfigModule, /// Oara poder usarlo en en la comprovacion del token

    TypeOrmModule.forFeature([User, AuthSession, PasswordRecoveryCode]),
    /// Envio del codigo de recuperacion de contraseña (Brevo).
    MailModule,
    PassportModule.register({ defaultStrategy: 'jwt' }),

    /// Rate limiting en memoria de login y registro. No hay guard global: solo limitan las rutas
    /// marcadas con @AuthRateLimit(). Ver src/config/auth-rate-limit.config.ts.
    ThrottlerModule.forRoot(buildAuthThrottlerOptions(getIdentityTracker)),

    /// Sin clave ni opciones por defecto: `jwtService.sign(payload)` sin una clave explicita falla, asi
    /// que no se puede volver a emitir por error un JWT firmado con `JWT_SECRET_KEY` y sin expiracion.
    /// Los Access Tokens de sesion pasan su clave derivada, `exp`, `iss`, `aud` y `kid` en cada firma
    /// (AuthSessionsService).
    JwtModule.register({}),
  ],
  /// Para que  pueda ser usado fuera de este modulo
  exports: [
    TypeOrmModule,
    JwtStrategy,
    PassportModule,
    JwtModule,
    /// `POST /me/password` (MeModule) usa el cambio de contraseña propio.
    AuthService,
  ],
})
export class AuthModule {}
