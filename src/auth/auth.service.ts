import {
  BadRequestException,
  ConflictException,
  Injectable,
  OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import { CreateUserDto } from './dto/create_user.dto';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { User } from './entities/user.entity';
import { LoginUserDto } from './dto/login_user.dto';
import { SessionLoginDto } from './dto/session-login.dto';
import { AuthSessionRevokedReason } from './enums/auth-session.enums';
import {
  AuthSessionsService,
  INVALID_CREDENTIALS_MESSAGE,
} from './services/auth-sessions.service';
import { UpdateUserRolesDto } from './dto/update_user_roles.dto';
import { UpdateUserPasswordDto } from './dto/update_user_password.dto';
import { ChangeOwnPasswordDto } from './dto/change-own-password.dto';
import { AuthContext } from './interfaces/auth-context.interface';
import { normalizeEmail } from './helpers/normalize-email';
import {
  createDummyPasswordHash,
  hashPassword,
  verifyPassword,
} from './helpers/password-hashing';

const EMAIL_ALREADY_REGISTERED_MESSAGE = 'Email is already registered';

/// `POST /me/password`. La contraseña actual incorrecta responde 400 y no 401: un 401 significa
/// "sesion invalida" para el cliente, que intentaria renovarla o cerrarla.
export const CURRENT_PASSWORD_NOT_VALID_MESSAGE = 'Current password is not valid';
export const NEW_PASSWORD_MUST_DIFFER_MESSAGE =
  'New password must be different from the current password';
export const PASSWORD_CHANGED_MESSAGE =
  'Password changed successfully. Sign in again with the new password';
export const PASSWORD_CHANGED_CONCURRENTLY_MESSAGE =
  'The password was changed by another request. Sign in again';
/// Mismo cuerpo que el 401 de `JwtStrategy` para una sesion revocada o vencida.
const SESSION_NOT_VALID_MESSAGE = 'Token not valid';

/// El ValidationPipe global no reemplaza el body por el DTO transformado: se recorta aca tambien.
function normalizeDeviceLabel(label: unknown): string | null {
  if (typeof label !== 'string') return null;
  return label.trim() || null;
}

@Injectable()
export class AuthService implements OnModuleInit {
  private dummyPasswordHash?: Promise<string>;

  /// Inyectado el repositorio de la tabla de usuarios
  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    private readonly authSessionsService: AuthSessionsService,
    private readonly dataSource: DataSource,
  ) {}

  async onModuleInit() {
    /// Se precalcula al arrancar para que el primer login con un email inexistente no lo pague.
    await this.getDummyPasswordHash();
  }

  /// `POST /auth/register`. Solo crea el usuario: no emite credenciales. Para usar la API el usuario
  /// inicia sesion despues con `POST /auth/session/login`. La respuesta se arma campo a campo, asi
  /// que nunca incluye el hash de la contraseña ni columnas que se agreguen a `users` mas adelante.
  async createUser(createUserDto: CreateUserDto) {
    try {
      const { password, ...userData } = createUserDto;
      const user = this.userRepository.create({
        ...userData,
        password: await hashPassword(password),
      });

      await this.userRepository.save(user);

      return {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        isActive: user.isActive,
        roles: user.roles,
        created_at: user.created_at,
        updated_at: user.updated_at,
      };
    } catch (error) {
      this.handleDBError(error);
    }
  }

  /// `POST /auth/session/login`: autentica las credenciales, crea una sesion persistida y emite
  /// Access Token (15 min) + Refresh Token.
  async loginWithSession(sessionLoginDto: SessionLoginDto) {
    const { user, passwordHash } =
      await this.authenticateCredentials(sessionLoginDto);

    /// La sesion solo se inserta si la contraseña sigue siendo la verificada: un cambio de
    /// contraseña concurrente no deja una sesion creada con la anterior (ver createSession).
    const credentials = await this.authSessionsService.createSession(
      user.id,
      {
        platform: sessionLoginDto.device?.platform,
        label: normalizeDeviceLabel(sessionLoginDto.device?.label),
      },
      passwordHash,
    );

    return {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      roles: user.roles,
      ...credentials,
    };
  }

  /// Devuelve el usuario (`{ id, email, fullName, roles }`) y el hash contra el que se verifico la
  /// contraseña, o lanza el 401 generico. El hash nunca sale del backend.
  private async authenticateCredentials(loginUserDto: LoginUserDto) {
    const { password } = loginUserDto;
    const email = normalizeEmail(loginUserDto.email);

    const user = await this.userRepository.findOne({
      where: { email },
      select: {
        email: true,
        password: true,
        id: true,
        fullName: true,
        roles: true,
        isActive: true,
      },
    });

    /// Siempre se ejecuta una comparacion bcrypt, aunque el email no exista (contra un hash
    /// ficticio del mismo costo), para no responder mas rapido segun exista o no la cuenta.
    const passwordHash =
      typeof user?.password === 'string'
        ? user.password
        : await this.getDummyPasswordHash();
    const passwordMatches = await verifyPassword(password, passwordHash);

    /// El estado se revisa despues de comparar y con el mismo mensaje: un usuario inactivo no
    /// recibe sesion y la respuesta no revela si la cuenta existe, esta inactiva o la clave es mala.
    if (!user || !passwordMatches || !user.isActive)
      throw new UnauthorizedException(INVALID_CREDENTIALS_MESSAGE);

    /// Mismo cuerpo que antes: `isActive` solo se selecciona para la verificacion.
    delete (user as Partial<User>).password;
    delete (user as Partial<User>).isActive;

    return { user, passwordHash };
  }

  async findAllUsers() {
    return this.userRepository.find({
      order: { created_at: 'DESC' },
    });
  }

  async updateUserRoles(
    userId: string,
    updateUserRolesDto: UpdateUserRolesDto,
  ) {
    const user = await this.userRepository.preload({
      id: userId,
      roles: [...new Set(updateUserRolesDto.roles)],
    });

    if (!user)
      throw new BadRequestException(`User with id ${userId} not found`);

    try {
      const updatedUser = await this.userRepository.save(user);
      return updatedUser;
    } catch (error) {
      this.handleDBError(error);
    }
  }

  async updateUserPassword(
    userId: string,
    updateUserPasswordDto: UpdateUserPasswordDto,
  ) {
    const user = await this.userRepository.findOneBy({ id: userId });

    if (!user)
      throw new BadRequestException(`User with id ${userId} not found`);

    user.password = await hashPassword(updateUserPasswordDto.password);

    try {
      /// La contraseña nueva, la revocacion de todas las sesiones del usuario y el borrado de sus
      /// dispositivos FCM se confirman juntos. Desde ese momento ninguna credencial previa del
      /// usuario sirve: solo existen Access Tokens de sesion. Los registros FCM historicos sin
      /// sesion (`session_id NULL`) no se borran, pero ya no reciben push.
      await this.dataSource.transaction(async (manager) => {
        await manager.save(user);
        await this.authSessionsService.revokeAllForUser(
          user.id,
          AuthSessionRevokedReason.PASSWORD_CHANGED,
          manager,
        );
      });
      return {
        ok: true,
        message: 'Password updated successfully',
      };
    } catch (error) {
      this.handleDBError(error);
    }
  }

  /**
   * `POST /me/password`: el usuario autenticado cambia su propia contraseña. La identidad sale del
   * Access Token (`authContext`), nunca del body.
   *
   * 1. Verifica `currentPassword` contra el hash vigente (400 si no coincide; nada cambia).
   * 2. Rechaza una contraseña nueva equivalente a la actual (400). Tambien se compara con bcrypt:
   *    bcrypt solo usa los primeros 72 bytes, asi que dos textos distintos pueden ser la misma clave.
   * 3. Calcula el hash nuevo (asincronico) antes de abrir la transaccion, para no retener locks
   *    mientras bcrypt trabaja.
   * 4. En UNA transaccion: reemplaza el hash solo si sigue siendo el verificado (compare-and-set),
   *    comprueba que la sesion de la request siga vigente y revoca todas las sesiones activas del
   *    usuario (incluida la actual) borrando sus dispositivos FCM, con la misma logica que
   *    `PATCH /auth/users/:id/password` y `POST /auth/logout-all`. Si algo falla, no cambia nada.
   *
   * Concurrencia: el `UPDATE users` toma primero el lock de la fila del usuario.
   * - Dos cambios simultaneos: el segundo espera, re-evalua el hash, no lo encuentra y, como el
   *   primero ya revoco su sesion, responde 401 (409 si la sesion siguiera vigente).
   * - Login con la contraseña anterior: ver `AuthSessionsService.createSession` (no deja sesiones).
   * - Refresh o logout simultaneos: la revocacion bloquea las filas de las sesiones; un refresh que
   *   confirma antes queda revocado por ella y uno posterior ya no encuentra la sesion vigente.
   *
   * No emite credenciales nuevas ni crea otra sesion: el cliente debe volver al login.
   */
  async changeOwnPassword(
    authContext: AuthContext,
    changeOwnPasswordDto: ChangeOwnPasswordDto,
  ) {
    const { userId, sessionId } = authContext;
    const { currentPassword, newPassword } = changeOwnPasswordDto;

    const user = await this.userRepository.findOne({
      where: { id: userId },
      select: { id: true, password: true },
    });
    /// JwtStrategy ya cargo al usuario en esta request: solo falta si se borro en el medio.
    if (!user || typeof user.password !== 'string')
      throw new UnauthorizedException(SESSION_NOT_VALID_MESSAGE);
    const currentPasswordHash = user.password;

    if (!(await verifyPassword(currentPassword, currentPasswordHash)))
      throw new BadRequestException(CURRENT_PASSWORD_NOT_VALID_MESSAGE);

    if (
      newPassword === currentPassword ||
      (await verifyPassword(newPassword, currentPasswordHash))
    )
      throw new BadRequestException(NEW_PASSWORD_MUST_DIFFER_MESSAGE);

    const newPasswordHash = await hashPassword(newPassword);

    const revokedSessions = await this.dataSource.transaction(
      async (manager) => {
        const { affected } = await manager
          .createQueryBuilder()
          .update(User)
          .set({ password: newPasswordHash, updated_at: () => 'now()' })
          .where('id = :userId', { userId })
          .andWhere('password = :currentPasswordHash', { currentPasswordHash })
          .execute();

        /// Despues del lock del usuario: si otra operacion revoco la sesion mientras tanto, la
        /// request ya no esta autorizada y la transaccion se deshace.
        const sessionActive = await this.authSessionsService.isSessionActive(
          userId,
          sessionId,
          manager,
        );
        if (!sessionActive)
          throw new UnauthorizedException(SESSION_NOT_VALID_MESSAGE);
        if (!affected)
          throw new ConflictException(PASSWORD_CHANGED_CONCURRENTLY_MESSAGE);

        return this.authSessionsService.revokeAllForUser(
          userId,
          AuthSessionRevokedReason.PASSWORD_CHANGED,
          manager,
        );
      },
    );

    return {
      ok: true,
      message: PASSWORD_CHANGED_MESSAGE,
      revokedSessions,
    };
  }

  private getDummyPasswordHash(): Promise<string> {
    this.dummyPasswordHash ??= createDummyPasswordHash().catch((error) => {
      /// No memorizar un fallo: el siguiente intento lo vuelve a calcular.
      this.dummyPasswordHash = undefined;
      throw error;
    });
    return this.dummyPasswordHash;
  }

  private handleDBError(error: unknown): never {
    /// 23505 en `users` solo puede venir del email unico. No se devuelve `error.detail`
    /// ("Key (email)=(...) already exists.") ni otros datos del driver.
    if ((error as { code?: unknown } | null)?.code === '23505')
      throw new BadRequestException(EMAIL_ALREADY_REGISTERED_MESSAGE);

    /// El resto lo registra GlobalHttpExceptionFilter con secretos redactados (sin `parameters`,
    /// que incluyen el hash de la contraseña) y responde 500 generico.
    throw error;
  }
}
