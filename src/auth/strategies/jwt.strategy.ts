import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { User } from '../entities/user.entity';
import { JWTPayloadInterface } from '../interfaces/jwt-payload.interface';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { isUUID } from 'class-validator';
import {
  ACCESS_TOKEN_ALGORITHM,
  ACCESS_TOKEN_AUDIENCE,
  ACCESS_TOKEN_ISSUER,
} from '../../config/auth-session.config';
import {
  deriveSessionAccessTokenKey,
  readAccessTokenKind,
} from '../helpers/access-token';
import {
  SessionAccessTokenPayload,
  setAuthContext,
} from '../interfaces/auth-context.interface';
import { AuthSessionsService } from '../services/auth-sessions.service';

const TOKEN_NOT_VALID_MESSAGE = 'Token not valid';
const USER_INACTIVE_MESSAGE = 'User is inactive, talk with an admin ';

const extractBearerToken = ExtractJwt.fromAuthHeaderAsBearerToken();

/**
 * Acepta dos tipos de JWT (ver `src/auth/helpers/access-token.ts`):
 * - de sesion (`kid: tf-session-v1`): clave derivada, `exp` obligatorio (15 min), `iss`/`aud`, y una
 *   sesion vigente del mismo usuario en `auth_sessions`;
 * - antiguo (sin `kid`): `JWT_SECRET_KEY`, claim `id`. Temporal, hasta migrar Flutter.
 *
 * En ambos casos el usuario debe existir y estar activo en este momento. Un solo viaje a la base por
 * request. La revocacion de una sesion rige desde la siguiente request.
 */
@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,

    private readonly authSessionsService: AuthSessionsService,

    configService: ConfigService,
  ) {
    const jwtSecret = configService.get<string>('JWT_SECRET_KEY');
    if (!jwtSecret) {
      throw new Error('JWT_SECRET_KEY no está definido en la configuración');
    }
    const sessionKey = deriveSessionAccessTokenKey(jwtSecret);

    super({
      jwtFromRequest: extractBearerToken,
      /// La clave depende del `kid` del header; un `kid` desconocido se rechaza sin verificar.
      secretOrKeyProvider: (
        _request: unknown,
        rawJwtToken: string,
        done: (error: Error | null, key?: string | Buffer) => void,
      ) => {
        const kind = readAccessTokenKind(rawJwtToken);
        if (kind === 'session') return done(null, sessionKey);
        if (kind === 'legacy') return done(null, jwtSecret);
        return done(new UnauthorizedException(TOKEN_NOT_VALID_MESSAGE));
      },
      algorithms: [ACCESS_TOKEN_ALGORITHM],
      passReqToCallback: true,
    });
  }

  /// Se llama solo si la firma es correcta y el token no expiro.
  async validate(
    request: Record<string, any>,
    payload: Record<string, unknown>,
  ): Promise<User> {
    const rawToken = extractBearerToken(request as any);
    /// El header ya fue verificado como parte de la firma: este `kind` es el que eligio la clave.
    const kind = rawToken ? readAccessTokenKind(rawToken) : null;

    if (kind === 'session')
      return this.validateSessionToken(request, payload);
    if (kind === 'legacy') return this.validateLegacyToken(request, payload);

    throw new UnauthorizedException(TOKEN_NOT_VALID_MESSAGE);
  }

  private async validateSessionToken(
    request: Record<string, any>,
    payload: Record<string, unknown>,
  ): Promise<User> {
    if (!isSessionAccessTokenPayload(payload))
      throw new UnauthorizedException(TOKEN_NOT_VALID_MESSAGE);

    const user = await this.authSessionsService.findUserForSessionAccessToken(
      payload.sub,
      payload.sid,
    );

    if (!user) throw new UnauthorizedException(TOKEN_NOT_VALID_MESSAGE);
    if (!user.isActive) throw new UnauthorizedException(USER_INACTIVE_MESSAGE);

    setAuthContext(request, {
      kind: 'session',
      userId: user.id,
      sessionId: payload.sid,
    });
    return user;
  }

  private async validateLegacyToken(
    request: Record<string, any>,
    payload: Record<string, unknown>,
  ): Promise<User> {
    /// Un JWT antiguo solo tiene `id` e `iat`. `sid`/`sub` nunca se firmaron con esta clave; si
    /// aparecen, el token no es de este formato.
    if (
      payload.sid !== undefined ||
      payload.sub !== undefined ||
      typeof payload.id !== 'string' ||
      !isUUID(payload.id)
    )
      throw new UnauthorizedException(TOKEN_NOT_VALID_MESSAGE);

    const { id } = payload as unknown as JWTPayloadInterface;
    const user = await this.userRepository.findOneBy({ id });

    if (!user) throw new UnauthorizedException(TOKEN_NOT_VALID_MESSAGE);
    if (!user.isActive) throw new UnauthorizedException(USER_INACTIVE_MESSAGE);

    setAuthContext(request, { kind: 'legacy', userId: user.id });
    return user;
  }
}

function isSessionAccessTokenPayload(
  payload: Record<string, unknown>,
): payload is Record<string, unknown> & SessionAccessTokenPayload {
  return (
    typeof payload.sub === 'string' &&
    isUUID(payload.sub) &&
    typeof payload.sid === 'string' &&
    isUUID(payload.sid) &&
    typeof payload.iat === 'number' &&
    typeof payload.exp === 'number' &&
    payload.iss === ACCESS_TOKEN_ISSUER &&
    payload.aud === ACCESS_TOKEN_AUDIENCE &&
    payload.id === undefined
  );
}
