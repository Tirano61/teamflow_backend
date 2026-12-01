/**
 * Integracion del mecanismo de sesiones (Prompt 38) contra un PostgreSQL REAL y AISLADO. Desde el
 * Prompt 41 es el unico mecanismo: los JWT antiguos se fabrican con su formato exacto solo para
 * comprobar que se rechazan, y `POST /auth/login` responde 410.
 *
 * Requiere `AUTH_SESSIONS_TEST_DATABASE_URL` apuntando a una base local descartable (por ejemplo
 * `postgres://user:pass@localhost:5432/teamflow_sessions_test`). La base se recrea (`dropSchema`).
 * Sin la variable la suite se omite; con un host que no sea local, falla sin conectarse: nunca
 * corre contra Neon. No lee `.env`, no inicializa Firebase ni envia push.
 *
 *   AUTH_SESSIONS_TEST_DATABASE_URL=postgres://... npx jest --config test/jest-e2e.json test/auth-sessions
 */
import { ConsoleLogger, INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ThrottlerStorage } from '@nestjs/throttler';
import { randomUUID } from 'crypto';
import { join } from 'path';
import { JwtService } from '@nestjs/jwt';
import * as jwt from 'jsonwebtoken';
import { Client } from 'pg';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { AuthModule } from '../src/auth/auth.module';
import { AuthSession } from '../src/auth/entities/auth-session.entity';
import { User } from '../src/auth/entities/user.entity';
import { deriveSessionAccessTokenKey } from '../src/auth/helpers/access-token';
import { hashPassword } from '../src/auth/helpers/password-hashing';
import { generateRefreshToken, hashRefreshToken } from '../src/auth/helpers/refresh-token';
import { AuthSessionsService } from '../src/auth/services/auth-sessions.service';
import { GlobalHttpExceptionFilter } from '../src/filters/global-http-exception.filter';
import { MeModule } from '../src/me/me.module';
import { Membership } from '../src/memberships/entities/membership.entity';
import { MembershipStatus } from '../src/memberships/enums/membership-status.enum';
import { OrganizationRole } from '../src/memberships/enums/organization-role.enum';
import { OrganizationsModule } from '../src/organizations/organizations.module';

const DB_URL = process.env.AUTH_SESSIONS_TEST_DATABASE_URL;
const describeWithDb = DB_URL ? describe : describe.skip;

const JWT_SECRET = `p38-test-secret-${randomUUID()}`;
const SESSION_KEY = deriveSessionAccessTokenKey(JWT_SECRET);
const PASSWORD = 'Passw0rdTest';
const API = '/api/v1';
const ERROR_KEYS = ['statusCode', 'error', 'message', 'timestamp', 'path'];

jest.setTimeout(60_000);

function assertLocalDatabase(url: string): void {
	const { hostname } = new URL(url);
	if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname)) {
		throw new Error(`Refusing to run destructive tests against non-local host "${hostname}"`);
	}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describeWithDb('Auth sessions (integration, isolated PostgreSQL)', () => {
	let app: INestApplication;
	let baseUrl: string;
	let dataSource: DataSource;
	let sessions: AuthSessionsService;
	let throttlerStorage: { storage: Map<string, unknown>; hitExpirations?: Map<string, unknown> };

	/// Todo lo emitido en la suite; al final se verifica que nada aparezca en los logs.
	const issuedSecrets = new Set<string>();
	const capturedLogs: string[] = [];
	const originalStdout = process.stdout.write.bind(process.stdout);
	const originalStderr = process.stderr.write.bind(process.stderr);

	const http = () => request(baseUrl);

	interface TestUser {
		id: string;
		email: string;
		password: string;
	}

	async function createUser(
		label: string,
		options: { roles?: string[]; isActive?: boolean } = {},
	): Promise<TestUser> {
		const email = `${label}-${randomUUID().slice(0, 8)}@p38.test`;
		const repository = dataSource.getRepository(User);
		const user = await repository.save(
			repository.create({
				email,
				password: await hashPassword(PASSWORD),
				fullName: `P38 ${label}`,
				roles: options.roles ?? ['user'],
				isActive: options.isActive ?? true,
			}),
		);
		return { id: user.id, email, password: PASSWORD };
	}

	async function sessionLogin(user: TestUser, device?: Record<string, unknown>) {
		const response = await http()
			.post(`${API}/auth/session/login`)
			.send({ email: user.email, password: user.password, ...(device ? { device } : {}) });
		expect(response.status).toBe(201);
		issuedSecrets.add(response.body.accessToken);
		issuedSecrets.add(response.body.refreshToken);
		issuedSecrets.add(hashRefreshToken(response.body.refreshToken));
		return response.body as {
			accessToken: string;
			refreshToken: string;
			sessionId: string;
			accessTokenExpiresAt: string;
			refreshTokenExpiresAt: string;
		};
	}

	/// JWT con el formato exacto que emitia `POST /auth/login` antes del Prompt 41: `{ id, iat }`, header
	/// `{ alg: HS256, typ: JWT }` sin `kid` ni `exp`, firmado con el mismo `JWT_SECRET_KEY` que sigue
	/// configurado. Ningun endpoint lo emite ya: se fabrica para comprobar que se rechaza.
	function legacyToken(userId: string): string {
		const token = jwt.sign({ id: userId }, JWT_SECRET, { algorithm: 'HS256' });
		issuedSecrets.add(token);
		return token;
	}

	/// Access Token de sesion bien firmado cuya sesion ya no es valida (revocada, vencida).
	const expectTokenRejected = (response: request.Response) => {
		expect(response.status).toBe(401);
		expect(response.body.message).toBe('Token not valid');
		expect(Object.keys(response.body).sort()).toEqual([...ERROR_KEYS].sort());
	};

	/// JWT antiguo: se rechaza antes de verificar la firma (sin el `kid` de sesion), con el mismo 401
	/// generico que un token ausente o mal firmado. No revela que el formato existio.
	const expectLegacyRejected = (response: request.Response) => {
		expect(response.status).toBe(401);
		expect(response.body.message).toBe('Unauthorized');
		expect(response.body.error).toBe('UNAUTHORIZED');
		expect(Object.keys(response.body).sort()).toEqual([...ERROR_KEYS].sort());
	};

	async function refresh(refreshToken: string) {
		const response = await http().post(`${API}/auth/refresh`).send({ refreshToken });
		if (response.status === 200) {
			issuedSecrets.add(response.body.accessToken);
			issuedSecrets.add(response.body.refreshToken);
			issuedSecrets.add(hashRefreshToken(response.body.refreshToken));
		}
		return response;
	}

	const validate = (token: string) =>
		http().get(`${API}/auth/validate`).set('Authorization', `Bearer ${token}`);

	async function sessionRow(sessionId: string) {
		const rows = await dataSource.query(
			`SELECT id, user_id, refresh_token_hash, previous_refresh_token_hash, last_used_at,
				expires_at, absolute_expires_at, revoked_at, revoked_reason, platform, device_label
			FROM auth_sessions WHERE id = $1`,
			[sessionId],
		);
		return rows[0];
	}

	function signSessionToken(
		payload: Record<string, unknown>,
		options: jwt.SignOptions = {},
		key: jwt.Secret = SESSION_KEY,
	): string {
		return jwt.sign(payload, key, {
			algorithm: 'HS256',
			keyid: 'tf-session-v1',
			header: { alg: 'HS256', typ: 'at+jwt' },
			issuer: 'teamflow-backend',
			audience: 'teamflow-api',
			expiresIn: 900,
			...options,
		});
	}

	beforeAll(async () => {
		assertLocalDatabase(DB_URL!);

		/// Se captura todo lo que el backend escribe (Logger de Nest, console) y se reenvia.
		process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
			capturedLogs.push(String(chunk));
			return (originalStdout as (...args: unknown[]) => boolean)(chunk, ...rest);
		}) as typeof process.stdout.write;
		process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
			capturedLogs.push(String(chunk));
			return (originalStderr as (...args: unknown[]) => boolean)(chunk, ...rest);
		}) as typeof process.stderr.write;

		process.env.TZ = 'UTC';
		process.env.JWT_SECRET_KEY = JWT_SECRET;
		delete process.env.DATABASE_URL;
		delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

		const moduleRef = await Test.createTestingModule({
			imports: [
				ConfigModule.forRoot({ ignoreEnvFile: true, isGlobal: true }),
				TypeOrmModule.forRoot({
					type: 'postgres',
					url: DB_URL,
					autoLoadEntities: true,
					/// Todas las entidades (las de Workspace se relacionan con User/Organization) sin importar
					/// WorkspaceModule, que inicializa Firebase.
					entities: [join(__dirname, '..', 'src', '**', '*.entity.ts')],
					synchronize: true,
					dropSchema: true,
					extra: { max: 20 },
				}),
				AuthModule,
				OrganizationsModule,
				MeModule,
			],
		}).compile();

		/// El TestingLogger de @nestjs/testing solo imprime errores; aca tambien warnings (reutilizacion).
		const logger = new ConsoleLogger();
		logger.setLogLevels(['error', 'warn']);
		app = moduleRef.createNestApplication({ logger });
		app.setGlobalPrefix('api/v1');
		app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));
		app.useGlobalFilters(new GlobalHttpExceptionFilter());
		await app.listen(0, '127.0.0.1');
		baseUrl = await app.getUrl();

		dataSource = app.get(DataSource);
		sessions = app.get(AuthSessionsService);
		throttlerStorage = app.get(ThrottlerStorage);
	});

	beforeEach(() => {
		/// Los limites de login/refresh son por IP y todas las requests salen de 127.0.0.1.
		throttlerStorage.storage.clear();
		throttlerStorage.hitExpirations?.clear();
	});

	afterAll(async () => {
		await app?.close();
		process.stdout.write = originalStdout;
		process.stderr.write = originalStderr;
	});

	describe('POST /auth/session/login', () => {
		it('1. issues a 15 min access token bound to a new session and an opaque refresh token', async () => {
			const user = await createUser('login-ok');
			const response = await http()
				.post(`${API}/auth/session/login`)
				.send({ email: `  ${user.email.toUpperCase()} `, password: PASSWORD, device: { platform: 'ANDROID', label: '  Tablet  ' } });

			expect(response.status).toBe(201);
			const body = response.body;
			issuedSecrets.add(body.accessToken);
			issuedSecrets.add(body.refreshToken);
			expect(Object.keys(body).sort()).toEqual(
				['id', 'email', 'fullName', 'roles', 'accessToken', 'accessTokenExpiresAt', 'refreshToken', 'refreshTokenExpiresAt', 'sessionId'].sort(),
			);
			expect(body.id).toBe(user.id);
			expect(body.email).toBe(user.email);
			expect(body.roles).toEqual(['user']);
			expect(body.refreshToken).toMatch(/^tfrt_[A-Za-z0-9_-]{43}$/);

			const decoded = jwt.decode(body.accessToken, { complete: true }) as jwt.Jwt;
			expect(decoded.header).toEqual({ alg: 'HS256', typ: 'at+jwt', kid: 'tf-session-v1' });
			const claims = decoded.payload as jwt.JwtPayload;
			expect(Object.keys(claims).sort()).toEqual(['aud', 'exp', 'iat', 'iss', 'sid', 'sub']);
			expect(claims.sub).toBe(user.id);
			expect(claims.sid).toBe(body.sessionId);
			expect(claims.iss).toBe('teamflow-backend');
			expect(claims.aud).toBe('teamflow-api');
			expect(claims.exp! - claims.iat!).toBe(900);
			expect(new Date(body.accessTokenExpiresAt).getTime()).toBe(claims.exp! * 1000);
			/// Sin roles ni organizaciones en el JWT.
			expect(JSON.stringify(claims)).not.toMatch(/role|organization/i);

			const row = await sessionRow(body.sessionId);
			expect(row.user_id).toBe(user.id);
			expect(row.refresh_token_hash).toBe(hashRefreshToken(body.refreshToken));
			expect(row.refresh_token_hash).not.toContain(body.refreshToken);
			expect(row.previous_refresh_token_hash).toBeNull();
			expect(row.platform).toBe('ANDROID');
			expect(row.device_label).toBe('Tablet');
			expect(row.revoked_at).toBeNull();
			const idleMs = row.expires_at.getTime() - row.last_used_at.getTime();
			const absoluteMs = row.absolute_expires_at.getTime() - row.last_used_at.getTime();
			expect(idleMs).toBe(30 * 24 * 3600 * 1000);
			expect(absoluteMs).toBe(90 * 24 * 3600 * 1000);
			expect(new Date(body.refreshTokenExpiresAt).getTime()).toBe(row.expires_at.getTime());
		});

		it('defaults the platform to UNKNOWN and stores a blank label as null', async () => {
			const user = await createUser('login-default-device');
			const first = await sessionLogin(user);
			expect((await sessionRow(first.sessionId)).platform).toBe('UNKNOWN');
			const second = await sessionLogin(user, { platform: 'WEB', label: '   ' });
			const row = await sessionRow(second.sessionId);
			expect(row.platform).toBe('WEB');
			expect(row.device_label).toBeNull();
		});

		it('2/3/4. returns the same generic 401 for wrong password, unknown email and inactive user, without creating sessions', async () => {
			const user = await createUser('login-bad');
			const inactive = await createUser('login-inactive', { isActive: false });
			const attempts = [
				{ email: user.email, password: 'WrongPass1' },
				{ email: `nobody-${randomUUID()}@p38.test`, password: PASSWORD },
				{ email: inactive.email, password: PASSWORD },
			];

			for (const body of attempts) {
				const response = await http().post(`${API}/auth/session/login`).send(body);
				expect(response.status).toBe(401);
				expect(response.body.message).toBe('Credentials are not valid');
				expect(Object.keys(response.body).sort()).toEqual([...ERROR_KEYS].sort());
				expect(response.body.accessToken).toBeUndefined();
				expect(response.body.refreshToken).toBeUndefined();
			}

			const count = await dataSource.query(
				'SELECT count(*)::int AS c FROM auth_sessions WHERE user_id = ANY($1)',
				[[user.id, inactive.id]],
			);
			expect(count[0].c).toBe(0);
		});

		it('validates the body strictly (device, extra properties)', async () => {
			const user = await createUser('login-dto');
			const invalidBodies = [
				{ email: user.email, password: PASSWORD, device: { platform: 'PLAYSTATION' } },
				{ email: user.email, password: PASSWORD, device: { label: 'No platform' } },
				{ email: user.email, password: PASSWORD, device: { platform: 'WEB', label: 'x'.repeat(101) } },
				{ email: user.email, password: PASSWORD, device: { platform: 'WEB', label: 'line\nbreak' } },
				{ email: user.email, password: PASSWORD, device: { platform: 'WEB', serial: 'IMEI' } },
				{ email: user.email, password: PASSWORD, device: 'ANDROID' },
				{ email: user.email, password: PASSWORD, refreshToken: generateRefreshToken() },
				{ email: user.email, password: '' },
			];
			for (const body of invalidBodies) {
				const response = await http().post(`${API}/auth/session/login`).send(body);
				expect(response.status).toBe(400);
			}
		});

		it('5. rate limits per email (10 / 15 min) and answers 429 with Retry-After; the retired /auth/login does not count', async () => {
			const email = `ratelimit-${randomUUID()}@p38.test`;
			/// El endpoint retirado no autentica ni consume el cupo de login.
			for (let i = 0; i < 12; i++) {
				expect((await http().post(`${API}/auth/login`).send({ email, password: 'Nope12345' })).status).toBe(410);
			}
			for (let i = 0; i < 10; i++) {
				expect((await http().post(`${API}/auth/session/login`).send({ email, password: 'Nope12345' })).status).toBe(401);
			}
			const blocked = await http().post(`${API}/auth/session/login`).send({ email, password: 'Nope12345' });
			expect(blocked.status).toBe(429);
			expect(blocked.body.message).toBe('Too many attempts, please try again later');
			expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
			/// Aun con el cupo agotado, /auth/login sigue respondiendo 410 (no 429 ni 401).
			expect((await http().post(`${API}/auth/login`).send({ email, password: 'Nope12345' })).status).toBe(410);
		});
	});

	describe('Access tokens', () => {
		it('6/29. a session access token authenticates /auth/validate and /me/context', async () => {
			const user = await createUser('access-ok');
			const login = await sessionLogin(user);

			const validateResponse = await validate(login.accessToken);
			expect(validateResponse.status).toBe(200);
			/// Mismos datos de usuario de siempre, sin devolver el token recibido.
			expect(Object.keys(validateResponse.body)).toEqual(['id', 'email', 'fullName', 'roles']);
			expect(validateResponse.body).toEqual({ id: user.id, email: user.email, fullName: 'P38 access-ok', roles: ['user'] });
			expect(JSON.stringify(validateResponse.body)).not.toContain(login.accessToken);

			const context = await http().get(`${API}/me/context`).set('Authorization', `Bearer ${login.accessToken}`);
			expect(context.status).toBe(200);
			expect(context.body.user.id).toBe(user.id);
		});

		it('7. rejects an expired session access token', async () => {
			const user = await createUser('access-expired');
			const login = await sessionLogin(user);
			const now = Math.floor(Date.now() / 1000);
			const expired = signSessionToken(
				{ sid: login.sessionId, iat: now - 1000 },
				{ subject: user.id, expiresIn: 900 },
			);
			const response = await validate(expired);
			expect(response.status).toBe(401);
			expect(Object.keys(response.body).sort()).toEqual([...ERROR_KEYS].sort());
		});

		it('8. rejects a correctly signed token whose sid does not exist or is not a uuid (no 500)', async () => {
			const user = await createUser('access-bad-sid');
			expect((await validate(signSessionToken({ sid: randomUUID() }, { subject: user.id }))).status).toBe(401);
			expect((await validate(signSessionToken({ sid: 'not-a-uuid' }, { subject: user.id }))).status).toBe(401);
			expect((await validate(signSessionToken({ sid: randomUUID() }, { subject: 'not-a-uuid' }))).status).toBe(401);
		});

		it('9. rejects a token whose sid belongs to another user', async () => {
			const alice = await createUser('access-alice');
			const bob = await createUser('access-bob');
			const bobLogin = await sessionLogin(bob);
			const forged = signSessionToken({ sid: bobLogin.sessionId }, { subject: alice.id });
			expect((await validate(forged)).status).toBe(401);
			expect((await validate(bobLogin.accessToken)).status).toBe(200);
		});

		it('10/11. rejects the access token on the next request once its session is revoked or expired', async () => {
			const user = await createUser('access-revoked');
			const revokedLogin = await sessionLogin(user);
			const expiredLogin = await sessionLogin(user);
			expect((await validate(revokedLogin.accessToken)).status).toBe(200);
			expect((await validate(expiredLogin.accessToken)).status).toBe(200);

			await sessions.revokeOwnSessionOrFail(user.id, revokedLogin.sessionId);
			await dataSource.query(
				`UPDATE auth_sessions SET expires_at = now() - interval '1 second' WHERE id = $1`,
				[expiredLogin.sessionId],
			);

			const revokedResponse = await validate(revokedLogin.accessToken);
			expect(revokedResponse.status).toBe(401);
			expect(revokedResponse.body.message).toBe('Token not valid');
			expect((await validate(expiredLogin.accessToken)).status).toBe(401);
		});

		it('25. a deactivated user can no longer use, refresh or create a session', async () => {
			const user = await createUser('inactive-later');
			const login = await sessionLogin(user);
			await dataSource.query('UPDATE users SET "isActive" = false WHERE id = $1', [user.id]);

			const access = await validate(login.accessToken);
			expect(access.status).toBe(401);
			expect(access.body.message).toBe('User is inactive, talk with an admin ');

			const rotation = await sessions.rotate(login.refreshToken);
			expect(rotation).toMatchObject({ ok: false, reason: 'USER_INACTIVE' });
			expect((await refresh(login.refreshToken)).status).toBe(401);

			const relogin = await http().post(`${API}/auth/session/login`).send({ email: user.email, password: PASSWORD });
			expect(relogin.status).toBe(401);
			expect(relogin.body.message).toBe('Credentials are not valid');
		});
	});

	describe('Retired legacy authentication (Prompt 41)', () => {
		const countSessions = async (userId: string) =>
			(await dataSource.query('SELECT count(*)::int AS c FROM auth_sessions WHERE user_id = $1', [userId]))[0].c;

		it('P41-1. POST /auth/login answers 410 Gone, issues nothing and never checks the credentials', async () => {
			const user = await createUser('legacy-login');
			const bodies = [
				{ email: user.email, password: PASSWORD },
				{ email: user.email, password: 'WrongPass1' },
				{ email: 'not-an-email', password: '' },
				{},
			];
			for (const body of bodies) {
				const response = await http().post(`${API}/auth/login`).send(body);
				expect(response.status).toBe(410);
				expect(response.body.message).toBe('This login endpoint is no longer available. Use POST /auth/session/login');
				expect(response.body.error).toBe('GONE');
				expect(Object.keys(response.body).sort()).toEqual([...ERROR_KEYS].sort());
				expect(JSON.stringify(response.body)).not.toMatch(/token|eyJ|tfrt_/i);
				expect(response.headers['set-cookie']).toBeUndefined();
			}
			/// Tampoco sin body ni con un Bearer valido.
			const login = await sessionLogin(user);
			const withBearer = await http().post(`${API}/auth/login`).set('Authorization', `Bearer ${login.accessToken}`);
			expect(withBearer.status).toBe(410);
			expect(await countSessions(user.id)).toBe(1);
		});

		it('P41-2/12. POST /auth/register returns the user without any token; the user then logs in with a session', async () => {
			const email = `register-${randomUUID().slice(0, 8)}@p38.test`;
			const response = await http()
				.post(`${API}/auth/register`)
				.send({ email: `  ${email.toUpperCase()} `, password: PASSWORD, fullName: 'P38 Register' });
			expect(response.status).toBe(201);
			expect(Object.keys(response.body).sort()).toEqual(['created_at', 'email', 'fullName', 'id', 'isActive', 'roles', 'updated_at']);
			expect(response.body).toMatchObject({ email, fullName: 'P38 Register', isActive: true, roles: ['user'] });
			/// Sin credenciales ni datos sensibles.
			const text = JSON.stringify(response.body);
			expect(text).not.toMatch(/token|password|\$2[aby]\$|eyJ|tfrt_/i);
			expect(await countSessions(response.body.id)).toBe(0);

			const login = await http().post(`${API}/auth/session/login`).send({ email, password: PASSWORD, device: { platform: 'WEB' } });
			expect(login.status).toBe(201);
			issuedSecrets.add(login.body.accessToken);
			issuedSecrets.add(login.body.refreshToken);
			expect(login.body.id).toBe(response.body.id);
			expect((await validate(login.body.accessToken)).status).toBe(200);
			expect(await countSessions(response.body.id)).toBe(1);

			/// Duplicado: mismo 400 generico de siempre.
			const duplicate = await http().post(`${API}/auth/register`).send({ email, password: PASSWORD, fullName: 'Dup' });
			expect(duplicate.status).toBe(400);
			expect(duplicate.body.message).toBe('Email is already registered');
		});

		it('P41-3. the public POST /auth/users no longer exists, while the admin routes under /auth/users remain', async () => {
			const email = `users-${randomUUID().slice(0, 8)}@p38.test`;
			const response = await http().post(`${API}/auth/users`).send({ email, password: PASSWORD, fullName: 'P38 Users' });
			expect(response.status).toBe(404);
			expect(JSON.stringify(response.body)).not.toMatch(/token/i);
			expect(await dataSource.query('SELECT 1 FROM users WHERE email = $1', [email])).toEqual([]);

			const admin = await createUser('users-admin', { roles: ['admin'] });
			const adminLogin = await sessionLogin(admin);
			const list = await http().get(`${API}/auth/users`).set('Authorization', `Bearer ${adminLogin.accessToken}`);
			expect(list.status).toBe(200);
		});

		it('P41-4. a legacy JWT (same secret, previous format) is rejected everywhere with 401 and changes nothing', async () => {
			const user = await createUser('legacy-rejected');
			const admin = await createUser('legacy-rejected-admin', { roles: ['admin'] });
			const login = await sessionLogin(user);
			const organization = await http().post(`${API}/organizations`).set('Authorization', `Bearer ${login.accessToken}`).send({ name: 'P41 Legacy Org' });
			expect(organization.status).toBe(201);
			const organizationId = organization.body.id ?? organization.body.organization?.id;

			const legacy = legacyToken(user.id);
			const legacyAdmin = legacyToken(admin.id);
			const decoded = jwt.decode(legacy, { complete: true }) as jwt.Jwt;
			expect(decoded.header).toEqual({ alg: 'HS256', typ: 'JWT' });
			expect(Object.keys(decoded.payload as object).sort()).toEqual(['iat', 'id']);

			const attempts: Array<[string, request.Test]> = [
				['validate', http().get(`${API}/auth/validate`)],
				['me/context', http().get(`${API}/me/context`)],
				['sessions', http().get(`${API}/auth/sessions`)],
				['revoke session', http().delete(`${API}/auth/sessions/${login.sessionId}`)],
				['logout-all', http().post(`${API}/auth/logout-all`)],
				['logout', http().post(`${API}/auth/logout`)],
				['organizations/me', http().get(`${API}/organizations/me`)],
				['organization', http().get(`${API}/organizations/${organizationId}`)],
				['create organization', http().post(`${API}/organizations`).send({ name: 'Legacy' })],
				['invitations/me', http().get(`${API}/organization-invitations/me`)],
			];
			for (const [name, pending] of attempts) {
				const response = await pending.set('Authorization', `Bearer ${legacy}`);
				expect({ name, status: response.status, message: response.body.message }).toEqual({ name, status: 401, message: 'Unauthorized' });
			}
			for (const pending of [
				http().get(`${API}/auth/users`),
				http().patch(`${API}/auth/users/${user.id}/password`).send({ password: 'NewPassw0rd' }),
				http().patch(`${API}/auth/users/${user.id}/roles`).send({ roles: ['admin'] }),
				http().get(`${API}/auth/private3`),
			]) {
				expectLegacyRejected(await pending.set('Authorization', `Bearer ${legacyAdmin}`));
			}

			/// Nada cambio: la sesion sigue activa, la organization es una sola, el rol no se modifico.
			expect((await sessionRow(login.sessionId)).revoked_at).toBeNull();
			expect((await validate(login.accessToken)).status).toBe(200);
			const orgCount = await dataSource.query(
				`SELECT count(*)::int AS c FROM memberships WHERE user_id = $1`,
				[user.id],
			);
			expect(orgCount[0].c).toBe(1);
			const roles = await dataSource.query('SELECT roles FROM users WHERE id = $1', [user.id]);
			expect(roles[0].roles).toEqual(['user']);

			/// Un JWT antiguo "con expiracion" tampoco: el formato se rechaza por el `kid`, no por el `exp`.
			const withExp = jwt.sign({ id: user.id }, JWT_SECRET, { algorithm: 'HS256', expiresIn: 900 });
			issuedSecrets.add(withExp);
			expectLegacyRejected(await validate(withExp));
		});

		it('P41-21. a legacy JWT next to a refresh token is ignored like any invalid access token', async () => {
			const user = await createUser('logout-legacy-mix');
			const stranger = await createUser('logout-legacy-stranger');
			const own = await sessionLogin(user);
			const foreign = await sessionLogin(stranger);

			/// Sin Access Token valido, el refresh token decide (su posesion prueba que la sesion es de
			/// quien lo presenta). El JWT antiguo no aporta usuario: la respuesta no incluye `userId`.
			const response = await http().post(`${API}/auth/logout`).set('Authorization', `Bearer ${legacyToken(stranger.id)}`).send({ refreshToken: own.refreshToken });
			expect(response.status).toBe(201);
			expect(response.body).toEqual({ ok: true, message: 'Logout successful' });
			expect((await sessionRow(own.sessionId)).revoked_reason).toBe('LOGOUT');
			expect((await sessionRow(foreign.sessionId)).revoked_at).toBeNull();
			expect((await validate(foreign.accessToken)).status).toBe(200);
		});

		it('P41-21. JwtService exported by AuthModule has no default key: it cannot issue a permanent JWT by accident', () => {
			const jwtService = app.get(JwtService);
			expect(() => jwtService.sign({ id: randomUUID() })).toThrow();
		});

		it('28. a session token cannot be downgraded to the legacy format and vice versa', async () => {
			const user = await createUser('downgrade');
			const login = await sessionLogin(user);
			const [header, payload, signature] = login.accessToken.split('.');
			const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
			const claims = jwt.decode(login.accessToken) as jwt.JwtPayload;

			const forgedTokens = {
				/// El formato antiguo tal cual lo emitia `POST /auth/login` (clave correcta).
				legacyFormat: legacyToken(user.id),
				/// Quitar el kid (camino antiguo) conservando la firma.
				kidRemoved: `${encode({ alg: 'HS256', typ: 'JWT' })}.${payload}.${signature}`,
				/// Quitar sid y agregar id conservando la firma.
				payloadRewritten: `${header}.${encode({ id: user.id, iat: claims.iat })}.${signature}`,
				/// Firmado con JWT_SECRET_KEY pero declarando kid de sesion.
				legacyKeyWithSessionKid: signSessionToken({ sid: login.sessionId }, { subject: user.id }, JWT_SECRET),
				/// Firmado con JWT_SECRET_KEY, sin kid, con claims de sesion.
				legacyKeyWithSessionClaims: jwt.sign({ id: user.id, sid: login.sessionId }, JWT_SECRET),
				legacyKeyWithSub: jwt.sign({ id: user.id, sub: user.id }, JWT_SECRET),
				/// Firmado con la clave de sesion pero sin kid (iria al camino antiguo).
				sessionKeyWithoutKid: jwt.sign({ id: user.id }, SESSION_KEY),
				/// Algoritmo no permitido aunque la clave sea correcta.
				hs512: jwt.sign({ sid: login.sessionId }, SESSION_KEY, { algorithm: 'HS512', keyid: 'tf-session-v1', subject: user.id, issuer: 'teamflow-backend', audience: 'teamflow-api', expiresIn: 900 }),
				algNone: `${encode({ alg: 'none', kid: 'tf-session-v1' })}.${payload}.`,
				unknownKid: jwt.sign({ id: user.id }, JWT_SECRET, { keyid: 'tf-session-v2' }),
				/// Claims de sesion incompletos o ajenos.
				withoutSid: signSessionToken({}, { subject: user.id }),
				withoutExp: jwt.sign({ sid: login.sessionId }, SESSION_KEY, { keyid: 'tf-session-v1', subject: user.id, issuer: 'teamflow-backend', audience: 'teamflow-api' }),
				wrongIssuer: signSessionToken({ sid: login.sessionId }, { subject: user.id, issuer: 'someone-else' }),
				wrongAudience: signSessionToken({ sid: login.sessionId }, { subject: user.id, audience: 'other-api' }),
				withLegacyId: signSessionToken({ sid: login.sessionId, id: user.id }, { subject: user.id }),
			};

			for (const [name, token] of Object.entries(forgedTokens)) {
				const response = await validate(token);
				expect({ name, status: response.status }).toEqual({ name, status: 401 });
			}

			/// Controles: los Access Tokens de sesion legitimos siguen funcionando.
			expect((await validate(login.accessToken)).status).toBe(200);
			expect((await validate(signSessionToken({ sid: login.sessionId }, { subject: user.id }))).status).toBe(200);
			/// Ninguno de los intentos revoco ni toco la sesion.
			expect((await sessionRow(login.sessionId)).revoked_at).toBeNull();
		});
	});

	describe('POST /auth/refresh', () => {
		it('12/15. rotates: new pair, old hash moved to previous, idle expiration extended', async () => {
			const user = await createUser('refresh-ok');
			const login = await sessionLogin(user);
			await dataSource.query(
				`UPDATE auth_sessions SET last_used_at = now() - interval '1 day', expires_at = now() + interval '29 days' WHERE id = $1`,
				[login.sessionId],
			);
			const before = await sessionRow(login.sessionId);

			const response = await refresh(login.refreshToken);
			expect(response.status).toBe(200);
			expect(Object.keys(response.body).sort()).toEqual(
				['accessToken', 'accessTokenExpiresAt', 'refreshToken', 'refreshTokenExpiresAt', 'sessionId'].sort(),
			);
			expect(response.body.sessionId).toBe(login.sessionId);
			expect(response.body.refreshToken).not.toBe(login.refreshToken);
			expect(response.body.refreshToken).toMatch(/^tfrt_[A-Za-z0-9_-]{43}$/);

			const after = await sessionRow(login.sessionId);
			expect(after.refresh_token_hash).toBe(hashRefreshToken(response.body.refreshToken));
			expect(after.previous_refresh_token_hash).toBe(hashRefreshToken(login.refreshToken));
			expect(after.last_used_at.getTime()).toBeGreaterThan(before.last_used_at.getTime());
			expect(after.expires_at.getTime()).toBeGreaterThan(before.expires_at.getTime());
			expect(after.expires_at.getTime() - after.last_used_at.getTime()).toBe(30 * 24 * 3600 * 1000);
			expect(after.absolute_expires_at.getTime()).toBe(before.absolute_expires_at.getTime());
			expect(new Date(response.body.refreshTokenExpiresAt).getTime()).toBe(after.expires_at.getTime());

			expect((await validate(response.body.accessToken)).status).toBe(200);
			/// El Access Token anterior sigue valido hasta su `exp` (maximo 15 min): no hay lista negra.
			expect((await validate(login.accessToken)).status).toBe(200);

			/// La nueva credencial vuelve a rotar.
			expect((await refresh(response.body.refreshToken)).status).toBe(200);
		});

		it('16/18. the previous token never issues credentials again (reuse or lost response) and the session is not revoked', async () => {
			const user = await createUser('refresh-reuse');
			const login = await sessionLogin(user);
			const first = await refresh(login.refreshToken);
			expect(first.status).toBe(200);

			/// Respuesta perdida: el cliente reintenta con el token anterior.
			const retry = await refresh(login.refreshToken);
			expect(retry.status).toBe(401);
			expect(retry.body.message).toBe('Refresh token is not valid');
			expect(JSON.stringify(retry.body)).not.toContain(login.refreshToken);

			expect(await sessions.rotate(login.refreshToken)).toEqual({ ok: false, reason: 'REUSED', sessionId: login.sessionId });

			const row = await sessionRow(login.sessionId);
			expect(row.revoked_at).toBeNull();
			expect((await validate(first.body.accessToken)).status).toBe(200);
			expect((await refresh(first.body.refreshToken)).status).toBe(200);

			/// Dos rotaciones despues el token original ya no se reconoce: es INVALID.
			expect(await sessions.rotate(login.refreshToken)).toEqual({ ok: false, reason: 'INVALID' });
		});

		it('distinguishes the internal failure reasons while answering the same 401', async () => {
			const user = await createUser('refresh-reasons');
			const revoked = await sessionLogin(user);
			const expired = await sessionLogin(user);
			await sessions.revokeOwnSessionOrFail(user.id, revoked.sessionId);
			await dataSource.query(`UPDATE auth_sessions SET expires_at = now() - interval '1 second' WHERE id = $1`, [expired.sessionId]);

			expect(await sessions.rotate(generateRefreshToken())).toEqual({ ok: false, reason: 'INVALID' });
			expect(await sessions.rotate(revoked.refreshToken)).toMatchObject({ ok: false, reason: 'REVOKED' });
			expect(await sessions.rotate(expired.refreshToken)).toMatchObject({ ok: false, reason: 'EXPIRED' });

			const bodies: Array<{ message: unknown; error: unknown; keys: string[] }> = [];
			for (const token of [generateRefreshToken(), revoked.refreshToken, expired.refreshToken]) {
				const response = await refresh(token);
				expect(response.status).toBe(401);
				bodies.push({ message: response.body.message, error: response.body.error, keys: Object.keys(response.body) });
			}
			expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
		});

		it('13. rejects a token whose session expired by inactivity', async () => {
			const user = await createUser('refresh-idle');
			const login = await sessionLogin(user);
			await dataSource.query(`UPDATE auth_sessions SET expires_at = now() - interval '1 second' WHERE id = $1`, [login.sessionId]);
			expect((await refresh(login.refreshToken)).status).toBe(401);
		});

		it('14. never extends past the absolute limit and stops at it', async () => {
			const user = await createUser('refresh-absolute');
			const login = await sessionLogin(user);
			await dataSource.query(
				`UPDATE auth_sessions SET expires_at = now() + interval '2 seconds', absolute_expires_at = now() + interval '3 seconds' WHERE id = $1`,
				[login.sessionId],
			);
			const absolute = (await sessionRow(login.sessionId)).absolute_expires_at.getTime();

			const response = await refresh(login.refreshToken);
			expect(response.status).toBe(200);
			/// La renovacion quedo topeada por el vencimiento absoluto (no +30 dias).
			expect(new Date(response.body.refreshTokenExpiresAt).getTime()).toBe(absolute);
			expect((await sessionRow(login.sessionId)).expires_at.getTime()).toBe(absolute);

			await sleep(Math.max(0, absolute - Date.now()) + 500);
			expect(await sessions.rotate(response.body.refreshToken)).toMatchObject({ ok: false, reason: 'EXPIRED' });
			expect((await refresh(response.body.refreshToken)).status).toBe(401);
		});

		it('rejects malformed refresh tokens with 400 and does not require an access token', async () => {
			const malformed = ['', 'abc', `tfrt_${'a'.repeat(42)}`, `tfrt_${'a'.repeat(44)}`, `xxxx_${'a'.repeat(43)}`, `tfrt_${'a'.repeat(42)}=`, 12345, null];
			for (const refreshToken of malformed) {
				const response = await http().post(`${API}/auth/refresh`).send({ refreshToken });
				expect(response.status).toBe(400);
				expect(JSON.stringify(response.body)).not.toContain(String(refreshToken || 'zzz-not-present'));
			}
			expect((await http().post(`${API}/auth/refresh`).send({})).status).toBe(400);
			expect((await http().post(`${API}/auth/refresh`).send({ refreshToken: generateRefreshToken(), extra: 1 })).status).toBe(400);
			/// Por query string no se acepta.
			expect((await http().post(`${API}/auth/refresh?refreshToken=${generateRefreshToken()}`).send({})).status).toBe(400);
		});

		it('a JWT (legacy or session access token) is never accepted as a refresh token', async () => {
			const user = await createUser('jwt-as-refresh');
			const legacy = legacyToken(user.id);
			const login = await sessionLogin(user);

			for (const token of [legacy, login.accessToken]) {
				expect((await http().post(`${API}/auth/refresh`).send({ refreshToken: token })).status).toBe(400);
				/// Tampoco con el JWT en el header y sin body.
				expect((await http().post(`${API}/auth/refresh`).set('Authorization', `Bearer ${token}`).send({})).status).toBe(400);
				expect((await http().post(`${API}/auth/logout`).send({ refreshToken: token })).status).toBe(400);
			}
			/// Un hash guardado tampoco sirve como token.
			expect((await http().post(`${API}/auth/refresh`).send({ refreshToken: hashRefreshToken(login.refreshToken) })).status).toBe(400);
			expect((await sessionRow(login.sessionId)).revoked_at).toBeNull();
			expect((await sessionRow(login.sessionId)).previous_refresh_token_hash).toBeNull();
		});

		it('a legacy JWT cannot be converted into a session without the password', async () => {
			const user = await createUser('legacy-no-session');
			const legacy = legacyToken(user.id);
			const attempts = [
				http().post(`${API}/auth/session/login`).set('Authorization', `Bearer ${legacy}`).send({}),
				http().post(`${API}/auth/session/login`).set('Authorization', `Bearer ${legacy}`).send({ email: user.email }),
				http().post(`${API}/auth/session/login`).set('Authorization', `Bearer ${legacy}`).send({ email: user.email, password: 'WrongPass1' }),
				http().post(`${API}/auth/refresh`).set('Authorization', `Bearer ${legacy}`).send({}),
				http().post(`${API}/auth/login`).set('Authorization', `Bearer ${legacy}`).send({}),
			];
			const statuses: number[] = [];
			for (const attempt of attempts) statuses.push((await attempt).status);
			expect(statuses).toEqual([400, 400, 401, 400, 410]);
			const count = await dataSource.query('SELECT count(*)::int AS c FROM auth_sessions WHERE user_id = $1', [user.id]);
			expect(count[0].c).toBe(0);
		});

		it('5. rate limits refresh per IP (60/min) with 429 and Retry-After', async () => {
			let lastStatus = 0;
			for (let i = 0; i < 60; i++) {
				lastStatus = (await http().post(`${API}/auth/refresh`).send({ refreshToken: generateRefreshToken() })).status;
				expect(lastStatus).toBe(401);
			}
			const blocked = await http().post(`${API}/auth/refresh`).send({ refreshToken: generateRefreshToken() });
			expect(blocked.status).toBe(429);
			expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
		});
	});

	describe('Concurrency (real PostgreSQL transactions)', () => {
		let observer: Client;
		let locker: Client;

		beforeEach(async () => {
			observer = new Client({ connectionString: DB_URL });
			locker = new Client({ connectionString: DB_URL });
			await observer.connect();
			await locker.connect();
		});

		afterEach(async () => {
			await locker.end();
			await observer.end();
		});

		async function waitForBlockedStatements(pattern: string, expected: number) {
			for (let i = 0; i < 100; i++) {
				const { rows } = await observer.query(
					`SELECT count(*)::int AS c FROM pg_stat_activity
					WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE $1`,
					[pattern],
				);
				if (rows[0].c >= expected) return rows[0].c;
				await sleep(50);
			}
			const { rows: activity } = await observer.query(`SELECT state, wait_event_type, wait_event, left(query, 60) AS q FROM pg_stat_activity WHERE datname = current_database()`);
			throw new Error(`Expected ${expected} statements blocked on ${pattern}: ${JSON.stringify(activity)}`);
		}

		it('17. N simultaneous refreshes with the same token: exactly one wins', async () => {
			const user = await createUser('race-burst');
			const login = await sessionLogin(user);

			const responses = await Promise.all(Array.from({ length: 12 }, () => refresh(login.refreshToken)));
			const winners = responses.filter((r) => r.status === 200);
			const losers = responses.filter((r) => r.status === 401);
			expect(winners).toHaveLength(1);
			expect(losers).toHaveLength(11);

			const row = await sessionRow(login.sessionId);
			expect(row.refresh_token_hash).toBe(hashRefreshToken(winners[0].body.refreshToken));
			expect(row.previous_refresh_token_hash).toBe(hashRefreshToken(login.refreshToken));
			expect(row.revoked_at).toBeNull();
			expect((await refresh(winners[0].body.refreshToken)).status).toBe(200);
		});

		it('17. two refreshes blocked on the same row lock: after the lock is released only one rotates', async () => {
			const user = await createUser('race-lock');
			const login = await sessionLogin(user);

			await locker.query('BEGIN');
			await locker.query('SELECT id FROM auth_sessions WHERE id = $1 FOR UPDATE', [login.sessionId]);

			const pending = [refresh(login.refreshToken), refresh(login.refreshToken)];
			/// Ambas sentencias UPDATE estan realmente esperando el lock de la fila.
			expect(await waitForBlockedStatements('%UPDATE auth_sessions AS s%', 2)).toBe(2);
			await locker.query('COMMIT');

			const statuses = (await Promise.all(pending)).map((r) => r.status).sort();
			expect(statuses).toEqual([200, 401]);
		});

		it('logout racing a refresh of the same token always ends with the session revoked', async () => {
			for (const order of ['refresh-first', 'logout-first']) {
				const user = await createUser(`race-logout-${order}`);
				const login = await sessionLogin(user);

				await locker.query('BEGIN');
				await locker.query('SELECT id FROM auth_sessions WHERE id = $1 FOR UPDATE', [login.sessionId]);

				let refreshResponse: request.Response;
				let logoutResponse: request.Response;
				/// supertest no envia la request hasta `.then()`: se inicia ya para que quede bloqueada.
				const startLogout = () =>
					new Promise<request.Response>((resolve, reject) =>
						http().post(`${API}/auth/logout`).send({ refreshToken: login.refreshToken }).then(resolve, reject),
					);
				if (order === 'refresh-first') {
					const refreshPromise = refresh(login.refreshToken);
					await waitForBlockedStatements('%UPDATE auth_sessions AS s%', 1);
					const logoutPromise = startLogout();
					await waitForBlockedStatements('%UPDATE auth_sessions SET revoked_at%', 1);
					await locker.query('COMMIT');
					[refreshResponse, logoutResponse] = await Promise.all([refreshPromise, logoutPromise]);
				} else {
					const logoutPromise = startLogout();
					await waitForBlockedStatements('%UPDATE auth_sessions SET revoked_at%', 1);
					const refreshPromise = refresh(login.refreshToken);
					await waitForBlockedStatements('%UPDATE auth_sessions AS s%', 1);
					await locker.query('COMMIT');
					[refreshResponse, logoutResponse] = await Promise.all([refreshPromise, logoutPromise]);
				}

				expect(logoutResponse.status).toBe(201);
				expect(logoutResponse.body).toEqual({ ok: true, message: 'Logout successful' });
				const row = await sessionRow(login.sessionId);
				expect(row.revoked_at).not.toBeNull();
				expect(row.revoked_reason).toBe('LOGOUT');

				if (order === 'refresh-first') expect(refreshResponse.status).toBe(200);
				else expect(refreshResponse.status).toBe(401);

				if (refreshResponse.status === 200) {
					/// Las credenciales emitidas por el refresh que gano ya no sirven.
					expect((await validate(refreshResponse.body.accessToken)).status).toBe(401);
					expect((await refresh(refreshResponse.body.refreshToken)).status).toBe(401);
				}
			}
		});
	});

	describe('Logout and session management', () => {
		it('19/20. logout with the session access token revokes it; repeating it is harmless', async () => {
			const user = await createUser('logout-access');
			const login = await sessionLogin(user);

			const first = await http().post(`${API}/auth/logout`).set('Authorization', `Bearer ${login.accessToken}`);
			expect(first.status).toBe(201);
			expect(first.body).toEqual({ ok: true, message: 'Logout successful', userId: user.id });
			const row = await sessionRow(login.sessionId);
			expect(row.revoked_reason).toBe('LOGOUT');

			expect((await validate(login.accessToken)).status).toBe(401);
			expect((await refresh(login.refreshToken)).status).toBe(401);

			/// El Access Token ya no es valido: sin refreshToken es 401 como cualquier request sin sesion.
			expect((await http().post(`${API}/auth/logout`).set('Authorization', `Bearer ${login.accessToken}`)).status).toBe(401);
			/// Con el refreshToken la respuesta es la misma que en un logout efectivo.
			const repeated = await http().post(`${API}/auth/logout`).send({ refreshToken: login.refreshToken });
			expect(repeated.status).toBe(201);
			expect(repeated.body).toEqual({ ok: true, message: 'Logout successful' });
			expect((await sessionRow(login.sessionId)).revoked_at.getTime()).toBe(row.revoked_at.getTime());
		});

		it('20. logout with only the refresh token works after the access token expired and is idempotent', async () => {
			const user = await createUser('logout-refresh');
			const login = await sessionLogin(user);
			const expiredAccess = signSessionToken({ sid: login.sessionId, iat: Math.floor(Date.now() / 1000) - 2000 }, { subject: user.id });

			const responses: request.Response[] = [];
			responses.push(await http().post(`${API}/auth/logout`).set('Authorization', `Bearer ${expiredAccess}`).send({ refreshToken: login.refreshToken }));
			responses.push(await http().post(`${API}/auth/logout`).send({ refreshToken: login.refreshToken }));
			responses.push(await http().post(`${API}/auth/logout`).send({ refreshToken: generateRefreshToken() }));
			for (const response of responses) {
				expect(response.status).toBe(201);
				expect(response.body).toEqual({ ok: true, message: 'Logout successful' });
			}
			expect((await sessionRow(login.sessionId)).revoked_reason).toBe('LOGOUT');
			expect((await refresh(login.refreshToken)).status).toBe(401);
		});

		it('logout rejects requests without credentials and malformed refresh tokens', async () => {
			const none = await http().post(`${API}/auth/logout`);
			expect(none.status).toBe(401);
			expect((await http().post(`${API}/auth/logout`).send({ refreshToken: 'tfrt_short' })).status).toBe(400);
			expect((await http().post(`${API}/auth/logout`).send({ refreshToken: 123 })).status).toBe(401);
		});

		it('contradictory credentials: a session access token revokes only its own session', async () => {
			const user = await createUser('logout-mismatch');
			const stranger = await createUser('logout-mismatch-stranger');
			const current1 = await sessionLogin(user);
			const current2 = await sessionLogin(user);
			const otherOwn = await sessionLogin(user);
			const foreign = await sessionLogin(stranger);

			/// Access Token vigente + Refresh Token de otra sesion propia / de otro usuario.
			const pairs = [
				{ current: current1, refreshToken: otherOwn.refreshToken },
				{ current: current2, refreshToken: foreign.refreshToken },
			];
			for (const { current, refreshToken } of pairs) {
				const response = await http().post(`${API}/auth/logout`).set('Authorization', `Bearer ${current.accessToken}`).send({ refreshToken });
				expect(response.status).toBe(201);
				expect(response.body).toEqual({ ok: true, message: 'Logout successful', userId: user.id });
				expect((await sessionRow(current.sessionId)).revoked_reason).toBe('LOGOUT');
			}
			expect((await sessionRow(otherOwn.sessionId)).revoked_at).toBeNull();
			expect((await sessionRow(foreign.sessionId)).revoked_at).toBeNull();
			expect((await validate(otherOwn.accessToken)).status).toBe(200);
			expect((await validate(foreign.accessToken)).status).toBe(200);
			expect((await refresh(otherOwn.refreshToken)).status).toBe(200);
		});

		it('an invalid access token next to a refresh token is ignored: only the refresh token session is revoked', async () => {
			const user = await createUser('logout-invalid-access');
			const victim = await createUser('logout-invalid-access-victim');
			const own = await sessionLogin(user);
			const victimLogin = await sessionLogin(victim);
			/// Un Access Token forjado que apunta a la sesion de otro usuario no se valida y no cuenta.
			const forged = signSessionToken({ sid: victimLogin.sessionId }, { subject: victim.id }, 'not-the-key');

			const response = await http().post(`${API}/auth/logout`).set('Authorization', `Bearer ${forged}`).send({ refreshToken: own.refreshToken });
			expect(response.status).toBe(201);
			expect(response.body).toEqual({ ok: true, message: 'Logout successful' });
			expect((await sessionRow(own.sessionId)).revoked_reason).toBe('LOGOUT');
			expect((await sessionRow(victimLogin.sessionId)).revoked_at).toBeNull();
		});

		it('21. logout-all revokes every active session of the user, including the current one', async () => {
			const user = await createUser('logout-all');
			const other = await createUser('logout-all-other');
			const a = await sessionLogin(user, { platform: 'ANDROID' });
			const b = await sessionLogin(user, { platform: 'WEB' });
			const otherLogin = await sessionLogin(other);

			const response = await http().post(`${API}/auth/logout-all`).set('Authorization', `Bearer ${a.accessToken}`);
			expect(response.status).toBe(200);
			expect(response.body).toEqual({ ok: true, revokedSessions: 2 });
			for (const login of [a, b]) {
				expect((await validate(login.accessToken)).status).toBe(401);
				expect((await refresh(login.refreshToken)).status).toBe(401);
				expect((await sessionRow(login.sessionId)).revoked_reason).toBe('LOGOUT_ALL');
			}
			expect((await validate(otherLogin.accessToken)).status).toBe(200);
			/// Despues del logout global no queda ninguna credencial del usuario que funcione: tampoco un
			/// JWT con el formato antiguo.
			expectLegacyRejected(await validate(legacyToken(user.id)));
			const remaining = await dataSource.query(
				`SELECT count(*)::int AS c FROM auth_sessions WHERE user_id = $1 AND revoked_at IS NULL`,
				[user.id],
			);
			expect(remaining[0].c).toBe(0);

			expect((await http().post(`${API}/auth/logout-all`)).status).toBe(401);
		});

		it('26. two devices keep independent sessions; the list shows only the own active ones', async () => {
			const user = await createUser('two-devices');
			const other = await createUser('two-devices-other');
			const tablet = await sessionLogin(user, { platform: 'ANDROID', label: 'Tablet' });
			const browser = await sessionLogin(user, { platform: 'WEB', label: 'Chrome' });
			await sessionLogin(other, { platform: 'IOS', label: 'Other user' });
			expect(tablet.sessionId).not.toBe(browser.sessionId);

			const listed = await http().get(`${API}/auth/sessions`).set('Authorization', `Bearer ${browser.accessToken}`);
			expect(listed.status).toBe(200);
			expect(listed.body).toHaveLength(2);
			for (const item of listed.body) {
				expect(Object.keys(item).sort()).toEqual(['absoluteExpiresAt', 'createdAt', 'current', 'expiresAt', 'id', 'label', 'lastUsedAt', 'platform']);
			}
			const byId = Object.fromEntries(listed.body.map((item: { id: string }) => [item.id, item]));
			expect(byId[browser.sessionId]).toMatchObject({ platform: 'WEB', label: 'Chrome', current: true });
			expect(byId[tablet.sessionId]).toMatchObject({ platform: 'ANDROID', label: 'Tablet', current: false });
			expect(JSON.stringify(listed.body)).not.toMatch(/tfrt_|hash|[0-9a-f]{64}/i);

			/// Logout de un dispositivo no afecta al otro.
			await http().post(`${API}/auth/logout`).set('Authorization', `Bearer ${tablet.accessToken}`);
			expect((await validate(tablet.accessToken)).status).toBe(401);
			expect((await validate(browser.accessToken)).status).toBe(200);
			expect((await refresh(browser.refreshToken)).status).toBe(200);

			const afterLogout = await http().get(`${API}/auth/sessions`).set('Authorization', `Bearer ${browser.accessToken}`);
			expect(afterLogout.body.map((item: { id: string }) => item.id)).toEqual([browser.sessionId]);
		});

		it('22/23. DELETE /auth/sessions/:id revokes an own session and hides foreign or unknown ones behind the same 404', async () => {
			const user = await createUser('revoke-own');
			const intruder = await createUser('revoke-intruder');
			const current = await sessionLogin(user);
			const otherDevice = await sessionLogin(user);
			const intruderLogin = await sessionLogin(intruder);

			const revoked = await http().delete(`${API}/auth/sessions/${otherDevice.sessionId}`).set('Authorization', `Bearer ${current.accessToken}`);
			expect(revoked.status).toBe(204);
			expect(revoked.text).toBe('');
			expect((await sessionRow(otherDevice.sessionId)).revoked_reason).toBe('USER_REVOKED');
			expect((await validate(otherDevice.accessToken)).status).toBe(401);
			expect((await validate(current.accessToken)).status).toBe(200);

			/// Repetirlo sobre una sesion propia ya revocada tambien es 204.
			expect((await http().delete(`${API}/auth/sessions/${otherDevice.sessionId}`).set('Authorization', `Bearer ${current.accessToken}`)).status).toBe(204);

			const foreign = await http().delete(`${API}/auth/sessions/${current.sessionId}`).set('Authorization', `Bearer ${intruderLogin.accessToken}`);
			const unknown = await http().delete(`${API}/auth/sessions/${randomUUID()}`).set('Authorization', `Bearer ${intruderLogin.accessToken}`);
			expect(foreign.status).toBe(404);
			expect(unknown.status).toBe(404);
			expect(foreign.body.message).toBe('Session not found');
			expect({ ...foreign.body, path: null, timestamp: null }).toEqual({ ...unknown.body, path: null, timestamp: null });
			expect((await sessionRow(current.sessionId)).revoked_at).toBeNull();
			expect((await validate(current.accessToken)).status).toBe(200);

			expect((await http().delete(`${API}/auth/sessions/not-a-uuid`).set('Authorization', `Bearer ${current.accessToken}`)).status).toBe(400);
			expect((await http().delete(`${API}/auth/sessions/${randomUUID()}`)).status).toBe(401);
		});
	});

	describe('Session cleanup on login', () => {
		const age = (sessionId: string, column: 'revoked_at' | 'expires_at', days: number) =>
			dataSource.query(
				column === 'revoked_at'
					? `UPDATE auth_sessions SET revoked_at = now() - ($2::int * interval '1 day'), revoked_reason = 'LOGOUT' WHERE id = $1`
					: `UPDATE auth_sessions SET expires_at = now() - ($2::int * interval '1 day') WHERE id = $1`,
				[sessionId, days],
			);
		const exists = async (sessionId: string) =>
			(await dataSource.query('SELECT 1 FROM auth_sessions WHERE id = $1', [sessionId])).length === 1;

		it('removes only sessions of the same user revoked or expired more than 30 days ago, and never user_devices', async () => {
			const user = await createUser('cleanup');
			const other = await createUser('cleanup-other');
			const ids: string[] = [];
			for (let i = 0; i < 5; i++) ids.push((await sessionLogin(user)).sessionId);
			const [active, recentRevoked, oldRevoked, recentExpired, oldExpired] = ids;
			const otherOld = (await sessionLogin(other)).sessionId;

			await age(recentRevoked, 'revoked_at', 29);
			await age(oldRevoked, 'revoked_at', 31);
			await age(recentExpired, 'expires_at', 29);
			await age(oldExpired, 'expires_at', 31);
			await age(otherOld, 'revoked_at', 31);
			await dataSource.query(
				`INSERT INTO user_devices (user_id, fcm_token, platform, last_seen_at) VALUES ($1, $2, 'ANDROID', now())`,
				[user.id, `p38-cleanup-${randomUUID()}`],
			);
			const devicesBefore = await dataSource.query('SELECT count(*)::int AS c FROM user_devices');

			const fresh = await sessionLogin(user);

			expect(await exists(oldRevoked)).toBe(false);
			expect(await exists(oldExpired)).toBe(false);
			for (const kept of [active, recentRevoked, recentExpired, otherOld, fresh.sessionId]) {
				expect(await exists(kept)).toBe(true);
			}
			expect((await validate((await sessionLogin(user)).accessToken)).status).toBe(200);
			expect(await dataSource.query('SELECT count(*)::int AS c FROM user_devices')).toEqual(devicesBefore);
			/// La sesion reciente revocada conserva su informacion de reutilizacion.
			expect((await sessionRow(recentRevoked)).refresh_token_hash).toMatch(/^[0-9a-f]{64}$/);
		});

		it('does not wait for old rows locked by another transaction (SKIP LOCKED)', async () => {
			const user = await createUser('cleanup-locked');
			const locked = (await sessionLogin(user)).sessionId;
			const unlocked = (await sessionLogin(user)).sessionId;
			await age(locked, 'revoked_at', 31);
			await age(unlocked, 'revoked_at', 31);

			const locker = new Client({ connectionString: DB_URL });
			await locker.connect();
			try {
				await locker.query('BEGIN');
				await locker.query('SELECT id FROM auth_sessions WHERE id = $1 FOR UPDATE', [locked]);

				const started = Date.now();
				const login = await Promise.race([
					sessionLogin(user),
					sleep(5000).then(() => {
						throw new Error('login blocked by a locked stale session');
					}),
				]);
				expect(login.sessionId).toEqual(expect.any(String));
				expect(Date.now() - started).toBeLessThan(3000);
				expect(await exists(locked)).toBe(true);
				expect(await exists(unlocked)).toBe(false);
			} finally {
				await locker.query('COMMIT');
				await locker.end();
			}

			await sessionLogin(user);
			expect(await exists(locked)).toBe(false);
		});
	});

	describe('Password change', () => {
		it('24. revokes every session of the target user only, atomically with the new password', async () => {
			const admin = await createUser('pw-admin', { roles: ['admin'] });
			const target = await createUser('pw-target');
			const bystander = await createUser('pw-bystander');
			const adminLogin = await sessionLogin(admin);
			const targetA = await sessionLogin(target);
			const targetB = await sessionLogin(target);
			const bystanderLogin = await sessionLogin(bystander);

			const response = await http()
				.patch(`${API}/auth/users/${target.id}/password`)
				.set('Authorization', `Bearer ${adminLogin.accessToken}`)
				.send({ password: 'NewPassw0rd' });
			expect(response.status).toBe(200);
			expect(response.body).toEqual({ ok: true, message: 'Password updated successfully' });

			for (const login of [targetA, targetB]) {
				expect((await sessionRow(login.sessionId)).revoked_reason).toBe('PASSWORD_CHANGED');
				expect((await validate(login.accessToken)).status).toBe(401);
				expect((await refresh(login.refreshToken)).status).toBe(401);
			}
			expect((await validate(adminLogin.accessToken)).status).toBe(200);
			expect((await validate(bystanderLogin.accessToken)).status).toBe(200);
			/// Ninguna credencial previa del usuario sobrevive al cambio: solo existen sesiones.
			expectLegacyRejected(await validate(legacyToken(target.id)));

			expect((await http().post(`${API}/auth/session/login`).send({ email: target.email, password: PASSWORD })).status).toBe(401);
			expect((await http().post(`${API}/auth/session/login`).send({ email: target.email, password: 'NewPassw0rd' })).status).toBe(201);

			/// Solo admin global: un usuario comun recibe 403 y no revoca nada.
			const forbidden = await http()
				.patch(`${API}/auth/users/${bystander.id}/password`)
				.set('Authorization', `Bearer ${bystanderLogin.accessToken}`)
				.send({ password: 'NewPassw0rd' });
			expect(forbidden.status).toBe(403);
			expect((await validate(bystanderLogin.accessToken)).status).toBe(200);
		});
	});

	describe('Tenant access with session tokens', () => {
		it('30. organization routes keep validating Membership ACTIVE, SUSPENDED and absent', async () => {
			const owner = await createUser('tenant-owner');
			const suspended = await createUser('tenant-suspended');
			const outsider = await createUser('tenant-outsider');
			const ownerLogin = await sessionLogin(owner);

			const created = await http().post(`${API}/organizations`).set('Authorization', `Bearer ${ownerLogin.accessToken}`).send({ name: 'P38 Org' });
			expect(created.status).toBe(201);
			const organizationId = created.body.id ?? created.body.organization?.id;
			expect(organizationId).toEqual(expect.any(String));

			await dataSource.getRepository(Membership).save({
				user: { id: suspended.id },
				organization: { id: organizationId },
				role: OrganizationRole.ADMIN,
				status: MembershipStatus.SUSPENDED,
			});

			const suspendedLogin = await sessionLogin(suspended);
			const outsiderLogin = await sessionLogin(outsider);
			const get = (token: string) => http().get(`${API}/organizations/${organizationId}`).set('Authorization', `Bearer ${token}`);

			expect((await get(ownerLogin.accessToken)).status).toBe(200);
			expect((await get(suspendedLogin.accessToken)).status).toBe(403);
			expect((await get(outsiderLogin.accessToken)).status).toBe(403);

			const context = await http().get(`${API}/me/context`).set('Authorization', `Bearer ${ownerLogin.accessToken}`);
			expect(context.status).toBe(200);
			expect(JSON.stringify(context.body)).toContain(organizationId);
		});
	});

	describe('Invitations with session tokens', () => {
		it('P41-16. OWNER invites by userId; the invited user accepts only with a session of their own', async () => {
			const owner = await createUser('invite-owner');
			const invited = await createUser('invite-target');
			const outsider = await createUser('invite-outsider');
			const ownerLogin = await sessionLogin(owner);
			const invitedLogin = await sessionLogin(invited);
			const outsiderLogin = await sessionLogin(outsider);
			const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

			const created = await http().post(`${API}/organizations`).set(auth(ownerLogin.accessToken)).send({ name: 'P41 Invitations' });
			const organizationId = created.body.id ?? created.body.organization?.id;

			/// OWNER no se puede asignar por invitacion; un no miembro no puede invitar.
			expect((await http().post(`${API}/organizations/${organizationId}/invitations`).set(auth(ownerLogin.accessToken)).send({ userId: invited.id, role: 'OWNER' })).status).toBe(400);
			expect((await http().post(`${API}/organizations/${organizationId}/invitations`).set(auth(outsiderLogin.accessToken)).send({ userId: invited.id, role: 'MEMBER' })).status).toBe(403);
			expectLegacyRejected(await http().post(`${API}/organizations/${organizationId}/invitations`).set(auth(legacyToken(owner.id))).send({ userId: invited.id, role: 'MEMBER' }));

			const invitation = await http().post(`${API}/organizations/${organizationId}/invitations`).set(auth(ownerLogin.accessToken)).send({ userId: invited.id, role: 'DEVELOPER' });
			expect(invitation.status).toBe(201);
			const invitationToken: string = invitation.body.token;
			expect(invitationToken).toEqual(expect.any(String));

			const pending = await http().get(`${API}/organization-invitations/me`).set(auth(invitedLogin.accessToken));
			expect(pending.status).toBe(200);
			expect(JSON.stringify(pending.body)).toContain(organizationId);

			/// El JWT antiguo del invitado no acepta, y otro usuario con sesion tampoco.
			expectLegacyRejected(await http().post(`${API}/organization-invitations/${invitationToken}/accept`).set(auth(legacyToken(invited.id))));
			const wrongUser = await http().post(`${API}/organization-invitations/${invitationToken}/accept`).set(auth(outsiderLogin.accessToken));
			expect([403, 404]).toContain(wrongUser.status);

			const accepted = await http().post(`${API}/organization-invitations/${invitationToken}/accept`).set(auth(invitedLogin.accessToken));
			expect([200, 201]).toContain(accepted.status);
			const membership = await dataSource.query(
				'SELECT role, status FROM memberships WHERE user_id = $1 AND organization_id = $2',
				[invited.id, organizationId],
			);
			expect(membership).toEqual([{ role: 'DEVELOPER', status: 'ACTIVE' }]);
			expect((await http().get(`${API}/organizations/${organizationId}`).set(auth(invitedLogin.accessToken))).status).toBe(200);
			expect((await http().get(`${API}/organizations/${organizationId}`).set(auth(outsiderLogin.accessToken))).status).toBe(403);
		});
	});

	describe('Admin endpoints with session tokens', () => {
		it('P41-22. global admin routes keep requiring role admin; other users get 403 and legacy or revoked tokens 401', async () => {
			const admin = await createUser('admin-routes', { roles: ['admin'] });
			const regular = await createUser('admin-routes-regular');
			const target = await createUser('admin-routes-target');
			const adminLogin = await sessionLogin(admin);
			const regularLogin = await sessionLogin(regular);
			const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

			const list = await http().get(`${API}/auth/users`).set(auth(adminLogin.accessToken));
			expect(list.status).toBe(200);
			expect(Array.isArray(list.body)).toBe(true);
			expect(JSON.stringify(list.body)).not.toMatch(/password|\$2[aby]\$|refresh_token|token/i);
			expect((await http().get(`${API}/auth/private3`).set(auth(adminLogin.accessToken))).status).toBe(200);
			const roles = await http().patch(`${API}/auth/users/${target.id}/roles`).set(auth(adminLogin.accessToken)).send({ roles: ['user', 'developer'] });
			expect(roles.status).toBe(200);
			expect(roles.body.roles).toEqual(['user', 'developer']);

			for (const pending of [
				http().get(`${API}/auth/users`),
				http().get(`${API}/auth/private3`),
				http().patch(`${API}/auth/users/${target.id}/roles`).send({ roles: ['admin'] }),
				http().patch(`${API}/auth/users/${target.id}/password`).send({ password: 'NewPassw0rd' }),
			]) {
				expect((await pending.set(auth(regularLogin.accessToken))).status).toBe(403);
			}
			expect((await dataSource.query('SELECT roles FROM users WHERE id = $1', [target.id]))[0].roles).toEqual(['user', 'developer']);
			expect((await http().get(`${API}/auth/users`)).status).toBe(401);

			/// Con la sesion del admin revocada, sus permisos globales dejan de servir.
			await http().post(`${API}/auth/logout`).set(auth(adminLogin.accessToken)).expect(201);
			expectTokenRejected(await http().get(`${API}/auth/users`).set(auth(adminLogin.accessToken)));
		});
	});

	describe('Entity serialization', () => {
		it('never serializes token hashes even if the entity is returned', async () => {
			const user = await createUser('serialize');
			const login = await sessionLogin(user);
			const entity = await dataSource
				.getRepository(AuthSession)
				.createQueryBuilder('s')
				.addSelect(['s.refreshTokenHash', 's.previousRefreshTokenHash'])
				.where('s.id = :id', { id: login.sessionId })
				.getOneOrFail();
			expect(entity.refreshTokenHash).toBe(hashRefreshToken(login.refreshToken));
			const json = JSON.stringify(entity);
			expect(json).not.toContain(entity.refreshTokenHash);
			expect(json).not.toMatch(/refreshTokenHash|previousRefreshTokenHash/);

			const defaultSelect = await dataSource.getRepository(AuthSession).findOneByOrFail({ id: login.sessionId });
			expect(defaultSelect.refreshTokenHash).toBeUndefined();
		});
	});

	describe('Logs', () => {
		it('31. no access token, refresh token or refresh token hash appears in the captured logs', () => {
			const logs = capturedLogs.join('');
			/// La reutilizacion se registro (sin el token).
			expect(logs).toContain('Refresh token reuse');
			for (const secret of issuedSecrets) {
				expect(logs.includes(secret)).toBe(false);
			}
			expect(logs).not.toMatch(/tfrt_[A-Za-z0-9_-]{10,}/);
			expect(logs).not.toMatch(/eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\./);
			expect(issuedSecrets.size).toBeGreaterThan(50);
		});
	});
});
