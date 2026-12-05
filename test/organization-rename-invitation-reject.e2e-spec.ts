/**
 * Integracion de `PATCH /organizations/:organizationId` (renombrar) y
 * `POST /organization-invitations/:token/reject` (Prompt 51) contra un PostgreSQL REAL y AISLADO,
 * mas regresiones de los flujos existentes de organizations e invitaciones.
 *
 * Requiere `AUTH_SESSIONS_TEST_DATABASE_URL` apuntando a una base local descartable (se recrea con
 * `dropSchema`, igual que en las demas suites que usan la variable: correrlas de a una con
 * `--runInBand`). Sin la variable la suite se omite; con un host que no sea local falla sin
 * conectarse: nunca corre contra Neon. No lee `.env`, no inicializa Firebase ni envia push o emails.
 *
 *   AUTH_SESSIONS_TEST_DATABASE_URL=postgres://... npx jest --config test/jest-e2e.json test/organization-rename
 *
 * Las carreras se fuerzan con un cliente aparte que retiene el lock de la fila de la invitacion (no
 * con mocks): cada prueba espera a ver en `pg_stat_activity` que las requests del backend estan
 * bloqueadas antes de liberar, asi el orden de llegada es exactamente el que se describe. Ademas hay
 * rondas de requests realmente simultaneas que verifican los invariantes finales.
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
import { GlobalHttpExceptionFilter } from '../src/filters/global-http-exception.filter';
import { MeModule } from '../src/me/me.module';
import { OrganizationsModule } from '../src/organizations/organizations.module';

const DB_URL = process.env.AUTH_SESSIONS_TEST_DATABASE_URL;
const describeWithDb = DB_URL ? describe : describe.skip;

const JWT_SECRET = `p51-test-secret-${randomUUID()}`;
const PASSWORD = 'Passw0rdP51';
const API = '/api/v1';
const ERROR_KEYS = ['statusCode', 'error', 'message', 'timestamp', 'path'];
const ORGANIZATION_BASIC_KEYS = ['id', 'name', 'role', 'slug'];

const NOT_MEMBER = 'User does not belong to this organization';
const NOT_ACTIVE = 'Membership is not active';
const ONLY_OWNER_UPDATE = 'Only OWNER can update the organization';
const NOT_PENDING = 'Invitation is not pending';
const EXPIRED = 'Invitation has expired';
const NOT_FOUND = 'Invitation not found';
const NOT_RECIPIENT = 'Invitation does not belong to current user';
const LEGACY_NOT_RECIPIENT = 'Invitation email does not match current user';

/// SQL que ejecutan las requests del backend (para reconocerlas bloqueadas en `pg_stat_activity`).
/// `pg_stat_activity.query` se trunca (1024 bytes): el `FOR UPDATE` final no aparece, asi que se
/// reconoce por el comienzo del SELECT con alias `invitation`, el unico que puede quedar esperando un lock.
const LOCK_INVITATION_SQL = 'SELECT "invitation"."id" AS "invitation_id"%';
const UPDATE_INVITATION_STATUS_SQL = '%UPDATE "organization_invitations" SET "status"%"id" =%';

jest.setTimeout(120_000);

function assertLocalDatabase(url: string): void {
	const { hostname } = new URL(url);
	if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname)) {
		throw new Error(`Refusing to run destructive tests against non-local host "${hostname}"`);
	}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Role = 'OWNER' | 'ADMIN' | 'DEVELOPER' | 'MEMBER';
type MembershipStatus = 'ACTIVE' | 'SUSPENDED' | 'LEFT';

describeWithDb('Organization rename and invitation rejection (integration, isolated PostgreSQL)', () => {
	let app: INestApplication;
	let baseUrl: string;
	let dataSource: DataSource;
	let sessions: AuthSessionsService;
	let throttlerStorage: { storage: Map<string, unknown>; hitExpirations?: Map<string, unknown> };
	let blocker: Client;
	let monitor: Client;

	/// Todo token de invitacion o de sesion emitido en la suite: ninguno debe aparecer en los logs.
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
		const email = `${label}-${randomUUID().slice(0, 8)}@p51.test`;
		const repository = dataSource.getRepository(User);
		const user = await repository.save(
			repository.create({ email, password: await hashPassword(PASSWORD), fullName: `P51 ${label}` }),
		);
		const session = await sessions.createSession(user.id, undefined);
		secrets.add(session.accessToken);
		secrets.add(session.refreshToken);
		return { id: user.id, email, token: session.accessToken };
	}

	const auth = (req: request.Test, user?: TestUser) =>
		user ? req.set('Authorization', `Bearer ${user.token}`) : req;

	async function createOrganization(owner: TestUser, name: string): Promise<string> {
		const response = await auth(http().post(`${API}/organizations`), owner).send({ name });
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

	/// Invitacion legacy (solo email, sin `invited_user_id`), como las anteriores al flujo interno.
	async function insertLegacyInvitation(
		organizationId: string,
		createdBy: TestUser,
		email: string,
	): Promise<CreatedInvitation> {
		const token = randomBytes(32).toString('hex');
		secrets.add(token);
		const rows = await dataSource.query(
			`INSERT INTO organization_invitations (organization_id, email, role, token, status, expires_at, created_by)
			VALUES ($1, $2, 'MEMBER', $3, 'PENDING', now() + interval '7 days', $4) RETURNING id`,
			[organizationId, email, token, createdBy.id],
		);
		return { id: rows[0].id, token };
	}

	const reject = (token: string, user?: TestUser) =>
		auth(http().post(`${API}/organization-invitations/${token}/reject`), user);
	const accept = (token: string, user?: TestUser) =>
		auth(http().post(`${API}/organization-invitations/${token}/accept`), user);
	const cancel = (organizationId: string, invitationId: string, user?: TestUser) =>
		auth(http().post(`${API}/organizations/${organizationId}/invitations/${invitationId}/cancel`), user);
	const rename = (organizationId: string, body: unknown, user?: TestUser) => {
		const req = auth(http().patch(`${API}/organizations/${organizationId}`), user);
		return body === undefined ? req : req.send(body as object);
	};
	const context = (user: TestUser) => auth(http().get(`${API}/me/context`), user);

	/// supertest no envia la request hasta `.then()`: esto la inicia ya, para que quede bloqueada.
	const start = (run: () => request.Test) =>
		new Promise<request.Response>((resolve, reject) => run().then(resolve, reject));

	async function invitationRow(invitationId: string) {
		const rows = await dataSource.query(
			`SELECT id, status, invited_user_id, accepted_at, expires_at, updated_at
			FROM organization_invitations WHERE id = $1`,
			[invitationId],
		);
		return rows[0];
	}

	async function organizationRow(organizationId: string) {
		const rows = await dataSource.query(
			'SELECT id, name, slug, created_by, created_at, updated_at FROM organizations WHERE id = $1',
			[organizationId],
		);
		return rows[0];
	}

	async function membershipOf(organizationId: string, userId: string) {
		const rows = await dataSource.query(
			'SELECT id, role, status, joined_at FROM memberships WHERE organization_id = $1 AND user_id = $2',
			[organizationId, userId],
		);
		return rows[0] ?? null;
	}

	/// Huella de cada tabla (cantidad + md5 de todas las filas). `auth_sessions` se excluye: no la toca
	/// ninguno de estos endpoints, pero no forma parte de lo que se quiere comparar.
	async function snapshotTables(excluded: string[] = []): Promise<Record<string, string>> {
		const tables: { tablename: string }[] = await dataSource.query(
			`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
		);
		const result: Record<string, string> = {};
		for (const { tablename } of tables) {
			if (tablename === 'auth_sessions' || excluded.includes(tablename)) continue;
			const [row] = await dataSource.query(
				`SELECT count(*)::int AS c, md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS h
				FROM "${tablename}" t`,
			);
			result[tablename] = `${row.c}:${row.h}`;
		}
		return result;
	}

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
		const { rows: waiting } = await monitor.query(
			`SELECT wait_event_type, left(query, 400) AS query FROM pg_stat_activity
			WHERE state <> 'idle' AND pid <> pg_backend_pid()`,
		);
		throw new Error(
			`Timed out waiting for ${count} backend(s) blocked on: ${pattern}\n${JSON.stringify(waiting, null, 1)}`,
		);
	}

	/// El cliente `blocker` toma el lock de la fila; el callback arranca requests que deben quedar
	/// esperandolo. Al liberar, PostgreSQL concede el lock en orden de llegada.
	/// `run` devuelve las requests dentro de un array: si devolviera la promesa sola, `await run()` la
	/// adoptaria y esperaria una respuesta que a su vez espera el lock (interbloqueo del propio test).
	async function withInvitationLocked<T>(
		invitationId: string,
		run: () => Promise<T>,
		release: 'ROLLBACK' | 'COMMIT' = 'ROLLBACK',
		lockSql = 'SELECT 1 FROM organization_invitations WHERE id = $1 FOR UPDATE',
	): Promise<T> {
		await blocker.query('BEGIN');
		try {
			await blocker.query(lockSql, [invitationId]);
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

	it('the invitation_status_enum type includes REJECTED next to the previous values', async () => {
		const rows: { label: string }[] = await dataSource.query(
			`SELECT e.enumlabel AS label FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
			WHERE t.typname = 'invitation_status_enum' ORDER BY e.enumsortorder`,
		);
		expect(rows.map((row) => row.label).sort()).toEqual(
			['ACCEPTED', 'CANCELLED', 'EXPIRED', 'PENDING', 'REJECTED'],
		);
	});

	describe('PATCH /organizations/:organizationId', () => {
		let owner: TestUser;
		let admin: TestUser;
		let developer: TestUser;
		let member: TestUser;
		let outsider: TestUser;
		let organizationId: string;

		beforeAll(async () => {
			owner = await createUser('rename-owner');
			admin = await createUser('rename-admin');
			developer = await createUser('rename-developer');
			member = await createUser('rename-member');
			outsider = await createUser('rename-outsider');
			organizationId = await createOrganization(owner, 'Rename Original');
			await addMembership(organizationId, admin, 'ADMIN');
			await addMembership(organizationId, developer, 'DEVELOPER');
			await addMembership(organizationId, member, 'MEMBER');
			await dataSource.query(
				`INSERT INTO tags (organization_id, name, normalized_name) VALUES ($1, 'Rename tag', 'rename tag')`,
				[organizationId],
			);
		});

		it('1. OWNER renames: trimmed name, same response shape as GET, slug and other data untouched', async () => {
			const pending = await createUser('rename-pending-invitee');
			await invite(organizationId, owner, pending);
			const before = await organizationRow(organizationId);
			const othersBefore = await snapshotTables(['organizations']);
			await sleep(5);

			const response = await rename(organizationId, { name: '  Rename Nuevo Nombre  ' }, owner);
			expect(response.status).toBe(200);
			expect(Object.keys(response.body).sort()).toEqual(ORGANIZATION_BASIC_KEYS);
			expect(response.body).toEqual({
				id: organizationId,
				name: 'Rename Nuevo Nombre',
				slug: before.slug,
				role: 'OWNER',
			});

			const after = await organizationRow(organizationId);
			expect(after.name).toBe('Rename Nuevo Nombre');
			expect(after.slug).toBe(before.slug);
			expect(after.created_by).toBe(before.created_by);
			expect(after.created_at.toISOString()).toBe(before.created_at.toISOString());
			expect(after.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime());
			/// Memberships, invitaciones, tags y el resto de tablas, identicos.
			expect(await snapshotTables(['organizations'])).toEqual(othersBefore);

			const get = await auth(http().get(`${API}/organizations/${organizationId}`), admin);
			expect(get.status).toBe(200);
			expect(get.body).toEqual({ ...response.body, role: 'ADMIN' });
		});

		it.each([
			['2. ADMIN', () => admin],
			['3. DEVELOPER', () => developer],
			['4. MEMBER', () => member],
		])('%s cannot rename (403) and nothing changes', async (_label, who) => {
			const before = await organizationRow(organizationId);
			expectErrorBody(await rename(organizationId, { name: 'Intento' }, who()), 403, ONLY_OWNER_UPDATE);
			expect(await organizationRow(organizationId)).toEqual(before);
		});

		it('5. a user without membership, or with a SUSPENDED/LEFT membership, cannot rename', async () => {
			const before = await organizationRow(organizationId);
			expectErrorBody(await rename(organizationId, { name: 'Intento' }, outsider), 403, NOT_MEMBER);

			/// Role OWNER no alcanza si la Membership no esta ACTIVE (estado forzado en la base).
			const suspendedOwner = await createUser('rename-suspended-owner');
			await addMembership(organizationId, suspendedOwner, 'OWNER', 'SUSPENDED');
			expectErrorBody(await rename(organizationId, { name: 'Intento' }, suspendedOwner), 403, NOT_ACTIVE);
			const leftOwner = await createUser('rename-left-owner');
			await addMembership(organizationId, leftOwner, 'OWNER', 'LEFT');
			expectErrorBody(await rename(organizationId, { name: 'Intento' }, leftOwner), 403, NOT_ACTIVE);

			expectErrorBody(await rename(organizationId, { name: 'Intento' }), 401);
			expect(await organizationRow(organizationId)).toEqual(before);
		});

		it('6. a nonexistent organization answers exactly like one without membership; invalid id is 400', async () => {
			const unknown = await rename(randomUUID(), { name: 'Intento' }, owner);
			const foreign = await rename(organizationId, { name: 'Intento' }, outsider);
			expectErrorBody(unknown, 403, NOT_MEMBER);
			expect(foreign.body.message).toBe(unknown.body.message);
			expect(foreign.body.error).toBe(unknown.body.error);
			expectErrorBody(await rename('not-a-uuid', { name: 'Intento' }, owner), 400);
		});

		it('7/8. empty, blank, missing, null, too short, too long or non-string names answer 400', async () => {
			const before = await organizationRow(organizationId);
			const invalid: unknown[] = [
				{ name: '' },
				{ name: '    ' },
				{},
				{ name: null },
				{ name: 'a' },
				{ name: '   a   ' },
				{ name: 'x'.repeat(121) },
				{ name: 123 },
				{ name: ['Lista'] },
			];
			for (const body of invalid) {
				const response = await rename(organizationId, body, owner);
				expectErrorBody(response, 400);
				expect(Array.isArray(response.body.message)).toBe(true);
			}
			expectErrorBody(await rename(organizationId, undefined, owner), 400);
			expect(await organizationRow(organizationId)).toEqual(before);

			/// Los limites (2 y 120 caracteres ya recortados) si se aceptan.
			expect((await rename(organizationId, { name: ' ab ' }, owner)).body.name).toBe('ab');
			const longest = 'y'.repeat(120);
			expect((await rename(organizationId, { name: `  ${longest}  ` }, owner)).body.name).toBe(longest);
			expect((await rename(organizationId, { name: 'Rename Nuevo Nombre' }, owner)).status).toBe(200);
		});

		it('9. the same name (after trimming) answers 200 without writing', async () => {
			const before = await organizationRow(organizationId);
			await sleep(5);
			const response = await rename(organizationId, { name: `  ${before.name} ` }, owner);
			expect(response.status).toBe(200);
			expect(response.body.name).toBe(before.name);
			expect(await organizationRow(organizationId)).toEqual(before);
		});

		it('10. fields other than name are rejected (400) and nothing changes', async () => {
			const before = await organizationRow(organizationId);
			const unauthorized: unknown[] = [
				{ name: 'Otro', slug: 'otro-slug' },
				{ name: 'Otro', id: randomUUID() },
				{ name: 'Otro', createdBy: outsider.id },
				{ name: 'Otro', ownerId: outsider.id },
				{ name: 'Otro', createdAt: '2020-01-01T00:00:00.000Z' },
				{ slug: 'solo-slug' },
			];
			for (const body of unauthorized) {
				expectErrorBody(await rename(organizationId, body, owner), 400);
			}
			expect(await organizationRow(organizationId)).toEqual(before);
		});

		it('11. /me/context, GET /organizations/me and pending invitations show the new name', async () => {
			const invitee = await createUser('rename-context-invitee');
			await invite(organizationId, owner, invitee);
			expect((await rename(organizationId, { name: 'Rename Contexto' }, owner)).status).toBe(200);

			for (const user of [owner, member]) {
				const response = await context(user);
				expect(response.status).toBe(200);
				const summary = response.body.organizations.find((o: { id: string }) => o.id === organizationId);
				expect(summary.name).toBe('Rename Contexto');
			}
			const mine = await auth(http().get(`${API}/organizations/me`), developer);
			expect(mine.body.find((o: { id: string }) => o.id === organizationId).name).toBe('Rename Contexto');

			const inviteeContext = await context(invitee);
			expect(inviteeContext.body.pendingInvitations).toHaveLength(1);
			expect(inviteeContext.body.pendingInvitations[0].organizationName).toBe('Rename Contexto');
		});

		it('24a. the OWNER of one organization cannot rename another one', async () => {
			const otherOwner = await createUser('rename-other-owner');
			const otherId = await createOrganization(otherOwner, 'Rename Ajena');
			const before = await organizationRow(otherId);

			const response = await rename(otherId, { name: 'Tomada' }, owner);
			expectErrorBody(response, 403, NOT_MEMBER);
			expect(JSON.stringify(response.body)).not.toContain('Rename Ajena');
			expect(await organizationRow(otherId)).toEqual(before);
			/// Y el OWNER de la otra tampoco renombra la primera.
			expectErrorBody(await rename(organizationId, { name: 'Tomada' }, otherOwner), 403, NOT_MEMBER);
			expect((await organizationRow(organizationId)).name).toBe('Rename Contexto');
		});
	});

	describe('POST /organization-invitations/:token/reject', () => {
		let owner: TestUser;
		let admin: TestUser;
		let organizationId: string;

		beforeAll(async () => {
			owner = await createUser('reject-owner');
			admin = await createUser('reject-admin');
			organizationId = await createOrganization(owner, 'Reject Org');
			await addMembership(organizationId, admin, 'ADMIN');
		});

		it('12/22/23. the recipient rejects: REJECTED, out of pending, no membership change', async () => {
			const invitee = await createUser('reject-invitee');
			const otherOrganization = await createOrganization(owner, 'Reject Org Paralela');
			const kept = await invite(otherOrganization, owner, invitee, 'DEVELOPER');
			const invitation = await invite(organizationId, admin, invitee, 'ADMIN');

			const contextBefore = await context(invitee);
			expect(contextBefore.body.pendingInvitations.map((i: { invitationId: string }) => i.invitationId).sort())
				.toEqual([invitation.id, kept.id].sort());
			const membershipsBefore = await snapshotTables(['organization_invitations']);

			const response = await reject(invitation.token, invitee);
			expect(response.status).toBe(201);
			expect(response.body).toEqual({
				invitationId: invitation.id,
				organizationId,
				status: 'REJECTED',
			});
			expect(JSON.stringify(response.body)).not.toContain(invitation.token);

			const row = await invitationRow(invitation.id);
			expect(row.status).toBe('REJECTED');
			expect(row.accepted_at).toBeNull();
			expect(row.invited_user_id).toBe(invitee.id);
			/// La otra invitacion del mismo usuario no cambia.
			expect((await invitationRow(kept.id)).status).toBe('PENDING');
			/// Memberships, organizations y demas tablas, identicas.
			expect(await snapshotTables(['organization_invitations'])).toEqual(membershipsBefore);
			expect(await membershipOf(organizationId, invitee.id)).toBeNull();

			const contextAfter = await context(invitee);
			expect(contextAfter.body.pendingInvitations.map((i: { invitationId: string }) => i.invitationId))
				.toEqual([kept.id]);
			expect(contextAfter.body.organizations).toEqual([]);
			const pending = await auth(http().get(`${API}/organization-invitations/me`), invitee);
			expect(pending.body.map((i: { invitationId: string }) => i.invitationId)).toEqual([kept.id]);

			/// OWNER/ADMIN la ven como historico REJECTED; no puede cancelarse.
			const list = await auth(http().get(`${API}/organizations/${organizationId}/invitations`), admin);
			expect(list.body.find((i: { invitationId: string }) => i.invitationId === invitation.id)).toMatchObject({
				status: 'REJECTED',
				acceptedAt: null,
			});
			expectErrorBody(
				await cancel(organizationId, invitation.id, owner),
				409,
				'Invitation cannot be cancelled because its status is REJECTED',
			);

			/// La organization puede volver a invitarlo; esa invitacion nueva es independiente.
			const again = await invite(organizationId, owner, invitee);
			expect((await accept(again.token, invitee)).status).toBe(201);
			expect((await invitationRow(invitation.id)).status).toBe('REJECTED');
			expect((await membershipOf(organizationId, invitee.id)).role).toBe('MEMBER');
		});

		it('13. other users cannot reject it: inviter, OWNER, a third user; 401 without session', async () => {
			const invitee = await createUser('reject-target');
			const third = await createUser('reject-third');
			const invitation = await invite(organizationId, admin, invitee);

			expectErrorBody(await reject(invitation.token, admin), 403, NOT_RECIPIENT);
			expectErrorBody(await reject(invitation.token, owner), 403, NOT_RECIPIENT);
			expectErrorBody(await reject(invitation.token, third), 403, NOT_RECIPIENT);
			expectErrorBody(await reject(invitation.token), 401);
			expect((await invitationRow(invitation.id)).status).toBe('PENDING');

			expectErrorBody(await reject(randomBytes(32).toString('hex'), invitee), 404, NOT_FOUND);
			expect((await reject(invitation.token, invitee)).status).toBe(201);
		});

		it('legacy email-only invitations: rejected by the matching email, bound to that user', async () => {
			const legacyUser = await createUser('reject-legacy');
			const other = await createUser('reject-legacy-other');
			const legacy = await insertLegacyInvitation(organizationId, owner, legacyUser.email);

			expectErrorBody(await reject(legacy.token, other), 403, LEGACY_NOT_RECIPIENT);
			expect((await invitationRow(legacy.id)).invited_user_id).toBeNull();

			const response = await reject(legacy.token, legacyUser);
			expect(response.status).toBe(201);
			const row = await invitationRow(legacy.id);
			expect(row.status).toBe('REJECTED');
			expect(row.invited_user_id).toBe(legacyUser.id);
		});

		it('14. an expired invitation cannot be rejected (by date or already EXPIRED)', async () => {
			const invitee = await createUser('reject-expired');
			const byDate = await invite(organizationId, owner, invitee);
			await dataSource.query(
				`UPDATE organization_invitations SET expires_at = now() - interval '1 minute' WHERE id = $1`,
				[byDate.id],
			);
			expectErrorBody(await reject(byDate.token, invitee), 400, EXPIRED);
			expect((await invitationRow(byDate.id)).status).toBe('PENDING');

			/// Al listar se aplica la regla de expiracion: queda EXPIRED y sigue sin poder rechazarse.
			expect((await context(invitee)).body.pendingInvitations).toEqual([]);
			expect((await invitationRow(byDate.id)).status).toBe('EXPIRED');
			expectErrorBody(await reject(byDate.token, invitee), 400, NOT_PENDING);
			expect((await invitationRow(byDate.id)).status).toBe('EXPIRED');
		});

		it('15/16/17/18. CANCELLED, ACCEPTED and REJECTED are final; a rejected one cannot be accepted', async () => {
			const invitee = await createUser('reject-final');

			const cancelled = await invite(organizationId, owner, invitee);
			expect((await cancel(organizationId, cancelled.id, admin)).status).toBe(201);
			expectErrorBody(await reject(cancelled.token, invitee), 400, NOT_PENDING);
			expect((await invitationRow(cancelled.id)).status).toBe('CANCELLED');

			const rejected = await invite(organizationId, owner, invitee);
			expect((await reject(rejected.token, invitee)).status).toBe(201);
			const rejectedRow = await invitationRow(rejected.id);
			expectErrorBody(await reject(rejected.token, invitee), 400, NOT_PENDING);
			expectErrorBody(await accept(rejected.token, invitee), 400, NOT_PENDING);
			expect(await invitationRow(rejected.id)).toEqual(rejectedRow);
			expect(await membershipOf(organizationId, invitee.id)).toBeNull();

			const accepted = await invite(organizationId, owner, invitee);
			expect((await accept(accepted.token, invitee)).status).toBe(201);
			const membership = await membershipOf(organizationId, invitee.id);
			expectErrorBody(await reject(accepted.token, invitee), 400, NOT_PENDING);
			expect((await invitationRow(accepted.id)).status).toBe('ACCEPTED');
			expect(await membershipOf(organizationId, invitee.id)).toEqual(membership);
		});

		it('rejecting while already belonging to the organization does not touch the membership', async () => {
			const legacyMember = await createUser('reject-already-member');
			await addMembership(organizationId, legacyMember, 'DEVELOPER');
			const membership = await membershipOf(organizationId, legacyMember.id);
			const legacy = await insertLegacyInvitation(organizationId, owner, legacyMember.email);

			expect((await reject(legacy.token, legacyMember)).status).toBe(201);
			expect(await membershipOf(organizationId, legacyMember.id)).toEqual(membership);
		});

		it('24b. rejecting never exposes other organizations and an invitation of B cannot be handled from A', async () => {
			const ownerB = await createUser('reject-owner-b');
			const organizationB = await createOrganization(ownerB, 'Reject Org B Secreta');
			const invitee = await createUser('reject-cross');
			const invitationB = await invite(organizationB, ownerB, invitee);

			/// OWNER/ADMIN de A no lo pueden rechazar ni cancelar desde A.
			expectErrorBody(await reject(invitationB.token, owner), 403, NOT_RECIPIENT);
			expectErrorBody(await cancel(organizationId, invitationB.id, owner), 404);
			const response = await reject(invitationB.token, invitee);
			expect(response.status).toBe(201);
			expect(response.body.organizationId).toBe(organizationB);
			expect(JSON.stringify(response.body)).not.toContain('Reject Org B Secreta');
			expect(JSON.stringify(response.body)).not.toContain(ownerB.email);
			/// La lista administrativa de A no muestra invitaciones de B.
			const listA = await auth(http().get(`${API}/organizations/${organizationId}/invitations`), owner);
			expect(listA.body.map((i: { invitationId: string }) => i.invitationId)).not.toContain(invitationB.id);
		});
	});

	describe('Concurrency', () => {
		let owner: TestUser;
		let organizationId: string;

		beforeAll(async () => {
			owner = await createUser('race-owner');
			organizationId = await createOrganization(owner, 'Race Org');
		});

		it('19. two simultaneous rejections: exactly one 201, the other 400 not pending', async () => {
			const invitee = await createUser('race-double-reject');
			const invitation = await invite(organizationId, owner, invitee);

			const [first, second] = await withInvitationLocked(invitation.id, async () => {
				const a = start(() => reject(invitation.token, invitee));
				await waitForLockWaiters(LOCK_INVITATION_SQL, 1);
				const b = start(() => reject(invitation.token, invitee));
				await waitForLockWaiters(LOCK_INVITATION_SQL, 2);
				return [a, b];
			});
			expect((await first).status).toBe(201);
			expectErrorBody(await second, 400, NOT_PENDING);
			expect((await invitationRow(invitation.id)).status).toBe('REJECTED');

			/// Ronda sin orden forzado: el resultado es siempre uno y uno.
			for (let round = 0; round < 5; round++) {
				const target = await createUser(`race-double-reject-${round}`);
				const inv = await invite(organizationId, owner, target);
				const statuses = (await Promise.all([reject(inv.token, target), reject(inv.token, target)]))
					.map((r) => r.status)
					.sort();
				expect(statuses).toEqual([201, 400]);
				expect((await invitationRow(inv.id)).status).toBe('REJECTED');
			}
		});

		it('20. accept and reject at the same time never end ACCEPTED and REJECTED: whoever locks first wins', async () => {
			/// Rechazo primero: la aceptacion lee REJECTED despues del lock y no crea Membership.
			const rejectFirst = await createUser('race-reject-first');
			const invA = await invite(organizationId, owner, rejectFirst);
			const [rejectA, acceptA] = await withInvitationLocked(invA.id, async () => {
				const r = start(() => reject(invA.token, rejectFirst));
				await waitForLockWaiters(LOCK_INVITATION_SQL, 1);
				const a = start(() => accept(invA.token, rejectFirst));
				await waitForLockWaiters(LOCK_INVITATION_SQL, 2);
				return [r, a];
			});
			expect((await rejectA).status).toBe(201);
			expectErrorBody(await acceptA, 400, NOT_PENDING);
			expect((await invitationRow(invA.id)).status).toBe('REJECTED');
			expect(await membershipOf(organizationId, rejectFirst.id)).toBeNull();

			/// Aceptacion primero: el rechazo lee ACCEPTED y la Membership queda intacta.
			const acceptFirst = await createUser('race-accept-first');
			const invB = await invite(organizationId, owner, acceptFirst);
			const [acceptB, rejectB] = await withInvitationLocked(invB.id, async () => {
				const a = start(() => accept(invB.token, acceptFirst));
				await waitForLockWaiters(LOCK_INVITATION_SQL, 1);
				const r = start(() => reject(invB.token, acceptFirst));
				await waitForLockWaiters(LOCK_INVITATION_SQL, 2);
				return [a, r];
			});
			expect((await acceptB).status).toBe(201);
			expectErrorBody(await rejectB, 400, NOT_PENDING);
			const rowB = await invitationRow(invB.id);
			expect(rowB.status).toBe('ACCEPTED');
			expect(rowB.accepted_at).not.toBeNull();
			expect((await membershipOf(organizationId, acceptFirst.id)).status).toBe('ACTIVE');

			/// Rondas sin orden forzado: el estado final siempre coincide con la Membership.
			for (let round = 0; round < 6; round++) {
				const target = await createUser(`race-accept-reject-${round}`);
				const inv = await invite(organizationId, owner, target);
				const calls = round % 2 === 0
					? [accept(inv.token, target), reject(inv.token, target)]
					: [reject(inv.token, target), accept(inv.token, target)];
				const statuses = (await Promise.all(calls)).map((r) => r.status).sort();
				expect(statuses).toEqual([201, 400]);
				const row = await invitationRow(inv.id);
				const membership = await membershipOf(organizationId, target.id);
				if (row.status === 'ACCEPTED') {
					expect(membership?.status).toBe('ACTIVE');
				} else {
					expect(row.status).toBe('REJECTED');
					expect(membership).toBeNull();
				}
			}
		});

		it('21. cancel and reject at the same time: one wins, the other gets 409 or 400', async () => {
			/// Rechazo primero: la cancelacion (UPDATE condicional sobre PENDING) afecta 0 filas -> 409.
			const rejectFirst = await createUser('race-cancel-after');
			const invA = await invite(organizationId, owner, rejectFirst);
			const [rejectA, cancelA] = await withInvitationLocked(invA.id, async () => {
				const r = start(() => reject(invA.token, rejectFirst));
				await waitForLockWaiters(LOCK_INVITATION_SQL, 1);
				const c = start(() => cancel(organizationId, invA.id, owner));
				await waitForLockWaiters(UPDATE_INVITATION_STATUS_SQL, 1);
				return [r, c];
			});
			expect((await rejectA).status).toBe(201);
			expectErrorBody(await cancelA, 409, 'Invitation is no longer pending and cannot be cancelled');
			expect((await invitationRow(invA.id)).status).toBe('REJECTED');

			/// Cancelacion primero: el rechazo lee CANCELLED despues del lock -> 400.
			const cancelFirst = await createUser('race-cancel-first');
			const invB = await invite(organizationId, owner, cancelFirst);
			const [cancelB, rejectB] = await withInvitationLocked(invB.id, async () => {
				const c = start(() => cancel(organizationId, invB.id, owner));
				await waitForLockWaiters(UPDATE_INVITATION_STATUS_SQL, 1);
				const r = start(() => reject(invB.token, cancelFirst));
				await waitForLockWaiters(LOCK_INVITATION_SQL, 1);
				return [c, r];
			});
			expect((await cancelB).status).toBe(201);
			expectErrorBody(await rejectB, 400, NOT_PENDING);
			expect((await invitationRow(invB.id)).status).toBe('CANCELLED');

			for (let round = 0; round < 6; round++) {
				const target = await createUser(`race-cancel-reject-${round}`);
				const inv = await invite(organizationId, owner, target);
				const [c, r] = await Promise.all([cancel(organizationId, inv.id, owner), reject(inv.token, target)]);
				const row = await invitationRow(inv.id);
				if (row.status === 'CANCELLED') {
					expect([c.status, r.status]).toEqual([201, 400]);
				} else {
					expect(row.status).toBe('REJECTED');
					expect(r.status).toBe(201);
					expect(c.status).toBe(409);
				}
			}
		});

		it('an invitation that expires while the rejection waits for the lock is rejected as expired', async () => {
			const invitee = await createUser('race-expiring');
			const invitation = await invite(organizationId, owner, invitee);

			const [pending] = await withInvitationLocked(
				invitation.id,
				async () => {
					const r = start(() => reject(invitation.token, invitee));
					await waitForLockWaiters(LOCK_INVITATION_SQL, 1);
					return [r];
				},
				'COMMIT',
				`UPDATE organization_invitations SET expires_at = now() - interval '1 second' WHERE id = $1`,
			);
			expectErrorBody(await pending, 400, EXPIRED);
			expect((await invitationRow(invitation.id)).status).toBe('PENDING');
			expect((await context(invitee)).body.pendingInvitations).toEqual([]);
			expect((await invitationRow(invitation.id)).status).toBe('EXPIRED');
		});

		it('regression: a cancellation committed while an acceptance waits is not overwritten as ACCEPTED', async () => {
			const invitee = await createUser('race-cancel-accept');
			const invitation = await invite(organizationId, owner, invitee);

			const [pending] = await withInvitationLocked(
				invitation.id,
				async () => {
					const a = start(() => accept(invitation.token, invitee));
					await waitForLockWaiters(LOCK_INVITATION_SQL, 1);
					return [a];
				},
				'COMMIT',
				`UPDATE organization_invitations SET status = 'CANCELLED' WHERE id = $1`,
			);
			expectErrorBody(await pending, 400, NOT_PENDING);
			expect((await invitationRow(invitation.id)).status).toBe('CANCELLED');
			expect(await membershipOf(organizationId, invitee.id)).toBeNull();
		});

		it('regression: two simultaneous acceptances create a single membership (second answers 400)', async () => {
			for (let round = 0; round < 4; round++) {
				const invitee = await createUser(`race-double-accept-${round}`);
				const invitation = await invite(organizationId, owner, invitee);
				const statuses = (await Promise.all([accept(invitation.token, invitee), accept(invitation.token, invitee)]))
					.map((r) => r.status)
					.sort();
				expect(statuses).toEqual([201, 400]);
				const rows = await dataSource.query(
					'SELECT count(*)::int AS c FROM memberships WHERE organization_id = $1 AND user_id = $2',
					[organizationId, invitee.id],
				);
				expect(rows[0].c).toBe(1);
			}
		});

		it('rename racing with another rename keeps one of the two names, never a mix', async () => {
			const names = ['Race Nombre Uno', 'Race Nombre Dos'];
			const responses = await Promise.all(names.map((name) => rename(organizationId, { name }, owner)));
			expect(responses.map((r) => r.status)).toEqual([200, 200]);
			expect(names).toContain((await organizationRow(organizationId)).name);
		});
	});

	describe('Regression of existing organization and invitation flows', () => {
		it('create organization, invite, list, duplicate 409, cancel, accept and rejoin from LEFT', async () => {
			const owner = await createUser('regression-owner');
			const invitee = await createUser('regression-invitee');
			const organizationId = await createOrganization(owner, '  Regression Org  ');
			const created = await organizationRow(organizationId);
			expect(created.name).toBe('Regression Org');
			expect((await membershipOf(organizationId, owner.id))).toMatchObject({ role: 'OWNER', status: 'ACTIVE' });

			const first = await invite(organizationId, owner, invitee, 'DEVELOPER');
			const duplicate = await auth(http().post(`${API}/organizations/${organizationId}/invitations`), owner)
				.send({ userId: invitee.id, role: 'MEMBER' });
			expectErrorBody(duplicate, 409);
			const ownerInvite = await auth(http().post(`${API}/organizations/${organizationId}/invitations`), owner)
				.send({ userId: invitee.id, role: 'OWNER' });
			expectErrorBody(ownerInvite, 400);

			const cancelled = await cancel(organizationId, first.id, owner);
			expect(cancelled.status).toBe(201);
			expect(cancelled.body.status).toBe('CANCELLED');
			expectErrorBody(await cancel(organizationId, first.id, owner), 409);
			expectErrorBody(await accept(first.token, invitee), 400, NOT_PENDING);

			const second = await invite(organizationId, owner, invitee, 'DEVELOPER');
			const pending = await auth(http().get(`${API}/organization-invitations/me`), invitee);
			expect(pending.body).toHaveLength(1);
			expect(pending.body[0]).toMatchObject({ invitationId: second.id, organizationName: 'Regression Org', token: second.token });
			const accepted = await accept(second.token, invitee);
			expect(accepted.status).toBe(201);
			expect(accepted.body).toMatchObject({ role: 'DEVELOPER', status: 'ACTIVE' });
			const membershipId = accepted.body.id;
			expect((await invitationRow(second.id)).accepted_at).not.toBeNull();

			const list = await auth(http().get(`${API}/organizations/${organizationId}/invitations`), owner);
			expect(list.body.map((i: { status: string }) => i.status)).toEqual(['ACCEPTED', 'CANCELLED']);
			expect(JSON.stringify(list.body)).not.toContain(second.token);

			expect((await auth(http().post(`${API}/organizations/${organizationId}/leave`), invitee)).status).toBe(201);
			const third = await invite(organizationId, owner, invitee, 'MEMBER');
			const rejoined = await accept(third.token, invitee);
			expect(rejoined.status).toBe(201);
			expect(rejoined.body).toMatchObject({ id: membershipId, role: 'MEMBER', status: 'ACTIVE' });

			const ctx = await context(invitee);
			expect(ctx.body.organizations.map((o: { id: string; role: string }) => [o.id, o.role]))
				.toEqual([[organizationId, 'MEMBER']]);
			expect(ctx.body.pendingInvitations).toEqual([]);
		});
	});

	describe('Secrets', () => {
		it('no invitation or session token appears in the captured logs', () => {
			const logs = capturedLogs.join('');
			expect(secrets.size).toBeGreaterThan(40);
			for (const secret of secrets) {
				expect(logs.includes(secret)).toBe(false);
			}
		});
	});
});
