/**
 * Idempotencia de la creacion de Discussions contra un PostgreSQL REAL y AISLADO, con dos instancias de
 * NestJS sobre la misma base. Mismos requisitos y resguardos que `message-idempotency.e2e-spec.ts`:
 * sin `AUTH_SESSIONS_TEST_DATABASE_URL` se omite, con un host no local falla sin conectarse, no lee
 * `.env` y reemplaza Firebase y Cloudinary por dobles sin red.
 *
 *   AUTH_SESSIONS_TEST_DATABASE_URL=postgres://... npx jest --config test/jest-e2e.json test/discussion-idempotency --runInBand
 */
import { INestApplication } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { Message } from 'firebase-admin/messaging';
import * as http from 'http';
import { Client } from 'pg';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { PostgresQueryRunner } from 'typeorm/driver/postgres/PostgresQueryRunner';
import { User } from '../src/auth/entities/user.entity';
import { hashPassword } from '../src/auth/helpers/password-hashing';
import { AuthSessionsService } from '../src/auth/services/auth-sessions.service';
import { assertLocalDatabase, startIdempotencyApp } from './message-idempotency.app';

const DB_URL = process.env.AUTH_SESSIONS_TEST_DATABASE_URL;
const describeWithDb = DB_URL ? describe : describe.skip;

const KEYS_TABLE = 'discussion_message_idempotency_keys';
const MISMATCH = 'Idempotency-Key was already used with a different request';

jest.setTimeout(60_000);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => Promise<boolean> | boolean, label: string): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (!(await condition())) {
		if (Date.now() > deadline) throw new Error(`Timeout waiting for: ${label}`);
		await sleep(15);
	}
}

interface TestUser {
	id: string;
	token: string;
	sessionId: string;
}

interface CreateOptions {
	user?: TestUser | null;
	org?: string;
	key?: string;
	on?: string;
}

describeWithDb('Workspace discussion creation idempotency (integration, isolated PostgreSQL)', () => {
	const pushes: Message[] = [];
	const apps: INestApplication[] = [];
	let main: string;
	let second: string;
	let db: DataSource;
	let sessions: AuthSessionsService;
	let author: TestUser;
	let peer: TestUser;
	let outsider: TestUser;
	let orgA: string;
	let orgB: string;

	async function startInstance(dropSchema = false): Promise<string> {
		const app = await startIdempotencyApp(
			DB_URL!,
			{
				onPush: (messages) => void pushes.push(...messages),
				upload: () => Promise.reject(new Error('No uploads expected')),
				remove: () => 'ok',
			},
			dropSchema,
		);
		apps.push(app);
		return app.getUrl();
	}

	async function createUser(label: string): Promise<TestUser> {
		const repository = db.getRepository(User);
		const user = await repository.save(
			repository.create({
				email: `${label}-${randomUUID().slice(0, 8)}@topics.test`,
				password: await hashPassword('Passw0rdTopics'),
				fullName: `Topics ${label}`,
			}),
		);
		const session = await sessions.createSession(user.id, undefined);
		return { id: user.id, token: session.accessToken, sessionId: session.sessionId };
	}

	const addMembership = (organizationId: string, user: TestUser, role = 'MEMBER') =>
		db.query(
			`INSERT INTO memberships (user_id, organization_id, role, status, joined_at) VALUES ($1, $2, $3, 'ACTIVE', now())`,
			[user.id, organizationId, role],
		);

	async function createOrganization(owner: TestUser): Promise<string> {
		const [row] = await db.query(
			`INSERT INTO organizations (name, slug, created_by) VALUES ('Topics', $1, $2) RETURNING id`,
			[`topics-${randomUUID().slice(0, 8)}`, owner.id],
		);
		await addMembership(row.id, owner, 'OWNER');
		return row.id;
	}

	async function createTag(organizationId = orgA): Promise<string> {
		const response = await request(main)
			.post(`/api/v1/organizations/${organizationId}/workspace/tags`)
			.set('Authorization', `Bearer ${peer.token}`)
			.send({ name: `tag-${randomUUID().slice(0, 8)}` });
		expect(response.status).toBe(201);
		return response.body.id;
	}

	const path = (org = orgA) => `/api/v1/organizations/${org}/workspace/discussions`;
	/** Titulo unico por prueba: permite contar las Discussions que quedaron. */
	const topic = (extra: object = {}) => ({
		type: 'IDEA',
		title: `tema-${randomUUID()}`,
		initialMessageContent: 'descripcion',
		...extra,
	});

	function create(body: object, options: CreateOptions = {}): request.Test {
		const req = request(options.on ?? main).post(path(options.org));
		if (options.user !== null) req.set('Authorization', `Bearer ${(options.user ?? author).token}`);
		if (options.key !== undefined) req.set('Idempotency-Key', options.key);
		return req.send(body);
	}

	const topicIds = async (title: string): Promise<string[]> =>
		(await db.query(`SELECT id FROM discussions WHERE title = $1`, [title])).map((row: { id: string }) => row.id);

	const keyRows = (key: string): Promise<Array<Record<string, string>>> =>
		db.query(`SELECT * FROM ${KEYS_TABLE} WHERE idempotency_key = $1`, [key]);

	const blockedBackends = (): Promise<Array<{ pid: number }>> =>
		db.query(
			`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
		);

	/** La clave registrada y sin confirmar por otra conexion: frena la creacion justo antes de su COMMIT. */
	async function withPendingClaim(key: string, work: (blocker: Client) => Promise<void>): Promise<void> {
		const [{ id }] = await db.query(
			`INSERT INTO discussions (organization_id, type, title, created_by) VALUES ($1, 'IDEA', 'bloqueo', $2) RETURNING id`,
			[orgA, peer.id],
		);
		const blocker = new Client({ connectionString: DB_URL });
		await blocker.connect();
		try {
			await blocker.query('BEGIN');
			await blocker.query(
				`INSERT INTO ${KEYS_TABLE} (organization_id, user_id, idempotency_key, discussion_id, message_id, request_fingerprint)
				VALUES ($1, $2, $3, $4, $5, $6)`,
				[orgA, author.id, key, id, randomUUID(), 'f'.repeat(64)],
			);
			await work(blocker);
		} finally {
			await blocker.query('ROLLBACK');
			await blocker.end();
		}
	}

	async function expectPushCount(expected: number): Promise<void> {
		await waitFor(() => pushes.length >= expected, `${expected} pushes`);
		await sleep(150);
		expect(pushes).toHaveLength(expected);
	}

	function expectReplay(response: request.Response, id: string): void {
		expect(response.status).toBe(201);
		expect(response.headers['idempotency-replayed']).toBe('true');
		expect(response.body.id).toBe(id);
	}

	function expectError(response: request.Response, status: number, message: string): void {
		expect({ status: response.status, message: response.body.message }).toEqual({ status, message });
	}

	beforeAll(async () => {
		assertLocalDatabase(DB_URL!);
		process.env.JWT_SECRET_KEY = `topics-test-${randomUUID()}`;
		process.env.TZ = 'UTC';
		delete process.env.DATABASE_URL;
		delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
		main = await startInstance(true);
		second = await startInstance();
		db = apps[0].get(DataSource);
		sessions = apps[0].get(AuthSessionsService);
		author = await createUser('author');
		peer = await createUser('peer');
		outsider = await createUser('outsider');
		orgA = await createOrganization(peer);
		orgB = await createOrganization(outsider);
		await addMembership(orgA, author);
		await addMembership(orgB, author);
		// Unico dispositivo: un push por Discussion nueva de `author` en la organization A.
		await db.query(
			`INSERT INTO user_devices (user_id, session_id, fcm_token, platform, last_seen_at) VALUES ($1, $2, $3, 'ANDROID', now())`,
			[peer.id, peer.sessionId, `topics-device-${randomUUID()}`],
		);
	});

	beforeEach(() => {
		pushes.length = 0;
	});

	afterAll(async () => {
		jest.restoreAllMocks();
		for (const app of apps) await app.close();
	});

	it('without the header: identical requests create different discussions and store no key', async () => {
		const body = topic();
		const [{ count: before }] = await db.query(`SELECT count(*)::int FROM ${KEYS_TABLE}`);
		const responses = [await create(body), await create(body)];
		for (const response of responses) {
			expect(response.status).toBe(201);
			expect(response.headers['idempotency-replayed']).toBeUndefined();
		}
		expect(await topicIds(body.title)).toHaveLength(2);
		const [{ count: after }] = await db.query(`SELECT count(*)::int FROM ${KEYS_TABLE}`);
		expect(after).toBe(before);
	});

	it('retry: same discussion and same body, with one message, one key and one push', async () => {
		const key = randomUUID();
		const body = topic({ tagIds: [await createTag()] });
		const first = await create(body, { key });
		expect(first.status).toBe(201);
		expect(first.headers['idempotency-replayed']).toBeUndefined();
		const retry = await create(body, { key: key.toUpperCase(), on: second });
		expectReplay(retry, first.body.id);
		expect(retry.body).toEqual(first.body);
		expect(await topicIds(body.title)).toEqual([first.body.id]);
		const messages = await db.query(`SELECT id FROM discussion_messages WHERE discussion_id = $1`, [first.body.id]);
		expect(messages).toHaveLength(1);
		expect(await keyRows(key)).toMatchObject([
			{ organization_id: orgA, user_id: author.id, discussion_id: first.body.id, message_id: messages[0].id },
		]);
		await expectPushCount(1);
	});

	it('invalid keys are 400 and create nothing', async () => {
		const body = topic();
		for (const key of ['', 'not-a-uuid', '6ba7b810-9dad-11d1-80b4-00c04fd430c8']) {
			expectError(await create(body, { key }), 400, 'Idempotency-Key must be a UUID v4');
		}
		expect(await topicIds(body.title)).toHaveLength(0);
	});

	it('same key with a different request is 409; trimming and id order are not differences', async () => {
		const key = randomUUID();
		const tags = [await createTag(), await createTag()];
		const body = topic({ tagIds: tags });
		const first = await create(body, { key });
		expect(first.status).toBe(201);
		expectReplay(
			await create({ ...body, title: ` ${body.title} `, tagIds: [...tags].reverse() }, { key }),
			first.body.id,
		);
		for (const change of [
			{ title: `${body.title}-otro` },
			{ type: 'ERROR' },
			{ initialMessageContent: 'otra' },
			{ tagIds: [tags[0]] },
			{ tagIds: [], moduleIds: tags },
		]) {
			expectError(await create({ ...body, ...change }, { key }), 409, MISMATCH);
		}
		expect(await topicIds(body.title)).toHaveLength(1);
		expect(await topicIds(`${body.title}-otro`)).toHaveLength(0);
	});

	it('messages and discussions share the key space: reusing a key across them is 409', async () => {
		const sendMessage = (discussionId: string, key: string) =>
			request(main)
				.post(`${path()}/${discussionId}/messages`)
				.set('Authorization', `Bearer ${author.token}`)
				.set('Idempotency-Key', key)
				.send({ content: 'descripcion' });
		const topicKey = randomUUID();
		const messageKey = randomUUID();
		const created = await create(topic(), { key: topicKey });
		expectError(await sendMessage(created.body.id, topicKey), 409, MISMATCH);
		expect((await sendMessage(created.body.id, messageKey)).status).toBe(201);
		const body = topic();
		expectError(await create(body, { key: messageKey }), 409, MISMATCH);
		expect(await topicIds(body.title)).toHaveLength(0);
	});

	it('a rejected request does not consume the key', async () => {
		const key = randomUUID();
		const body = topic();
		expect((await create({ ...body, tagIds: [randomUUID()] }, { key })).status).toBe(404);
		expect(await keyRows(key)).toHaveLength(0);
		const response = await create(body, { key });
		expect(response.status).toBe(201);
		expect(response.headers['idempotency-replayed']).toBeUndefined();
	});

	it('the replay returns the current discussion, also if its tag or initial message were deleted', async () => {
		const key = randomUUID();
		const tagId = await createTag();
		const body = topic({ tagIds: [tagId] });
		const first = await create(body, { key });
		await db.query(`UPDATE discussions SET title = 'editado' WHERE id = $1`, [first.body.id]);
		await db.query(`DELETE FROM discussion_messages WHERE discussion_id = $1`, [first.body.id]);
		await db.query(`DELETE FROM discussion_tags WHERE tag_id = $1`, [tagId]);
		await db.query(`DELETE FROM tags WHERE id = $1`, [tagId]);
		const retry = await create(body, { key });
		expectReplay(retry, first.body.id);
		expect(retry.body.title).toBe('editado');
		expect(await topicIds(body.title)).toHaveLength(0);
	});

	it('20 simultaneous requests on two instances create one discussion and one push', async () => {
		for (let round = 0; round < 5; round++) {
			pushes.length = 0;
			const key = randomUUID();
			const body = topic();
			const responses = await Promise.all(
				Array.from({ length: 20 }, (_, index) => create(body, { key, on: index % 2 ? second : main })),
			);
			expect(responses.map((response) => response.status)).toEqual(Array(20).fill(201));
			expect(responses.filter((response) => !response.headers['idempotency-replayed'])).toHaveLength(1);
			const ids = await topicIds(body.title);
			expect(ids).toHaveLength(1);
			expect(new Set(responses.map((response) => response.body.id))).toEqual(new Set(ids));
			await expectPushCount(1);
		}
	});

	it('same key and different content at the same time: one discussion, the rest 409', async () => {
		const key = randomUUID();
		const bodies = Array.from({ length: 6 }, () => topic());
		const responses = await Promise.all(
			bodies.map((body, index) => create(body, { key, on: index % 2 ? second : main })),
		);
		expect(responses.map((response) => response.status).sort()).toEqual([201, 409, 409, 409, 409, 409]);
		const counts = await Promise.all(bodies.map(async (body) => (await topicIds(body.title)).length));
		expect(counts.reduce((total, count) => total + count, 0)).toBe(1);
	});

	it('the client gives up while the server is saving: the retry returns that discussion', async () => {
		const key = randomUUID();
		const body = topic();
		await withPendingClaim(key, async () => {
			const payload = JSON.stringify(body);
			const abandoned = http.request(`${main}${path()}`, {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${author.token}`,
					'Content-Type': 'application/json',
					'Content-Length': Buffer.byteLength(payload),
					'Idempotency-Key': key,
				},
			});
			abandoned.on('error', () => undefined);
			abandoned.end(payload);
			await waitFor(async () => (await blockedBackends()).length === 1, 'request blocked');
			abandoned.destroy();
		});
		await waitFor(async () => (await topicIds(body.title)).length === 1, 'commit without client');
		const [id] = await topicIds(body.title);
		expectReplay(await create(body, { key }), id);
		expect(await topicIds(body.title)).toEqual([id]);
		await expectPushCount(1);
	});

	it('COMMIT applied but its acknowledgement lost is a 500; the retry resolves it', async () => {
		const key = randomUUID();
		const body = topic();
		const original = PostgresQueryRunner.prototype.commitTransaction;
		const spy = jest.spyOn(PostgresQueryRunner.prototype, 'commitTransaction');
		spy.mockImplementationOnce(async function (this: PostgresQueryRunner) {
			await original.call(this);
			throw new Error('Connection terminated unexpectedly');
		});
		const first = await create(body, { key });
		spy.mockRestore();
		expect(first.status).toBe(500);
		const [id] = await topicIds(body.title);
		expectReplay(await create(body, { key }), id);
		expect(await topicIds(body.title)).toEqual([id]);
	});

	it('connection killed before COMMIT: nothing persists and the retry creates one', async () => {
		const key = randomUUID();
		const body = topic();
		await withPendingClaim(key, async () => {
			const pending = create(body, { key }).then((response) => response);
			await waitFor(async () => (await blockedBackends()).length === 1, 'request blocked');
			const [{ pid }] = await blockedBackends();
			await db.query('SELECT pg_terminate_backend($1)', [pid]);
			expect((await pending).status).toBe(500);
		});
		expect(await topicIds(body.title)).toHaveLength(0);
		expect(await keyRows(key)).toHaveLength(0);
		const retry = await create(body, { key });
		expect(retry.status).toBe(201);
		expect(retry.headers['idempotency-replayed']).toBeUndefined();
		expect(await topicIds(body.title)).toEqual([retry.body.id]);
	});

	it('the key never replaces authorization and is independent per user and organization', async () => {
		const key = randomUUID();
		const body = topic();
		const first = await create(body, { key });
		expect((await create(body, { key, user: null })).status).toBe(401);
		const denied = await create(body, { key, user: outsider });
		const deniedNew = await create(body, { key: randomUUID(), user: outsider });
		expect(denied.status).toBe(403);
		expect(denied.body.message).toBe(deniedNew.body.message);
		for (const options of [{ user: peer }, { org: orgB }]) {
			const other = await create(body, { key, ...options });
			expect(other.status).toBe(201);
			expect(other.headers['idempotency-replayed']).toBeUndefined();
			expect(other.body.id).not.toBe(first.body.id);
		}
		await db.query(`UPDATE memberships SET status = 'SUSPENDED' WHERE user_id = $1 AND organization_id = $2`, [author.id, orgA]);
		const suspended = await create(body, { key });
		await db.query(`UPDATE memberships SET status = 'ACTIVE' WHERE user_id = $1 AND organization_id = $2`, [author.id, orgA]);
		expect(suspended.status).toBe(403);
	});

	// Crear una Discussion mientras se elimina su organization puede dar 500 por la FK de `discussions`,
	// con o sin clave: es anterior a la idempotencia. Aca se comprueba que no queden claves ni Discussions.
	it('organization deletion racing with creations leaves no keys or discussions', async () => {
		for (let round = 0; round < 5; round++) {
			const org = await createOrganization(peer);
			await addMembership(org, author);
			await create(topic(), { org, key: randomUUID() });
			await db.query(
				`INSERT INTO security_verifications
					(user_id, organization_id, purpose, status, code_hash, max_attempts, expires_at, verified_at, authorization_expires_at)
				VALUES ($1, $2, 'DELETE_ORGANIZATION', 'VERIFIED', $3, 5, now() + interval '10 minutes', now(), now() + interval '10 minutes')`,
				[peer.id, org, 'f'.repeat(64)],
			);
			const [deleted, ...created] = await Promise.all([
				request(main).delete(`/api/v1/organizations/${org}`).set('Authorization', `Bearer ${peer.token}`).then((response) => response),
				...Array.from({ length: 6 }, () => create(topic(), { org, key: randomUUID(), on: second })),
			]);
			expect(deleted.status).toBe(204);
			for (const response of created) expect([201, 403, 404, 500]).toContain(response.status);
			for (const table of [KEYS_TABLE, 'discussions']) {
				const [{ count }] = await db.query(`SELECT count(*)::int FROM ${table} WHERE organization_id = $1`, [org]);
				expect(count).toBe(0);
			}
		}
	});
});
