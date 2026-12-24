/**
 * Correcciones de consistencia del Prompt 55 contra un PostgreSQL REAL y AISLADO:
 * - nombre de organization recortado antes de validar, igual al crear y al renombrar;
 * - aceptacion concurrente de invitaciones DISTINTAS del mismo usuario (antes podia terminar en 500
 *   por `uq_memberships_user_organization`);
 * - `Retry-After` expuesto por CORS en los 429 del rate limiting.
 *
 * Requiere `AUTH_SESSIONS_TEST_DATABASE_URL` apuntando a una base local descartable (se recrea con
 * `dropSchema`; correr las suites de a una con `--runInBand`). Sin la variable la suite se omite; con
 * un host que no sea local falla sin conectarse: nunca corre contra Neon. No lee `.env`, no inicializa
 * Firebase ni envia push o emails.
 *
 *   AUTH_SESSIONS_TEST_DATABASE_URL=postgres://... npx jest --config test/jest-e2e.json test/organization-consistency --runInBand
 *
 * Las carreras se fuerzan con un cliente aparte (`blocker`) que retiene un lock, y se espera a ver en
 * `pg_stat_activity` que las requests del backend estan bloqueadas antes de liberarlo: el orden de
 * llegada es exactamente el que describe cada prueba. Ademas hay rondas realmente simultaneas.
 */
import { ConsoleLogger, INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ThrottlerStorage } from '@nestjs/throttler';
import { randomBytes, randomUUID } from 'crypto';
import { join } from 'path';
import { Client } from 'pg';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { AuthModule } from '../src/auth/auth.module';
import { User } from '../src/auth/entities/user.entity';
import { hashPassword } from '../src/auth/helpers/password-hashing';
import { AuthSessionsService } from '../src/auth/services/auth-sessions.service';
import {
	ALLOWED_CORS_ORIGINS,
	buildCorsOptions,
	DISCUSSION_FILES_UPLOAD_ALLOWED_HEADERS,
	DISCUSSION_FILES_UPLOAD_ALLOWED_METHODS,
} from '../src/config/cors.config';
import { GlobalHttpExceptionFilter } from '../src/filters/global-http-exception.filter';
import { MeModule } from '../src/me/me.module';
import { OrganizationsModule } from '../src/organizations/organizations.module';

const DB_URL = process.env.AUTH_SESSIONS_TEST_DATABASE_URL;
const describeWithDb = DB_URL ? describe : describe.skip;

const JWT_SECRET = `p55-test-secret-${randomUUID()}`;
const PASSWORD = 'Passw0rdP55';
const API = '/api/v1';
const ERROR_KEYS = ['statusCode', 'error', 'message', 'timestamp', 'path'];

const ALREADY_MEMBER = 'User already belongs to this organization';
const NOT_PENDING = 'Invitation is not pending';
const CANCEL_NOT_PENDING = 'Invitation is no longer pending and cannot be cancelled';

const ALLOWED_ORIGIN = 'https://workspace.netlify.app';
const FOREIGN_ORIGIN = 'https://evil.example.com';
/// Valores previos al Prompt 55: deben seguir expuestos.
const PREVIOUS_EXPOSED_HEADERS = ['content-type', 'authorization', 'accept'];

jest.setTimeout(180_000);

function assertLocalDatabase(url: string): void {
	const { hostname } = new URL(url);
	if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname)) {
		throw new Error(`Refusing to run destructive tests against non-local host "${hostname}"`);
	}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const headerList = (value: unknown) =>
	String(value ?? '')
		.split(',')
		.map((item) => item.trim().toLowerCase())
		.filter(Boolean);

type Role = 'OWNER' | 'ADMIN' | 'DEVELOPER' | 'MEMBER';
type MembershipStatus = 'ACTIVE' | 'SUSPENDED' | 'LEFT';

describeWithDb('Organization consistency fixes (integration, isolated PostgreSQL)', () => {
	let app: INestApplication;
	let baseUrl: string;
	let dataSource: DataSource;
	let sessions: AuthSessionsService;
	let throttlerStorage: { storage: Map<string, unknown>; hitExpirations?: Map<string, unknown> };
	let blocker: Client;
	let monitor: Client;

	const secrets = new Set<string>();
	const capturedLogs: string[] = [];
	const originalStdout = process.stdout.write.bind(process.stdout);
	const originalStderr = process.stderr.write.bind(process.stderr);

	const http = () => request(baseUrl);

	interface TestUser {
		id: string;
		email: string;
		token: string;
	}

	interface CreatedInvitation {
		id: string;
		token: string;
	}

	async function createUser(label: string): Promise<TestUser> {
		const email = `${label}-${randomUUID().slice(0, 8)}@p55.test`;
		const repository = dataSource.getRepository(User);
		const user = await repository.save(
			repository.create({ email, password: await hashPassword(PASSWORD), fullName: `P55 ${label}` }),
		);
		const session = await sessions.createSession(user.id, undefined);
		secrets.add(session.accessToken);
		secrets.add(session.refreshToken);
		return { id: user.id, email, token: session.accessToken };
	}

	const auth = (req: request.Test, user?: TestUser) =>
		user ? req.set('Authorization', `Bearer ${user.token}`) : req;

	const createOrg = (body: unknown, user: TestUser) => {
		const req = auth(http().post(`${API}/organizations`), user);
		return body === undefined ? req : req.send(body as object);
	};
	const rename = (organizationId: string, body: unknown, user: TestUser) => {
		const req = auth(http().patch(`${API}/organizations/${organizationId}`), user);
		return body === undefined ? req : req.send(body as object);
	};

	async function createOrganization(owner: TestUser, name: string): Promise<string> {
		const response = await createOrg({ name }, owner);
		expect(response.status).toBe(201);
		return response.body.id;
	}

	async function addMembership(
		organizationId: string,
		user: TestUser,
		role: Role,
		status: MembershipStatus = 'ACTIVE',
	): Promise<string> {
		const rows = await dataSource.query(
			`INSERT INTO memberships (user_id, organization_id, role, status, joined_at)
			VALUES ($1, $2, $3, $4, now()) RETURNING id`,
			[user.id, organizationId, role, status],
		);
		return rows[0].id;
	}

	async function invite(
		organizationId: string,
		inviter: TestUser,
		invited: TestUser,
		role: Exclude<Role, 'OWNER'> = 'MEMBER',
	): Promise<CreatedInvitation> {
		const response = await auth(http().post(`${API}/organizations/${organizationId}/invitations`), inviter)
			.send({ userId: invited.id, role });
		expect(response.status).toBe(201);
		secrets.add(response.body.token);
		return { id: response.body.id, token: response.body.token };
	}

	/// Segunda invitacion PENDING del mismo usuario en la misma organization. La API no la crea (409 por
	/// duplicado), pero puede coexistir: una legacy por email (`invited_user_id` NULL) junto a una nueva,
	/// o dos creadas a la vez. Se inserta directo, como existiria en la base.
	async function insertPendingInvitation(
		organizationId: string,
		createdBy: TestUser,
		invited: TestUser,
		kind: 'legacy' | 'internal',
		role: Exclude<Role, 'OWNER'> = 'MEMBER',
	): Promise<CreatedInvitation> {
		const token = randomBytes(32).toString('hex');
		secrets.add(token);
		const rows = await dataSource.query(
			`INSERT INTO organization_invitations (organization_id, invited_user_id, email, role, token, status, expires_at, created_by)
			VALUES ($1, $2, $3, $4, $5, 'PENDING', now() + interval '7 days', $6) RETURNING id`,
			[organizationId, kind === 'internal' ? invited.id : null, invited.email, role, token, createdBy.id],
		);
		return { id: rows[0].id, token };
	}

	const accept = (token: string, user?: TestUser) =>
		auth(http().post(`${API}/organization-invitations/${token}/accept`), user);
	const reject = (token: string, user?: TestUser) =>
		auth(http().post(`${API}/organization-invitations/${token}/reject`), user);
	const cancel = (organizationId: string, invitationId: string, user?: TestUser) =>
		auth(http().post(`${API}/organizations/${organizationId}/invitations/${invitationId}/cancel`), user);
	const context = (user: TestUser) => auth(http().get(`${API}/me/context`), user);

	/// supertest no envia la request hasta `.then()`: esto la inicia ya, para que quede bloqueada.
	const start = (run: () => request.Test) =>
		new Promise<request.Response>((resolve, reject) => run().then(resolve, reject));

	async function invitationRow(invitationId: string) {
		const rows = await dataSource.query(
			'SELECT id, status, invited_user_id, accepted_at FROM organization_invitations WHERE id = $1',
			[invitationId],
		);
		return rows[0];
	}

	async function membershipsOf(organizationId: string, userId: string) {
		return dataSource.query(
			'SELECT id, role, status, joined_at FROM memberships WHERE organization_id = $1 AND user_id = $2',
			[organizationId, userId],
		);
	}

	/// Requests del backend esperando un lock (cualquiera: fila, transaccion o advisory), sin contar
	/// al `blocker` ni al `monitor`.
	async function lockWaiters(): Promise<{ query: string; locktype: string }[]> {
		const { rows } = await monitor.query(
			`SELECT left(a.query, 200) AS query, coalesce(l.locktype, '') AS locktype
			FROM pg_stat_activity a
			LEFT JOIN pg_locks l ON l.pid = a.pid AND NOT l.granted
			WHERE a.wait_event_type = 'Lock' AND a.pid NOT IN (pg_backend_pid(), $1)`,
			[(blocker as unknown as { processID: number }).processID],
		);
		return rows;
	}

	async function waitForLockWaiters(count: number): Promise<{ query: string; locktype: string }[]> {
		for (let attempt = 0; attempt < 400; attempt++) {
			const rows = await lockWaiters();
			if (rows.length >= count) return rows;
			await sleep(25);
		}
		const { rows: active } = await monitor.query(
			`SELECT wait_event_type, left(query, 300) AS query FROM pg_stat_activity
			WHERE state <> 'idle' AND pid <> pg_backend_pid()`,
		);
		throw new Error(`Timed out waiting for ${count} blocked backend(s)\n${JSON.stringify(active, null, 1)}`);
	}

	/// Abre una transaccion en `blocker`, ejecuta `lockSql` y la mantiene abierta mientras `run`
	/// arranca requests que deben quedar esperando. `run` devuelve las requests dentro de un objeto:
	/// si devolviera la promesa sola, `await run()` la adoptaria y esperaria una respuesta que a su vez
	/// espera el lock del propio blocker.
	async function withBlocker<T>(
		lockSql: string,
		params: unknown[],
		run: () => Promise<T>,
		release: 'ROLLBACK' | 'COMMIT' = 'ROLLBACK',
	): Promise<T> {
		await blocker.query('BEGIN');
		try {
			await blocker.query(lockSql, params);
			const result = await run();
			await blocker.query(release);
			return result;
		} catch (error) {
			await blocker.query('ROLLBACK').catch(() => undefined);
			throw error;
		}
	}

	const expectErrorBody = (response: request.Response, status: number, message?: string) => {
		expect(response.status).toBe(status);
		expect(Object.keys(response.body).sort()).toEqual([...ERROR_KEYS].sort());
		if (message !== undefined) expect(response.body.message).toBe(message);
	};

	function resetRateLimits(): void {
		throttlerStorage.storage.clear();
		throttlerStorage.hitExpirations?.clear();
	}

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
		delete process.env.BREVO_API_KEY;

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
		/// Misma configuracion CORS que `main.ts`.
		app.enableCors(buildCorsOptions());
		app.setGlobalPrefix('api/v1');
		app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));
		app.useGlobalFilters(new GlobalHttpExceptionFilter());
		await app.listen(0, '127.0.0.1');
		baseUrl = await app.getUrl();

		dataSource = app.get(DataSource);
		sessions = app.get(AuthSessionsService);
		throttlerStorage = app.get(ThrottlerStorage);

		blocker = new Client({ connectionString: DB_URL });
		monitor = new Client({ connectionString: DB_URL });
		await blocker.connect();
		await monitor.connect();
	});

	beforeEach(() => resetRateLimits());

	afterAll(async () => {
		await blocker?.end();
		await monitor?.end();
		await app?.close();
		process.stdout.write = originalStdout;
		process.stderr.write = originalStderr;
	});

	describe('Organization name: trimmed before validation, same rules to create and rename', () => {
		let owner: TestUser;
		let renameTarget: string;

		beforeAll(async () => {
			owner = await createUser('names-owner');
			renameTarget = await createOrganization(owner, 'Rename Target');
		});

		const organizationCount = async () =>
			(await dataSource.query('SELECT count(*)::int AS c FROM organizations'))[0].c as number;

		it('1. a valid name is created as sent; the success response shape does not change', async () => {
			const response = await createOrg({ name: 'Equipo Norte' }, owner);
			expect(response.status).toBe(201);
			expect(response.body).toMatchObject({ name: 'Equipo Norte', slug: 'equipo-norte' });
			expect(Object.keys(response.body).sort()).toEqual(
				['createdAt', 'createdBy', 'id', 'name', 'slug', 'updatedAt'],
			);
			expect(Object.keys(response.body.createdBy)).toEqual(['id']);
		});

		it('2. surrounding spaces, tabs and line breaks are removed before saving and slugging', async () => {
			const response = await createOrg({ name: ' \t Equipo Sur  \n' }, owner);
			expect(response.status).toBe(201);
			expect(response.body).toMatchObject({ name: 'Equipo Sur', slug: 'equipo-sur' });
			const [row] = await dataSource.query('SELECT name, slug FROM organizations WHERE id = $1', [response.body.id]);
			expect(row).toEqual({ name: 'Equipo Sur', slug: 'equipo-sur' });
			/// Los espacios internos se conservan.
			const inner = await createOrg({ name: '  Equipo   Este  ' }, owner);
			expect(inner.body.name).toBe('Equipo   Este');
		});

		it('3. one character after trimming is rejected (the reported " a " case) and nothing is created', async () => {
			const before = await organizationCount();
			for (const name of [' a ', '  a  ', '\ta\n', 'a']) {
				const response = await createOrg({ name }, owner);
				expectErrorBody(response, 400);
				expect(response.body.message).toEqual(['name must be longer than or equal to 2 characters']);
			}
			expect(await organizationCount()).toBe(before);
			/// Dos caracteres despues del recorte si se aceptan.
			const twoChars = await createOrg({ name: ' ab ' }, owner);
			expect(twoChars.status).toBe(201);
			expect(twoChars.body.name).toBe('ab');
		});

		it('4. empty, blank, missing, null and non-string names are rejected', async () => {
			const before = await organizationCount();
			for (const body of [{ name: '' }, { name: '   ' }, { name: '\t\n' }, {}, { name: null }, { name: 42 }, { name: ['ab'] }]) {
				expectErrorBody(await createOrg(body, owner), 400);
			}
			expectErrorBody(await createOrg(undefined, owner), 400);
			const blank = await createOrg({ name: '   ' }, owner);
			expect(blank.body.message).toContain('name should not be empty');
			expect(await organizationCount()).toBe(before);
		});

		it('5. more than 120 characters after trimming is rejected; 120 surrounded by spaces is accepted', async () => {
			const tooLong = await createOrg({ name: 'x'.repeat(121) }, owner);
			expectErrorBody(tooLong, 400);
			expect(tooLong.body.message).toEqual(['name must be shorter than or equal to 120 characters']);
			const padded = await createOrg({ name: `   ${'y'.repeat(120)}   ` }, owner);
			expect(padded.status).toBe(201);
			expect(padded.body.name).toBe('y'.repeat(120));
		});

		it('6. create and rename answer the same status and messages for the same name', async () => {
			const cases: unknown[] = [
				{ name: ' a ' },
				{ name: '' },
				{ name: '   ' },
				{ name: null },
				{ name: 7 },
				{},
				{ name: 'z'.repeat(121) },
				{ name: `  ${'z'.repeat(121)}  ` },
				{ name: '  Nombre Valido  ' },
				{ name: 'ab' },
			];
			for (const body of cases) {
				const created = await createOrg(body, owner);
				const renamed = await rename(renameTarget, body, owner);
				expect(created.status === 201 ? 'ok' : created.status).toBe(renamed.status === 200 ? 'ok' : renamed.status);
				if (created.status === 400) {
					expect(created.body.message).toEqual(renamed.body.message);
				} else {
					expect(created.body.name).toBe(renamed.body.name);
				}
			}
		});

		it('7. regression: created organization is listed and selectable; existing names and slugs are untouched', async () => {
			/// Una organization guardada antes de la correccion con un nombre de 1 caracter sigue igual.
			const [legacy] = await dataSource.query(
				`INSERT INTO organizations (name, slug, created_by) VALUES ('a', 'a', $1) RETURNING id`,
				[owner.id],
			);
			await addMembership(legacy.id, owner, 'OWNER');

			const organizationId = await createOrganization(owner, '  Seleccion P55  ');
			const mine = await auth(http().get(`${API}/organizations/me`), owner);
			expect(mine.status).toBe(200);
			expect(mine.body.map((o: { id: string }) => o.id)).toEqual(expect.arrayContaining([organizationId, legacy.id]));

			const ctx = await context(owner);
			expect(ctx.status).toBe(200);
			const summary = ctx.body.organizations.find((o: { id: string }) => o.id === organizationId);
			expect(summary).toMatchObject({ name: 'Seleccion P55', slug: 'seleccion-p55', role: 'OWNER' });
			expect(ctx.body.organizations.find((o: { id: string }) => o.id === legacy.id)).toMatchObject({ name: 'a', slug: 'a' });

			const selected = await auth(http().get(`${API}/organizations/${organizationId}`), owner);
			expect(selected.status).toBe(200);
			expect(selected.body).toEqual({ id: organizationId, name: 'Seleccion P55', slug: 'seleccion-p55', role: 'OWNER' });

			const legacyRead = await auth(http().get(`${API}/organizations/${legacy.id}`), owner);
			expect(legacyRead.body).toMatchObject({ name: 'a', slug: 'a' });
			/// Renombrar no cambia el slug.
			expect((await rename(legacy.id, { name: '  Nuevo Nombre  ' }, owner)).body)
				.toMatchObject({ name: 'Nuevo Nombre', slug: 'a' });

			/// Un nombre igual a otro existente genera un slug nuevo, el existente no cambia.
			const sameName = await createOrg({ name: 'Seleccion P55' }, owner);
			expect(sameName.body.slug).toBe('seleccion-p55-2');
			const [first] = await dataSource.query('SELECT slug FROM organizations WHERE id = $1', [organizationId]);
			expect(first.slug).toBe('seleccion-p55');
		});
	});

	describe('Invitation acceptance', () => {
		let owner: TestUser;
		let organizationId: string;
		let otherOrganizationId: string;

		beforeAll(async () => {
			owner = await createUser('accept-owner');
			organizationId = await createOrganization(owner, 'Accept Org A');
			otherOrganizationId = await createOrganization(owner, 'Accept Org B');
		});

		/// SQL del blocker que deja sin confirmar una Membership del par: toda request que intente
		/// insertar la misma queda esperando la transaccion del blocker (indice unico).
		const UNCOMMITTED_MEMBERSHIP_SQL =
			`INSERT INTO memberships (user_id, organization_id, role, status, joined_at) VALUES ($1, $2, 'MEMBER', 'ACTIVE', now())`;

		it('8. normal acceptance: ACTIVE membership with the invitation role, invitation ACCEPTED', async () => {
			const invitee = await createUser('normal');
			const invitation = await invite(organizationId, owner, invitee, 'DEVELOPER');
			const response = await accept(invitation.token, invitee);
			expect(response.status).toBe(201);
			expect(response.body).toMatchObject({
				role: 'DEVELOPER',
				status: 'ACTIVE',
				user: { id: invitee.id },
				organization: { id: organizationId },
			});
			expect(Object.keys(response.body).sort()).toEqual(
				['createdAt', 'id', 'joinedAt', 'organization', 'role', 'status', 'updatedAt', 'user'],
			);
			const row = await invitationRow(invitation.id);
			expect(row.status).toBe('ACCEPTED');
			expect(row.accepted_at).not.toBeNull();
		});

		it('9. two simultaneous acceptances of the same invitation: one 201, one 400, a single membership', async () => {
			const invitee = await createUser('same');
			const invitation = await invite(organizationId, owner, invitee);
			const [first, second] = await withBlocker(
				'SELECT 1 FROM organization_invitations WHERE id = $1 FOR UPDATE',
				[invitation.id],
				async () => {
					const a = start(() => accept(invitation.token, invitee));
					await waitForLockWaiters(1);
					const b = start(() => accept(invitation.token, invitee));
					await waitForLockWaiters(2);
					return [a, b];
				},
			).then((pair) => Promise.all(pair));
			expect(first.status).toBe(201);
			expectErrorBody(second, 400, NOT_PENDING);
			expect(await membershipsOf(organizationId, invitee.id)).toHaveLength(1);
		});

		for (const kind of ['legacy', 'internal'] as const) {
			it(`10/12. two different invitations to the same organization (${kind} second), no membership: 201 + 409, never 500`, async () => {
				const invitee = await createUser(`pair-${kind}`);
				const first = await invite(organizationId, owner, invitee, 'DEVELOPER');
				const second = await insertPendingInvitation(organizationId, owner, invitee, kind, 'ADMIN');

				/// El blocker deja sin confirmar una Membership del par. La primera aceptacion lee "sin
				/// Membership" y queda esperando al insertar; la segunda llega despues. Antes de la
				/// correccion la segunda tambien leia "sin Membership", tambien insertaba y, al liberar,
				/// una de las dos terminaba en 500 por `uq_memberships_user_organization`. Ahora espera el
				/// lock del par y, al obtenerlo, ve la Membership ya confirmada.
				let waiting: { locktype: string }[] = [];
				const [a, b] = await withBlocker(UNCOMMITTED_MEMBERSHIP_SQL, [invitee.id, organizationId], async () => {
					const pending = start(() => accept(first.token, invitee));
					await waitForLockWaiters(1);
					const late = start(() => accept(second.token, invitee));
					waiting = await waitForLockWaiters(2);
					return [pending, late];
				}).then((pair) => Promise.all(pair));

				expect(a.status).toBe(201);
				expect(a.body).toMatchObject({ role: 'DEVELOPER', status: 'ACTIVE' });
				expectErrorBody(b, 409, ALREADY_MEMBER);
				/// La primera esperaba la transaccion del blocker (indice unico); la segunda, el advisory
				/// lock del par, no el indice unico.
				expect(waiting.map((w) => w.locktype).sort()).toEqual(['advisory', 'transactionid']);

				const memberships = await membershipsOf(organizationId, invitee.id);
				expect(memberships).toHaveLength(1);
				expect(memberships[0]).toMatchObject({ id: a.body.id, role: 'DEVELOPER', status: 'ACTIVE' });
				expect(await invitationRow(first.id)).toMatchObject({ status: 'ACCEPTED', invited_user_id: invitee.id });
				/// La perdedora se revierte completa: sigue PENDING y, si es legacy, sin destinatario asignado.
				expect(await invitationRow(second.id)).toMatchObject({
					status: 'PENDING',
					accepted_at: null,
					invited_user_id: kind === 'legacy' ? null : invitee.id,
				});
				/// Sigue pendiente; OWNER/ADMIN puede cancelarla.
				const cancelled = await cancel(organizationId, second.id, owner);
				expect(cancelled.status).toBe(201);
			});
		}

		it('10/18. rounds of truly simultaneous acceptances of two different invitations: always 201 + 409', async () => {
			for (let round = 0; round < 8; round++) {
				const invitee = await createUser(`round-${round}`);
				const first = await invite(organizationId, owner, invitee);
				const second = await insertPendingInvitation(organizationId, owner, invitee, round % 2 ? 'legacy' : 'internal');
				const responses = await Promise.all([accept(first.token, invitee), accept(second.token, invitee)]);
				expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
				const loser = responses.find((r) => r.status === 409)!;
				expectErrorBody(loser, 409, ALREADY_MEMBER);
				expect(await membershipsOf(organizationId, invitee.id)).toHaveLength(1);
				const statuses = [(await invitationRow(first.id)).status, (await invitationRow(second.id)).status].sort();
				expect(statuses).toEqual(['ACCEPTED', 'PENDING']);
			}
		});

		it('11. invitations to different organizations are independent: neither waits for the other, both 201', async () => {
			const invitee = await createUser('two-orgs');
			const inA = await invite(organizationId, owner, invitee, 'MEMBER');
			const inB = await invite(otherOrganizationId, owner, invitee, 'DEVELOPER');

			/// Con el par (usuario, A) retenido, la aceptacion en B termina sin esperar.
			const [a, b] = await withBlocker(UNCOMMITTED_MEMBERSHIP_SQL, [invitee.id, organizationId], async () => {
				const waitingA = start(() => accept(inA.token, invitee));
				await waitForLockWaiters(1);
				const doneB = await accept(inB.token, invitee);
				expect(doneB.status).toBe(201);
				return [waitingA, Promise.resolve(doneB)];
			}).then((pair) => Promise.all(pair));
			expect(a.status).toBe(201);
			expect(b.body).toMatchObject({ role: 'DEVELOPER', status: 'ACTIVE', organization: { id: otherOrganizationId } });
			expect(await membershipsOf(organizationId, invitee.id)).toHaveLength(1);
			expect(await membershipsOf(otherOrganizationId, invitee.id)).toHaveLength(1);

			/// Y realmente simultaneas.
			const other = await createUser('two-orgs-sim');
			const simA = await invite(organizationId, owner, other);
			const simB = await invite(otherOrganizationId, owner, other);
			const statuses = (await Promise.all([accept(simA.token, other), accept(simB.token, other)])).map((r) => r.status);
			expect(statuses).toEqual([201, 201]);
			const ctx = await context(other);
			expect(ctx.body.organizations.map((o: { id: string }) => o.id).sort()).toEqual([organizationId, otherOrganizationId].sort());
		});

		it('12. a single legacy email-only invitation is accepted and bound to the authenticated user', async () => {
			const invitee = await createUser('legacy-single');
			const legacy = await insertPendingInvitation(organizationId, owner, invitee, 'legacy', 'DEVELOPER');
			const stranger = await createUser('legacy-stranger');
			expectErrorBody(await accept(legacy.token, stranger), 403, 'Invitation email does not match current user');
			expect((await invitationRow(legacy.id)).invited_user_id).toBeNull();
			const response = await accept(legacy.token, invitee);
			expect(response.status).toBe(201);
			expect(await invitationRow(legacy.id)).toMatchObject({ status: 'ACCEPTED', invited_user_id: invitee.id });
		});

		it('13. LEFT membership with two different invitations at once: the same membership is reused once, the other gets 409', async () => {
			const invitee = await createUser('left');
			const membershipId = await addMembership(organizationId, invitee, 'DEVELOPER', 'LEFT');
			const first = await invite(organizationId, owner, invitee, 'ADMIN');
			const second = await insertPendingInvitation(organizationId, owner, invitee, 'legacy', 'MEMBER');

			/// El blocker retiene la fila de la Membership: la primera aceptacion queda en el UPDATE
			/// LEFT -> ACTIVE y la segunda en el lock del par. Antes de la correccion la segunda llegaba
			/// al mismo UPDATE y respondia 409 `Membership was modified concurrently, retry the operation`.
			const [a, b] = await withBlocker('SELECT 1 FROM memberships WHERE id = $1 FOR UPDATE', [membershipId], async () => {
				const pending = start(() => accept(first.token, invitee));
				await waitForLockWaiters(1);
				const late = start(() => accept(second.token, invitee));
				await waitForLockWaiters(2);
				return [pending, late];
			}).then((pair) => Promise.all(pair));

			expect(a.status).toBe(201);
			expect(a.body).toMatchObject({ id: membershipId, role: 'ADMIN', status: 'ACTIVE' });
			expectErrorBody(b, 409, ALREADY_MEMBER);
			const memberships = await membershipsOf(organizationId, invitee.id);
			expect(memberships).toHaveLength(1);
			expect(memberships[0]).toMatchObject({ id: membershipId, role: 'ADMIN', status: 'ACTIVE' });
			expect(await invitationRow(second.id)).toMatchObject({ status: 'PENDING', invited_user_id: null });

			/// Simultaneas reales sobre otra Membership LEFT.
			const other = await createUser('left-sim');
			const otherMembership = await addMembership(organizationId, other, 'MEMBER', 'LEFT');
			const x = await invite(organizationId, owner, other);
			const y = await insertPendingInvitation(organizationId, owner, other, 'internal');
			const responses = await Promise.all([accept(x.token, other), accept(y.token, other)]);
			expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
			expect(responses.find((r) => r.status === 201)!.body.id).toBe(otherMembership);
			expect(await membershipsOf(organizationId, other.id)).toHaveLength(1);
		});

		it('14. accept and reject the same invitation at once: whoever locks first wins, the other gets 400', async () => {
			for (const order of ['accept-first', 'reject-first'] as const) {
				const invitee = await createUser(`accept-reject-${order}`);
				const invitation = await invite(organizationId, owner, invitee);
				const [firstResponse, secondResponse] = await withBlocker(
					'SELECT 1 FROM organization_invitations WHERE id = $1 FOR UPDATE',
					[invitation.id],
					async () => {
						const ops = order === 'accept-first'
							? [() => accept(invitation.token, invitee), () => reject(invitation.token, invitee)]
							: [() => reject(invitation.token, invitee), () => accept(invitation.token, invitee)];
						const a = start(ops[0]);
						await waitForLockWaiters(1);
						const b = start(ops[1]);
						await waitForLockWaiters(2);
						return [a, b];
					},
				).then((pair) => Promise.all(pair));
				expect(firstResponse.status).toBe(201);
				expectErrorBody(secondResponse, 400, NOT_PENDING);
				const row = await invitationRow(invitation.id);
				expect(row.status).toBe(order === 'accept-first' ? 'ACCEPTED' : 'REJECTED');
				expect(await membershipsOf(organizationId, invitee.id)).toHaveLength(order === 'accept-first' ? 1 : 0);
			}
		});

		it('15. accept and cancel at once: if acceptance wins the cancel gets 409, if cancel wins the acceptance gets 400', async () => {
			for (const order of ['accept-first', 'cancel-first'] as const) {
				const invitee = await createUser(`accept-cancel-${order}`);
				const invitation = await invite(organizationId, owner, invitee);
				const [firstResponse, secondResponse] = await withBlocker(
					'SELECT 1 FROM organization_invitations WHERE id = $1 FOR UPDATE',
					[invitation.id],
					async () => {
						const ops = order === 'accept-first'
							? [() => accept(invitation.token, invitee), () => cancel(organizationId, invitation.id, owner)]
							: [() => cancel(organizationId, invitation.id, owner), () => accept(invitation.token, invitee)];
						const a = start(ops[0]);
						await waitForLockWaiters(1);
						const b = start(ops[1]);
						await waitForLockWaiters(2);
						return [a, b];
					},
				).then((pair) => Promise.all(pair));
				expect(firstResponse.status).toBe(201);
				if (order === 'accept-first') {
					expectErrorBody(secondResponse, 409, CANCEL_NOT_PENDING);
					expect((await invitationRow(invitation.id)).status).toBe('ACCEPTED');
					expect(await membershipsOf(organizationId, invitee.id)).toHaveLength(1);
				} else {
					expectErrorBody(secondResponse, 400, NOT_PENDING);
					expect((await invitationRow(invitation.id)).status).toBe('CANCELLED');
					expect(await membershipsOf(organizationId, invitee.id)).toHaveLength(0);
				}
			}
		});

		it('16. the unique constraint (user, organization) is still enforced by PostgreSQL', async () => {
			const [constraint] = await dataSource.query(
				`SELECT c.contype, string_agg(a.attname::text, ',' ORDER BY a.attname) AS columns
				FROM pg_constraint c
				JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
				WHERE c.conname = 'uq_memberships_user_organization'
				GROUP BY c.contype`,
			);
			expect(constraint.contype).toBe('u');
			expect(constraint.columns).toBe('organization_id,user_id');
			const invitee = await createUser('unique');
			await addMembership(organizationId, invitee, 'MEMBER');
			await expect(addMembership(organizationId, invitee, 'ADMIN', 'LEFT')).rejects.toMatchObject({
				driverError: expect.objectContaining({ code: '23505', constraint: 'uq_memberships_user_organization' }),
			});
		});

		it('17. an unexpected database error rolls the whole acceptance back and still answers 500 (not hidden)', async () => {
			const invitee = await createUser('rollback');
			const legacy = await insertPendingInvitation(organizationId, owner, invitee, 'legacy', 'DEVELOPER');
			const leftUser = await createUser('rollback-left');
			const leftMembership = await addMembership(organizationId, leftUser, 'MEMBER', 'LEFT');
			const leftInvitation = await invite(organizationId, owner, leftUser, 'ADMIN');

			/// Falla forzada en la escritura de la Membership, dentro de la transaccion: el INSERT del alta
			/// (despues de marcar la invitacion ACCEPTED y, si es legacy, de asignarle el destinatario) o
			/// el UPDATE del reingreso desde LEFT.
			await dataSource.query(`
				CREATE OR REPLACE FUNCTION p55_fail_membership() RETURNS trigger AS $$
				BEGIN RAISE EXCEPTION 'p55 forced failure'; END $$ LANGUAGE plpgsql`);
			await dataSource.query(
				`CREATE TRIGGER p55_fail_membership BEFORE INSERT OR UPDATE ON memberships
				FOR EACH ROW WHEN (NEW.user_id IN ('${invitee.id}', '${leftUser.id}')) EXECUTE FUNCTION p55_fail_membership()`,
			);
			try {
				const failed = await accept(legacy.token, invitee);
				expectErrorBody(failed, 500, 'Internal server error');
				expect(await invitationRow(legacy.id)).toMatchObject({ status: 'PENDING', invited_user_id: null, accepted_at: null });
				expect(await membershipsOf(organizationId, invitee.id)).toHaveLength(0);

				const failedLeft = await accept(leftInvitation.token, leftUser);
				expectErrorBody(failedLeft, 500, 'Internal server error');
				expect(await invitationRow(leftInvitation.id)).toMatchObject({ status: 'PENDING', accepted_at: null });
				expect((await membershipsOf(organizationId, leftUser.id))[0]).toMatchObject({
					id: leftMembership,
					role: 'MEMBER',
					status: 'LEFT',
				});
			} finally {
				await dataSource.query('DROP TRIGGER IF EXISTS p55_fail_membership ON memberships');
				await dataSource.query('DROP FUNCTION IF EXISTS p55_fail_membership()');
			}

			/// Sin la falla, las mismas invitaciones se aceptan normalmente.
			expect((await accept(legacy.token, invitee)).status).toBe(201);
			expect((await accept(leftInvitation.token, leftUser)).body).toMatchObject({ id: leftMembership, role: 'ADMIN' });
		});

		it('18. no unique-violation error reached the logs: expected conflicts never become 500', () => {
			const logs = capturedLogs.join('');
			expect(logs).not.toContain('uq_memberships_user_organization');
			expect(logs).not.toContain('duplicate key');
			/// La unica falla registrada es la forzada en la prueba 17.
			expect(logs).toContain('p55 forced failure');
		});
	});

	describe('Invitation creation races (duplicates)', () => {
		let owner: TestUser;
		let admin: TestUser;
		let organizationId: string;
		let otherOrganizationId: string;

		beforeAll(async () => {
			owner = await createUser('create-owner');
			admin = await createUser('create-admin');
			organizationId = await createOrganization(owner, 'Create Race Org A');
			otherOrganizationId = await createOrganization(owner, 'Create Race Org B');
			await addMembership(organizationId, admin, 'ADMIN');
		});

		const createInvitation = (orgId: string, inviter: TestUser, invited: TestUser, role = 'MEMBER') =>
			auth(http().post(`${API}/organizations/${orgId}/invitations`), inviter).send({ userId: invited.id, role });

		const pendingOf = async (orgId: string, invited: TestUser) =>
			(
				await dataSource.query(
					`SELECT id, invited_user_id, email FROM organization_invitations
					WHERE organization_id = $1 AND status = 'PENDING'
					AND (invited_user_id = $2 OR (invited_user_id IS NULL AND email = $3))`,
					[orgId, invited.id, invited.email],
				)
			) as { id: string }[];

		const DUPLICATE = 'There is already a pending invitation for this user in this organization';

		it('D1. two simultaneous invitations for the same user and organization: 201 + 409, a single PENDING', async () => {
			const invitee = await createUser('dup-forced');
			/// El blocker retiene la fila de la organization: antes de la correccion, las dos requests pasaban
			/// la verificacion de duplicados y quedaban esperando en el INSERT (FK); al liberar, las dos
			/// insertaban. Ahora esperan antes de verificar y la segunda ve la primera.
			const responses = await withBlocker(
				'SELECT 1 FROM organizations WHERE id = $1 FOR UPDATE',
				[organizationId],
				async () => {
					const a = start(() => createInvitation(organizationId, owner, invitee, 'MEMBER'));
					await waitForLockWaiters(1);
					const b = start(() => createInvitation(organizationId, admin, invitee, 'DEVELOPER'));
					await waitForLockWaiters(2);
					return [a, b];
				},
			).then((pair) => Promise.all(pair));
			for (const response of responses) if (response.status === 201) secrets.add(response.body.token);
			expect(responses.map((r) => r.status)).toEqual([201, 409]);
			expectErrorBody(responses[1], 409, DUPLICATE);
			expect(await pendingOf(organizationId, invitee)).toHaveLength(1);
		});

		it('D1b. rounds of truly simultaneous invitations (OWNER and ADMIN at once): never two PENDING, never 500', async () => {
			for (let round = 0; round < 8; round++) {
				const invitee = await createUser(`dup-round-${round}`);
				const responses = await Promise.all([
					createInvitation(organizationId, owner, invitee),
					createInvitation(organizationId, admin, invitee),
					createInvitation(organizationId, owner, invitee, 'ADMIN'),
				]);
				for (const response of responses) if (response.status === 201) secrets.add(response.body.token);
				expect(responses.map((r) => r.status).sort()).toEqual([201, 409, 409]);
				for (const loser of responses.filter((r) => r.status === 409)) expectErrorBody(loser, 409, DUPLICATE);
				expect(await pendingOf(organizationId, invitee)).toHaveLength(1);
			}
		});

		it('D2. a PENDING legacy email invitation (stored normalized) blocks a new one; the email is matched case-insensitively from the user', async () => {
			const invitee = await createUser('Dup-Legacy-Mixed');
			expect(invitee.email).not.toBe(invitee.email.toLowerCase());
			const [stored] = await dataSource.query('SELECT email FROM users WHERE id = $1', [invitee.id]);
			/// El email del usuario se guarda normalizado y la invitacion legacy tambien (hook de la entidad).
			expect(stored.email).toBe(invitee.email.toLowerCase());
			invitee.email = stored.email;
			await insertPendingInvitation(organizationId, owner, invitee, 'legacy');
			expectErrorBody(await createInvitation(organizationId, owner, invitee), 409, DUPLICATE);
			expect(await pendingOf(organizationId, invitee)).toHaveLength(1);
		});

		it('D3. previous CANCELLED, EXPIRED and REJECTED invitations do not block a new one; an expired PENDING is marked EXPIRED', async () => {
			for (const status of ['CANCELLED', 'EXPIRED', 'REJECTED', 'PENDING-EXPIRED'] as const) {
				const invitee = await createUser(`dup-after-${status.toLowerCase()}`);
				const previous = await insertPendingInvitation(organizationId, owner, invitee, 'internal');
				if (status === 'PENDING-EXPIRED') {
					await dataSource.query(`UPDATE organization_invitations SET expires_at = now() - interval '1 minute' WHERE id = $1`, [previous.id]);
				} else {
					await dataSource.query('UPDATE organization_invitations SET status = $2 WHERE id = $1', [previous.id, status]);
				}
				const response = await createInvitation(organizationId, owner, invitee);
				expect(response.status).toBe(201);
				secrets.add(response.body.token);
				expect((await invitationRow(previous.id)).status).toBe(status === 'PENDING-EXPIRED' ? 'EXPIRED' : status);
				expect(await pendingOf(organizationId, invitee)).toHaveLength(1);
			}
		});

		it('D4. simultaneous invitations of the same user to different organizations are independent: both 201', async () => {
			const invitee = await createUser('dup-two-orgs');
			const responses = await withBlocker(
				'SELECT 1 FROM organizations WHERE id = $1 FOR UPDATE',
				[organizationId],
				async () => {
					const waitingA = start(() => createInvitation(organizationId, owner, invitee));
					await waitForLockWaiters(1);
					const doneB = await createInvitation(otherOrganizationId, owner, invitee);
					expect(doneB.status).toBe(201);
					return [waitingA, Promise.resolve(doneB)];
				},
			).then((pair) => Promise.all(pair));
			for (const response of responses) secrets.add(response.body.token);
			expect(responses.map((r) => r.status)).toEqual([201, 201]);
		});

		it('D5. an invitation created while the user accepts another one of the same organization answers 409 (already a member)', async () => {
			const invitee = await createUser('dup-vs-accept');
			const invitation = await invite(organizationId, owner, invitee);
			await dataSource.query(`UPDATE organization_invitations SET status = 'CANCELLED' WHERE id = $1`, [invitation.id]);
			const legacy = await insertPendingInvitation(organizationId, owner, invitee, 'legacy');
			/// El blocker retiene el lock del par: la aceptacion queda esperando con la invitacion
			/// bloqueada y la creacion espera el mismo lock; al liberar, la aceptacion confirma primero.
			const [accepted, created] = await withBlocker(
				'SELECT pg_advisory_xact_lock(55001, hashtext($1))',
				[`${invitee.id}:${organizationId}`],
				async () => {
					const a = start(() => accept(legacy.token, invitee));
					await waitForLockWaiters(1);
					const b = start(() => createInvitation(organizationId, owner, invitee));
					await waitForLockWaiters(2);
					return [a, b];
				},
			).then((pair) => Promise.all(pair));
			expect(accepted.status).toBe(201);
			expectErrorBody(created, 409, ALREADY_MEMBER);
			expect(await pendingOf(organizationId, invitee)).toHaveLength(0);
		});
	});

	describe('Organization deletion racing with invitations', () => {
		/// Autorizacion DELETE_ORGANIZATION ya verificada (como la deja `POST .../security-verifications/:id/verify`).
		async function insertVerifiedDeletion(orgId: string, user: TestUser): Promise<string> {
			const [row] = await dataSource.query(
				`INSERT INTO security_verifications
					(user_id, organization_id, purpose, status, code_hash, max_attempts, expires_at, verified_at, authorization_expires_at)
				VALUES ($1, $2, 'DELETE_ORGANIZATION', 'VERIFIED', $3, 5, now() + interval '10 minutes', now(), now() + interval '10 minutes')
				RETURNING id`,
				[user.id, orgId, 'f'.repeat(64)],
			);
			return row.id;
		}

		const deleteOrganization = (orgId: string, user: TestUser) =>
			auth(http().delete(`${API}/organizations/${orgId}`), user);

		const organizationExists = async (orgId: string) =>
			(await dataSource.query('SELECT count(*)::int AS c FROM organizations WHERE id = $1', [orgId]))[0].c === 1;

		/// El blocker retiene la autorizacion: la eliminacion ya tiene la organization bloqueada
		/// (FOR UPDATE) y queda esperando en el consumo de la autorizacion, antes de borrar nada.
		const HOLD_AUTHORIZATION_SQL = 'SELECT 1 FROM security_verifications WHERE id = $1 FOR UPDATE';

		it('E1. an acceptance arriving while the organization is being deleted waits and answers 404; no deadlock, no 500', async () => {
			const owner = await createUser('del-accept-owner');
			const invitee = await createUser('del-accept-invitee');
			const orgId = await createOrganization(owner, 'Delete Race Accept');
			const invitation = await invite(orgId, owner, invitee);
			const verificationId = await insertVerifiedDeletion(orgId, owner);

			const [deleted, accepted] = await withBlocker(HOLD_AUTHORIZATION_SQL, [verificationId], async () => {
				const d = start(() => deleteOrganization(orgId, owner));
				await waitForLockWaiters(1);
				const a = start(() => accept(invitation.token, invitee));
				await waitForLockWaiters(2);
				return [d, a];
			}).then((pair) => Promise.all(pair));

			expect(deleted.status).toBe(204);
			expectErrorBody(accepted, 404, 'Invitation not found');
			expect(await organizationExists(orgId)).toBe(false);
			expect(await membershipsOf(orgId, invitee.id)).toHaveLength(0);
			expect(await invitationRow(invitation.id)).toBeUndefined();
		});

		it('E2. an acceptance that already holds the invitation finishes first; the deletion then removes everything', async () => {
			const owner = await createUser('del-first-owner');
			const invitee = await createUser('del-first-invitee');
			const orgId = await createOrganization(owner, 'Delete Race Accept First');
			const invitation = await invite(orgId, owner, invitee);
			await insertVerifiedDeletion(orgId, owner);

			/// La aceptacion queda retenida en el lock del par (ya tiene la invitacion y la organization);
			/// la eliminacion llega despues y espera.
			const [accepted, deleted] = await withBlocker(
				'SELECT pg_advisory_xact_lock(55001, hashtext($1))',
				[`${invitee.id}:${orgId}`],
				async () => {
					const a = start(() => accept(invitation.token, invitee));
					await waitForLockWaiters(1);
					const d = start(() => deleteOrganization(orgId, owner));
					await waitForLockWaiters(2);
					return [a, d];
				},
			).then((pair) => Promise.all(pair));

			expect(accepted.status).toBe(201);
			expect(deleted.status).toBe(204);
			expect(await organizationExists(orgId)).toBe(false);
			expect(await membershipsOf(orgId, invitee.id)).toHaveLength(0);
		});

		it('E3. an invitation created while the organization is being deleted answers 403, not 500', async () => {
			const owner = await createUser('del-create-owner');
			const invitee = await createUser('del-create-invitee');
			const orgId = await createOrganization(owner, 'Delete Race Create');
			const verificationId = await insertVerifiedDeletion(orgId, owner);

			const [deleted, created] = await withBlocker(HOLD_AUTHORIZATION_SQL, [verificationId], async () => {
				const d = start(() => deleteOrganization(orgId, owner));
				await waitForLockWaiters(1);
				const c = start(() =>
					auth(http().post(`${API}/organizations/${orgId}/invitations`), owner).send({ userId: invitee.id, role: 'MEMBER' }),
				);
				await waitForLockWaiters(2);
				return [d, c];
			}).then((pair) => Promise.all(pair));

			expect(deleted.status).toBe(204);
			expectErrorBody(created, 403, 'User does not belong to this organization');
			expect(await organizationExists(orgId)).toBe(false);
		});

		it('E4. rounds of truly simultaneous deletion and acceptance: never a 500, the final state is consistent', async () => {
			for (let round = 0; round < 6; round++) {
				const owner = await createUser(`del-round-owner-${round}`);
				const invitee = await createUser(`del-round-invitee-${round}`);
				const orgId = await createOrganization(owner, `Delete Round ${round}`);
				const invitation = await invite(orgId, owner, invitee);
				await insertVerifiedDeletion(orgId, owner);
				const [deleted, accepted] = await Promise.all([deleteOrganization(orgId, owner), accept(invitation.token, invitee)]);
				expect(deleted.status).toBe(204);
				expect([201, 404]).toContain(accepted.status);
				expect(await organizationExists(orgId)).toBe(false);
				expect(await membershipsOf(orgId, invitee.id)).toHaveLength(0);
			}
		});

		it('E5. no deadlock, foreign key or unique violation reached the logs', () => {
			const logs = capturedLogs.join('');
			expect(logs).not.toContain('deadlock detected');
			expect(logs).not.toContain('violates foreign key');
			expect(logs).not.toContain('duplicate key');
		});
	});

	describe('CORS: Retry-After readable by authorized Web clients', () => {
		const loginUntilBlocked = async (origin?: string) => {
			const email = `cors-${randomUUID()}@p55.test`;
			for (let i = 0; i < 10; i++) {
				const req = http().post(`${API}/auth/session/login`);
				if (origin) req.set('Origin', origin);
				expect((await req.send({ email, password: 'Nope12345' })).status).toBe(401);
			}
			const req = http().post(`${API}/auth/session/login`);
			if (origin) req.set('Origin', origin);
			return req.send({ email, password: 'Nope12345' });
		};

		it('19/20/21. a 429 to an allowed origin carries Retry-After, exposed next to the previous headers', async () => {
			const blocked = await loginUntilBlocked(ALLOWED_ORIGIN);
			expectErrorBody(blocked, 429, 'Too many attempts, please try again later');
			expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
			expect(blocked.headers['access-control-allow-origin']).toBe(ALLOWED_ORIGIN);
			expect(blocked.headers['access-control-allow-credentials']).toBe('true');
			expect(headerList(blocked.headers['vary'])).toContain('origin');
			expect(headerList(blocked.headers['access-control-expose-headers'])).toEqual([
				...PREVIOUS_EXPOSED_HEADERS,
				'retry-after',
			]);
		});

		it('every allowed origin receives the same exposed headers; requests without Origin are unaffected', async () => {
			for (const origin of ALLOWED_CORS_ORIGINS) {
				const response = await http().get(`${API}/me/context`).set('Origin', origin);
				expect(response.status).toBe(401);
				expect(response.headers['access-control-allow-origin']).toBe(origin);
				expect(headerList(response.headers['access-control-expose-headers'])).toContain('retry-after');
			}
			const blocked = await loginUntilBlocked();
			expect(blocked.status).toBe(429);
			expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
			expect(blocked.headers['access-control-allow-origin']).toBeUndefined();
		});

		it('22. a non-allowed origin gets no CORS headers at all (unchanged behavior)', async () => {
			for (const run of [
				() => http().post(`${API}/auth/session/login`).set('Origin', FOREIGN_ORIGIN).send({ email: 'x@p55.test', password: 'Nope12345' }),
				() => http().options(`${API}/auth/session/login`).set('Origin', FOREIGN_ORIGIN).set('Access-Control-Request-Method', 'POST'),
			]) {
				const response = await run();
				/// Comportamiento previo, sin cambios: el callback de `origin` rechaza con un Error y la
				/// request termina en 500 generico sin llegar al handler (no consume rate limiting).
				expectErrorBody(response, 500, 'Internal server error');
				expect(response.headers['access-control-allow-origin']).toBeUndefined();
				expect(response.headers['access-control-expose-headers']).toBeUndefined();
				expect(response.headers['access-control-allow-credentials']).toBeUndefined();
				expect(response.headers['retry-after']).toBeUndefined();
			}
		});

		it('23. preflight and the rest of the CORS configuration are unchanged', async () => {
			const preflight = await http()
				.options(`${API}/auth/session/login`)
				.set('Origin', ALLOWED_ORIGIN)
				.set('Access-Control-Request-Method', 'POST')
				.set('Access-Control-Request-Headers', 'content-type, authorization');
			expect(preflight.status).toBe(204);
			expect(preflight.headers['access-control-allow-origin']).toBe(ALLOWED_ORIGIN);
			expect(preflight.headers['access-control-allow-credentials']).toBe('true');
			expect(preflight.headers['access-control-allow-methods']).toBe(DISCUSSION_FILES_UPLOAD_ALLOWED_METHODS);
			expect(preflight.headers['access-control-allow-headers']).toBe(DISCUSSION_FILES_UPLOAD_ALLOWED_HEADERS);
			/// La libreria `cors` tambien envia Expose-Headers en el preflight (ya lo hacia con los valores previos).
			expect(headerList(preflight.headers['access-control-expose-headers'])).toEqual([
				...PREVIOUS_EXPOSED_HEADERS,
				'retry-after',
			]);

			const options = buildCorsOptions();
			expect({ ...options, origin: undefined }).toEqual({
				origin: undefined,
				methods: 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
				allowedHeaders: 'Authorization, Content-Type, Accept, Origin, X-Requested-With, Idempotency-Key',
				exposedHeaders: 'Content-Type, Authorization, Accept, Retry-After',
				credentials: true,
				preflightContinue: false,
				optionsSuccessStatus: 204,
			});
			expect([...ALLOWED_CORS_ORIGINS]).toEqual([
				'http://localhost:59808',
				'http://127.0.0.1:59074',
				'http://localhost:8080',
				'http://localhost:55905',
				'https://l002n256-3000.brs.devtunnels.ms',
				'https://tranquil-sorbet-4963f7.netlify.app',
				'https://workspace.netlify.app',
			]);
		});
	});

	describe('Secrets', () => {
		it('no invitation or session token appears in the captured logs', () => {
			const logs = capturedLogs.join('');
			for (const secret of secrets) expect(logs).not.toContain(secret);
		});
	});
});
