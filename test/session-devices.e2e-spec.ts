/**
 * Integracion de dispositivos FCM y sesiones (Prompts 39 y 41) contra un PostgreSQL REAL y AISLADO.
 * Desde el Prompt 41 solo se registra con un Access Token de sesion; los registros historicos sin
 * sesion (`session_id NULL`, como los que quedaron en Neon) se insertan directamente en la base para
 * comprobar que no reciben push, que se pueden desregistrar y que nada los borra automaticamente.
 *
 * Requiere `AUTH_SESSIONS_TEST_DATABASE_URL` apuntando a una base local descartable (se recrea con
 * `dropSchema`). Sin la variable la suite se omite; con un host que no sea local falla sin
 * conectarse: nunca corre contra Neon. No lee `.env`. Firebase se reemplaza por un doble que
 * registra los mensajes y responde sin enviar nada: no sale ningun push real.
 *
 *   AUTH_SESSIONS_TEST_DATABASE_URL=postgres://... npx jest --config test/jest-e2e.json test/session-devices
 *
 * Las carreras se fuerzan con un cliente aparte que retiene locks de filas (no con mocks
 * secuenciales): cada prueba espera a ver en `pg_stat_activity` que la request del backend esta
 * bloqueada antes de liberar, asi el orden de los eventos es exactamente el que se describe.
 */
import { ConsoleLogger, INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ThrottlerStorage } from '@nestjs/throttler';
import { randomUUID } from 'crypto';
import { join } from 'path';
import * as jwt from 'jsonwebtoken';
import { Client } from 'pg';
import * as request from 'supertest';
import { DataSource, Logger as TypeOrmLogger } from 'typeorm';
import type { Message, SendResponse } from 'firebase-admin/messaging';
import { AuthModule } from '../src/auth/auth.module';
import { User } from '../src/auth/entities/user.entity';
import { hashPassword } from '../src/auth/helpers/password-hashing';
import { AuthSessionsService } from '../src/auth/services/auth-sessions.service';
import { FirebaseMessagingService } from '../src/firebase/firebase-messaging.service';
import { GlobalHttpExceptionFilter } from '../src/filters/global-http-exception.filter';
import { Membership } from '../src/memberships/entities/membership.entity';
import { MembershipStatus } from '../src/memberships/enums/membership-status.enum';
import { OrganizationRole } from '../src/memberships/enums/organization-role.enum';
import { Organization } from '../src/organizations/entities/organization.entity';
import { Discussion } from '../src/workspace/entities/discussion.entity';
import { UserDeviceService } from '../src/workspace/services/user-device.service';
import { WorkspaceNotificationService } from '../src/workspace/services/workspace-notification.service';
import { WorkspaceModule } from '../src/workspace/workspace.module';

const DB_URL = process.env.AUTH_SESSIONS_TEST_DATABASE_URL;
const describeWithDb = DB_URL ? describe : describe.skip;

const JWT_SECRET = `p39-test-secret-${randomUUID()}`;
const PASSWORD = 'Passw0rdTest';
const API = '/api/v1';

jest.setTimeout(120_000);

function assertLocalDatabase(url: string): void {
	const { hostname } = new URL(url);
	if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname)) {
		throw new Error(`Refusing to run destructive tests against non-local host "${hostname}"`);
	}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/// Registra las sentencias SQL que ejecuta TypeORM (para contar consultas por envio).
class CapturingLogger implements TypeOrmLogger {
	readonly queries: string[] = [];
	logQuery(query: string) {
		this.queries.push(query);
	}
	logQueryError() { }
	logQuerySlow() { }
	logSchemaBuild() { }
	logMigration() { }
	log() { }
}

/// Doble de Firebase: `buildMessage`/`classifyFailure` reales, `sendEachInBatches` sin red.
const sentBatches: Message[][] = [];
const failingTokens = new Map<string, string>();
const fakeFirebase = Object.assign(Object.create(FirebaseMessagingService.prototype), {
	sendEachInBatches: (messages: Message[]): Promise<SendResponse[]> => {
		sentBatches.push(messages);
		return Promise.resolve(
			messages.map((message) => {
				const token = (message as { token: string }).token;
				const code = failingTokens.get(token);
				return code
					? ({ success: false, error: { code, message: `rejected ${token}` } } as unknown as SendResponse)
					: ({ success: true, messageId: `msg-${randomUUID()}` } as SendResponse);
			}),
		);
	},
	sendToDevice: () => Promise.reject(new Error('Real push sending is not allowed in tests')),
}) as FirebaseMessagingService;

describeWithDb('FCM devices bound to sessions (integration, isolated PostgreSQL)', () => {
	let app: INestApplication;
	let baseUrl: string;
	let dataSource: DataSource;
	let sessions: AuthSessionsService;
	let devices: UserDeviceService;
	let notifications: WorkspaceNotificationService;
	let throttlerStorage: { storage: Map<string, unknown>; hitExpirations?: Map<string, unknown> };
	let blocker: Client;
	let monitor: Client;
	const sqlLogger = new CapturingLogger();

	const issuedFcmTokens = new Set<string>();
	const capturedLogs: string[] = [];
	const originalStdout = process.stdout.write.bind(process.stdout);
	const originalStderr = process.stderr.write.bind(process.stderr);

	const http = () => request(baseUrl);

	interface TestUser {
		id: string;
		email: string;
		legacyToken: string;
	}

	interface TestSession {
		accessToken: string;
		refreshToken: string;
		sessionId: string;
	}

	async function createUser(
		label: string,
		options: { roles?: string[]; isActive?: boolean } = {},
	): Promise<TestUser> {
		const email = `${label}-${randomUUID().slice(0, 8)}@p39.test`;
		const repository = dataSource.getRepository(User);
		const user = await repository.save(
			repository.create({
				email,
				password: await hashPassword(PASSWORD),
				fullName: `P39 ${label}`,
				roles: options.roles ?? ['user'],
				isActive: options.isActive ?? true,
			}),
		);
		/// JWT con el formato antiguo (`{ id, iat }`, sin `kid` ni expiracion, firmado con JWT_SECRET_KEY).
		/// Ningun endpoint lo emite: solo se usa para comprobar que se rechaza.
		const legacyToken = jwt.sign({ id: user.id }, JWT_SECRET, { algorithm: 'HS256' });
		return { id: user.id, email, legacyToken };
	}

	/// Registro historico sin sesion, como los creados con JWT antiguos antes del Prompt 41.
	async function insertHistoricalDevice(userId: string, token: string): Promise<string> {
		const rows = await dataSource.query(
			`INSERT INTO user_devices (user_id, fcm_token, platform, last_seen_at)
			VALUES ($1, $2, 'ANDROID', now() - interval '30 days') RETURNING id`,
			[userId, token],
		);
		return rows[0].id;
	}

	/// Sesion creada por el servicio (mismo codigo que `POST /auth/session/login`) para no consumir el
	/// rate limiting de login en las pruebas con muchas sesiones.
	async function newSession(user: TestUser): Promise<TestSession> {
		const credentials = await sessions.createSession(user.id, { platform: undefined });
		return credentials;
	}

	function fcm(label: string): string {
		const token = `fcm-${label}-${randomUUID()}`;
		issuedFcmTokens.add(token);
		return token;
	}

	const registerDevice = (bearer: string, token: string, extra: Record<string, unknown> = {}) =>
		http()
			.post(`${API}/workspace/devices`)
			.set('Authorization', `Bearer ${bearer}`)
			.send({ token, platform: 'ANDROID', ...extra });

	const unregisterDevice = (bearer: string, token: string) =>
		http()
			.delete(`${API}/workspace/devices`)
			.set('Authorization', `Bearer ${bearer}`)
			.send({ token });

	async function registerOk(bearer: string, token: string) {
		const response = await registerDevice(bearer, token);
		expect(response.status).toBe(201);
		return response;
	}

	async function deviceRow(token: string): Promise<{ id: string; user_id: string; session_id: string | null } | undefined> {
		const rows = await dataSource.query(
			'SELECT id, user_id, session_id FROM user_devices WHERE fcm_token = $1',
			[token],
		);
		return rows[0];
	}

	async function sessionRow(sessionId: string) {
		const rows = await dataSource.query(
			'SELECT id, user_id, revoked_at, revoked_reason FROM auth_sessions WHERE id = $1',
			[sessionId],
		);
		return rows[0];
	}

	async function expireSession(sessionId: string, mode: 'idle' | 'absolute' = 'idle') {
		if (mode === 'idle') {
			await dataSource.query(
				`UPDATE auth_sessions SET expires_at = now() - interval '1 second' WHERE id = $1`,
				[sessionId],
			);
		} else {
			await dataSource.query(
				`UPDATE auth_sessions SET expires_at = now() - interval '2 seconds',
					absolute_expires_at = now() - interval '1 second' WHERE id = $1`,
				[sessionId],
			);
		}
	}

	function clearThrottle() {
		throttlerStorage.storage.clear();
		throttlerStorage.hitExpirations?.clear();
	}

	/// Espera hasta ver `count` backends esperando un lock con una sentencia que coincide con `pattern`.
	async function waitForLockWaiters(pattern: string, count = 1): Promise<void> {
		for (let attempt = 0; attempt < 400; attempt++) {
			const { rows } = await monitor.query(
				`SELECT count(*)::int AS c FROM pg_stat_activity
				WHERE wait_event_type = 'Lock' AND query ILIKE $1 AND pid <> pg_backend_pid()`,
				[pattern],
			);
			if (rows[0].c >= count) return;
			await sleep(25);
		}
		throw new Error(`Timed out waiting for a backend blocked on: ${pattern}`);
	}

	const REGISTRATION_SQL = '%INSERT INTO public.user_devices%';
	const REVOKE_UPDATE_SQL = '%UPDATE auth_sessions%revoked_at = now()%';
	const REVOKE_DEVICES_SQL = '%DELETE FROM user_devices WHERE session_id%';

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
		delete process.env.FCM_DEVICE_STALE_AFTER_DAYS;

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
					logging: ['query'],
					logger: sqlLogger,
					extra: { max: 30 },
				}),
				AuthModule,
				WorkspaceModule,
			],
		})
			.overrideProvider(FirebaseMessagingService)
			.useValue(fakeFirebase)
			.compile();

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
		devices = app.get(UserDeviceService);
		notifications = app.get(WorkspaceNotificationService);
		throttlerStorage = app.get(ThrottlerStorage);

		blocker = new Client({ connectionString: DB_URL });
		monitor = new Client({ connectionString: DB_URL });
		await blocker.connect();
		await monitor.connect();
	});

	beforeEach(() => clearThrottle());

	afterAll(async () => {
		await blocker?.end();
		await monitor?.end();
		await app?.close();
		process.stdout.write = originalStdout;
		process.stderr.write = originalStderr;
	});

	describe('schema', () => {
		it('adds a nullable session_id with an index and a cascading FK to auth_sessions', async () => {
			const columns = await dataSource.query(
				`SELECT data_type, is_nullable FROM information_schema.columns
				WHERE table_name = 'user_devices' AND column_name = 'session_id'`,
			);
			expect(columns).toEqual([{ data_type: 'uuid', is_nullable: 'YES' }]);

			const fks = await dataSource.query(
				`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
				WHERE conrelid = 'user_devices'::regclass AND contype = 'f'`,
			);
			expect(fks.map((fk: { def: string }) => fk.def).sort()).toEqual([
				'FOREIGN KEY (session_id) REFERENCES auth_sessions(id) ON DELETE CASCADE',
				'FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE',
			]);

			const indexes = await dataSource.query(
				`SELECT indexdef FROM pg_indexes WHERE tablename = 'user_devices' AND indexname = 'IDX_user_devices_session_id'`,
			);
			expect(indexes).toHaveLength(1);
		});
	});

	describe('POST /workspace/devices', () => {
		const RESPONSE_KEYS = ['id', 'user', 'fcmToken', 'platform', 'lastSeenAt', 'createdAt', 'updatedAt'].sort();

		it('P41-18. a legacy JWT cannot register a device: 401 and nothing is written or reassigned', async () => {
			const user = await createUser('legacy-register');
			const other = await createUser('legacy-register-other');
			const otherSession = await newSession(other);
			const token = fcm('legacy');

			const response = await registerDevice(user.legacyToken, token);
			expect(response.status).toBe(401);
			/// Mismo 401 generico que un token ausente o mal firmado.
			expect(response.body.message).toBe('Unauthorized');
			expect(await deviceRow(token)).toBeUndefined();

			/// Un token ya registrado por otra sesion tampoco cambia de dueno.
			await registerOk(otherSession.accessToken, token);
			expect((await registerDevice(user.legacyToken, token)).status).toBe(401);
			expect(await deviceRow(token)).toMatchObject({ user_id: other.id, session_id: otherSession.sessionId });

			/// Sin Authorization: 401 igual que siempre.
			expect((await http().post(`${API}/workspace/devices`).send({ token: fcm('none'), platform: 'ANDROID' })).status).toBe(401);
		});

		it('2/3. a session Access Token binds the token to that session, without exposing it', async () => {
			const user = await createUser('session-register');
			const session = await newSession(user);
			const token = fcm('session');
			const response = await registerOk(session.accessToken, token);

			expect(Object.keys(response.body).sort()).toEqual(RESPONSE_KEYS);
			expect(JSON.stringify(response.body)).not.toContain(session.sessionId);
			expect(await deviceRow(token)).toMatchObject({ user_id: user.id, session_id: session.sessionId });

			/// Registro repetido: mismo registro, misma sesion.
			const again = await registerOk(session.accessToken, `  ${token}  `);
			expect(again.body.id).toBe(response.body.id);
			expect(await deviceRow(token)).toMatchObject({ session_id: session.sessionId });
		});

		it('never accepts a sessionId sent by the client', async () => {
			const user = await createUser('client-sid');
			const other = await createUser('client-sid-other');
			const otherSession = await newSession(other);
			const ownSession = await newSession(user);
			const token = fcm('client-sid');

			const response = await registerDevice(ownSession.accessToken, token, { sessionId: otherSession.sessionId });
			expect(response.status).toBe(400);
			expect(await deviceRow(token)).toBeUndefined();
		});

		it('4. reassigns a token between users, moving user and session together', async () => {
			const first = await createUser('reassign-a');
			const second = await createUser('reassign-b');
			const firstSession = await newSession(first);
			const secondSession = await newSession(second);
			const token = fcm('reassign-users');

			const created = await registerOk(firstSession.accessToken, token);
			const moved = await registerOk(secondSession.accessToken, token);
			expect(moved.body.id).toBe(created.body.id);
			expect(await deviceRow(token)).toMatchObject({ user_id: second.id, session_id: secondSession.sessionId });

			const count = await dataSource.query('SELECT count(*)::int AS c FROM user_devices WHERE fcm_token = $1', [token]);
			expect(count[0].c).toBe(1);
		});

		it('P41-17. a historical record without session moves to the session that registers it again (same row)', async () => {
			const owner = await createUser('historical-owner');
			const newOwner = await createUser('historical-new-owner');
			const ownToken = fcm('historical-own');
			const foreignToken = fcm('historical-foreign');
			const ownId = await insertHistoricalDevice(owner.id, ownToken);
			const foreignId = await insertHistoricalDevice(owner.id, foreignToken);

			const ownerSession = await newSession(owner);
			const own = await registerOk(ownerSession.accessToken, ownToken);
			expect(own.body.id).toBe(ownId);
			expect(await deviceRow(ownToken)).toMatchObject({ user_id: owner.id, session_id: ownerSession.sessionId });

			/// Otro usuario inicia sesion en ese dispositivo: el registro historico pasa a su sesion.
			const newOwnerSession = await newSession(newOwner);
			const foreign = await registerOk(newOwnerSession.accessToken, foreignToken);
			expect(foreign.body.id).toBe(foreignId);
			expect(await deviceRow(foreignToken)).toMatchObject({ user_id: newOwner.id, session_id: newOwnerSession.sessionId });
		});

		it('5. moves a token between sessions of the same user (last registration wins)', async () => {
			const user = await createUser('reassign-sessions');
			const first = await newSession(user);
			const second = await newSession(user);
			const token = fcm('reassign-sessions');

			await registerOk(first.accessToken, token);
			await registerOk(second.accessToken, token);
			expect(await deviceRow(token)).toMatchObject({ session_id: second.sessionId });

			/// La sesion anterior ya no es duena: revocarla no borra el token.
			await http().post(`${API}/auth/logout`).set('Authorization', `Bearer ${first.accessToken}`).expect(201);
			expect(await deviceRow(token)).toMatchObject({ session_id: second.sessionId });
		});

		it('6. rejects a revoked session (401) without writing, also past JwtStrategy', async () => {
			const user = await createUser('revoked-register');
			const revoked = await newSession(user);
			await sessions.revokeOwnSession(user.id, revoked.sessionId);
			const token = fcm('revoked');

			const response = await registerDevice(revoked.accessToken, token);
			expect(response.status).toBe(401);
			expect(await deviceRow(token)).toBeUndefined();

			/// Revocada despues de que JwtStrategy valido la request: el registro mismo la rechaza.
			await expect(
				devices.upsertUserDevice(
					{ token, platform: 'ANDROID' as never },
					{ userId: user.id, sessionId: revoked.sessionId },
				),
			).rejects.toMatchObject({ status: 401, message: 'Token not valid' });
			expect(await deviceRow(token)).toBeUndefined();

			/// Un token que ya existia (registro historico) tampoco se reasigna a la sesion revocada.
			await insertHistoricalDevice(user.id, token);
			await expect(
				devices.upsertUserDevice(
					{ token, platform: 'ANDROID' as never },
					{ userId: user.id, sessionId: revoked.sessionId },
				),
			).rejects.toMatchObject({ status: 401 });
			expect(await deviceRow(token)).toMatchObject({ session_id: null });
		});

		it('rejects a session that belongs to another user', async () => {
			const user = await createUser('foreign-session');
			const other = await createUser('foreign-session-owner');
			const otherSession = await newSession(other);
			const token = fcm('foreign-session');

			await expect(
				devices.upsertUserDevice(
					{ token, platform: 'ANDROID' as never },
					{ userId: user.id, sessionId: otherSession.sessionId },
				),
			).rejects.toMatchObject({ status: 401 });
			expect(await deviceRow(token)).toBeUndefined();
		});

		it('7. rejects sessions expired by inactivity or by the absolute limit', async () => {
			const user = await createUser('expired-register');
			for (const mode of ['idle', 'absolute'] as const) {
				const session = await newSession(user);
				await expireSession(session.sessionId, mode);
				const token = fcm(`expired-${mode}`);

				expect((await registerDevice(session.accessToken, token)).status).toBe(401);
				await expect(
					devices.upsertUserDevice(
						{ token, platform: 'ANDROID' as never },
						{ userId: user.id, sessionId: session.sessionId },
					),
				).rejects.toMatchObject({ status: 401 });
				expect(await deviceRow(token)).toBeUndefined();
			}
		});
	});

	/// Escenario comun: dos sesiones del usuario, un registro historico sin sesion del usuario y un tercero.
	async function scenario(label: string) {
		const user = await createUser(label);
		const other = await createUser(`${label}-other`);
		const s1 = await newSession(user);
		const s2 = await newSession(user);
		const otherSession = await newSession(other);
		const tokens = {
			s1: fcm(`${label}-s1`),
			s1b: fcm(`${label}-s1b`),
			s2: fcm(`${label}-s2`),
			legacy: fcm(`${label}-legacy`),
			other: fcm(`${label}-other`),
			otherLegacy: fcm(`${label}-other-legacy`),
		};
		await registerOk(s1.accessToken, tokens.s1);
		await registerOk(s1.accessToken, tokens.s1b);
		await registerOk(s2.accessToken, tokens.s2);
		await insertHistoricalDevice(user.id, tokens.legacy);
		await registerOk(otherSession.accessToken, tokens.other);
		await insertHistoricalDevice(other.id, tokens.otherLegacy);
		return { user, other, s1, s2, otherSession, tokens };
	}

	async function present(tokens: string[]): Promise<string[]> {
		const rows = await dataSource.query('SELECT fcm_token FROM user_devices WHERE fcm_token = ANY($1)', [tokens]);
		return rows.map((row: { fcm_token: string }) => row.fcm_token).sort();
	}

	describe('revocation removes the devices of the revoked sessions', () => {
		it('8/14/15. logout removes only the devices of its own session', async () => {
			const { user, s1, s2, tokens } = await scenario('logout');
			const response = await http().post(`${API}/auth/logout`).set('Authorization', `Bearer ${s1.accessToken}`);
			expect(response.status).toBe(201);
			expect(response.body).toEqual({ ok: true, message: 'Logout successful', userId: user.id });

			expect(await present(Object.values(tokens))).toEqual(
				[tokens.s2, tokens.legacy, tokens.other, tokens.otherLegacy].sort(),
			);
			expect((await sessionRow(s1.sessionId)).revoked_reason).toBe('LOGOUT');
			expect((await sessionRow(s2.sessionId)).revoked_at).toBeNull();
			/// La otra sesion sigue funcionando y puede registrar.
			await registerOk(s2.accessToken, fcm('logout-s2-after'));
		});

		it('9. repeated logout is safe and changes nothing else', async () => {
			const { user, s1, s2, tokens } = await scenario('logout-repeat');
			await http().post(`${API}/auth/logout`).set('Authorization', `Bearer ${s1.accessToken}`).expect(201);
			const after = await present(Object.values(tokens));

			/// Mismo Access Token (sesion ya revocada): 401 como cualquier ruta, sin cambios.
			expect((await http().post(`${API}/auth/logout`).set('Authorization', `Bearer ${s1.accessToken}`)).status).toBe(401);
			/// Con el Refresh Token de la sesion ya revocada: 201 idempotente, sin cambios.
			const byRefresh = await http().post(`${API}/auth/logout`).send({ refreshToken: s1.refreshToken });
			expect(byRefresh.status).toBe(201);
			expect(byRefresh.body).toEqual({ ok: true, message: 'Logout successful' });
			/// A nivel servicio, dos veces mas.
			await sessions.logout({ userId: user.id, sessionId: s1.sessionId }, undefined);
			await sessions.logout(undefined, s1.refreshToken);

			expect(await present(Object.values(tokens))).toEqual(after);
			expect((await sessionRow(s2.sessionId)).revoked_at).toBeNull();
		});

		it('10. contradictory credentials never remove devices of a session they do not identify', async () => {
			const { user, other, s1, s2, otherSession, tokens } = await scenario('logout-contradictory');

			/// Access Token de s1 + Refresh Token de s2 (mismo usuario): solo s1.
			await http().post(`${API}/auth/logout`).set('Authorization', `Bearer ${s1.accessToken}`).send({ refreshToken: s2.refreshToken }).expect(201);
			expect(await present([tokens.s1, tokens.s1b, tokens.s2])).toEqual([tokens.s2]);
			expect((await sessionRow(s2.sessionId)).revoked_at).toBeNull();

			/// Access Token de s2 + Refresh Token de otro usuario: solo s2; el otro intacto.
			await http().post(`${API}/auth/logout`).set('Authorization', `Bearer ${s2.accessToken}`).send({ refreshToken: otherSession.refreshToken }).expect(201);
			expect(await present([tokens.s2, tokens.other])).toEqual([tokens.other]);
			expect((await sessionRow(otherSession.sessionId)).revoked_at).toBeNull();

			/// JWT antiguo sin body: 401 y nada cambia (no identifica ninguna sesion).
			expect((await http().post(`${API}/auth/logout`).set('Authorization', `Bearer ${user.legacyToken}`)).status).toBe(401);
			expect(await present([tokens.other, tokens.legacy, tokens.otherLegacy])).toEqual([tokens.other, tokens.legacy, tokens.otherLegacy].sort());

			/// JWT antiguo + Refresh Token propio: el JWT se ignora (como cualquier Access Token invalido)
			/// y se revoca la sesion del Refresh Token; el registro historico sigue.
			const s3 = await newSession(user);
			const s3Token = fcm('contradictory-s3');
			await registerOk(s3.accessToken, s3Token);
			const legacyWithRefresh = await http().post(`${API}/auth/logout`).set('Authorization', `Bearer ${user.legacyToken}`).send({ refreshToken: s3.refreshToken });
			expect(legacyWithRefresh.status).toBe(201);
			expect(legacyWithRefresh.body).toEqual({ ok: true, message: 'Logout successful' });
			expect(await present([s3Token, tokens.legacy])).toEqual([tokens.legacy]);

			/// Solo Refresh Token (sin Access Token): la sesion del token.
			await http().post(`${API}/auth/logout`).send({ refreshToken: otherSession.refreshToken }).expect(201);
			expect(await present([tokens.other, tokens.otherLegacy])).toEqual([tokens.otherLegacy]);
			expect((await sessionRow(otherSession.sessionId)).revoked_reason).toBe('LOGOUT');
			expect(other.id).toBeDefined();
		});

		it('11/20. logout-all removes the devices of every revoked session and keeps historical ones (not deleted automatically)', async () => {
			const { s1, s2, tokens } = await scenario('logout-all');
			const response = await http().post(`${API}/auth/logout-all`).set('Authorization', `Bearer ${s1.accessToken}`);
			expect(response.status).toBe(200);
			expect(response.body).toEqual({ ok: true, revokedSessions: 2 });

			expect(await present(Object.values(tokens))).toEqual([tokens.legacy, tokens.other, tokens.otherLegacy].sort());
			expect((await sessionRow(s2.sessionId)).revoked_reason).toBe('LOGOUT_ALL');
		});

		it('11b. logout-all with a legacy JWT is rejected (401) and changes nothing', async () => {
			const { user, s1, s2, tokens } = await scenario('logout-all-legacy');
			const response = await http().post(`${API}/auth/logout-all`).set('Authorization', `Bearer ${user.legacyToken}`);
			expect(response.status).toBe(401);
			expect(await present(Object.values(tokens))).toEqual(Object.values(tokens).sort());
			expect((await sessionRow(s1.sessionId)).revoked_at).toBeNull();
			expect((await sessionRow(s2.sessionId)).revoked_at).toBeNull();
		});

		it('12. remote revocation removes the devices of that session only', async () => {
			const { s1, s2, otherSession, tokens } = await scenario('remote');
			await http().delete(`${API}/auth/sessions/${s2.sessionId}`).set('Authorization', `Bearer ${s1.accessToken}`).expect(204);
			expect(await present(Object.values(tokens))).toEqual(
				[tokens.s1, tokens.s1b, tokens.legacy, tokens.other, tokens.otherLegacy].sort(),
			);
			expect((await sessionRow(s1.sessionId)).revoked_at).toBeNull();
			await registerOk(s1.accessToken, fcm('remote-s1-after'));

			/// Sesion ajena: 404 y nada cambia.
			const foreign = await http().delete(`${API}/auth/sessions/${otherSession.sessionId}`).set('Authorization', `Bearer ${s1.accessToken}`);
			expect(foreign.status).toBe(404);
			expect(await present([tokens.other])).toEqual([tokens.other]);

			/// Repetida: 204 sin cambios.
			await http().delete(`${API}/auth/sessions/${s2.sessionId}`).set('Authorization', `Bearer ${s1.accessToken}`).expect(204);
		});

		it('13. password change removes the devices of the revoked sessions in the same transaction', async () => {
			const admin = await createUser('password-admin', { roles: ['admin'] });
			const adminSession = await newSession(admin);
			const adminToken = fcm('password-admin');
			await registerOk(adminSession.accessToken, adminToken);
			const { user, tokens } = await scenario('password');

			/// El JWT antiguo de un admin ya no sirve para la ruta administrativa.
			expect((await http().patch(`${API}/auth/users/${user.id}/password`).set('Authorization', `Bearer ${admin.legacyToken}`).send({ password: 'NuevaClave1' })).status).toBe(401);
			expect(await present(Object.values(tokens))).toEqual(Object.values(tokens).sort());

			const response = await http()
				.patch(`${API}/auth/users/${user.id}/password`)
				.set('Authorization', `Bearer ${adminSession.accessToken}`)
				.send({ password: 'NuevaClave1' });
			expect(response.status).toBe(200);
			expect(response.body).toEqual({ ok: true, message: 'Password updated successfully' });

			expect(await present([...Object.values(tokens), adminToken])).toEqual(
				[tokens.legacy, tokens.other, tokens.otherLegacy, adminToken].sort(),
			);
		});

		it('13b. a failed password transaction keeps sessions and devices', async () => {
			const user = await createUser('password-rollback');
			const session = await newSession(user);
			const token = fcm('password-rollback');
			await registerOk(session.accessToken, token);

			/// Falla el DELETE de dispositivos dentro de la transaccion (trigger temporal).
			await dataSource.query(`CREATE OR REPLACE FUNCTION p39_fail() RETURNS trigger LANGUAGE plpgsql AS $$
				BEGIN RAISE EXCEPTION 'p39 forced failure'; END $$`);
			await dataSource.query(`CREATE TRIGGER p39_fail BEFORE DELETE ON user_devices FOR EACH ROW EXECUTE FUNCTION p39_fail()`);
			try {
				await expect(sessions.revokeAllForUser(user.id, 'PASSWORD_CHANGED' as never)).rejects.toThrow('p39 forced failure');
			} finally {
				await dataSource.query('DROP TRIGGER p39_fail ON user_devices');
				await dataSource.query('DROP FUNCTION p39_fail()');
			}
			expect((await sessionRow(session.sessionId)).revoked_at).toBeNull();
			expect(await deviceRow(token)).toMatchObject({ session_id: session.sessionId });
		});

		it('purging old sessions at login deletes their devices instead of turning them into legacy ones', async () => {
			const user = await createUser('purge');
			const old = await newSession(user);
			const token = fcm('purge');
			await registerOk(old.accessToken, token);
			await dataSource.query(
				`UPDATE auth_sessions SET expires_at = now() - interval '31 days',
					absolute_expires_at = now() - interval '30 days' WHERE id = $1`,
				[old.sessionId],
			);

			await newSession(user);
			expect(await sessionRow(old.sessionId)).toBeUndefined();
			expect(await deviceRow(token)).toBeUndefined();
		});
	});

	describe('DELETE /workspace/devices', () => {
		it('P41. a legacy JWT cannot delete devices (401), not even its own historical record', async () => {
			const { user, tokens } = await scenario('delete-legacy');
			for (const token of [tokens.s1, tokens.legacy]) {
				expect((await unregisterDevice(user.legacyToken, token)).status).toBe(401);
			}
			expect(await present(Object.values(tokens))).toEqual(Object.values(tokens).sort());
		});

		it('a session deletes its own, own historical and dead-session devices, but not another active session nor foreign ones', async () => {
			const { user, s1, s2, tokens } = await scenario('delete-session');

			const forbidden = await unregisterDevice(s1.accessToken, tokens.s2);
			expect(forbidden.status).toBe(404);
			expect(forbidden.body.message).toBe('Device token not found for current user');
			expect(await deviceRow(tokens.s2)).toMatchObject({ session_id: s2.sessionId });

			expect((await unregisterDevice(s1.accessToken, tokens.s1)).status).toBe(200);
			/// Registro historico propio (`session_id NULL`): se puede desregistrar con una sesion nueva.
			expect((await unregisterDevice(s1.accessToken, tokens.legacy)).status).toBe(200);
			/// Registros de otro usuario, con o sin sesion: 404 y no se tocan.
			expect((await unregisterDevice(s1.accessToken, tokens.other)).status).toBe(404);
			const foreignHistorical = await unregisterDevice(s1.accessToken, tokens.otherLegacy);
			expect(foreignHistorical.status).toBe(404);
			expect(foreignHistorical.body.message).toBe('Device token not found for current user');
			expect(await present([tokens.otherLegacy])).toEqual([tokens.otherLegacy]);
			expect((await unregisterDevice(s1.accessToken, fcm('never-registered'))).status).toBe(404);

			/// Sesion propia vencida: su dispositivo ya no recibe push y se puede borrar.
			await expireSession(s2.sessionId);
			expect((await unregisterDevice(s1.accessToken, tokens.s2)).status).toBe(200);
			expect(await present([tokens.s1, tokens.legacy, tokens.s2, tokens.other, tokens.otherLegacy])).toEqual([tokens.other, tokens.otherLegacy].sort());
			expect(user.id).toBeDefined();
		});
	});

	describe('concurrency (real interleavings forced with row locks)', () => {
		type Kind = 'logout' | 'remote' | 'logout-all' | 'password';
		const KINDS: Kind[] = ['logout', 'remote', 'logout-all', 'password'];

		async function setup(kind: Kind) {
			const user = await createUser(`race-${kind}`);
			const target = await newSession(user);
			const actor = await newSession(user);
			const admin = kind === 'password' ? await createUser(`race-${kind}-admin`, { roles: ['admin'] }) : null;
			const adminSession = admin ? await newSession(admin) : null;

			const revoke = () => {
				switch (kind) {
					case 'logout':
						return http().post(`${API}/auth/logout`).set('Authorization', `Bearer ${target.accessToken}`);
					case 'remote':
						return http().delete(`${API}/auth/sessions/${target.sessionId}`).set('Authorization', `Bearer ${actor.accessToken}`);
					case 'logout-all':
						return http().post(`${API}/auth/logout-all`).set('Authorization', `Bearer ${actor.accessToken}`);
					case 'password':
						return http().patch(`${API}/auth/users/${user.id}/password`).set('Authorization', `Bearer ${adminSession!.accessToken}`).send({ password: 'NuevaClave1' });
				}
			};
			const expectedStatus = { logout: 201, remote: 204, 'logout-all': 200, password: 200 }[kind];
			return { user, target, actor, revoke, expectedStatus };
		}

		async function noDeviceOnRevokedSessions(): Promise<number> {
			const rows = await dataSource.query(
				`SELECT count(*)::int AS c FROM user_devices d JOIN auth_sessions s ON s.id = d.session_id
				WHERE s.revoked_at IS NOT NULL`,
			);
			return rows[0].c;
		}

		for (const kind of KINDS) {
			it(`16-19 [${kind}] registration first: the revocation waits for it and then removes the device`, async () => {
				const { user, target, revoke, expectedStatus } = await setup(kind);
				const token = fcm(`race-reg-first-${kind}`);
				/// El token ya existe (registro historico) y el cliente aparte bloquea su fila: el registro
				/// toma el lock de la sesion (FOR SHARE) y queda esperando en el ON CONFLICT.
				await insertHistoricalDevice(user.id, token);
				await blocker.query('BEGIN');
				await blocker.query('SELECT 1 FROM user_devices WHERE fcm_token = $1 FOR UPDATE', [token]);

				const registration = registerDevice(target.accessToken, token).then((r) => r);
				await waitForLockWaiters(REGISTRATION_SQL);
				const revocation = revoke().then((r) => r);
				/// La revocacion queda esperando el lock de la sesion que tiene el registro.
				await waitForLockWaiters(REVOKE_UPDATE_SQL);

				await blocker.query('ROLLBACK');
				const [registered, revoked] = await Promise.all([registration, revocation]);

				expect(registered.status).toBe(201);
				expect(revoked.status).toBe(expectedStatus);
				expect((await sessionRow(target.sessionId)).revoked_at).not.toBeNull();
				/// El registro confirmo con la sesion vigente, pero la revocacion lo borro despues.
				expect(await deviceRow(token)).toBeUndefined();
				expect(await noDeviceOnRevokedSessions()).toBe(0);
			});

			it(`16-19 [${kind}] revocation first: the registration waits and is rejected`, async () => {
				const { target, revoke, expectedStatus } = await setup(kind);
				const existing = fcm(`race-rev-first-existing-${kind}`);
				const token = fcm(`race-rev-first-${kind}`);
				await registerOk(target.accessToken, existing);

				/// La revocacion ya actualizo la sesion y queda esperando en el DELETE de dispositivos.
				await blocker.query('BEGIN');
				await blocker.query('SELECT 1 FROM user_devices WHERE fcm_token = $1 FOR UPDATE', [existing]);
				const revocation = revoke().then((r) => r);
				await waitForLockWaiters(REVOKE_DEVICES_SQL);

				/// JwtStrategy todavia ve la sesion vigente (la revocacion no confirmo): el registro
				/// llega a la base y espera el lock de la sesion.
				const registration = registerDevice(target.accessToken, token).then((r) => r);
				await waitForLockWaiters(REGISTRATION_SQL);

				await blocker.query('ROLLBACK');
				const [revoked, registered] = await Promise.all([revocation, registration]);

				expect(revoked.status).toBe(expectedStatus);
				expect(registered.status).toBe(401);
				expect(registered.body.message).toBe('Token not valid');
				expect(await deviceRow(token)).toBeUndefined();
				expect(await deviceRow(existing)).toBeUndefined();
				expect(await noDeviceOnRevokedSessions()).toBe(0);
			});
		}

		it('16-19. unsynchronised registrations and revocations never leave a device on a revoked session', async () => {
			for (let round = 0; round < 12; round++) {
				clearThrottle();
				const kind = KINDS[round % KINDS.length];
				const { target, revoke } = await setup(kind);
				const tokens = [fcm(`stress-${round}-a`), fcm(`stress-${round}-b`), fcm(`stress-${round}-c`)];
				const delays = tokens.map(() => Math.floor(Math.random() * 15));

				const results = await Promise.all([
					...tokens.map((token, index) => sleep(delays[index]).then(() => registerDevice(target.accessToken, token))),
					sleep(Math.floor(Math.random() * 15)).then(() => revoke()),
				]);
				for (const result of results.slice(0, tokens.length)) expect([201, 401]).toContain(result.status);

				expect(await present(tokens)).toEqual([]);
				expect(await noDeviceOnRevokedSessions()).toBe(0);
			}
		});

		it('20. concurrent registrations of the same token keep a single consistent row', async () => {
			const first = await createUser('race-same-token-a');
			const second = await createUser('race-same-token-b');
			const credentials = [
				{ bearer: (await newSession(first)).accessToken },
				{ bearer: (await newSession(first)).accessToken },
				{ bearer: (await newSession(first)).accessToken },
				{ bearer: (await newSession(second)).accessToken },
				{ bearer: (await newSession(second)).accessToken },
			];

			for (let round = 0; round < 15; round++) {
				const token = fcm(`race-same-token-${round}`);
				const responses = await Promise.all(credentials.map(({ bearer }) => registerDevice(bearer, token)));
				responses.forEach((response) => expect(response.status).toBe(201));

				const rows = await dataSource.query(
					`SELECT d.user_id, d.session_id, s.user_id AS session_user_id
					FROM user_devices d LEFT JOIN auth_sessions s ON s.id = d.session_id
					WHERE d.fcm_token = $1`,
					[token],
				);
				expect(rows).toHaveLength(1);
				if (rows[0].session_id) expect(rows[0].session_user_id).toBe(rows[0].user_id);
			}
		});
	});

	describe('push recipients and payloads', () => {
		let organizationId: string;
		let actor: TestUser;
		let member: TestUser;
		const t: Record<string, string> = {};

		beforeAll(async () => {
			actor = await createUser('push-actor');
			member = await createUser('push-member');
			const suspended = await createUser('push-suspended');
			const left = await createUser('push-left');
			const outsider = await createUser('push-outsider');
			const inactive = await createUser('push-inactive');

			const organization = await dataSource.getRepository(Organization).save({
				name: 'P39 Push Org',
				slug: `p39-push-${randomUUID().slice(0, 8)}`,
				createdBy: { id: actor.id },
			});
			organizationId = organization.id;
			const memberships = dataSource.getRepository(Membership);
			const join = (user: TestUser, role: OrganizationRole, status = MembershipStatus.ACTIVE) =>
				memberships.save({ user: { id: user.id }, organization: { id: organizationId }, role, status });
			await join(actor, OrganizationRole.OWNER);
			await join(member, OrganizationRole.MEMBER);
			await join(suspended, OrganizationRole.MEMBER, MembershipStatus.SUSPENDED);
			await join(left, OrganizationRole.MEMBER, MembershipStatus.LEFT);
			await join(inactive, OrganizationRole.MEMBER);

			const active = await newSession(member);
			const active2 = await newSession(member);
			const revoked = await newSession(member);
			const idle = await newSession(member);
			const absolute = await newSession(member);
			const actorSession = await newSession(actor);

			t.active = fcm('push-active');
			t.active2 = fcm('push-active-2');
			t.legacy = fcm('push-legacy');
			t.actorLegacy = fcm('push-actor-legacy');
			t.revoked = fcm('push-revoked');
			t.idle = fcm('push-idle');
			t.absolute = fcm('push-absolute');
			t.actor = fcm('push-actor');
			t.suspended = fcm('push-suspended');
			t.left = fcm('push-left');
			t.outsider = fcm('push-outsider');
			await registerOk(active.accessToken, t.active);
			await registerOk(active2.accessToken, t.active2);
			/// Registros historicos sin sesion de un miembro ACTIVE y del actor (como el `9c38236b` de Neon).
			await insertHistoricalDevice(member.id, t.legacy);
			await insertHistoricalDevice(actor.id, t.actorLegacy);
			await registerOk(revoked.accessToken, t.revoked);
			await registerOk(idle.accessToken, t.idle);
			await registerOk(absolute.accessToken, t.absolute);
			await registerOk(actorSession.accessToken, t.actor);
			/// Con sesiones vigentes: los excluye la Membership (o el usuario inactivo), no la sesion.
			await registerOk((await newSession(suspended)).accessToken, t.suspended);
			await registerOk((await newSession(left)).accessToken, t.left);
			await registerOk((await newSession(outsider)).accessToken, t.outsider);
			t.inactive = fcm('push-inactive');
			await registerOk((await newSession(inactive)).accessToken, t.inactive);
			await dataSource.query(`UPDATE users SET "isActive" = false WHERE id = $1`, [inactive.id]);

			/// Revocada por fuera de los flujos (que ya borran sus dispositivos): defensa en el envio.
			await dataSource.query(
				`UPDATE auth_sessions SET revoked_at = now(), revoked_reason = 'LOGOUT' WHERE id = $1`,
				[revoked.sessionId],
			);
			await expireSession(idle.sessionId, 'idle');
			await expireSession(absolute.sessionId, 'absolute');
		});

		afterAll(async () => {
			/// Deja la base sin el registro "huerfano" creado a proposito para la prueba de defensa.
			await dataSource.query('DELETE FROM user_devices WHERE fcm_token = $1', [t.revoked]);
		});

		it('19/21-25. recipients: ACTIVE members, actor excluded, historical (NULL) and dead sessions excluded, one query', async () => {
			const before = sqlLogger.queries.length;
			const recipients = await devices.findPushRecipientsForOrganization(organizationId, actor.id);
			const queries = sqlLogger.queries.slice(before);

			expect(recipients.map((r) => r.token).sort()).toEqual([t.active, t.active2].sort());
			recipients.forEach((recipient) => expect(recipient.userId).toBe(member.id));
			expect(queries).toHaveLength(1);
			expect(queries[0]).toMatch(/INNER JOIN "auth_sessions"/);

			/// El test push del usuario aplica el mismo filtro.
			const userDevices = await devices.findPushDevicesByUserId(member.id);
			expect(userDevices.map((d) => d.token).sort()).toEqual([t.active, t.active2].sort());
			expect(await devices.findPushDevicesByUserId(actor.id)).toEqual([{ userId: actor.id, token: t.actor }]);

			/// Si el actor fuera otro, el actor real tampoco recibe por su registro historico.
			const fromMember = await devices.findPushRecipientsForOrganization(organizationId, member.id);
			expect(fromMember.map((r) => r.token)).toEqual([t.actor]);

			/// Los registros historicos siguen en la tabla, sin cambios: excluir no es borrar.
			const historical = await dataSource.query(
				'SELECT fcm_token, session_id FROM user_devices WHERE fcm_token = ANY($1) ORDER BY fcm_token',
				[[t.legacy, t.actorLegacy]],
			);
			expect(historical).toEqual([
				{ fcm_token: t.actorLegacy, session_id: null },
				{ fcm_token: t.legacy, session_id: null },
			].sort((a, b) => a.fcm_token.localeCompare(b.fcm_token)));
		});

		async function waitForBatch(previous: number) {
			for (let attempt = 0; attempt < 200 && sentBatches.length <= previous; attempt++) await sleep(25);
			expect(sentBatches.length).toBe(previous + 1);
			return sentBatches[previous];
		}

		it('26/27. Discussion payloads keep their format and generic visible content', async () => {
			const discussionId = randomUUID();
			const discussion = { id: discussionId, organizationId } as Discussion;

			let previous = sentBatches.length;
			await notifications.notifyDiscussionCreated(discussion, { id: actor.id } as User);
			const visible = await waitForBatch(previous);
			expect(visible.map((m) => (m as { token: string }).token).sort()).toEqual([t.active, t.active2].sort());
			for (const message of visible) {
				expect(message).toEqual({
					token: (message as { token: string }).token,
					notification: { title: 'TeamFlow', body: 'Tenés una nueva notificación' },
					android: { priority: 'high' },
					data: { type: 'DISCUSSION_CREATED', organizationId, discussionId, recipientUserId: member.id },
				});
			}

			previous = sentBatches.length;
			await notifications.syncMessageUpdated(organizationId, discussionId, 'message-1', { id: actor.id } as User);
			const silent = await waitForBatch(previous);
			for (const message of silent) {
				expect(message).toEqual({
					token: (message as { token: string }).token,
					android: { priority: 'high' },
					data: { type: 'DISCUSSION_MESSAGE_UPDATED', organizationId, discussionId, messageId: 'message-1', recipientUserId: member.id },
				});
			}
		});

		it('28/30. invalid tokens are removed in one statement; no SQL per token', async () => {
			failingTokens.set(t.active2, 'messaging/registration-token-not-registered');
			const before = sqlLogger.queries.length;
			const previous = sentBatches.length;
			try {
				await notifications.notifyDiscussionMessageCreated(
					{ id: randomUUID(), organizationId } as Discussion,
					{ id: 'message-2', type: 'text' } as never,
					{ id: actor.id } as User,
				);
				await waitForBatch(previous);
				/// Sondeo con el cliente aparte: no pasa por TypeORM ni cuenta como consulta del envio.
				const exists = async () =>
					(await monitor.query('SELECT 1 FROM user_devices WHERE fcm_token = $1', [t.active2])).rowCount;
				for (let attempt = 0; attempt < 200 && (await exists()); attempt++) await sleep(25);
			} finally {
				failingTokens.clear();
			}
			const deviceQueries = sqlLogger.queries.slice(before).filter((q) => /user_devices/i.test(q));

			expect(await deviceRow(t.active2)).toBeUndefined();
			expect(await deviceRow(t.active)).toBeDefined();
			/// El registro historico no participo del envio y sigue intacto.
			expect(await deviceRow(t.legacy)).toMatchObject({ session_id: null });
			/// Una consulta de destinatarios y un DELETE de los rechazados, sin importar cuantos tokens.
			expect(deviceQueries.filter((q) => /^\s*SELECT/i.test(q))).toHaveLength(1);
			expect(deviceQueries.filter((q) => /DELETE FROM public\.user_devices/i.test(q))).toHaveLength(1);
			expect(deviceQueries).toHaveLength(2);
		});

		it('P41-19. POST /workspace/notifications/test only targets devices of live sessions (historical excluded)', async () => {
			const login = await newSession(member);
			const previous = sentBatches.length;
			const response = await http().post(`${API}/workspace/notifications/test`).set('Authorization', `Bearer ${login.accessToken}`);
			expect(response.status).toBe(201);
			expect(response.body).toMatchObject({ totalDevices: 1, successCount: 1, failureCount: 0, removedInvalidTokens: 0 });
			const batch = sentBatches[previous];
			expect(batch.map((m) => (m as { token: string }).token)).toEqual([t.active]);
		});
	});

	describe('invariants', () => {
		it('29. no device points to a revoked or missing session, and FCM tokens never reach the logs', async () => {
			const orphans = await dataSource.query(
				`SELECT count(*)::int AS c FROM user_devices d LEFT JOIN auth_sessions s ON s.id = d.session_id
				WHERE d.session_id IS NOT NULL AND (s.id IS NULL OR s.revoked_at IS NOT NULL)`,
			);
			expect(orphans[0].c).toBe(0);

			const logs = capturedLogs.join('');
			for (const token of issuedFcmTokens) expect(logs).not.toContain(token);
		});
	});
});
