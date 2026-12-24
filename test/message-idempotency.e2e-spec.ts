/**
 * Idempotencia del envio de mensajes y adjuntos del Workspace (Prompt 60) contra un PostgreSQL REAL y
 * AISLADO, con dos instancias de NestJS sobre la misma base, mas procesos separados que se matan y reinician.
 *
 * Requiere `AUTH_SESSIONS_TEST_DATABASE_URL` apuntando a una base local descartable (se recrea con
 * `dropSchema`; no compartirla con otra suite en paralelo). Sin la variable la suite se omite; con un
 * host que no sea local falla sin conectarse: nunca corre contra Neon. No lee `.env`. Firebase y
 * Cloudinary se reemplazan por dobles sin red: no sale ningun push ni se sube o borra ningun archivo.
 *
 *   AUTH_SESSIONS_TEST_DATABASE_URL=postgres://... npx jest --config test/jest-e2e.json test/message-idempotency --runInBand
 */
import { INestApplication, InternalServerErrorException } from '@nestjs/common';
import { ChildProcess, fork } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import type { Message } from 'firebase-admin/messaging';
import * as http from 'http';
import { join } from 'path';
import { Client } from 'pg';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { PostgresQueryRunner } from 'typeorm/driver/postgres/PostgresQueryRunner';
import { User } from '../src/auth/entities/user.entity';
import { hashPassword } from '../src/auth/helpers/password-hashing';
import { AuthSessionsService } from '../src/auth/services/auth-sessions.service';
import { assertLocalDatabase, ExternalDoubles, startIdempotencyApp } from './message-idempotency.app';

const DB_URL = process.env.AUTH_SESSIONS_TEST_DATABASE_URL;
const describeWithDb = DB_URL ? describe : describe.skip;

const JWT_SECRET = `p60-test-secret-${randomUUID()}`;
const PASSWORD = 'Passw0rdP60';
const API = '/api/v1';
const KEYS_TABLE = 'discussion_message_idempotency_keys';
const MISMATCH = 'Idempotency-Key was already used with a different request';
const DELETED = 'The message created with this Idempotency-Key was deleted';
const INVALID_KEY = 'Idempotency-Key must be a UUID v4';

const PNG = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
	'base64',
);

jest.setTimeout(120_000);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => Promise<boolean> | boolean, label: string): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (!(await condition())) {
		if (Date.now() > deadline) throw new Error(`Timeout waiting for: ${label}`);
		await sleep(15);
	}
}

/** Pushes que "aceptaria" Firebase. No hay red. */
const pushes: Message[] = [];

/** Almacenamiento en memoria compartido por las dos instancias, como lo seria Cloudinary. */
const cloudinary = {
	assets: new Set<string>(),
	uploads: 0,
	deletes: [] as string[],
	failNextUploads: 0,
	/** Si se define, cada subida espera a que se cumpla antes de terminar. */
	gate: null as null | (() => Promise<void>),
	reset() {
		this.assets.clear();
		this.uploads = 0;
		this.deletes = [];
		this.failNextUploads = 0;
		this.gate = null;
	},
};
const external: ExternalDoubles = {
	onPush: (messages) => {
		pushes.push(...messages);
	},
	async upload() {
		cloudinary.uploads++;
		if (cloudinary.failNextUploads > 0) {
			cloudinary.failNextUploads--;
			throw new InternalServerErrorException('Cloudinary upload failed');
		}
		const publicId = `workspace/${randomUUID()}`;
		cloudinary.assets.add(publicId);
		await cloudinary.gate?.();
		return { publicId };
	},
	remove(publicId) {
		cloudinary.deletes.push(publicId);
		return cloudinary.assets.delete(publicId) ? 'ok' : 'not found';
	},
};

interface TestUser {
	id: string;
	token: string;
	refreshToken: string;
	sessionId: string;
}

interface Instance {
	url: string;
}

interface ChildInstance extends Instance {
	process: ChildProcess;
	pushes: number;
	uploads: number;
}

/** Instancia de NestJS en otro proceso (memoria, pool y passport propios). */
function startChild(): Promise<ChildInstance> {
	const child = fork(join(__dirname, 'message-idempotency.app.ts'), [], {
		cwd: join(__dirname, '..'),
		execArgv: ['-r', 'ts-node/register/transpile-only', '-r', 'tsconfig-paths/register'],
		env: { ...process.env, P60_CHILD_DB_URL: DB_URL, JWT_SECRET_KEY: JWT_SECRET, TZ: 'UTC' },
		silent: true,
	});
	const instance: ChildInstance = { process: child, url: '', pushes: 0, uploads: 0 };
	let errors = '';
	child.stderr?.on('data', (chunk) => (errors += String(chunk)));
	child.stdout?.resume();
	return new Promise((resolve, reject) => {
		child.once('exit', (code) => reject(new Error(`Child exited (${code}) ${errors}`)));
		child.on('message', (message: { type: string; url?: string; count?: number }) => {
			if (message.type === 'push') instance.pushes += message.count ?? 0;
			if (message.type === 'upload') instance.uploads++;
			if (message.type === 'ready') {
				instance.url = message.url ?? '';
				resolve(instance);
			}
		});
	});
}

/** SIGKILL: sin cierre ordenado, como una caida. */
async function killChild(instance: ChildInstance): Promise<void> {
	const exited = new Promise((resolve) => instance.process.once('exit', resolve));
	instance.process.kill('SIGKILL');
	await exited;
}

describeWithDb('Workspace message idempotency (integration, isolated PostgreSQL)', () => {
	const logs: string[] = [];
	let performanceReport = '';
	const apps: INestApplication[] = [];
	let main: Instance;
	let second: Instance;
	let db: DataSource;
	let sessions: AuthSessionsService;

	let author: TestUser;
	let peer: TestUser;
	let outsider: TestUser;
	let orgA: string;
	let orgB: string;
	let discussion: string;
	let otherDiscussion: string;
	let discussionB: string;

	async function startInstance(dropSchema = false): Promise<Instance> {
		const app = await startIdempotencyApp(DB_URL!, external, dropSchema);
		apps.push(app);
		return { url: await app.getUrl() };
	}

	async function createUser(label: string): Promise<TestUser> {
		const repository = db.getRepository(User);
		const user = await repository.save(
			repository.create({
				email: `${label}-${randomUUID().slice(0, 8)}@p60.test`,
				password: await hashPassword(PASSWORD),
				fullName: `P60 ${label}`,
			}),
		);
		const session = await sessions.createSession(user.id, undefined);
		return {
			id: user.id,
			token: session.accessToken,
			refreshToken: session.refreshToken,
			sessionId: session.sessionId,
		};
	}

	async function addMembership(organizationId: string, user: TestUser, role = 'MEMBER'): Promise<void> {
		await db.query(
			`INSERT INTO memberships (user_id, organization_id, role, status, joined_at) VALUES ($1, $2, $3, 'ACTIVE', now())`,
			[user.id, organizationId, role],
		);
	}

	async function createOrganization(owner: TestUser, label: string): Promise<string> {
		const [row] = await db.query(
			`INSERT INTO organizations (name, slug, created_by) VALUES ($1, $2, $3) RETURNING id`,
			[`P60 ${label}`, `p60-${label}-${randomUUID().slice(0, 8)}`, owner.id],
		);
		await addMembership(row.id, owner, 'OWNER');
		return row.id;
	}

	async function createDiscussion(organizationId: string, user: TestUser): Promise<string> {
		const [row] = await db.query(
			`INSERT INTO discussions (organization_id, type, title, created_by) VALUES ($1, 'IDEA', 'P60', $2) RETURNING id`,
			[organizationId, user.id],
		);
		return row.id;
	}

	interface SendOptions {
		user?: TestUser | null;
		org?: string;
		discussion?: string;
		key?: string;
		on?: Instance;
	}

	const messagesPath = (options: SendOptions) =>
		`${API}/organizations/${options.org ?? orgA}/workspace/discussions/${options.discussion ?? discussion}/messages`;

	function decorate(req: request.Test, options: SendOptions): request.Test {
		if (options.user !== null) req.set('Authorization', `Bearer ${(options.user ?? author).token}`);
		if (options.key !== undefined) req.set('Idempotency-Key', options.key);
		return req;
	}

	const send = (content: string, options: SendOptions = {}) =>
		decorate(request((options.on ?? main).url).post(messagesPath(options)), options).send({ content });

	const sendFile = (
		options: SendOptions & { file?: Buffer; name?: string; content?: string; type?: string } = {},
	) => {
		const req = decorate(request((options.on ?? main).url).post(`${messagesPath(options)}/files`), options)
			.field('type', options.type ?? 'IMAGE')
			.attach('file', options.file ?? PNG, options.name ?? 'foto.png');
		return options.content === undefined ? req : req.field('content', options.content);
	};

	const messageIds = async (discussionId = discussion): Promise<string[]> =>
		(
			await db.query(`SELECT id FROM discussion_messages WHERE discussion_id = $1 ORDER BY created_at, id`, [discussionId])
		).map((row: { id: string }) => row.id);

	const keyRows = (key: string): Promise<Array<Record<string, any>>> =>
		db.query(`SELECT * FROM ${KEYS_TABLE} WHERE idempotency_key = $1`, [key]);

	/** Los push salen en segundo plano: espera el esperado y un margen para detectar de mas. */
	async function expectPushCount(expected: number): Promise<void> {
		await waitFor(() => pushes.length >= expected, `${expected} pushes`);
		await sleep(150);
		expect(pushes).toHaveLength(expected);
	}

	function expectError(response: request.Response, status: number, message: string): void {
		expect({ status: response.status, message: response.body.message }).toEqual({ status, message });
	}

	/** Ejecuta `work` con la fila de la Discussion bloqueada por otra conexion, como una transaccion larga. */
	async function withDiscussionLocked(
		discussionId: string,
		work: (helpers: { waiting: (count: number) => Promise<void>; blocker: Client }) => Promise<void>,
	): Promise<void> {
		const blocker = new Client({ connectionString: DB_URL });
		await blocker.connect();
		try {
			await blocker.query('BEGIN');
			await blocker.query('SELECT 1 FROM discussions WHERE id = $1 FOR UPDATE', [discussionId]);
			await work({ blocker, waiting: (count) => waitFor(async () => (await lockedBackends()).length === count, `${count} blocked`) });
		} finally {
			await blocker.query('ROLLBACK');
			await blocker.end();
		}
	}

	const lockedBackends = (): Promise<Array<{ pid: number }>> =>
		db.query(
			`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
		);

	/** POST crudo que se puede abandonar a mitad de camino, como un timeout del cliente. */
	function abandonableSend(content: string, key: string): http.ClientRequest {
		const body = JSON.stringify({ content });
		const req = http.request(`${main.url}${messagesPath({})}`, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${author.token}`,
				'Content-Type': 'application/json',
				'Content-Length': Buffer.byteLength(body),
				'Idempotency-Key': key,
			},
		});
		req.on('error', () => undefined);
		req.end(body);
		return req;
	}

	/** El proximo COMMIT de una transaccion que inserto un mensaje se aplica, pero su confirmacion se pierde. */
	function loseNextCommitAck(): jest.SpyInstance {
		const original = PostgresQueryRunner.prototype.commitTransaction;
		const spy = jest.spyOn(PostgresQueryRunner.prototype, 'commitTransaction');
		spy.mockImplementationOnce(async function (this: PostgresQueryRunner) {
			await original.call(this);
			throw new Error('Connection terminated unexpectedly');
		});
		return spy;
	}

	beforeAll(async () => {
		assertLocalDatabase(DB_URL!);
		process.env.JWT_SECRET_KEY = JWT_SECRET;
		process.env.TZ = 'UTC';
		delete process.env.DATABASE_URL;
		delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
		for (const stream of [process.stdout, process.stderr]) {
			jest.spyOn(stream, 'write').mockImplementation((chunk: any) => {
				logs.push(String(chunk));
				return true;
			});
		}

		main = await startInstance(true);
		second = await startInstance();
		db = apps[0].get(DataSource);
		sessions = apps[0].get(AuthSessionsService);

		author = await createUser('author');
		peer = await createUser('peer');
		outsider = await createUser('outsider');
		orgA = await createOrganization(peer, 'a');
		orgB = await createOrganization(outsider, 'b');
		await addMembership(orgA, author);
		await addMembership(orgB, author);
		discussionB = await createDiscussion(orgB, outsider);
		/// Unico dispositivo: un push por mensaje nuevo de `author` en la organization A.
		await db.query(
			`INSERT INTO user_devices (user_id, session_id, fcm_token, platform, last_seen_at) VALUES ($1, $2, $3, 'ANDROID', now())`,
			[peer.id, peer.sessionId, `p60-device-${randomUUID()}`],
		);
	});

	beforeEach(async () => {
		discussion = await createDiscussion(orgA, peer);
		otherDiscussion = await createDiscussion(orgA, peer);
		cloudinary.reset();
		pushes.length = 0;
	});

	afterAll(async () => {
		jest.restoreAllMocks();
		for (const app of apps) await app.close();
	});

	describe('Compatibility without the header', () => {
		it('sends text and files as before; identical requests are different messages and no key is stored', async () => {
			const responses = [await send('hola'), await send('hola'), await sendFile(), await sendFile()];
			for (const response of responses) {
				expect(response.status).toBe(201);
				expect(response.headers['idempotency-replayed']).toBeUndefined();
			}
			expect(await messageIds()).toHaveLength(4);
			expect(cloudinary.uploads).toBe(2);
			const [{ count }] = await db.query(
				`SELECT count(*)::int FROM ${KEYS_TABLE} WHERE discussion_id = $1`,
				[discussion],
			);
			expect(count).toBe(0);
			await expectPushCount(4);
		});

		it('the 201 body has the same shape with and without a key, for new messages and for replays', async () => {
			const key = randomUUID();
			const plain = await send('uno');
			const keyed = await send('uno', { key });
			const replay = await send('uno', { key });
			const shape = (body: Record<string, any>) => ({
				message: Object.keys(body).sort(),
				author: Object.keys(body.author).sort(),
				discussion: Object.keys(body.discussion).sort(),
			});
			expect(shape(keyed.body)).toEqual(shape(plain.body));
			expect(replay.body).toEqual(keyed.body);
			expect(JSON.stringify(replay.body)).not.toMatch(/password|idempotency|fingerprint/i);
		});
	});

	describe('Header validation', () => {
		it.each([
			['empty', ''],
			['not a UUID', 'mi-clave-1'],
			['UUID v1', 'c232ab00-9414-11ec-b3c8-9f6bdeced846'],
			['nil UUID', '00000000-0000-0000-0000-000000000000'],
			['two keys', `${randomUUID()}, ${randomUUID()}`],
			['too long', 'a'.repeat(4000)],
			['SQL', `${randomUUID()}'; DROP TABLE users;--`],
		])('%s: 400 and nothing is written or uploaded', async (_label, key) => {
			expectError(await send('x', { key }), 400, INVALID_KEY);
			expectError(await sendFile({ key }), 400, INVALID_KEY);
			expect(await messageIds()).toHaveLength(0);
			expect(cloudinary.uploads).toBe(0);
		});

		it('a key is case-insensitive', async () => {
			const key = randomUUID();
			const first = await send('x', { key: key.toUpperCase() });
			const retry = await send('x', { key });
			expect(retry.body.id).toBe(first.body.id);
			expect(await messageIds()).toHaveLength(1);
		});

		it('Web: the preflight of an allowed origin accepts the header', async () => {
			const response = await request(main.url)
				.options(messagesPath({}))
				.set('Origin', 'http://localhost:8080')
				.set('Access-Control-Request-Method', 'POST')
				.set('Access-Control-Request-Headers', 'authorization,content-type,idempotency-key');
			expect(response.status).toBe(204);
			expect(response.headers['access-control-allow-headers'].toLowerCase()).toContain('idempotency-key');
		});
	});

	describe('Sequential retries', () => {
		it('text: same 201 and same message; no second row, push or read-state change', async () => {
			const key = randomUUID();
			await db.query(
				`INSERT INTO discussion_read_states (discussion_id, user_id, last_read_at) VALUES ($1, $2, now() + interval '1 second')`,
				[discussion, author.id],
			);
			const readState = () => db.query(`SELECT * FROM discussion_read_states WHERE discussion_id = $1`, [discussion]);

			const first = await send('  hola  ', { key });
			const before = await readState();
			expect(first.status).toBe(201);
			expect(first.headers['idempotency-replayed']).toBeUndefined();

			for (let attempt = 0; attempt < 3; attempt++) {
				const retry = await send('hola', { key });
				expect(retry.status).toBe(201);
				expect(retry.headers['idempotency-replayed']).toBe('true');
				expect(retry.body).toEqual(first.body);
			}
			expect(await messageIds()).toEqual([first.body.id]);
			expect(await readState()).toEqual(before);
			await expectPushCount(1);
		});

		it('file: the retry does not upload again and keeps the same asset', async () => {
			const key = randomUUID();
			const first = await sendFile({ key, content: 'mira' });
			const retry = await sendFile({ key, content: 'mira' });
			expect(first.status).toBe(201);
			expect(retry.status).toBe(201);
			expect(retry.headers['idempotency-replayed']).toBe('true');
			expect(retry.body).toEqual(first.body);
			expect(cloudinary.uploads).toBe(1);
			expect(cloudinary.deletes).toEqual([]);
			expect(await messageIds()).toHaveLength(1);
			await expectPushCount(1);
		});

		it('different keys with identical content are different messages', async () => {
			await send('igual', { key: randomUUID() });
			await send('igual', { key: randomUUID() });
			expect(await messageIds()).toHaveLength(2);
			await expectPushCount(2);
		});

		it('an edited message is replayed with its current content', async () => {
			const key = randomUUID();
			const first = await send('original', { key });
			await request(main.url)
				.patch(`${messagesPath({})}/${first.body.id}`)
				.set('Authorization', `Bearer ${author.token}`)
				.send({ content: 'editado' })
				.expect(200);
			const retry = await send('original', { key });
			expect(retry.status).toBe(201);
			expect(retry.body).toMatchObject({ id: first.body.id, content: 'editado' });
		});

		it('a message deleted by its author is not resurrected: 410, without uploading', async () => {
			for (const sender of [send.bind(null, 'x'), sendFile]) {
				const key = randomUUID();
				const first = await sender({ key });
				await request(main.url)
					.delete(`${messagesPath({})}/${first.body.id}`)
					.set('Authorization', `Bearer ${author.token}`)
					.expect(200);
				const uploads = cloudinary.uploads;
				expectError(await sender({ key }), 410, DELETED);
				expect(cloudinary.uploads).toBe(uploads);
			}
			expect(await messageIds()).toHaveLength(0);
		});
	});

	describe('Same key with a different request', () => {
		it('text: other content, other discussion or other endpoint is 409 and writes nothing', async () => {
			const key = randomUUID();
			await send('uno', { key });
			expectError(await send('dos', { key }), 409, MISMATCH);
			expectError(await send('uno', { key, discussion: otherDiscussion }), 409, MISMATCH);
			expectError(await sendFile({ key, content: 'uno' }), 409, MISMATCH);
			expect(await messageIds()).toHaveLength(1);
			expect(await messageIds(otherDiscussion)).toHaveLength(0);
			expect(cloudinary.uploads).toBe(0);
			await expectPushCount(1);
		});

		it('file: other bytes, name, caption or type is 409 without uploading', async () => {
			const key = randomUUID();
			await sendFile({ key, content: 'pie' });
			const otherBytes = Buffer.concat([PNG, Buffer.from([0])]);
			for (const change of [{ file: otherBytes }, { name: 'otra.png' }, { content: 'otro' }, { content: undefined }, { type: 'FILE' }]) {
				expectError(await sendFile({ key, content: 'pie', ...change }), 409, MISMATCH);
			}
			expect(cloudinary.uploads).toBe(1);
			expect(await messageIds()).toHaveLength(1);
		});

		it('a rejected request does not consume the key', async () => {
			const key = randomUUID();
			expect((await send('   ', { key })).status).toBe(400);
			expect((await sendFile({ key, content: '   ' })).status).toBe(400);
			expect(cloudinary.uploads).toBe(0);
			expect((await send('valido', { key })).status).toBe(201);
			expect(await messageIds()).toHaveLength(1);
		});
	});

	describe('Concurrency', () => {
		it.each([2, 10])('%i simultaneous text requests across two instances: one message, one push', async (count) => {
			const key = randomUUID();
			let pending: Array<Promise<request.Response>> = [];
			await withDiscussionLocked(discussion, async ({ waiting }) => {
				pending = Array.from({ length: count }, (_, index) =>
					send('a la vez', { key, on: index % 2 ? second : main }).then((response) => response),
				);
				/// Todas dentro de su transaccion, esperando el mismo bloqueo, antes de soltarlas.
				await waiting(count);
			});
			const responses = await Promise.all(pending);
			expect(responses.map((response) => response.status)).toEqual(Array(count).fill(201));
			expect(new Set(responses.map((response) => response.body.id)).size).toBe(1);
			expect(responses.filter((response) => !response.headers['idempotency-replayed'])).toHaveLength(1);
			expect(await messageIds()).toHaveLength(1);
			expect(await keyRows(key)).toHaveLength(1);
			await expectPushCount(1);
		});

		it('10 simultaneous uploads: one message, losers delete only their own asset', async () => {
			const key = randomUUID();
			cloudinary.gate = () => waitFor(() => cloudinary.uploads === 10, '10 uploads');
			const responses = await Promise.all(
				Array.from({ length: 10 }, (_, index) => sendFile({ key, on: index % 2 ? second : main })),
			);
			expect(responses.map((response) => response.status)).toEqual(Array(10).fill(201));
			expect(new Set(responses.map((response) => response.body.id)).size).toBe(1);
			const kept = responses[0].body.cloudinaryPublicId;
			expect(cloudinary.uploads).toBe(10);
			expect([...cloudinary.assets]).toEqual([kept]);
			expect(cloudinary.deletes).toHaveLength(9);
			expect(cloudinary.deletes).not.toContain(kept);
			expect(await messageIds()).toHaveLength(1);
			await expectPushCount(1);
		});

		it('same key and different content at the same time: one message, the rest 409', async () => {
			const key = randomUUID();
			const responses = await Promise.all(
				Array.from({ length: 6 }, (_, index) => send(`contenido ${index}`, { key, on: index % 2 ? second : main })),
			);
			expect(responses.map((response) => response.status).sort()).toEqual([201, 409, 409, 409, 409, 409]);
			expect(await messageIds()).toHaveLength(1);
		});

		it('same key in two discussions at the same time: the unique key decides, no deadlock', async () => {
			for (let round = 0; round < 10; round++) {
				const key = randomUUID();
				const responses = await Promise.all([
					send('x', { key }),
					send('x', { key, discussion: otherDiscussion, on: second }),
				]);
				expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
			}
			expect((await messageIds()).length + (await messageIds(otherDiscussion)).length).toBe(10);
		});

		it('the second request waits for an uncommitted claim and takes over if it is rolled back', async () => {
			const key = randomUUID();
			const other = new Client({ connectionString: DB_URL });
			await other.connect();
			await other.query('BEGIN');
			await other.query(
				`INSERT INTO ${KEYS_TABLE} (organization_id, user_id, idempotency_key, discussion_id, message_id, request_fingerprint)
				VALUES ($1, $2, $3, $4, $5, $6)`,
				[orgA, author.id, key, otherDiscussion, randomUUID(), 'f'.repeat(64)],
			);
			const pending = send('x', { key }).then((response) => response);
			await waitFor(async () => (await lockedBackends()).length === 1, 'request blocked');
			await other.query('ROLLBACK');
			await other.end();
			const response = await pending;
			expect(response.status).toBe(201);
			expect(await messageIds()).toEqual([response.body.id]);
		});
	});

	describe('Lost responses, failures and restarts', () => {
		it('the client times out while the server commits: the retry returns that message', async () => {
			const key = randomUUID();
			await withDiscussionLocked(discussion, async ({ waiting }) => {
				const abandoned = abandonableSend('perdido', key);
				await waiting(1);
				abandoned.destroy();
			});
			await waitFor(async () => (await messageIds()).length === 1, 'commit without client');
			const retry = await send('perdido', { key });
			expect(retry.status).toBe(201);
			expect(retry.headers['idempotency-replayed']).toBe('true');
			expect(await messageIds()).toEqual([retry.body.id]);
			await expectPushCount(1);
		});

		it('text: COMMIT applied but its acknowledgement lost is a 500; the retry resolves it', async () => {
			const key = randomUUID();
			const spy = loseNextCommitAck();
			const first = await send('x', { key });
			spy.mockRestore();
			expect(first.status).toBe(500);
			const retry = await send('x', { key });
			expect(retry.status).toBe(201);
			expect(retry.headers['idempotency-replayed']).toBe('true');
			expect(await messageIds()).toEqual([retry.body.id]);
		});

		it.each([true, false])('file (with key: %s): a lost COMMIT acknowledgement keeps the asset of the saved message', async (withKey) => {
			const key = withKey ? randomUUID() : undefined;
			const spy = loseNextCommitAck();
			const response = await sendFile({ key });
			spy.mockRestore();
			expect(response.status).toBe(201);
			expect([...cloudinary.assets]).toEqual([response.body.cloudinaryPublicId]);
			expect(cloudinary.deletes).toEqual([]);
			expect(await messageIds()).toEqual([response.body.id]);
			await expectPushCount(1);
		});

		it('connection killed before COMMIT: nothing persists, the key is free and the retry creates one', async () => {
			const key = randomUUID();
			let pending!: Promise<request.Response>;
			await withDiscussionLocked(discussion, async ({ waiting }) => {
				pending = send('x', { key }).then((response) => response);
				await waiting(1);
				const [{ pid }] = await lockedBackends();
				await db.query('SELECT pg_terminate_backend($1)', [pid]);
				expect((await pending).status).toBe(500);
			});
			expect(await messageIds()).toHaveLength(0);
			expect(await keyRows(key)).toHaveLength(0);
			const retry = await send('x', { key });
			expect(retry.status).toBe(201);
			expect(retry.headers['idempotency-replayed']).toBeUndefined();
			expect(await messageIds()).toHaveLength(1);
		});

		it('database error in the INSERT: message and key roll back together and the upload is discarded', async () => {
			await db.query(`
				CREATE FUNCTION p60_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'p60 forced failure'; END $$;
				CREATE CONSTRAINT TRIGGER p60_fail AFTER INSERT ON discussion_messages DEFERRABLE INITIALLY DEFERRED
				FOR EACH ROW EXECUTE FUNCTION p60_fail();
			`);
			const textKey = randomUUID();
			const fileKey = randomUUID();
			try {
				/// El trigger es diferido: falla el propio COMMIT, con ambas filas ya insertadas.
				expect((await send('x', { key: textKey })).status).toBe(500);
				expect((await sendFile({ key: fileKey })).status).toBe(500);
			} finally {
				await db.query('DROP TRIGGER p60_fail ON discussion_messages; DROP FUNCTION p60_fail();');
			}
			expect(await messageIds()).toHaveLength(0);
			expect([...(await keyRows(textKey)), ...(await keyRows(fileKey))]).toHaveLength(0);
			expect(cloudinary.assets.size).toBe(0);
			await expectPushCount(0);

			expect((await send('x', { key: textKey })).status).toBe(201);
			expect((await sendFile({ key: fileKey })).status).toBe(201);
			expect(await messageIds()).toHaveLength(2);
		});

		it('temporary Cloudinary failure: 500, the key stays free and the retry creates one message', async () => {
			const key = randomUUID();
			cloudinary.failNextUploads = 1;
			expect((await sendFile({ key })).status).toBe(500);
			expect(await keyRows(key)).toHaveLength(0);
			const retry = await sendFile({ key });
			expect(retry.status).toBe(201);
			expect(await messageIds()).toEqual([retry.body.id]);
			expect(cloudinary.assets.size).toBe(1);
			await expectPushCount(1);
		});

		it('discussion deleted during the upload: 404 and the asset is discarded', async () => {
			const key = randomUUID();
			cloudinary.gate = async () => {
				await db.query('DELETE FROM discussions WHERE id = $1', [discussion]);
			};
			expectError(await sendFile({ key }), 404, 'Discussion not found');
			expect(cloudinary.assets.size).toBe(0);
		});

		it('separate processes: 10 simultaneous requests, then SIGKILL and a new process, keep one message', async () => {
			const children = await Promise.all([startChild(), startChild()]);
			const key = randomUUID();
			const fileKey = randomUUID();
			const responses = await Promise.all(
				Array.from({ length: 10 }, (_, index) => send('x', { key, on: children[index % 2] })),
			);
			const file = await sendFile({ key: fileKey, on: children[0] });
			expect(responses.map((response) => response.status)).toEqual(Array(10).fill(201));
			expect(responses.filter((response) => !response.headers['idempotency-replayed'])).toHaveLength(1);
			expect(file.status).toBe(201);
			await waitFor(() => children[0].pushes + children[1].pushes >= 2, 'pushes of the children');
			await Promise.all(children.map(killChild));

			const restarted = await startChild();
			const retry = await send('x', { key, on: restarted });
			const retryFile = await sendFile({ key: fileKey, on: restarted });
			await sleep(150);
			await killChild(restarted);
			expect(retry.body).toEqual(responses[0].body);
			expect(retry.headers['idempotency-replayed']).toBe('true');
			expect(retryFile.body).toEqual(file.body);
			expect(await messageIds()).toHaveLength(2);
			expect(children[0].pushes + children[1].pushes).toBe(2);
			expect({ pushes: restarted.pushes, uploads: restarted.uploads }).toEqual({ pushes: 0, uploads: 0 });
		});
	});

	describe('Authorization and tenant isolation', () => {
		it('without credentials or with an invalid token a known key is 401', async () => {
			const key = randomUUID();
			await send('x', { key });
			expect((await send('x', { key, user: null })).status).toBe(401);
			expect((await send('x', { key, user: { ...author, token: 'invalid' } })).status).toBe(401);
		});

		it('the key of another user is independent: neither blocks nor reveals', async () => {
			const key = randomUUID();
			const mine = await send('mio', { key });
			const theirs = await send('de otro', { key, user: peer });
			expect(theirs.status).toBe(201);
			expect(theirs.headers['idempotency-replayed']).toBeUndefined();
			expect(theirs.body.id).not.toBe(mine.body.id);
			expect((await send('mio', { key })).body.id).toBe(mine.body.id);
			expect(await keyRows(key)).toHaveLength(2);
		});

		it('the same key in another organization is independent', async () => {
			const key = randomUUID();
			const inA = await send('x', { key });
			const inB = await send('y', { key, org: orgB, discussion: discussionB });
			expect(inB.status).toBe(201);
			expect(inB.body.id).not.toBe(inA.body.id);
			expect(inB.body.discussion.organizationId).toBe(orgB);
			/// La Discussion de A a traves de la ruta de B: mismo 404 que una inexistente, con o sin clave usada.
			expectError(await send('x', { key, org: orgB }), 404, 'Discussion not found');
			expectError(await send('x', { key: randomUUID(), org: orgB, discussion: randomUUID() }), 404, 'Discussion not found');
		});

		it('a user outside the organization gets the same 403 with a known key and with a new one', async () => {
			const key = randomUUID();
			await send('x', { key });
			for (const attempt of [key, randomUUID()]) {
				expectError(await send('x', { key: attempt, user: outsider }), 403, 'User does not belong to this organization');
				expectError(await sendFile({ key: attempt, user: outsider }), 403, 'User does not belong to this organization');
			}
		});

		it.each(['SUSPENDED', 'LEFT'])('membership %s after the send: the retry is 403 and reveals nothing', async (status) => {
			const user = await createUser('losing-access');
			await addMembership(orgA, user);
			const key = randomUUID();
			const fileKey = randomUUID();
			const first = await send('confidencial', { key, user });
			await sendFile({ key: fileKey, user });
			await db.query(`UPDATE memberships SET status = $1 WHERE user_id = $2`, [status, user.id]);
			for (const response of [await send('confidencial', { key, user }), await sendFile({ key: fileKey, user })]) {
				expect(response.status).toBe(403);
				expect(response.text).not.toContain('confidencial');
				expect(response.text).not.toContain(first.body.id);
			}
			await db.query(`UPDATE memberships SET status = 'ACTIVE' WHERE user_id = $1`, [user.id]);
			expect((await send('confidencial', { key, user })).body.id).toBe(first.body.id);
		});

		it('revoked session: 401; a new session or a renewed token of the same user keeps the operation', async () => {
			const user = await createUser('sessions');
			await addMembership(orgA, user);
			const key = randomUUID();
			const first = await send('x', { key, user });

			const refreshed = await request(main.url).post(`${API}/auth/refresh`).send({ refreshToken: user.refreshToken });
			expect(refreshed.status).toBe(200);
			expect((await send('x', { key, user: { ...user, token: refreshed.body.accessToken } })).body.id).toBe(first.body.id);

			await db.query(`UPDATE auth_sessions SET revoked_at = now(), revoked_reason = 'LOGOUT' WHERE user_id = $1`, [user.id]);
			expect((await send('x', { key, user })).status).toBe(401);

			const session = await sessions.createSession(user.id, undefined);
			expect((await send('x', { key, user: { ...user, token: session.accessToken } })).body.id).toBe(first.body.id);

			await db.query(`UPDATE users SET "isActive" = false WHERE id = $1`, [user.id]);
			expect((await send('x', { key, user: { ...user, token: session.accessToken } })).status).toBe(401);
		});

		it('deleted discussion: 404, and its keys are removed with it', async () => {
			const key = randomUUID();
			await send('x', { key });
			await db.query('DELETE FROM discussions WHERE id = $1', [discussion]);
			expectError(await send('x', { key }), 404, 'Discussion not found');
			expect(await keyRows(key)).toHaveLength(0);
		});

		it('organization deletion removes its keys, also racing with sends, without 5xx', async () => {
			for (let round = 0; round < 5; round++) {
				const organizationId = await createOrganization(peer, `del${round}`);
				await addMembership(organizationId, author);
				const target = await createDiscussion(organizationId, peer);
				const options = { org: organizationId, discussion: target };
				await send('x', { ...options, key: randomUUID() });
				await db.query(
					`INSERT INTO security_verifications
						(user_id, organization_id, purpose, status, code_hash, max_attempts, expires_at, verified_at, authorization_expires_at)
					VALUES ($1, $2, 'DELETE_ORGANIZATION', 'VERIFIED', $3, 5, now() + interval '10 minutes', now(), now() + interval '10 minutes')`,
					[peer.id, organizationId, 'f'.repeat(64)],
				);
				const [deleted, ...sent] = await Promise.all([
					request(main.url)
						.delete(`${API}/organizations/${organizationId}`)
						.set('Authorization', `Bearer ${peer.token}`)
						.then((response) => response),
					...Array.from({ length: 6 }, () => send('y', { ...options, key: randomUUID(), on: second })),
				]);
				expect(deleted.status).toBe(204);
				for (const response of sent) expect([201, 403, 404]).toContain(response.status);
				const [{ count }] = await db.query(`SELECT count(*)::int FROM ${KEYS_TABLE} WHERE organization_id = $1`, [organizationId]);
				expect(count).toBe(0);
			}
		});
	});

	describe('Persistence', () => {
		it('stores only ids, the hash and the date', async () => {
			const key = randomUUID();
			const first = await send('contenido-p60', { key });
			const [row] = await keyRows(key);
			expect(row).toEqual({
				organization_id: orgA,
				user_id: author.id,
				idempotency_key: key,
				discussion_id: discussion,
				message_id: first.body.id,
				request_fingerprint: createHash('sha256')
					.update(JSON.stringify(['message', discussion, 'contenido-p60']))
					.digest('hex'),
				created_at: expect.any(Date),
			});
		});

		it('every stored key points to a message of its own user and discussion, or to a deleted one', async () => {
			const rows = await db.query(`
				SELECT 1 FROM ${KEYS_TABLE} k
				JOIN discussions d ON d.id = k.discussion_id
				LEFT JOIN discussion_messages m ON m.id = k.message_id
				WHERE d.organization_id <> k.organization_id
					OR (m.id IS NOT NULL AND (m.author_id <> k.user_id OR m.discussion_id <> k.discussion_id))
			`);
			expect(rows).toHaveLength(0);
		});

		it('performance: the key adds no significant cost and a retry uses the primary key', async () => {
			await db.transaction(async (manager) => {
				/// Siembra masiva sin validar las FKs fila por fila.
				await manager.query(`SET LOCAL session_replication_role = replica`);
				await manager.query(
				`INSERT INTO ${KEYS_TABLE} (organization_id, user_id, idempotency_key, discussion_id, message_id, request_fingerprint)
				SELECT $1, $2, gen_random_uuid(), $3, gen_random_uuid(), repeat('0', 64) FROM generate_series(1, 50000)`,
				[orgA, author.id, otherDiscussion],
				);
			});
			await db.query(`ANALYZE ${KEYS_TABLE}`);
			const time = async (work: (index: number) => PromiseLike<request.Response>) => {
				const samples: number[] = [];
				for (let index = 0; index < 150; index++) {
					const start = process.hrtime.bigint();
					expect((await work(index)).status).toBe(201);
					samples.push(Number(process.hrtime.bigint() - start) / 1e6);
				}
				return samples.sort((a, b) => a - b)[75];
			};
			const keys = Array.from({ length: 150 }, () => randomUUID());
			const plain = await time((index) => send(`m${index}`));
			const keyed = await time((index) => send(`m${index}`, { key: keys[index] }));
			const replay = await time((index) => send(`m${index}`, { key: keys[index] }));
			expect(await messageIds()).toHaveLength(300);
			const plan = await db.query(
				`EXPLAIN SELECT * FROM ${KEYS_TABLE} WHERE organization_id = $1 AND user_id = $2 AND idempotency_key = $3`,
				[orgA, author.id, keys[0]],
			);
			expect(JSON.stringify(plan)).toMatch(/Index Scan using \\"PK_/);
			performanceReport = `median ms: without key ${plain.toFixed(1)}, with key ${keyed.toFixed(1)}, retry ${replay.toFixed(1)}`;
			/// Umbral amplio: solo detecta una regresion grosera, no ruido de la maquina.
			expect(keyed).toBeLessThan(plain * 3 + 20);
		});
	});

	it('logs contain no keys, message contents, tokens or file URLs, and no deadlock', () => {
		const text = logs.join('');
		expect(text).toContain('p60 forced failure');
		for (const secret of ['confidencial', 'contenido-p60', author.token, author.refreshToken, 'files.test']) {
			expect(text).not.toContain(secret);
		}
		expect(text).not.toContain('deadlock detected');
		expect(text).not.toContain('duplicate key');
		return db.query(`SELECT idempotency_key FROM ${KEYS_TABLE} WHERE request_fingerprint <> repeat('0', 64)`).then((rows) => {
			expect(rows.length).toBeGreaterThan(100);
			for (const row of rows) expect(text).not.toContain(row.idempotency_key);
			jest.restoreAllMocks();
			console.info(performanceReport);
		});
	});
});
