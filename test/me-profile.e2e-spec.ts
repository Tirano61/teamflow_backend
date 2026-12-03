/**
 * Integracion de `GET/PATCH /me/profile` y `POST /me/password` (Prompt 47) contra un PostgreSQL REAL y
 * AISLADO.
 *
 * Requiere `AUTH_SESSIONS_TEST_DATABASE_URL` apuntando a una base local descartable (por ejemplo
 * `postgres://user:pass@localhost:5432/teamflow_sessions_test`). La base se recrea (`dropSchema`), igual
 * que en las demas suites que usan la variable: correrlas de a una (`--runInBand`). Sin la variable la
 * suite se omite; con un host que no sea local, falla sin conectarse: nunca corre contra Neon. No lee
 * `.env`, no inicializa Firebase ni envia push o emails.
 *
 *   AUTH_SESSIONS_TEST_DATABASE_URL=postgres://... npx jest --config test/jest-e2e.json test/me-profile
 */
import { ConsoleLogger, INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ThrottlerStorage } from '@nestjs/throttler';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import { join } from 'path';
import * as jwt from 'jsonwebtoken';
import { Client } from 'pg';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { AuthModule } from '../src/auth/auth.module';
import { User } from '../src/auth/entities/user.entity';
import { hashPassword } from '../src/auth/helpers/password-hashing';
import { hashRefreshToken } from '../src/auth/helpers/refresh-token';
import { AuthSessionsService } from '../src/auth/services/auth-sessions.service';
import { AuthSessionRevokedReason } from '../src/auth/enums/auth-session.enums';
import { GlobalHttpExceptionFilter } from '../src/filters/global-http-exception.filter';
import { MeModule } from '../src/me/me.module';
import { Membership } from '../src/memberships/entities/membership.entity';
import { MembershipStatus } from '../src/memberships/enums/membership-status.enum';
import { OrganizationRole } from '../src/memberships/enums/organization-role.enum';
import { OrganizationsModule } from '../src/organizations/organizations.module';

const DB_URL = process.env.AUTH_SESSIONS_TEST_DATABASE_URL;
const describeWithDb = DB_URL ? describe : describe.skip;

const JWT_SECRET = `p47-test-secret-${randomUUID()}`;
const PASSWORD = 'Passw0rdP47';
const API = '/api/v1';
const ERROR_KEYS = ['statusCode', 'error', 'message', 'timestamp', 'path'];
const PROFILE_KEYS = ['id', 'email', 'fullName', 'createdAt'];

const CURRENT_PASSWORD_NOT_VALID = 'Current password is not valid';
const NEW_PASSWORD_MUST_DIFFER = 'New password must be different from the current password';
const PASSWORD_CHANGED = 'Password changed successfully. Sign in again with the new password';

jest.setTimeout(90_000);

function assertLocalDatabase(url: string): void {
	const { hostname } = new URL(url);
	if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname)) {
		throw new Error(`Refusing to run destructive tests against non-local host "${hostname}"`);
	}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describeWithDb('Me profile and own password change (integration, isolated PostgreSQL)', () => {
	let app: INestApplication;
	let baseUrl: string;
	let dataSource: DataSource;
	let sessions: AuthSessionsService;
	let throttlerStorage: { storage: Map<string, unknown>; hitExpirations?: Map<string, unknown> };

	/// Todo secreto usado o emitido en la suite; al final se verifica que nada aparezca en los logs.
	const secrets = new Set<string>();
	const capturedLogs: string[] = [];
	/// Cuerpos de todas las respuestas de /me: ninguno debe contener contraseñas, hashes ni tokens.
	const meResponses: string[] = [];
	const originalStdout = process.stdout.write.bind(process.stdout);
	const originalStderr = process.stderr.write.bind(process.stderr);

	const http = () => request(baseUrl);

	interface TestUser {
		id: string;
		email: string;
		password: string;
	}

	interface Login {
		accessToken: string;
		refreshToken: string;
		sessionId: string;
	}

	function newPassword(label: string): string {
		const value = `N3w${label.replace(/[^A-Za-z]/g, '')}${randomUUID().slice(0, 6)}`;
		secrets.add(value);
		return value;
	}

	async function createUser(label: string, password = PASSWORD): Promise<TestUser> {
		const email = `${label}-${randomUUID().slice(0, 8)}@p47.test`;
		const repository = dataSource.getRepository(User);
		const user = await repository.save(
			repository.create({ email, password: await hashPassword(password), fullName: `P47 ${label}` }),
		);
		secrets.add(password);
		return { id: user.id, email, password };
	}

	function track(login: Login): Login {
		secrets.add(login.accessToken);
		secrets.add(login.refreshToken);
		secrets.add(hashRefreshToken(login.refreshToken));
		return login;
	}

	async function login(user: TestUser, password = user.password): Promise<Login> {
		const response = await http().post(`${API}/auth/session/login`).send({ email: user.email, password });
		expect(response.status).toBe(201);
		return track(response.body);
	}

	/// Sesion creada por el servicio (mismo codigo que el login) sin consumir el rate limiting de login.
	async function newSession(user: TestUser): Promise<Login> {
		return track(await sessions.createSession(user.id, undefined));
	}

	const loginStatus = async (user: TestUser, password: string) => {
		const response = await http().post(`${API}/auth/session/login`).send({ email: user.email, password });
		if (response.status === 201) track(response.body);
		return response.status;
	};

	async function refresh(refreshToken: string) {
		const response = await http().post(`${API}/auth/refresh`).send({ refreshToken });
		if (response.status === 200) track(response.body);
		return response;
	}

	const record = (response: request.Response) => {
		meResponses.push(JSON.stringify(response.body ?? null));
		return response;
	};

	const getProfile = async (token?: string) => {
		const req = http().get(`${API}/me/profile`);
		if (token) req.set('Authorization', `Bearer ${token}`);
		return record(await req);
	};

	const patchProfile = async (token: string | undefined, body?: unknown) => {
		const req = http().patch(`${API}/me/profile`);
		if (token) req.set('Authorization', `Bearer ${token}`);
		if (body !== undefined) void req.send(body as object);
		return record(await req);
	};

	const changePassword = async (token: string | undefined, body?: unknown) => {
		const req = http().post(`${API}/me/password`);
		if (token) req.set('Authorization', `Bearer ${token}`);
		if (body !== undefined) void req.send(body as object);
		return record(await req);
	};

	/// supertest no envia la request hasta `.then()`: esto la inicia ya, para que quede bloqueada.
	const start = (run: () => Promise<request.Response>) =>
		new Promise<request.Response>((resolve, reject) => run().then(resolve, reject));

	const validate = (token: string) =>
		http().get(`${API}/auth/validate`).set('Authorization', `Bearer ${token}`);

	async function userRow(userId: string) {
		const rows = await dataSource.query(
			'SELECT id, email, password, "fullName", roles, "isActive", created_at, updated_at FROM users WHERE id = $1',
			[userId],
		);
		const row = rows[0];
		secrets.add(row.password);
		return row;
	}

	async function sessionRow(sessionId: string) {
		const rows = await dataSource.query(
			'SELECT id, user_id, revoked_at, revoked_reason FROM auth_sessions WHERE id = $1',
			[sessionId],
		);
		return rows[0];
	}

	async function activeSessionCount(userId: string): Promise<number> {
		const rows = await dataSource.query(
			`SELECT count(*)::int AS c FROM auth_sessions
			WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now() AND absolute_expires_at > now()`,
			[userId],
		);
		return rows[0].c;
	}

	async function insertDevice(userId: string, sessionId: string | null): Promise<string> {
		const token = `fcm-p47-${randomUUID()}`;
		await dataSource.query(
			`INSERT INTO user_devices (user_id, session_id, fcm_token, platform, last_seen_at)
			VALUES ($1, $2, $3, 'ANDROID', now())`,
			[userId, sessionId, token],
		);
		return token;
	}

	async function deviceExists(token: string): Promise<boolean> {
		const rows = await dataSource.query('SELECT 1 FROM user_devices WHERE fcm_token = $1', [token]);
		return rows.length > 0;
	}

	function resetRateLimits(): void {
		throttlerStorage.storage.clear();
		throttlerStorage.hitExpirations?.clear();
	}

	/// JWT con el formato antiguo (`{ id, iat }`, sin `kid` ni expiracion). Solo para comprobar el rechazo.
	function legacyToken(userId: string): string {
		const token = jwt.sign({ id: userId }, JWT_SECRET, { algorithm: 'HS256' });
		secrets.add(token);
		return token;
	}

	const expectErrorBody = (response: request.Response, status: number, message?: string) => {
		expect(response.status).toBe(status);
		expect(Object.keys(response.body).sort()).toEqual([...ERROR_KEYS].sort());
		if (message !== undefined) expect(response.body.message).toBe(message);
	};

	beforeAll(async () => {
		assertLocalDatabase(DB_URL!);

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

	beforeEach(() => resetRateLimits());

	afterAll(async () => {
		await app?.close();
		process.stdout.write = originalStdout;
		process.stderr.write = originalStderr;
	});

	describe('GET /me/profile', () => {
		it('1. returns only id, email, fullName and createdAt of the authenticated user', async () => {
			const user = await createUser('profile-get');
			const other = await createUser('profile-other');
			const session = await login(user);

			const response = await getProfile(session.accessToken);
			expect(response.status).toBe(200);
			expect(Object.keys(response.body).sort()).toEqual([...PROFILE_KEYS].sort());
			const row = await userRow(user.id);
			expect(response.body).toEqual({
				id: user.id,
				email: user.email,
				fullName: 'P47 profile-get',
				createdAt: row.created_at.toISOString(),
			});
			expect(JSON.stringify(response.body)).not.toContain(other.id);

			/// Un userId en la query no cambia la identidad: sale del Access Token.
			const withQuery = await record(
				await http().get(`${API}/me/profile?userId=${other.id}`).set('Authorization', `Bearer ${session.accessToken}`),
			);
			expect(withQuery.status).toBe(200);
			expect(withQuery.body.id).toBe(user.id);
		});

		it('2. requires a valid session: no token, legacy JWT and revoked session answer 401', async () => {
			const user = await createUser('profile-unauth');
			const session = await newSession(user);

			expectErrorBody(await getProfile(), 401);
			expectErrorBody(await getProfile(legacyToken(user.id)), 401);
			await sessions.revokeSession(user.id, session.sessionId, AuthSessionRevokedReason.LOGOUT);
			expectErrorBody(await getProfile(session.accessToken), 401, 'Token not valid');
		});
	});

	describe('PATCH /me/profile', () => {
		it('3. updates the trimmed fullName of the authenticated user only', async () => {
			const user = await createUser('profile-patch');
			const bystander = await createUser('profile-bystander');
			const session = await newSession(user);
			const before = await userRow(user.id);
			const bystanderBefore = await userRow(bystander.id);
			await sleep(5);

			const response = await patchProfile(session.accessToken, { fullName: '  Ana  María Pérez  ' });
			expect(response.status).toBe(200);
			expect(response.body).toEqual({
				id: user.id,
				email: user.email,
				fullName: 'Ana  María Pérez',
				createdAt: before.created_at.toISOString(),
			});

			const after = await userRow(user.id);
			expect(after.fullName).toBe('Ana  María Pérez');
			expect(after.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime());
			expect(after.email).toBe(before.email);
			expect(after.password).toBe(before.password);
			expect(after.roles).toEqual(before.roles);
			expect(after.isActive).toBe(true);
			expect(await userRow(bystander.id)).toEqual(bystanderBefore);

			const profile = await getProfile(session.accessToken);
			expect(profile.body.fullName).toBe('Ana  María Pérez');

			/// 100 caracteres es el maximo aceptado.
			const longest = 'N'.repeat(100);
			expect((await patchProfile(session.accessToken, { fullName: longest })).body.fullName).toBe(longest);
		});

		it('4. rejects invalid names with 400 and changes nothing', async () => {
			const user = await createUser('profile-invalid');
			const session = await newSession(user);
			const before = await userRow(user.id);

			const invalid: unknown[] = [
				{ fullName: '' },
				{ fullName: '    ' },
				{ fullName: null },
				{ fullName: 123 },
				{ fullName: ['Ana'] },
				{ fullName: 'N'.repeat(101) },
				{ fullName: 'Ana\nPérez' },
				{ fullName: 'Ana\u0000' },
			];
			for (const body of invalid) {
				const response = await patchProfile(session.accessToken, body);
				expectErrorBody(response, 400);
			}

			/// Body sin campos editables (vacio o ausente).
			expectErrorBody(await patchProfile(session.accessToken, {}), 400, 'At least one profile field must be provided');
			expectErrorBody(await patchProfile(session.accessToken), 400);

			expect(await userRow(user.id)).toEqual(before);
		});

		it('5. rejects fields that are not editable (id, email, password, roles, isActive, organizations)', async () => {
			const user = await createUser('profile-forbidden');
			const other = await createUser('profile-forbidden-other');
			const session = await newSession(user);
			const before = await userRow(user.id);

			const forbidden: Record<string, unknown>[] = [
				{ id: other.id },
				{ email: 'hijack@p47.test' },
				{ password: 'Hijack123' },
				{ roles: ['admin'] },
				{ isActive: false },
				{ memberships: [] },
				{ organizations: [] },
				{ organizationId: randomUUID() },
				{ userId: other.id },
			];
			for (const extra of forbidden) {
				const response = await patchProfile(session.accessToken, { fullName: 'Changed', ...extra });
				expectErrorBody(response, 400);
				expect(JSON.stringify(response.body.message)).toContain('should not exist');
			}

			expect(await userRow(user.id)).toEqual(before);
			expect((await userRow(other.id)).fullName).toBe('P47 profile-forbidden-other');
			expectErrorBody(await patchProfile(undefined, { fullName: 'No auth' }), 401);
			expectErrorBody(await patchProfile(legacyToken(user.id), { fullName: 'Legacy' }), 401);
			expect(await userRow(user.id)).toEqual(before);
		});

		it('6. renaming keeps every session; the same name is a no-op', async () => {
			const user = await createUser('profile-sessions');
			const current = await newSession(user);
			const other = await newSession(user);

			expect((await patchProfile(current.accessToken, { fullName: 'Renamed' })).status).toBe(200);
			for (const session of [current, other]) {
				expect((await sessionRow(session.sessionId)).revoked_at).toBeNull();
				expect((await validate(session.accessToken)).status).toBe(200);
			}
			expect((await refresh(other.refreshToken)).status).toBe(200);

			const before = await userRow(user.id);
			await sleep(5);
			const same = await patchProfile(current.accessToken, { fullName: '  Renamed ' });
			expect(same.status).toBe(200);
			expect(same.body.fullName).toBe('Renamed');
			const after = await userRow(user.id);
			expect(after.updated_at.getTime()).toBe(before.updated_at.getTime());
			expect(await activeSessionCount(user.id)).toBe(2);
		});
	});

	describe('POST /me/password', () => {
		it('7/12/13/14/15/16/17. changes the password, revokes every session and its devices, and only the new password logs in', async () => {
			const user = await createUser('pw-ok');
			const bystander = await createUser('pw-bystander');
			const current = await login(user);
			const second = await newSession(user);
			const third = await newSession(user);
			const bystanderSession = await newSession(bystander);
			const devices = [
				await insertDevice(user.id, current.sessionId),
				await insertDevice(user.id, second.sessionId),
				await insertDevice(user.id, third.sessionId),
			];
			const historicalDevice = await insertDevice(user.id, null);
			const bystanderDevice = await insertDevice(bystander.id, bystanderSession.sessionId);
			const before = await userRow(user.id);
			const bystanderBefore = await userRow(bystander.id);
			const replacement = newPassword('ok');

			const response = await changePassword(current.accessToken, {
				currentPassword: user.password,
				newPassword: replacement,
			});

			/// 7. Confirmacion sin credenciales nuevas.
			expect(response.status).toBe(200);
			expect(response.body).toEqual({ ok: true, message: PASSWORD_CHANGED, revokedSessions: 3 });

			const after = await userRow(user.id);
			expect(after.password).not.toBe(before.password);
			expect(after.password).toMatch(/^\$2b\$10\$/);
			expect(await bcrypt.compare(replacement, after.password)).toBe(true);
			expect(await bcrypt.compare(user.password, after.password)).toBe(false);
			expect(after.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime());
			expect(after.fullName).toBe(before.fullName);
			expect(after.email).toBe(before.email);

			/// 12. Todas las sesiones revocadas, incluida la actual. Ninguna sesion nueva.
			for (const session of [current, second, third]) {
				const row = await sessionRow(session.sessionId);
				expect(row.revoked_at).not.toBeNull();
				expect(row.revoked_reason).toBe('PASSWORD_CHANGED');
			}
			expect(await activeSessionCount(user.id)).toBe(0);

			/// 13. Ningun Refresh Token renueva. 14. Ningun Access Token anterior autoriza.
			for (const session of [current, second, third]) {
				expect((await refresh(session.refreshToken)).status).toBe(401);
				expectErrorBody(await getProfile(session.accessToken), 401, 'Token not valid');
				expect((await validate(session.accessToken)).status).toBe(401);
				expectErrorBody(await changePassword(session.accessToken, { currentPassword: replacement, newPassword: newPassword('again') }), 401);
			}
			expectErrorBody(await getProfile(legacyToken(user.id)), 401);

			/// 15. Dispositivos de las sesiones revocadas eliminados; el historico sin sesion y los ajenos no.
			for (const token of devices) expect(await deviceExists(token)).toBe(false);
			expect(await deviceExists(historicalDevice)).toBe(true);
			expect(await deviceExists(bystanderDevice)).toBe(true);

			/// Otros usuarios intactos.
			expect(await userRow(bystander.id)).toEqual(bystanderBefore);
			expect((await validate(bystanderSession.accessToken)).status).toBe(200);

			/// 16/17. Solo la contraseña nueva inicia sesion.
			expect(await loginStatus(user, user.password)).toBe(401);
			const relogin = await login(user, replacement);
			expect((await getProfile(relogin.accessToken)).status).toBe(200);
		});

		it('8. a wrong current password answers 400 and changes neither the password nor the sessions', async () => {
			const user = await createUser('pw-wrong');
			const current = await newSession(user);
			const device = await insertDevice(user.id, current.sessionId);
			const before = await userRow(user.id);

			const response = await changePassword(current.accessToken, {
				currentPassword: 'WrongPassw0rd',
				newPassword: newPassword('wrong'),
			});
			expectErrorBody(response, 400, CURRENT_PASSWORD_NOT_VALID);

			expect(await userRow(user.id)).toEqual(before);
			expect((await sessionRow(current.sessionId)).revoked_at).toBeNull();
			expect(await deviceExists(device)).toBe(true);
			expect((await validate(current.accessToken)).status).toBe(200);
		});

		it('9. applies the registration rules to the new password and rejects malformed bodies', async () => {
			const user = await createUser('pw-invalid');
			const current = await newSession(user);
			const before = await userRow(user.id);

			const bodies: unknown[] = [
				{ currentPassword: user.password, newPassword: 'Ab1' },
				{ currentPassword: user.password, newPassword: `Ab1${'x'.repeat(48)}` },
				{ currentPassword: user.password, newPassword: 'alllowercase1' },
				{ currentPassword: user.password, newPassword: 'ALLUPPERCASE1' },
				{ currentPassword: user.password, newPassword: 'NoDigitsOrSymbols' },
				{ currentPassword: user.password, newPassword: 12345678 },
				{ currentPassword: user.password, newPassword: null },
				{ currentPassword: user.password },
				{ newPassword: 'Valid1Password' },
				{ currentPassword: '', newPassword: 'Valid1Password' },
				{ currentPassword: 'x'.repeat(129), newPassword: 'Valid1Password' },
				{ currentPassword: user.password, newPassword: 'Valid1Password', userId: randomUUID() },
				{ currentPassword: user.password, newPassword: 'Valid1Password', email: 'other@p47.test' },
			];
			for (const body of bodies) {
				resetRateLimits();
				expectErrorBody(await changePassword(current.accessToken, body), 400);
			}
			resetRateLimits();
			expectErrorBody(await changePassword(current.accessToken), 400);

			expect(await userRow(user.id)).toEqual(before);
			expect((await validate(current.accessToken)).status).toBe(200);
		});

		it('10. rejects a new password equal to the current one, also when bcrypt would treat them as equal', async () => {
			const user = await createUser('pw-same');
			const current = await newSession(user);
			const before = await userRow(user.id);

			expectErrorBody(
				await changePassword(current.accessToken, { currentPassword: user.password, newPassword: user.password }),
				400,
				NEW_PASSWORD_MUST_DIFFER,
			);

			/// bcrypt solo usa 72 bytes: una contraseña de 75 bytes y otra que solo agrega un caracter al
			/// final son la misma clave.
			const longPassword = `Aa1${'😀'.repeat(18)}`;
			const longUser = await createUser('pw-same-long', longPassword);
			const longSession = await newSession(longUser);
			const longBefore = await userRow(longUser.id);
			expectErrorBody(
				await changePassword(longSession.accessToken, { currentPassword: longPassword, newPassword: `${longPassword}X` }),
				400,
				NEW_PASSWORD_MUST_DIFFER,
			);

			expect(await userRow(user.id)).toEqual(before);
			expect(await userRow(longUser.id)).toEqual(longBefore);
			expect((await validate(current.accessToken)).status).toBe(200);
			expect((await validate(longSession.accessToken)).status).toBe(200);
		});

		it('11. only the authenticated user password changes; there is no way to target another user', async () => {
			const user = await createUser('pw-self');
			const victim = await createUser('pw-victim', 'Victim0Passw0rd');
			const current = await newSession(user);
			const victimSession = await newSession(victim);
			const victimBefore = await userRow(victim.id);

			/// Con la contraseña de la victima como "actual": se compara con la del usuario autenticado.
			expectErrorBody(
				await changePassword(current.accessToken, { currentPassword: victim.password, newPassword: newPassword('victim') }),
				400,
				CURRENT_PASSWORD_NOT_VALID,
			);
			/// Un userId en el body o en la query no se acepta o no se usa.
			resetRateLimits();
			expectErrorBody(await changePassword(current.accessToken, { userId: victim.id, currentPassword: user.password, newPassword: newPassword('victim') }), 400);
			resetRateLimits();
			const replacement = newPassword('self');
			const response = await record(
				await http()
					.post(`${API}/me/password?userId=${victim.id}`)
					.set('Authorization', `Bearer ${current.accessToken}`)
					.send({ currentPassword: user.password, newPassword: replacement }),
			);
			expect(response.status).toBe(200);

			expect(await userRow(victim.id)).toEqual(victimBefore);
			expect((await validate(victimSession.accessToken)).status).toBe(200);
			expect(await bcrypt.compare(replacement, (await userRow(user.id)).password)).toBe(true);
		});

		it('requires a valid session: no token, legacy JWT and revoked session answer 401 and change nothing', async () => {
			const user = await createUser('pw-unauth');
			const session = await newSession(user);
			const before = await userRow(user.id);
			const body = { currentPassword: user.password, newPassword: newPassword('unauth') };

			expectErrorBody(await changePassword(undefined, body), 401);
			expectErrorBody(await changePassword(legacyToken(user.id), body), 401);
			await sessions.revokeSession(user.id, session.sessionId, AuthSessionRevokedReason.LOGOUT);
			expectErrorBody(await changePassword(session.accessToken, body), 401, 'Token not valid');

			expect(await userRow(user.id)).toEqual(before);
		});

		it('23. keeps organizations and memberships', async () => {
			const owner = await createUser('pw-org-owner');
			const member = await createUser('pw-org-member');
			const ownerSession = await newSession(owner);
			const created = await http().post(`${API}/organizations`).set('Authorization', `Bearer ${ownerSession.accessToken}`).send({ name: 'P47 Org' });
			expect(created.status).toBe(201);
			const organizationId = created.body.id ?? created.body.organization?.id;
			expect(organizationId).toEqual(expect.any(String));
			await dataSource.getRepository(Membership).save({
				user: { id: member.id },
				organization: { id: organizationId },
				role: OrganizationRole.DEVELOPER,
				status: MembershipStatus.ACTIVE,
			});
			const snapshot = () =>
				dataSource.query(
					`SELECT m.id, m.user_id, m.organization_id, m.role, m.status, o.name
					FROM memberships m JOIN organizations o ON o.id = m.organization_id
					WHERE o.id = $1 ORDER BY m.id`,
					[organizationId],
				);
			const before = await snapshot();
			expect(before).toHaveLength(2);

			const replacement = newPassword('org');
			expect((await changePassword(ownerSession.accessToken, { currentPassword: owner.password, newPassword: replacement })).status).toBe(200);

			expect(await snapshot()).toEqual(before);
			const relogin = await login(owner, replacement);
			const context = await http().get(`${API}/me/context`).set('Authorization', `Bearer ${relogin.accessToken}`);
			expect(context.status).toBe(200);
			expect(context.body.organizations.map((o: { id: string }) => o.id)).toContain(organizationId);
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
			await locker.query('ROLLBACK').catch(() => undefined);
			await locker.end();
			await observer.end();
		});

		async function waitForBlockedStatements(pattern: string, expected: number) {
			for (let i = 0; i < 200; i++) {
				const { rows } = await observer.query(
					`SELECT count(*)::int AS c FROM pg_stat_activity
					WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE $1`,
					[pattern],
				);
				if (rows[0].c >= expected) return rows[0].c;
				await sleep(50);
			}
			const { rows: activity } = await observer.query(
				`SELECT state, wait_event_type, wait_event, left(query, 80) AS q FROM pg_stat_activity WHERE datname = current_database()`,
			);
			throw new Error(`Expected ${expected} statements blocked on ${pattern}: ${JSON.stringify(activity)}`);
		}

		const UPDATE_USERS = '%UPDATE "users"%';
		const REVOKE = '%UPDATE auth_sessions SET revoked_at%';
		const ROTATE = '%UPDATE auth_sessions AS s%';
		const LOGIN_INSERT = '%WITH stale AS%';

		it('18. a refresh racing the password change never leaves a usable session', async () => {
			for (const order of ['refresh-first', 'change-first']) {
				resetRateLimits();
				const user = await createUser(`race-refresh-${order}`);
				const current = await newSession(user);
				const other = await newSession(user);
				const replacement = newPassword(order);

				await locker.query('BEGIN');
				await locker.query('SELECT id FROM auth_sessions WHERE id = $1 FOR UPDATE', [other.sessionId]);

				const startChange = () =>
					start(() => changePassword(current.accessToken, { currentPassword: user.password, newPassword: replacement }));
				let refreshPromise: Promise<request.Response>;
				let changePromise: Promise<request.Response>;
				if (order === 'refresh-first') {
					refreshPromise = start(() => refresh(other.refreshToken));
					await waitForBlockedStatements(ROTATE, 1);
					changePromise = startChange();
					await waitForBlockedStatements(REVOKE, 1);
				} else {
					changePromise = startChange();
					await waitForBlockedStatements(REVOKE, 1);
					refreshPromise = start(() => refresh(other.refreshToken));
					await waitForBlockedStatements(ROTATE, 1);
				}
				await locker.query('COMMIT');
				const [refreshResponse, changeResponse] = await Promise.all([refreshPromise, changePromise]);

				expect(changeResponse.status).toBe(200);
				expect(changeResponse.body.revokedSessions).toBe(2);
				if (order === 'refresh-first') expect(refreshResponse.status).toBe(200);
				else expect(refreshResponse.status).toBe(401);

				if (refreshResponse.status === 200) {
					/// Las credenciales emitidas por el refresh que gano ya no sirven.
					expect((await validate(refreshResponse.body.accessToken)).status).toBe(401);
					expect((await refresh(refreshResponse.body.refreshToken)).status).toBe(401);
				}
				/// Intento de refresh despues de la revocacion.
				expect((await refresh(other.refreshToken)).status).toBe(401);
				expect((await sessionRow(other.sessionId)).revoked_reason).toBe('PASSWORD_CHANGED');
				expect(await activeSessionCount(user.id)).toBe(0);
			}
		});

		it('logout racing the password change ends with every session revoked and the new password', async () => {
			for (const order of ['logout-first', 'change-first']) {
				resetRateLimits();
				const user = await createUser(`race-logout-${order}`);
				const current = await newSession(user);
				const other = await newSession(user);
				const replacement = newPassword(order);

				await locker.query('BEGIN');
				await locker.query('SELECT id FROM auth_sessions WHERE id = $1 FOR UPDATE', [other.sessionId]);

				const startLogout = () =>
					start(() => http().post(`${API}/auth/logout`).set('Authorization', `Bearer ${other.accessToken}`));
				const startChange = () =>
					start(() => changePassword(current.accessToken, { currentPassword: user.password, newPassword: replacement }));
				let logoutPromise: Promise<request.Response>;
				let changePromise: Promise<request.Response>;
				if (order === 'logout-first') {
					logoutPromise = startLogout();
					await waitForBlockedStatements(REVOKE, 1);
					changePromise = startChange();
					await waitForBlockedStatements(REVOKE, 2);
				} else {
					changePromise = startChange();
					await waitForBlockedStatements(REVOKE, 1);
					logoutPromise = startLogout();
					await waitForBlockedStatements(REVOKE, 2);
				}
				await locker.query('COMMIT');
				const [logoutResponse, changeResponse] = await Promise.all([logoutPromise, changePromise]);

				expect(logoutResponse.status).toBe(201);
				expect(changeResponse.status).toBe(200);
				expect(changeResponse.body.revokedSessions).toBe(order === 'logout-first' ? 1 : 2);
				expect((await sessionRow(other.sessionId)).revoked_reason).toBe(order === 'logout-first' ? 'LOGOUT' : 'PASSWORD_CHANGED');
				expect((await sessionRow(current.sessionId)).revoked_reason).toBe('PASSWORD_CHANGED');
				expect(await activeSessionCount(user.id)).toBe(0);
				expect(await bcrypt.compare(replacement, (await userRow(user.id)).password)).toBe(true);
			}
		});

		it('19. two simultaneous changes of the same user: exactly one wins and the loser changes nothing', async () => {
			const user = await createUser('race-double');
			const sessionA = await newSession(user);
			const sessionB = await newSession(user);
			const passwordA = newPassword('double-a');
			const passwordB = newPassword('double-b');

			await locker.query('BEGIN');
			await locker.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [user.id]);
			const pending = [
				start(() => changePassword(sessionA.accessToken, { currentPassword: user.password, newPassword: passwordA })),
				start(() => changePassword(sessionB.accessToken, { currentPassword: user.password, newPassword: passwordB })),
			];
			/// Las dos verificaron la contraseña actual y esperan el lock del usuario.
			expect(await waitForBlockedStatements(UPDATE_USERS, 2)).toBe(2);
			await locker.query('COMMIT');
			const responses = await Promise.all(pending);

			const winners = responses.filter((r) => r.status === 200);
			const losers = responses.filter((r) => r.status !== 200);
			expect(winners).toHaveLength(1);
			expect(losers).toHaveLength(1);
			/// El ganador revoco la sesion del perdedor: su request ya no esta autorizada.
			expectErrorBody(losers[0], 401, 'Token not valid');

			const winnerPassword = responses[0].status === 200 ? passwordA : passwordB;
			const loserPassword = winnerPassword === passwordA ? passwordB : passwordA;
			const hash = (await userRow(user.id)).password;
			expect(await bcrypt.compare(winnerPassword, hash)).toBe(true);
			expect(await bcrypt.compare(loserPassword, hash)).toBe(false);
			expect(await activeSessionCount(user.id)).toBe(0);
			expect(await loginStatus(user, loserPassword)).toBe(401);
			expect(await loginStatus(user, user.password)).toBe(401);
			expect(await loginStatus(user, winnerPassword)).toBe(201);
		});

		it('a password replaced while the request waited answers 409 when the session is still valid', async () => {
			const user = await createUser('race-conflict');
			const current = await newSession(user);
			const foreignHash = await hashPassword('Foreign1Password');
			secrets.add(foreignHash);

			await locker.query('BEGIN');
			await locker.query('UPDATE users SET password = $2 WHERE id = $1', [user.id, foreignHash]);
			const pending = start(() => changePassword(current.accessToken, { currentPassword: user.password, newPassword: newPassword('conflict') }));
			await waitForBlockedStatements(UPDATE_USERS, 1);
			await locker.query('COMMIT');

			expectErrorBody(await pending, 409, 'The password was changed by another request. Sign in again');
			expect((await userRow(user.id)).password).toBe(foreignHash);
			expect((await sessionRow(current.sessionId)).revoked_at).toBeNull();
		});

		it('a session revoked while the request waited answers 401 and rolls the password back', async () => {
			const user = await createUser('race-session-gone');
			const current = await newSession(user);
			const before = await userRow(user.id);

			await locker.query('BEGIN');
			await locker.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [user.id]);
			const pending = start(() => changePassword(current.accessToken, { currentPassword: user.password, newPassword: newPassword('gone') }));
			await waitForBlockedStatements(UPDATE_USERS, 1);
			await sessions.revokeSession(user.id, current.sessionId, AuthSessionRevokedReason.USER_REVOKED);
			await locker.query('COMMIT');

			expectErrorBody(await pending, 401, 'Token not valid');
			expect((await userRow(user.id)).password).toBe(before.password);
			expect(await loginStatus(user, user.password)).toBe(201);
		});

		it('a login verified with the old password does not leave a session after the change', async () => {
			/// a) El cambio ya actualizo la fila: el login espera, ve el hash nuevo y no crea la sesion.
			const user = await createUser('race-login-after');
			const newHash = await hashPassword('Replaced1Password');
			secrets.add(newHash);
			await locker.query('BEGIN');
			await locker.query('UPDATE users SET password = $2 WHERE id = $1', [user.id, newHash]);
			const pendingLogin = start(() => http().post(`${API}/auth/session/login`).send({ email: user.email, password: user.password }));
			await waitForBlockedStatements(LOGIN_INSERT, 1);
			await locker.query('COMMIT');
			const loginResponse = await pendingLogin;
			expectErrorBody(loginResponse, 401, 'Credentials are not valid');
			expect(loginResponse.body.accessToken).toBeUndefined();
			const count = await dataSource.query('SELECT count(*)::int AS c FROM auth_sessions WHERE user_id = $1', [user.id]);
			expect(count[0].c).toBe(0);

			/// b) El login inserta su sesion antes que el cambio: el cambio la revoca junto con las demas.
			resetRateLimits();
			const other = await createUser('race-login-before');
			const current = await newSession(other);
			await locker.query('BEGIN');
			await locker.query('SELECT id FROM users WHERE id = $1 FOR SHARE', [other.id]);
			const pendingChange = start(() => changePassword(current.accessToken, { currentPassword: other.password, newPassword: newPassword('before') }));
			await waitForBlockedStatements(UPDATE_USERS, 1);
			const early = await login(other);
			await locker.query('COMMIT');
			const changeResponse = await pendingChange;
			expect(changeResponse.status).toBe(200);
			expect(changeResponse.body.revokedSessions).toBe(2);
			expect((await sessionRow(early.sessionId)).revoked_reason).toBe('PASSWORD_CHANGED');
			expect((await validate(early.accessToken)).status).toBe(401);
			expect((await refresh(early.refreshToken)).status).toBe(401);
		});
	});

	describe('Failures', () => {
		it('20. a database failure inside the transaction rolls back the password, the sessions and the devices', async () => {
			const failures = [
				{ table: 'user_devices', event: 'DELETE' },
				{ table: 'auth_sessions', event: 'UPDATE' },
			];
			for (const failure of failures) {
				resetRateLimits();
				const user = await createUser(`pw-rollback-${failure.table}`);
				const current = await newSession(user);
				const other = await newSession(user);
				const device = await insertDevice(user.id, other.sessionId);
				const before = await userRow(user.id);
				const replacement = newPassword('rollback');

				await dataSource.query(`CREATE OR REPLACE FUNCTION p47_fail() RETURNS trigger LANGUAGE plpgsql AS $$
					BEGIN RAISE EXCEPTION 'p47 forced failure'; END $$`);
				await dataSource.query(
					`CREATE TRIGGER p47_fail BEFORE ${failure.event} ON ${failure.table} FOR EACH ROW EXECUTE FUNCTION p47_fail()`,
				);
				let response: request.Response;
				try {
					response = await changePassword(current.accessToken, { currentPassword: user.password, newPassword: replacement });
				} finally {
					await dataSource.query(`DROP TRIGGER p47_fail ON ${failure.table}`);
					await dataSource.query('DROP FUNCTION p47_fail()');
				}

				expectErrorBody(response, 500, 'Internal server error');
				expect(await userRow(user.id)).toEqual(before);
				expect(await activeSessionCount(user.id)).toBe(2);
				expect(await deviceExists(device)).toBe(true);
				expect((await validate(current.accessToken)).status).toBe(200);
				expect((await refresh(other.refreshToken)).status).toBe(200);
				expect(await loginStatus(user, replacement)).toBe(401);
				expect(await loginStatus(user, user.password)).toBe(201);

				/// Reintento sin fallas: funciona.
				resetRateLimits();
				expect((await changePassword(current.accessToken, { currentPassword: user.password, newPassword: replacement })).status).toBe(200);
			}
		});
	});

	describe('Rate limiting', () => {
		it('21. limits attempts per authenticated user (5 / 15 min) with 429 and Retry-After, without touching the password', async () => {
			const user = await createUser('pw-rate');
			const sessionA = await newSession(user);
			const sessionB = await newSession(user);
			const before = await userRow(user.id);

			for (let i = 0; i < 5; i++) {
				const token = i % 2 === 0 ? sessionA.accessToken : sessionB.accessToken;
				expectErrorBody(await changePassword(token, { currentPassword: `Guess${i}Passw0rd`, newPassword: newPassword('rate') }), 400, CURRENT_PASSWORD_NOT_VALID);
			}
			/// El sexto intento (aunque sea de otra sesion del mismo usuario y con la contraseña correcta) se corta.
			const limited = await changePassword(sessionB.accessToken, { currentPassword: user.password, newPassword: newPassword('rate') });
			expectErrorBody(limited, 429, 'Too many attempts, please try again later');
			expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
			expect(await userRow(user.id)).toEqual(before);
			expect(await activeSessionCount(user.id)).toBe(2);

			/// Otro usuario desde la misma IP no comparte el cupo por usuario.
			const other = await createUser('pw-rate-other');
			const otherSession = await newSession(other);
			expect((await changePassword(otherSession.accessToken, { currentPassword: other.password, newPassword: newPassword('rate-other') })).status).toBe(200);

			/// El perfil no tiene rate limiting propio.
			for (let i = 0; i < 3; i++) expect((await getProfile(sessionA.accessToken)).status).toBe(200);
		});

		it('21. limits attempts per IP (10 / 1 min) across different users', async () => {
			const users = await Promise.all(Array.from({ length: 11 }, (_, i) => createUser(`pw-rate-ip-${i}`)));
			const logins = await Promise.all(users.map((user) => newSession(user)));
			for (let i = 0; i < 10; i++) {
				expect((await changePassword(logins[i].accessToken, { currentPassword: 'Wrong1Passw0rd', newPassword: newPassword('ip') })).status).toBe(400);
			}
			expectErrorBody(
				await changePassword(logins[10].accessToken, { currentPassword: users[10].password, newPassword: newPassword('ip') }),
				429,
			);
			expect(await activeSessionCount(users[10].id)).toBe(1);
		});

		it('unauthenticated requests are rejected before counting', async () => {
			const user = await createUser('pw-rate-unauth');
			const session = await newSession(user);
			for (let i = 0; i < 12; i++) expect((await changePassword(undefined, { currentPassword: 'x', newPassword: 'y' })).status).toBe(401);
			expect((await changePassword(session.accessToken, { currentPassword: 'Wrong1Passw0rd', newPassword: newPassword('unauth') })).status).toBe(400);
		});
	});

	describe('Secrets', () => {
		it('22. no password, password hash or token appears in the responses or the captured logs', () => {
			const logs = capturedLogs.join('');
			/// La falla forzada se registro (sin parametros).
			expect(logs).toContain('p47 forced failure');
			const responses = meResponses.join('\n');
			for (const secret of secrets) {
				expect(logs.includes(secret)).toBe(false);
				expect(responses.includes(secret)).toBe(false);
			}
			expect(logs).not.toMatch(/\$2[aby]\$\d{2}\$/);
			expect(responses).not.toMatch(/\$2[aby]\$\d{2}\$/);
			expect(responses).not.toMatch(/tfrt_|eyJ[A-Za-z0-9_-]{4,}\./);
			expect(responses).not.toMatch(/"password"|accessToken|refreshToken/);
			expect(logs).not.toMatch(/tfrt_[A-Za-z0-9_-]{10,}/);
			expect(logs).not.toMatch(/eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\./);
			expect(secrets.size).toBeGreaterThan(50);
		});
	});
});
