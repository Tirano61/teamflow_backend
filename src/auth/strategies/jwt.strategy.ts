import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { User } from '../entities/user.entity';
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
  hasSessionAccessTokenKeyId,
} from '../helpers/access-token';
import {
  SessionAccessTokenPayload,
  setAuthContext,
} from '../interfaces/auth-context.interface';
import { AuthSessionsService } from '../services/auth-sessions.service';

const TOKEN_NOT_VALID_MESSAGE = 'Token not valid';
const USER_INACTIVE_MESSAGE = 'User is inactive, talk with an admin ';

/**
 * Solo acepta Access Tokens de sesion (ver `src/auth/helpers/access-token.ts`): header con
 * `kid: tf-session-v1`, HS256 con la clave derivada de `JWT_SECRET_KEY`, `exp` obligatorio (15 min),
 * claims exactos (`sub`, `sid`, `iat`, `exp`, `iss`, `aud`) y una sesion vigente del mismo usuario en
 * `auth_sessions`. El usuario debe existir y estar activo en este momento.
 *
 * Los JWT antiguos (`{ id, iat }`, sin `kid` ni expiracion, firmados con `JWT_SECRET_KEY`) se
 * rechazan antes de verificar la firma: no hay otro formato ni degradacion posible.
 *
 * Un solo viaje a la base por request. La revocacion de una sesion rige desde la siguiente request.
 */
@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    private readonly authSessionsService: AuthSessionsService,

    configService: ConfigService,
  ) {
    const jwtSecret = configService.get<string>('JWT_SECRET_KEY');
    if (!jwtSecret) {
      throw new Error('JWT_SECRET_KEY no está definido en la configuración');
    }
    const sessionKey = deriveSessionAccessTokenKey(jwtSecret);

    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      /// Un token sin el `kid` de sesion (incluidos los JWT antiguos) se rechaza sin verificarlo.
      secretOrKeyProvider: (
        _request: unknown,
        rawJwtToken: string,
        done: (error: Error | null, key?: string | Buffer) => void,
      ) => {
        if (hasSessionAccessTokenKeyId(rawJwtToken)) return done(null, sessionKey);
        return done(new UnauthorizedException(TOKEN_NOT_VALID_MESSAGE));
      },
      algorithms: [ACCESS_TOKEN_ALGORITHM],
      passReqToCallback: true,
    });
  }

  /// Se llama solo si el `kid` es el de sesion, la firma es correcta y el token no expiro.
  async validate(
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

    setAuthContext(request, { userId: user.id, sessionId: payload.sid });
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
