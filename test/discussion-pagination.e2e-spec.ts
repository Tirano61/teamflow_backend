/**
 * Paginacion del listado de Discussions del Workspace (Prompt 56) contra un PostgreSQL REAL y AISLADO.
 *
 * `GET /organizations/:organizationId/workspace/discussions` pagina por cursor (keyset sobre
 * `created_at DESC, id ASC`) desde el Prompt 34. Esta suite verifica el contrato vigente con datos
 * reales: limites de pagina, validacion estricta de parametros, filtros, orden determinista con
 * empates, escrituras entre paginas, aislamiento entre organizations, compatibilidad con el cliente
 * Flutter actual, volumen significativo y regresiones de las operaciones vecinas del Workspace.
 *
 * Requiere `AUTH_SESSIONS_TEST_DATABASE_URL` apuntando a una base local descartable (se recrea con
 * `dropSchema`; correr las suites de a una con `--runInBand`). Sin la variable la suite se omite; con
 * un host que no sea local falla sin conectarse: nunca corre contra Neon. No lee `.env`. Firebase se
 * reemplaza por un doble sin red: no sale ningun push real.
 *
 *   AUTH_SESSIONS_TEST_DATABASE_URL=postgres://... npx jest --config test/jest-e2e.json test/discussion-pagination --runInBand
 *
 * Variables opcionales:
 * - `P56_PERF_VOLUME`: Discussions de la organization de la prueba de volumen (default 20000).
 * - `P56_PERF_REPORT`: ruta de un archivo JSON donde dejar tiempos y planes `EXPLAIN ANALYZE`.
 */
import { ConsoleLogger, INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { createHmac, randomUUID } from 'crypto';
import { writeFileSync } from 'fs';
import { join } from 'path';
import * as request from 'supertest';
import { DataSource, Logger as TypeOrmLogger } from 'typeorm';
import type { Message, SendResponse } from 'firebase-admin/messaging';
import { AuthModule } from '../src/auth/auth.module';
import { User } from '../src/auth/entities/user.entity';
import { hashPassword } from '../src/auth/helpers/password-hashing';
import { AuthSessionsService } from '../src/auth/services/auth-sessions.service';
import { FirebaseMessagingService } from '../src/firebase/firebase-messaging.service';
import { GlobalHttpExceptionFilter } from '../src/filters/global-http-exception.filter';
import { deriveDiscussionListCursorKey } from '../src/workspace/helpers/discussion-list-cursor.helper';
import { WorkspaceModule } from '../src/workspace/workspace.module';

const DB_URL = process.env.AUTH_SESSIONS_TEST_DATABASE_URL;
const describeWithDb = DB_URL ? describe : describe.skip;

const JWT_SECRET = `p56-test-secret-${randomUUID()}`;
const PASSWORD = 'Passw0rdP56';
const API = '/api/v1';
const ERROR_KEYS = ['statusCode', 'error', 'message', 'timestamp', 'path'];
const STATUSES = ['NEW', 'REVIEW', 'IN_PROGRESS', 'RESOLVED'] as const;
const TYPES = ['ERROR', 'IDEA', 'IMPROVEMENT', 'QUESTION'] as const;
const PERF_VOLUME = Number(process.env.P56_PERF_VOLUME ?? 20000);
const PERF_REPORT = process.env.P56_PERF_REPORT;

/** Claves de cada item que hoy parsea el cliente Flutter (`DiscussionModel.fromJson`). */
const ITEM_KEYS = [
	'assignedDevelopers',
	'components',
	'createdAt',
	'createdBy',
	'id',
	'isUnread',
	'organizationId',
	'status',
	'tags',
	'title',
	'type',
	'updatedAt',
	'workModules',
];

type Status = (typeof STATUSES)[number];
type DiscussionType = (typeof TYPES)[number];
type Role = 'OWNER' | 'ADMIN' | 'DEVELOPER' | 'MEMBER';
type MembershipStatus = 'ACTIVE' | 'SUSPENDED' | 'LEFT';
type QueryInput = Record<string, string | number | boolean> | Array<[string, string]>;

jest.setTimeout(900_000);

function assertLocalDatabase(url: string): void {
	const { hostname } = new URL(url);
	if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname)) {
		throw new Error(`Refusing to run destructive tests against non-local host "${hostname}"`);
	}
}

/** `YYYY-MM-DD HH:MM:SS.ffffff` (columna `timestamp`), `offsetSeconds` antes de `base`. */
function sqlTimestamp(base: Date, offsetSeconds: number, micros: number): string {
	const iso = new Date(base.getTime() - offsetSeconds * 1000).toISOString();
	return `${iso.slice(0, 10)} ${iso.slice(11, 19)}.${String(micros).padStart(6, '0')}`;
}

function countBy<T>(values: T[], key: (value: T) => string): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const value of values) counts[key(value)] = (counts[key(value)] ?? 0) + 1;
	return counts;
}

/** Registra las sentencias SQL que ejecuta TypeORM (para contarlas y explicarlas). */
class CapturingLogger implements TypeOrmLogger {
	readonly queries: Array<{ query: string; parameters: unknown[] }> = [];
	logQuery(query: string, parameters?: unknown[]) {
		this.queries.push({ query, parameters: parameters ?? [] });
	}
	logQueryError() {}
	logQuerySlow() {}
	logSchemaBuild() {}
	logMigration() {}
	log() {}
}

/** Doble de Firebase: no hay red. Ninguna prueba registra dispositivos, asi que no deberia usarse. */
const sentBatches: Message[][] = [];
const fakeFirebase = Object.assign(Object.create(FirebaseMessagingService.prototype), {
	sendEachInBatches: (messages: Message[]): Promise<SendResponse[]> => {
		sentBatches.push(messages);
		return Promise.resolve(messages.map(() => ({ success: true, messageId: `msg-${randomUUID()}` }) as SendResponse));
	},
	sendToDevice: () => Promise.reject(new Error('Real push sending is not allowed in tests')),
}) as FirebaseMessagingService;

interface TestUser {
	id: string;
	email: string;
	token: string;
}

interface SeedSpec {
	createdAt: string;
	createdBy: TestUser;
	status?: Status;
	type?: DiscussionType;
	moduleIds?: string[];
	componentIds?: string[];
	tagIds?: string[];
	assigneeIds?: string[];
	/** Usuarios que la leyeron hasta su creacion (read-state con `last_read_at = created_at`). */
	readByUserIds?: string[];
}

interface Seeded {
	id: string;
	createdAt: string;
	createdById: string;
	status: Status;
	type: DiscussionType;
	moduleIds: string[];
	componentIds: string[];
	tagIds: string[];
	assigneeIds: string[];
	readByUserIds: string[];
}

interface ListPage {
	items: Array<Record<string, any>>;
	pageInfo: { nextCursor: string | null; hasNextPage: boolean };
	summary: { total: number; byStatus: Record<Status, number> } | null;
}

describeWithDb('Workspace discussion list pagination (integration, isolated PostgreSQL)', () => {
	let app: INestApplication;
	let baseUrl: string;
	let dataSource: DataSource;
	let sessions: AuthSessionsService;
	const sqlLogger = new CapturingLogger();
	const cursorKey = deriveDiscussionListCursorKey(JWT_SECRET);
	const perfReport: Record<string, unknown> = {};

	// Usuarios y organizations del fixture principal (organization A, solo lectura en las pruebas).
	let owner: TestUser;
	let member: TestUser;
	let developer: TestUser;
	let multi: TestUser;
	let ownerB: TestUser;
	let outsider: TestUser;
	let suspended: TestUser;
	let leftUser: TestUser;
	let orgA: string;
	let orgB: string;
	let orgEmpty: string;
	let moduleA1: string;
	let moduleA2: string;
	let componentA1: string;
	let componentA2: string;
	let tagA1: string;
	let tagA2: string;
	let moduleB1: string;
	let seededA: Seeded[];
	let seededB: Seeded[];
	let orderA: string[];

	const http = () => request(baseUrl);
	const auth = (req: request.Test, user?: TestUser) =>
		user ? req.set('Authorization', `Bearer ${user.token}`) : req;

	function queryString(input: QueryInput): string {
		const pairs = Array.isArray(input)
			? input
			: Object.entries(input).map(([key, value]) => [key, String(value)] as [string, string]);
		const text = new URLSearchParams(pairs).toString();
		return text ? `?${text}` : '';
	}

	const list = (user: TestUser | undefined, organizationId: string, query: QueryInput = {}) =>
		auth(http().get(`${API}/organizations/${organizationId}/workspace/discussions${queryString(query)}`), user);

	async function createUser(label: string): Promise<TestUser> {
		const email = `${label}-${randomUUID().slice(0, 8)}@p56.test`;
		const repository = dataSource.getRepository(User);
		const user = await repository.save(
			repository.create({ email, password: await hashPassword(PASSWORD), fullName: `P56 ${label}` }),
		);
		const session = await sessions.createSession(user.id, undefined);
		return { id: user.id, email, token: session.accessToken };
	}

	async function addMembership(
		organizationId: string,
		user: TestUser,
		role: Role,
		status: MembershipStatus = 'ACTIVE',
	): Promise<void> {
		await dataSource.query(
			`INSERT INTO memberships (user_id, organization_id, role, status, joined_at) VALUES ($1, $2, $3, $4, now())`,
			[user.id, organizationId, role, status],
		);
	}

	async function setMembershipStatus(organizationId: string, user: TestUser, status: MembershipStatus) {
		await dataSource.query(`UPDATE memberships SET status = $3 WHERE organization_id = $1 AND user_id = $2`, [
			organizationId,
			user.id,
			status,
		]);
	}

	async function createOrganization(ownerUser: TestUser, label: string): Promise<string> {
		const rows = await dataSource.query(
			`INSERT INTO organizations (name, slug, created_by) VALUES ($1, $2, $3) RETURNING id`,
			[`P56 ${label}`, `p56-${label}-${randomUUID().slice(0, 8)}`.toLowerCase(), ownerUser.id],
		);
		await addMembership(rows[0].id, ownerUser, 'OWNER');
		return rows[0].id;
	}

	async function insertCatalog(table: 'work_modules' | 'components' | 'tags', organizationId: string, name: string) {
		const id = randomUUID();
		if (table === 'tags') {
			await dataSource.query(`INSERT INTO tags (id, organization_id, name, normalized_name) VALUES ($1, $2, $3, $4)`, [
				id,
				organizationId,
				name,
				name.toLowerCase(),
			]);
		} else {
			await dataSource.query(`INSERT INTO ${table} (id, organization_id, name) VALUES ($1, $2, $3)`, [id, organizationId, name]);
		}
		return id;
	}

	async function insertPairs(table: string, column: string, pairs: Array<[string, string]>) {
		if (!pairs.length) return;
		await dataSource.query(
			`INSERT INTO ${table} (discussion_id, ${column}) SELECT * FROM unnest($1::uuid[], $2::uuid[])`,
			[pairs.map((pair) => pair[0]), pairs.map((pair) => pair[1])],
		);
	}

	async function seedDiscussions(organizationId: string, specs: SeedSpec[]): Promise<Seeded[]> {
		const seeded: Seeded[] = specs.map((spec, index) => ({
			id: randomUUID(),
			createdAt: spec.createdAt,
			createdById: spec.createdBy.id,
			status: spec.status ?? STATUSES[index % STATUSES.length],
			type: spec.type ?? TYPES[index % TYPES.length],
			moduleIds: spec.moduleIds ?? [],
			componentIds: spec.componentIds ?? [],
			tagIds: spec.tagIds ?? [],
			assigneeIds: spec.assigneeIds ?? [],
			readByUserIds: spec.readByUserIds ?? [],
		}));
		if (!seeded.length) return seeded;

		await dataSource.query(
			`INSERT INTO discussions (id, organization_id, type, title, status, created_by, created_at, updated_at)
			SELECT t.id, $1, t.type::discussion_type_enum, t.title, t.status::discussion_status_enum, t.created_by, t.created_at, t.created_at
			FROM unnest($2::uuid[], $3::text[], $4::text[], $5::text[], $6::uuid[], $7::timestamp[]) AS t(id, type, title, status, created_by, created_at)`,
			[
				organizationId,
				seeded.map((row) => row.id),
				seeded.map((row) => row.type),
				seeded.map((row, index) => `P56 discussion ${index}`),
				seeded.map((row) => row.status),
				seeded.map((row) => row.createdById),
				seeded.map((row) => row.createdAt),
			],
		);
		await insertPairs('discussion_work_modules', 'work_module_id', seeded.flatMap((row) => row.moduleIds.map((id) => [row.id, id] as [string, string])));
		await insertPairs('discussion_components', 'component_id', seeded.flatMap((row) => row.componentIds.map((id) => [row.id, id] as [string, string])));
		await insertPairs('discussion_tags', 'tag_id', seeded.flatMap((row) => row.tagIds.map((id) => [row.id, id] as [string, string])));
		await insertPairs('discussion_assignments', 'developer_user_id', seeded.flatMap((row) => row.assigneeIds.map((id) => [row.id, id] as [string, string])));
		const reads = seeded.flatMap((row) => row.readByUserIds.map((userId) => [row.id, userId] as [string, string]));
		if (reads.length) {
			await dataSource.query(
				`INSERT INTO discussion_read_states (discussion_id, user_id, last_read_at)
				SELECT d.id, r.user_id, d.created_at
				FROM unnest($1::uuid[], $2::uuid[]) AS r(discussion_id, user_id)
				JOIN discussions d ON d.id = r.discussion_id`,
				[reads.map((pair) => pair[0]), reads.map((pair) => pair[1])],
			);
		}
		return seeded;
	}

	/** Verdad de referencia: el orden que define el contrato, calculado por PostgreSQL. */
	async function dbOrder(organizationId: string): Promise<string[]> {
		const rows: Array<{ id: string }> = await dataSource.query(
			`SELECT id FROM discussions WHERE organization_id = $1 ORDER BY created_at DESC, id ASC`,
			[organizationId],
		);
		return rows.map((row) => row.id);
	}

	/** Recorre todas las paginas siguiendo `nextCursor`, con los mismos filtros. */
	async function walk(user: TestUser, organizationId: string, filters: Record<string, string | number | boolean>, limit: number) {
		const pages: ListPage[] = [];
		let cursor: string | null = null;
		for (let index = 0; index < 100_000; index++) {
			const response = await list(user, organizationId, { ...filters, limit, ...(cursor ? { cursor } : {}) });
			expect(response.status).toBe(200);
			pages.push(response.body);
			cursor = response.body.pageInfo.nextCursor;
			if (!response.body.pageInfo.hasNextPage) break;
		}
		return { pages, ids: pages.flatMap((page) => page.items.map((item) => item.id as string)) };
	}

	/** Invariantes de forma de un recorrido completo. */
	function expectWellFormedWalk(pages: ListPage[], limit: number, expectedTotal: number) {
		const effectiveLimit = Math.min(limit, 100);
		expect(pages.length).toBe(Math.max(1, Math.ceil(expectedTotal / effectiveLimit)));
		pages.forEach((page, index) => {
			const last = index === pages.length - 1;
			expect(page.summary === null).toBe(index > 0);
			expect(page.pageInfo.hasNextPage).toBe(!last);
			if (last) {
				expect(page.pageInfo.nextCursor).toBeNull();
				expect(page.items.length).toBe(expectedTotal - effectiveLimit * index);
			} else {
				expect(typeof page.pageInfo.nextCursor).toBe('string');
				expect(page.items.length).toBe(effectiveLimit);
			}
		});
		const ids = pages.flatMap((page) => page.items.map((item) => item.id));
		expect(new Set(ids).size).toBe(ids.length);
		expect(pages[0].summary!.total).toBe(expectedTotal);
	}

	const expectErrorBody = (response: request.Response, status: number, message?: string) => {
		expect(response.status).toBe(status);
		expect(Object.keys(response.body).sort()).toEqual([...ERROR_KEYS].sort());
		if (message !== undefined) expect(response.body.message).toBe(message);
	};

	/** Cursor firmado con la clave real del backend, con un payload arbitrario (pruebas de manipulacion). */
	function forgeCursor(payload: Record<string, unknown>): string {
		const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
		return `${encoded}.${createHmac('sha256', cursorKey).update(encoded).digest('base64url')}`;
	}

	function decodeCursorPayload(cursor: string): Record<string, unknown> {
		return JSON.parse(Buffer.from(cursor.split('.')[0], 'base64url').toString('utf8'));
	}

	beforeAll(async () => {
		assertLocalDatabase(DB_URL!);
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
					logging: ['query'],
					logger: sqlLogger,
				}),
				AuthModule,
				WorkspaceModule,
			],
		})
			.overrideProvider(FirebaseMessagingService)
			.useValue(fakeFirebase)
			.compile();

		const logger = new ConsoleLogger();
		logger.setLogLevels(['error']);
		app = moduleRef.createNestApplication({ logger });
		app.setGlobalPrefix('api/v1');
		app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));
		app.useGlobalFilters(new GlobalHttpExceptionFilter());
		await app.listen(0, '127.0.0.1');
		baseUrl = await app.getUrl();
		dataSource = app.get(DataSource);
		sessions = app.get(AuthSessionsService);

		owner = await createUser('owner');
		member = await createUser('member');
		developer = await createUser('developer');
		multi = await createUser('multi');
		ownerB = await createUser('owner-b');
		outsider = await createUser('outsider');
		suspended = await createUser('suspended');
		leftUser = await createUser('left');

		orgA = await createOrganization(owner, 'a');
		orgB = await createOrganization(ownerB, 'b');
		orgEmpty = await createOrganization(owner, 'empty');
		await addMembership(orgA, member, 'MEMBER');
		await addMembership(orgA, developer, 'DEVELOPER');
		await addMembership(orgA, multi, 'MEMBER');
		await addMembership(orgB, multi, 'MEMBER');
		await addMembership(orgA, suspended, 'MEMBER', 'SUSPENDED');
		await addMembership(orgA, leftUser, 'MEMBER', 'LEFT');

		moduleA1 = await insertCatalog('work_modules', orgA, 'Modulo A1');
		moduleA2 = await insertCatalog('work_modules', orgA, 'Modulo A2');
		componentA1 = await insertCatalog('components', orgA, 'Componente A1');
		componentA2 = await insertCatalog('components', orgA, 'Componente A2');
		tagA1 = await insertCatalog('tags', orgA, 'Etiqueta A1');
		tagA2 = await insertCatalog('tags', orgA, 'Etiqueta A2');
		moduleB1 = await insertCatalog('work_modules', orgB, 'Modulo B1');

		// Organization A: 53 Discussions (no es multiplo de los limites usados). i = 10..19 comparten el
		// mismo `created_at` exacto; i = 30..35 caen en el mismo milisegundo con microsegundos distintos.
		const base = new Date('2026-06-01T12:00:00.000Z');
		const specs: SeedSpec[] = [];
		for (let i = 0; i < 53; i++) {
			let createdAt = sqlTimestamp(base, i * 60, (i * 7919) % 1_000_000);
			if (i >= 10 && i <= 19) createdAt = sqlTimestamp(base, 10 * 60, 123456);
			if (i >= 30 && i <= 35) createdAt = sqlTimestamp(base, 30 * 60, 555006 - (i - 30));
			const tags = i % 4 === 0 ? [tagA1, tagA2] : i % 7 === 0 ? [tagA2] : [];
			specs.push({
				createdAt,
				createdBy: i % 3 === 0 ? member : owner,
				status: STATUSES[(i * 7 + Math.floor(i / 3)) % 4],
				type: TYPES[(i * 5 + 1) % 4],
				moduleIds: i % 2 === 0 ? (i % 5 === 0 ? [moduleA1, moduleA2] : [moduleA1]) : [],
				componentIds: i % 3 === 0 ? [componentA1] : i % 4 === 1 ? [componentA2] : [],
				tagIds: tags,
				assigneeIds: i % 6 === 1 ? [developer.id, owner.id] : i % 2 === 1 ? [developer.id] : [],
				readByUserIds: [...(i % 4 === 2 ? [member.id] : []), ...(i % 5 === 3 ? [owner.id] : [])],
			});
		}
		seededA = await seedDiscussions(orgA, specs);
		seededB = await seedDiscussions(
			orgB,
			Array.from({ length: 12 }, (_, i) => ({
				createdAt: sqlTimestamp(base, i * 45, 0),
				createdBy: ownerB,
				moduleIds: [moduleB1],
			})),
		);
		orderA = await dbOrder(orgA);
	});

	afterAll(async () => {
		if (PERF_REPORT) writeFileSync(PERF_REPORT, JSON.stringify(perfReport, null, 2));
		await app?.close();
	});

	// --------------------------------------------------------------------------------------------
	describe('page shapes and boundaries', () => {
		it('1. organization without discussions: empty page, no cursor and zero counters', async () => {
			const response = await list(owner, orgEmpty);
			expect(response.status).toBe(200);
			expect(response.body).toEqual({
				items: [],
				pageInfo: { nextCursor: null, hasNextPage: false },
				summary: { total: 0, byStatus: { NEW: 0, REVIEW: 0, IN_PROGRESS: 0, RESOLVED: 0 } },
			});
		});

		it('2. a single discussion', async () => {
			const organizationId = await createOrganization(owner, 'single');
			const [only] = await seedDiscussions(organizationId, [
				{ createdAt: '2026-06-01 10:00:00.000001', createdBy: owner, status: 'REVIEW' },
			]);
			const response = await list(owner, organizationId);
			expect(response.status).toBe(200);
			expect(response.body.items.map((item) => item.id)).toEqual([only.id]);
			expect(response.body.pageInfo).toEqual({ nextCursor: null, hasNextPage: false });
			expect(response.body.summary).toEqual({ total: 1, byStatus: { NEW: 0, REVIEW: 1, IN_PROGRESS: 0, RESOLVED: 0 } });
		});

		it('3. fewer discussions than the limit', async () => {
			const organizationId = await createOrganization(owner, 'fewer');
			await seedDiscussions(organizationId, [0, 1, 2].map((i) => ({ createdAt: `2026-06-01 10:00:0${i}.000000`, createdBy: owner })));
			const response = await list(owner, organizationId, { limit: 5 });
			expect(response.status).toBe(200);
			expect(response.body.items.map((item) => item.id)).toEqual(await dbOrder(organizationId));
			expect(response.body.pageInfo).toEqual({ nextCursor: null, hasNextPage: false });
			expect(response.body.summary.total).toBe(3);
		});

		it('4. exactly one full page: the full page already reports hasNextPage=false', async () => {
			const organizationId = await createOrganization(owner, 'exact');
			await seedDiscussions(organizationId, [0, 1, 2, 3, 4].map((i) => ({ createdAt: `2026-06-01 10:00:0${i}.000000`, createdBy: owner })));
			const response = await list(owner, organizationId, { limit: 5 });
			expect(response.status).toBe(200);
			expect(response.body.items).toHaveLength(5);
			expect(response.body.pageInfo).toEqual({ nextCursor: null, hasNextPage: false });
			expect(response.body.summary.total).toBe(5);
		});

		it('5/6/7. several pages: first page has summary, later pages do not, last page closes the walk', async () => {
			const { pages, ids } = await walk(owner, orgA, {}, 7);
			expectWellFormedWalk(pages, 7, 53);
			expect(pages).toHaveLength(8);
			expect(pages.map((page) => page.items.length)).toEqual([7, 7, 7, 7, 7, 7, 7, 4]);
			// 6. primera pagina: los 7 primeros del orden del contrato, con contadores globales.
			expect(pages[0].items.map((item) => item.id)).toEqual(orderA.slice(0, 7));
			expect(pages[0].summary).toEqual({ total: 53, byStatus: countBy(seededA, (row) => row.status) });
			// 7. ultima pagina: el resto, sin cursor ni contadores.
			expect(pages[7].items.map((item) => item.id)).toEqual(orderA.slice(49));
			expect(pages[7].pageInfo).toEqual({ nextCursor: null, hasNextPage: false });
			expect(pages[7].summary).toBeNull();
			expect(ids).toEqual(orderA);
		});

		it('8. out of range: a cursor past the remaining discussions returns an empty last page; `page` is ignored', async () => {
			const organizationId = await createOrganization(owner, 'out-of-range');
			await seedDiscussions(organizationId, [0, 1, 2, 3, 4, 5].map((i) => ({ createdAt: `2026-06-01 10:00:0${i}.000000`, createdBy: owner })));
			const order = await dbOrder(organizationId);

			const first = await list(owner, organizationId, { limit: 3 });
			expect(first.body.items.map((item) => item.id)).toEqual(order.slice(0, 3));
			const cursor = first.body.pageInfo.nextCursor as string;

			// Se borran la discussion del cursor y todas las posteriores: el cursor sigue sirviendo.
			await dataSource.query(`DELETE FROM discussions WHERE id = ANY($1::uuid[])`, [order.slice(2)]);
			const beyond = await list(owner, organizationId, { limit: 3, cursor });
			expect(beyond.status).toBe(200);
			expect(beyond.body).toEqual({ items: [], pageInfo: { nextCursor: null, hasNextPage: false }, summary: null });

			// `page` no forma parte del contrato: se ignora y devuelve la primera pagina.
			const withPage = await list(owner, orgA, { limit: 5, page: 99 });
			expect(withPage.status).toBe(200);
			expect(withPage.body.items.map((item) => item.id)).toEqual(orderA.slice(0, 5));
			expect(withPage.body.summary.total).toBe(53);
		});
	});

	// --------------------------------------------------------------------------------------------
	describe('strict parameter validation', () => {
		it('9a. invalid limit values are rejected with 400', async () => {
			for (const limit of ['0', '-1', 'abc', '1.5', '', '1e2', ' 5', '0x10', 'null']) {
				const response = await list(owner, orgA, [['limit', limit]]);
				expectErrorBody(response, 400);
			}
			expectErrorBody(await list(owner, orgA, { limit: 0 }), 400, 'limit must be greater than 0');
		});

		it('9b. invalid filters are rejected with 400', async () => {
			const cases: QueryInput[] = [
				{ type: 'BUG' },
				{ status: 'DONE' },
				{ status: 'new' },
				{ mine: 'yes' },
				{ assignedToMe: '1' },
				{ unread: 'maybe' },
				{ moduleIds: 'not-a-uuid' },
				{ componentIds: `${componentA1},${componentA1}` },
				{ tagIds: `${tagA1},nope` },
				{ createdBy: 'abc' },
				{ assignedDeveloperId: '12345' },
			];
			for (const query of cases) expectErrorBody(await list(owner, orgA, query), 400);
		});

		it('9c. repeated query parameters are rejected with 400 (never 500)', async () => {
			const params = [
				['limit', '5', '6'],
				['cursor', 'a', 'b'],
				['type', 'ERROR', 'IDEA'],
				['status', 'NEW', 'REVIEW'],
				['mine', 'true', 'false'],
				['assignedToMe', 'true', 'true'],
				['unread', 'false', 'true'],
				['moduleIds', moduleA1, moduleA2],
				['componentIds', componentA1, componentA2],
				['tagIds', tagA1, tagA2],
				['createdBy', member.id, owner.id],
				['assignedDeveloperId', developer.id, owner.id],
			];
			for (const [key, first, second] of params) {
				const response = await list(owner, orgA, [
					[key, first],
					[key, second],
				]);
				const csv = ['moduleIds', 'componentIds', 'tagIds'].includes(key);
				expectErrorBody(response, 400, csv ? `${key} must be a single comma-separated list of ids` : undefined);
			}
			// Un CSV en un solo parametro sigue siendo la forma valida.
			expect((await list(owner, orgA, { moduleIds: `${moduleA1},${moduleA2}` })).status).toBe(200);
			expect((await list(owner, orgA, { moduleIds: '' })).status).toBe(200);
		});

		it('9d. invalid, tampered or foreign cursors are rejected with 400', async () => {
			const first = await list(owner, orgA, { limit: 2 });
			const cursor = first.body.pageInfo.nextCursor as string;
			const payload = decodeCursorPayload(cursor);
			const [encodedPayload, signature] = cursor.split('.');
			const flip = (text: string, at: number) => text.slice(0, at) + (text[at] === 'A' ? 'B' : 'A') + text.slice(at + 1);

			const invalid = [
				'not-a-cursor',
				'',
				cursor.slice(0, -3),
				`${flip(encodedPayload, 5)}.${signature}`,
				`${encodedPayload}.${flip(signature, 3)}`,
				`${encodedPayload}.${signature}.extra`,
				'a'.repeat(1025),
				forgeCursor({ ...payload, v: 2 }),
				forgeCursor({ ...payload, o: orgB }),
				forgeCursor({ ...payload, u: member.id }),
				forgeCursor({ ...payload, c: "2026-06-01 12:00:00.000000' OR 1=1 --" }),
				forgeCursor({ ...payload, c: '2026-06-01T12:00:00.000Z' }),
				forgeCursor({ ...payload, i: '1 OR 1=1' }),
				forgeCursor({ ...payload, i: undefined }),
			];
			for (const value of invalid) {
				expectErrorBody(await list(owner, orgA, [['limit', '2'], ['cursor', value]]), 400, 'Invalid cursor');
			}
			// Otro usuario de la misma organization.
			expectErrorBody(await list(member, orgA, { limit: 2, cursor }), 400, 'Invalid cursor');
			// Mismo usuario, otros filtros.
			expectErrorBody(
				await list(owner, orgA, { limit: 2, cursor, status: 'NEW' }),
				400,
				'Cursor does not match the current filters',
			);
			// El mismo cursor sin manipular sigue siendo valido.
			expect((await list(owner, orgA, { limit: 2, cursor })).status).toBe(200);
		});

		it('9e. organization id: not a UUID is 400; unknown organization looks exactly like a foreign one (403)', async () => {
			expectErrorBody(await list(owner, 'not-a-uuid'), 400);
			const unknown = await list(owner, randomUUID());
			const foreign = await list(owner, orgB);
			expectErrorBody(unknown, 403, 'User does not belong to this organization');
			expectErrorBody(foreign, 403, 'User does not belong to this organization');
		});

		it('10. limit maximum: 100 is honored and larger values are capped at 100', async () => {
			const organizationId = await createOrganization(owner, 'large');
			const base = new Date('2026-03-01T00:00:00.000Z');
			await seedDiscussions(
				organizationId,
				Array.from({ length: 130 }, (_, i) => ({ createdAt: sqlTimestamp(base, i, 0), createdBy: owner })),
			);
			for (const limit of [100, 101, 1000, '99999999999999999999']) {
				const response = await list(owner, organizationId, [['limit', String(limit)]]);
				expect(response.status).toBe(200);
				expect(response.body.items).toHaveLength(100);
				expect(response.body.pageInfo.hasNextPage).toBe(true);
				expect(response.body.summary.total).toBe(130);
			}
			const { pages, ids } = await walk(owner, organizationId, {}, 1000);
			expect(pages.map((page) => page.items.length)).toEqual([100, 30]);
			expect(ids).toEqual(await dbOrder(organizationId));
			// Default: 20.
			expect((await list(owner, organizationId)).body.items).toHaveLength(20);
		});
	});

	// --------------------------------------------------------------------------------------------
	describe('filters, order and ties', () => {
		function expectedFor(predicate: (row: Seeded) => boolean): string[] {
			const matching = new Set(seededA.filter(predicate).map((row) => row.id));
			return orderA.filter((id) => matching.has(id));
		}

		it('11. status filter: only that status on every page; total = byStatus[status]; byStatus ignores status', async () => {
			const byStatus = { NEW: 0, REVIEW: 0, IN_PROGRESS: 0, RESOLVED: 0, ...countBy(seededA, (row) => row.status) };
			for (const status of STATUSES) {
				const expected = expectedFor((row) => row.status === status);
				expect(expected.length).toBeGreaterThan(4);
				const { pages, ids } = await walk(owner, orgA, { status }, 4);
				expectWellFormedWalk(pages, 4, expected.length);
				expect(pages.every((page) => page.items.every((item) => item.status === status))).toBe(true);
				expect(ids).toEqual(expected);
				expect(pages[0].summary).toEqual({ total: byStatus[status], byStatus });
			}
		});

		it('12. combined filters match an independent computation, on every page and in the counters', async () => {
			const cases: Array<{ user: TestUser; filters: Record<string, string | boolean>; predicate: (row: Seeded) => boolean }> = [
				{ user: owner, filters: { type: 'IDEA', status: 'REVIEW' }, predicate: (r) => r.type === 'IDEA' && r.status === 'REVIEW' },
				{ user: owner, filters: { moduleIds: moduleA1, tagIds: tagA2 }, predicate: (r) => r.moduleIds.includes(moduleA1) && r.tagIds.includes(tagA2) },
				{
					user: owner,
					filters: { componentIds: `${componentA2},${componentA1}` },
					predicate: (r) => r.componentIds.includes(componentA1) || r.componentIds.includes(componentA2),
				},
				{ user: member, filters: { mine: true }, predicate: (r) => r.createdById === member.id },
				{ user: owner, filters: { createdBy: member.id }, predicate: (r) => r.createdById === member.id },
				{ user: owner, filters: { mine: true, createdBy: member.id }, predicate: (r) => r.createdById === owner.id },
				{ user: developer, filters: { assignedToMe: true }, predicate: (r) => r.assigneeIds.includes(developer.id) },
				{ user: member, filters: { assignedDeveloperId: owner.id }, predicate: (r) => r.assigneeIds.includes(owner.id) },
				{ user: member, filters: { unread: true }, predicate: (r) => !r.readByUserIds.includes(member.id) },
				{ user: owner, filters: { unread: true, type: 'ERROR' }, predicate: (r) => !r.readByUserIds.includes(owner.id) && r.type === 'ERROR' },
				{
					user: developer,
					filters: { status: 'NEW', assignedToMe: true, unread: true },
					predicate: (r) => r.status === 'NEW' && r.assigneeIds.includes(developer.id) && !r.readByUserIds.includes(developer.id),
				},
				{
					user: owner,
					filters: { moduleIds: `${moduleA1},${moduleA2}`, componentIds: componentA1, tagIds: tagA1, createdBy: member.id, unread: true },
					predicate: (r) =>
						r.moduleIds.length > 0 &&
						r.componentIds.includes(componentA1) &&
						r.tagIds.includes(tagA1) &&
						r.createdById === member.id &&
						!r.readByUserIds.includes(owner.id),
				},
			];
			for (const { user, filters, predicate } of cases) {
				const expected = expectedFor(predicate);
				const { pages, ids } = await walk(user, orgA, filters, 3);
				expectWellFormedWalk(pages, 3, expected.length);
				expect(ids).toEqual(expected);
				const withoutStatus = seededA.filter((row) => predicate({ ...row, status: (filters.status as Status) ?? row.status }));
				expect(pages[0].summary!.byStatus).toEqual({
					NEW: 0,
					REVIEW: 0,
					IN_PROGRESS: 0,
					RESOLVED: 0,
					...countBy(withoutStatus, (row) => row.status),
				});
			}
			// Al menos un caso combinado no trivial con resultados.
			expect(expectedFor((r) => r.type === 'IDEA' && r.status === 'REVIEW').length).toBeGreaterThan(0);
		});

		it('13. deterministic order: the same sequence with any limit, equal to ORDER BY created_at DESC, id ASC', async () => {
			for (const limit of [1, 2, 5, 13, 53, 100]) {
				const { pages, ids } = await walk(owner, orgA, {}, limit);
				expectWellFormedWalk(pages, limit, 53);
				expect(ids).toEqual(orderA);
			}
			// Repetir la primera pagina devuelve exactamente lo mismo.
			const again = await list(owner, orgA, { limit: 10 });
			expect(again.body.items.map((item) => item.id)).toEqual(orderA.slice(0, 10));
		});

		it('14. ties: identical created_at and same millisecond with different microseconds never repeat or skip', async () => {
			// En el fixture A: 10 filas con el mismo `created_at`, ordenadas por id ASC.
			const tieRows = seededA.filter((row) => row.createdAt === sqlTimestamp(new Date('2026-06-01T12:00:00.000Z'), 600, 123456));
			expect(tieRows).toHaveLength(10);
			const tieIds = tieRows.map((row) => row.id).sort();
			const start = orderA.indexOf(tieIds[0]);
			expect(orderA.slice(start, start + 10)).toEqual(tieIds);
			// Mismo milisegundo, microsegundos distintos: orden por microsegundo, no por id.
			const microRows = seededA.filter((row) => row.createdAt.includes('.55500'));
			expect(microRows).toHaveLength(6);
			const microOrder = orderA.filter((id) => microRows.some((row) => row.id === id));
			expect(microOrder).toEqual([...microRows].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).map((row) => row.id));
			for (const limit of [1, 3, 4, 6]) {
				expect((await walk(owner, orgA, {}, limit)).ids).toEqual(orderA);
			}

			// Organization donde TODAS las discussions comparten el mismo `created_at`.
			const organizationId = await createOrganization(owner, 'all-tied');
			const tied = await seedDiscussions(
				organizationId,
				Array.from({ length: 25 }, () => ({ createdAt: '2026-06-01 09:00:00.250000', createdBy: owner })),
			);
			const { pages, ids } = await walk(owner, organizationId, {}, 4);
			expectWellFormedWalk(pages, 4, 25);
			expect(ids).toEqual(tied.map((row) => row.id).sort());
		});
	});

	// --------------------------------------------------------------------------------------------
	describe('writes between pages (no snapshot, no duplicates)', () => {
		it('15. a discussion created between pages does not repeat or shift later pages and appears on reload', async () => {
			const organizationId = await createOrganization(owner, 'insert-between');
			await addMembership(organizationId, member, 'MEMBER');
			const base = new Date('2026-04-01T00:00:00.000Z');
			await seedDiscussions(organizationId, Array.from({ length: 9 }, (_, i) => ({ createdAt: sqlTimestamp(base, i * 10, 0), createdBy: owner })));
			const original = await dbOrder(organizationId);

			const first = await list(member, organizationId, { limit: 4 });
			expect(first.body.items.map((item) => item.id)).toEqual(original.slice(0, 4));

			const created = await auth(http().post(`${API}/organizations/${organizationId}/workspace/discussions`), owner).send({
				type: 'IDEA',
				title: 'Creada entre paginas',
				initialMessageContent: 'Hola',
			});
			expect(created.status).toBe(201);
			// Una fila mas antigua que el cursor (escrita directamente) si aparece: el recorrido no es una
			// instantanea, cada pagina lee el estado de ese momento.
			const [backdated] = await seedDiscussions(organizationId, [{ createdAt: sqlTimestamp(base, 1000, 0), createdBy: owner }]);

			const second = await list(member, organizationId, { limit: 4, cursor: first.body.pageInfo.nextCursor });
			const third = await list(member, organizationId, { limit: 4, cursor: second.body.pageInfo.nextCursor });
			expect(second.body.items.map((item) => item.id)).toEqual(original.slice(4, 8));
			expect(third.body.items.map((item) => item.id)).toEqual([...original.slice(8), backdated.id]);
			expect(third.body.pageInfo.hasNextPage).toBe(false);
			const walked = [first, second, third].flatMap((page) => page.body.items.map((item) => item.id));
			expect(walked).not.toContain(created.body.id);
			expect(new Set(walked).size).toBe(walked.length);

			const reload = await list(member, organizationId, { limit: 4 });
			expect(reload.body.items[0].id).toBe(created.body.id);
			expect(reload.body.items[0].isUnread).toBe(true);
			expect(reload.body.summary.total).toBe(11);
		});

		it('16. status changes between pages: no duplicates; filtered walks drop items that stop matching', async () => {
			const organizationId = await createOrganization(owner, 'status-between');
			const base = new Date('2026-04-02T00:00:00.000Z');
			await seedDiscussions(
				organizationId,
				Array.from({ length: 10 }, (_, i) => ({ createdAt: sqlTimestamp(base, i * 10, 0), createdBy: owner, status: 'NEW' as Status })),
			);
			const original = await dbOrder(organizationId);
			const changeStatus = (id: string, status: Status) =>
				auth(http().patch(`${API}/organizations/${organizationId}/workspace/discussions/${id}/status`), owner).send({ status });

			// Recorrido filtrado por NEW.
			const first = await list(owner, organizationId, { limit: 4, status: 'NEW' });
			expect(first.body.items.map((item) => item.id)).toEqual(original.slice(0, 4));
			expect((await changeStatus(original[1], 'RESOLVED')).status).toBe(200); // ya cargada
			expect((await changeStatus(original[5], 'RESOLVED')).status).toBe(200); // todavia no cargada
			const second = await list(owner, organizationId, { limit: 4, status: 'NEW', cursor: first.body.pageInfo.nextCursor });
			const third = await list(owner, organizationId, { limit: 4, status: 'NEW', cursor: second.body.pageInfo.nextCursor });
			expect(second.body.items.map((item) => item.id)).toEqual([original[4], original[6], original[7], original[8]]);
			expect(third.body.items.map((item) => item.id)).toEqual([original[9]]);
			const filtered = [first, second, third].flatMap((page) => page.body.items.map((item) => item.id));
			expect(new Set(filtered).size).toBe(filtered.length);
			expect(filtered).not.toContain(original[5]);

			// Recorrido sin filtro: el cambio de status no mueve la posicion.
			const all1 = await list(owner, organizationId, { limit: 3 });
			expect((await changeStatus(original[4], 'IN_PROGRESS')).status).toBe(200);
			expect((await changeStatus(original[0], 'REVIEW')).status).toBe(200);
			const all2 = await list(owner, organizationId, { limit: 3, cursor: all1.body.pageInfo.nextCursor });
			expect(all2.body.items.map((item) => item.id)).toEqual(original.slice(3, 6));
			expect(all2.body.items[1].status).toBe('IN_PROGRESS');
			const { ids } = await walk(owner, organizationId, {}, 3);
			expect(ids).toEqual(original);

			// Los contadores se actualizan al volver a pedir la primera pagina.
			const reload = await list(owner, organizationId, { status: 'NEW' });
			expect(reload.body.summary).toEqual({ total: 6, byStatus: { NEW: 6, REVIEW: 1, IN_PROGRESS: 1, RESOLVED: 2 } });
		});

		it('16b. messages and edits between pages keep the position (order uses createdAt, not activity)', async () => {
			const organizationId = await createOrganization(owner, 'activity-between');
			await addMembership(organizationId, member, 'MEMBER');
			const base = new Date('2026-04-03T00:00:00.000Z');
			await seedDiscussions(
				organizationId,
				Array.from({ length: 6 }, (_, i) => ({ createdAt: sqlTimestamp(base, i * 10, 0), createdBy: owner, readByUserIds: [member.id] })),
			);
			const original = await dbOrder(organizationId);
			const first = await list(member, organizationId, { limit: 3 });
			expect(first.body.items.every((item) => item.isUnread === false)).toBe(true);

			const message = await auth(http().post(`${API}/organizations/${organizationId}/workspace/discussions/${original[4]}/messages`), owner).send({
				content: 'Mensaje entre paginas',
			});
			expect(message.status).toBe(201);
			const edit = await auth(http().patch(`${API}/organizations/${organizationId}/workspace/discussions/${original[3]}`), owner).send({
				title: 'Editada entre paginas',
			});
			expect(edit.status).toBe(200);

			const second = await list(member, organizationId, { limit: 3, cursor: first.body.pageInfo.nextCursor });
			expect(second.body.items.map((item) => item.id)).toEqual(original.slice(3));
			expect(second.body.items.map((item) => item.isUnread)).toEqual([true, true, false]);
			expect(second.body.items[0].title).toBe('Editada entre paginas');
		});

		it('16c. deleting discussions between pages: they simply do not appear', async () => {
			const organizationId = await createOrganization(owner, 'delete-between');
			const base = new Date('2026-04-04T00:00:00.000Z');
			await seedDiscussions(organizationId, Array.from({ length: 8 }, (_, i) => ({ createdAt: sqlTimestamp(base, i * 10, 0), createdBy: owner })));
			const original = await dbOrder(organizationId);
			const first = await list(owner, organizationId, { limit: 3 });
			await dataSource.query(`DELETE FROM discussions WHERE id = ANY($1::uuid[])`, [[original[2], original[4]]]);
			const second = await list(owner, organizationId, { limit: 3, cursor: first.body.pageInfo.nextCursor });
			const third = await list(owner, organizationId, { limit: 3, cursor: second.body.pageInfo.nextCursor });
			expect(second.body.items.map((item) => item.id)).toEqual([original[3], original[5], original[6]]);
			expect(third.body.items.map((item) => item.id)).toEqual([original[7]]);
			expect(third.body.pageInfo.hasNextPage).toBe(false);
		});
	});

	// --------------------------------------------------------------------------------------------
	describe('tenancy and access', () => {
		it('17. switching organization: a cursor from A is rejected in B and B only lists its own discussions', async () => {
			const firstA = await list(multi, orgA, { limit: 5 });
			expect(firstA.status).toBe(200);
			const cursorA = firstA.body.pageInfo.nextCursor as string;
			expectErrorBody(await list(multi, orgB, { limit: 5, cursor: cursorA }), 400, 'Invalid cursor');

			const { pages, ids } = await walk(multi, orgB, {}, 5);
			expectWellFormedWalk(pages, 5, seededB.length);
			expect(ids).toEqual(await dbOrder(orgB));
			// Volver a A con el cursor de A sigue funcionando.
			const secondA = await list(multi, orgA, { limit: 5, cursor: cursorA });
			expect(secondA.body.items.map((item) => item.id)).toEqual(orderA.slice(5, 10));
		});

		it('18. user without membership: 403 with or without cursor, before the cursor is validated', async () => {
			const ownerCursor = (await list(owner, orgA, { limit: 2 })).body.pageInfo.nextCursor as string;
			const queries: QueryInput[] = [{}, { limit: 2, cursor: ownerCursor }, { cursor: 'garbage' }, { limit: 0 }];
			for (const query of queries) {
				expectErrorBody(await list(outsider, orgA, query), 403, 'User does not belong to this organization');
			}
			expectErrorBody(await list(undefined, orgA), 401);
		});

		it('19. suspended or left membership: 403; suspension in the middle of a walk blocks the next page', async () => {
			expectErrorBody(await list(suspended, orgA), 403, 'Membership is not active');
			expectErrorBody(await list(leftUser, orgA), 403, 'Membership is not active');

			const viewer = await createUser('suspend-mid-walk');
			await addMembership(orgA, viewer, 'MEMBER');
			const first = await list(viewer, orgA, { limit: 5 });
			expect(first.status).toBe(200);
			await setMembershipStatus(orgA, viewer, 'SUSPENDED');
			expectErrorBody(await list(viewer, orgA, { limit: 5, cursor: first.body.pageInfo.nextCursor }), 403, 'Membership is not active');
			// Reactivada, el cursor (que no vence) vuelve a servir.
			await setMembershipStatus(orgA, viewer, 'ACTIVE');
			const second = await list(viewer, orgA, { limit: 5, cursor: first.body.pageInfo.nextCursor });
			expect(second.body.items.map((item) => item.id)).toEqual(orderA.slice(5, 10));
		});

		it('20. isolation: walks and counters never include other organizations; foreign ids filter like unknown ids', async () => {
			const idsB = new Set(seededB.map((row) => row.id));
			const { ids } = await walk(owner, orgA, {}, 20);
			expect(ids.some((id) => idsB.has(id))).toBe(false);
			expect((await list(owner, orgA)).body.summary.total).toBe(53);
			expect((await list(ownerB, orgB)).body.summary.total).toBe(12);

			// Filtro con un WorkModule de B: mismo resultado que con un id inexistente.
			const foreign = await list(owner, orgA, { moduleIds: moduleB1 });
			const unknown = await list(owner, orgA, { moduleIds: randomUUID() });
			expect(foreign.status).toBe(200);
			expect(foreign.body).toEqual(unknown.body);
			expect(foreign.body.items).toEqual([]);
			expect(foreign.body.summary.total).toBe(0);

			// Un cursor firmado para A con la posicion de una discussion de B solo aporta la posicion.
			const rowB = (await dataSource.query(
				`SELECT id, to_char(created_at, 'YYYY-MM-DD HH24:MI:SS.US') AS c FROM discussions WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 1`,
				[orgB],
			))[0];
			const firstA = await list(owner, orgA, { limit: 1 });
			const template = decodeCursorPayload(firstA.body.pageInfo.nextCursor);
			const crafted = forgeCursor({ ...template, c: rowB.c, i: rowB.id });
			const page = await list(owner, orgA, { limit: 100, cursor: crafted });
			expect(page.status).toBe(200);
			expect(page.body.items.every((item) => item.organizationId === orgA)).toBe(true);
			expect(page.body.items.some((item) => idsB.has(item.id))).toBe(false);
		});
	});

	// --------------------------------------------------------------------------------------------
	describe('metadata, compatibility and duplicates', () => {
		it('21. metadata is consistent on every page and matches the database', async () => {
			const counts: Array<{ status: Status; count: string }> = await dataSource.query(
				`SELECT status, COUNT(*) AS count FROM discussions WHERE organization_id = $1 GROUP BY status`,
				[orgA],
			);
			const byStatus = { NEW: 0, REVIEW: 0, IN_PROGRESS: 0, RESOLVED: 0 } as Record<Status, number>;
			for (const row of counts) byStatus[row.status] = Number(row.count);

			const { pages } = await walk(owner, orgA, {}, 10);
			expect(pages[0].summary).toEqual({ total: 53, byStatus });
			expect(Object.keys(pages[0].summary!.byStatus).sort()).toEqual([...STATUSES].sort());
			for (const page of pages) {
				expect(Object.keys(page).sort()).toEqual(['items', 'pageInfo', 'summary']);
				expect(Object.keys(page.pageInfo).sort()).toEqual(['hasNextPage', 'nextCursor']);
				expect(page.pageInfo.nextCursor === null).toBe(!page.pageInfo.hasNextPage);
			}
			// Con `status`: total = byStatus[status]; byStatus igual al de la peticion sin status.
			const filtered = await list(owner, orgA, { status: 'IN_PROGRESS' });
			expect(filtered.body.summary).toEqual({ total: byStatus.IN_PROGRESS, byStatus });
		});

		it('22. compatibility: the response and item shape the current Flutter client parses', async () => {
			const response = await list(member, orgA, { limit: 50 });
			expect(response.status).toBe(200);
			expect(response.headers['content-type']).toMatch(/application\/json/);
			expect(Object.keys(response.body).sort()).toEqual(['items', 'pageInfo', 'summary']);
			for (const legacyKey of ['data', 'page', 'total', 'totalPages']) expect(response.body).not.toHaveProperty(legacyKey);

			for (const item of response.body.items) {
				expect(Object.keys(item).sort()).toEqual(ITEM_KEYS);
				expect(typeof item.isUnread).toBe('boolean');
				expect(STATUSES).toContain(item.status);
				expect(TYPES).toContain(item.type);
				expect(item.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
				expect(item.createdBy).not.toHaveProperty('password');
				for (const assignee of item.assignedDevelopers) expect(Object.keys(assignee).sort()).toEqual(['email', 'fullName', 'id']);
			}

			// Mismo item que devuelve el detalle (las relaciones no tienen orden garantizado).
			const sample =
				response.body.items.find((item) => item.tags.length === 2 && item.workModules.length > 0 && item.assignedDevelopers.length > 0) ??
				response.body.items[0];
			const detail = await auth(http().get(`${API}/organizations/${orgA}/workspace/discussions/${sample.id}`), member);
			expect(detail.status).toBe(200);
			const normalize = (value: Record<string, any>) => ({
				...value,
				workModules: [...value.workModules].sort((a, b) => a.id.localeCompare(b.id)),
				components: [...value.components].sort((a, b) => a.id.localeCompare(b.id)),
				tags: [...value.tags].sort((a, b) => a.id.localeCompare(b.id)),
				assignedDevelopers: [...value.assignedDevelopers].sort((a, b) => a.id.localeCompare(b.id)),
			});
			expect(normalize(sample)).toEqual(normalize(detail.body));
		});

		it('23. no unexpected duplicates: rows with several relations appear once and their arrays have no repeats', async () => {
			const { ids, pages } = await walk(owner, orgA, {}, 6);
			expect(new Set(ids).size).toBe(53);
			const items = pages.flatMap((page) => page.items);
			for (const item of items) {
				const seed = seededA.find((row) => row.id === item.id)!;
				expect(item.workModules.map((value) => value.id).sort()).toEqual([...seed.moduleIds].sort());
				expect(item.components.map((value) => value.id).sort()).toEqual([...seed.componentIds].sort());
				expect(item.tags.map((value) => value.id).sort()).toEqual([...seed.tagIds].sort());
				expect(item.assignedDevelopers.map((value) => value.id).sort()).toEqual([...seed.assigneeIds].sort());
				expect(item.isUnread).toBe(!seed.readByUserIds.includes(owner.id));
			}
			// Hay filas con varias relaciones a la vez (multiplicarian filas con JOINs ingenuos).
			expect(seededA.filter((row) => row.tagIds.length === 2 && row.moduleIds.length === 2).length).toBeGreaterThan(0);
			expect(seededA.filter((row) => row.assigneeIds.length === 2 && row.componentIds.length > 0).length).toBeGreaterThan(0);
		});
	});

	// --------------------------------------------------------------------------------------------
	describe('24. performance with a significant volume', () => {
		let orgPerf: string;

		beforeAll(async () => {
			orgPerf = await createOrganization(owner, 'perf');
			const noiseOrg = await createOrganization(ownerB, 'perf-noise');
			await addMembership(orgPerf, member, 'MEMBER');
			const perfModule = await insertCatalog('work_modules', orgPerf, 'Modulo perf');
			const perfTag = await insertCatalog('tags', orgPerf, 'Etiqueta perf');

			// Grupos de 5 Discussions con el mismo `created_at` (empates a gran escala).
			const insertBulk = (organizationId: string, createdBy: string, volume: number) =>
				dataSource.query(
					`INSERT INTO discussions (id, organization_id, type, title, status, created_by, created_at, updated_at)
					SELECT gen_random_uuid(), $1,
						(ARRAY['ERROR','IDEA','IMPROVEMENT','QUESTION'])[1 + g % 4]::discussion_type_enum,
						'P56 perf ' || g,
						(ARRAY['NEW','REVIEW','IN_PROGRESS','RESOLVED'])[1 + (g / 3) % 4]::discussion_status_enum,
						$2, ts, ts
					FROM generate_series(1, $3) AS g,
					LATERAL (SELECT timestamp '2025-01-01 00:00:00' + (g / 5) * interval '1 second' AS ts) AS x`,
					[organizationId, createdBy, volume],
				);
			await insertBulk(orgPerf, owner.id, PERF_VOLUME);
			await insertBulk(noiseOrg, ownerB.id, Math.floor(PERF_VOLUME / 2));
			await dataSource.query(
				`INSERT INTO discussion_work_modules (discussion_id, work_module_id)
				SELECT id, $2 FROM discussions WHERE organization_id = $1 AND hashtext(id::text) % 3 = 0`,
				[orgPerf, perfModule],
			);
			await dataSource.query(
				`INSERT INTO discussion_tags (discussion_id, tag_id)
				SELECT id, $2 FROM discussions WHERE organization_id = $1 AND hashtext(id::text) % 10 = 0`,
				[orgPerf, perfTag],
			);
			await dataSource.query(
				`INSERT INTO discussion_assignments (discussion_id, developer_user_id)
				SELECT id, $2 FROM discussions WHERE organization_id = $1 AND hashtext(id::text) % 7 = 0`,
				[orgPerf, owner.id],
			);
			await dataSource.query(
				`INSERT INTO discussion_messages (discussion_id, author_id, type, content, created_at, updated_at)
				SELECT id, $2, 'TEXT', 'perf', created_at + interval '1 minute', created_at + interval '1 minute'
				FROM discussions WHERE organization_id = $1 AND hashtext(id::text) % 4 = 0`,
				[orgPerf, owner.id],
			);
			await dataSource.query(
				`INSERT INTO discussion_read_states (discussion_id, user_id, last_read_at)
				SELECT id, $2, created_at FROM discussions WHERE organization_id = $1 AND hashtext(id::text) % 2 = 0`,
				[orgPerf, member.id],
			);
			await dataSource.query('ANALYZE');
			perfReport.volume = { organization: PERF_VOLUME, otherOrganization: Math.floor(PERF_VOLUME / 2) };
		});

		async function timed(run: () => request.Test) {
			sqlLogger.queries.length = 0;
			const startedAt = process.hrtime.bigint();
			const response = await run();
			const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
			const queries = [...sqlLogger.queries];
			return { response, ms, queries };
		}

		const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
		const discussionQueries = <T extends { query: string }>(queries: T[]) =>
			queries.filter((entry) => /FROM "discussions"/.test(entry.query));

		async function explain(entry: { query: string; parameters: unknown[] }) {
			const rows: Array<{ 'QUERY PLAN': string }> = await dataSource.query(`EXPLAIN (ANALYZE, BUFFERS) ${entry.query}`, entry.parameters);
			return rows.map((row) => row['QUERY PLAN']);
		}

		it('first and next pages stay fast, use a fixed number of queries and do not depend on the volume', async () => {
			const firstRuns: number[] = [];
			let firstQueries: Array<{ query: string; parameters: unknown[] }> = [];
			let cursor = '';
			for (let run = 0; run < 7; run++) {
				const { response, ms, queries } = await timed(() => list(member, orgPerf, { limit: 20 }));
				expect(response.status).toBe(200);
				expect(response.body.items).toHaveLength(20);
				expect(response.body.summary.total).toBe(PERF_VOLUME);
				firstRuns.push(ms);
				firstQueries = discussionQueries(queries);
				cursor = response.body.pageInfo.nextCursor;
			}
			// Primera pagina: una consulta para la pagina hidratada y otra para los contadores.
			expect(firstQueries).toHaveLength(2);

			const nextRuns: number[] = [];
			let nextQueries: Array<{ query: string; parameters: unknown[] }> = [];
			for (let run = 0; run < 7; run++) {
				const { response, ms, queries } = await timed(() => list(member, orgPerf, { limit: 20, cursor }));
				expect(response.status).toBe(200);
				expect(response.body.summary).toBeNull();
				nextRuns.push(ms);
				nextQueries = discussionQueries(queries);
			}
			// Paginas siguientes: solo la pagina, sin contadores.
			expect(nextQueries).toHaveLength(1);

			const pageQuery = firstQueries.find((entry) => !/GROUP BY/.test(entry.query))!;
			const summaryQuery = firstQueries.find((entry) => /GROUP BY/.test(entry.query))!;
			perfReport.firstPageMs = { median: median(firstRuns), max: Math.max(...firstRuns) };
			perfReport.nextPageMs = { median: median(nextRuns), max: Math.max(...nextRuns) };
			perfReport.pageQuerySql = pageQuery.query;
			perfReport.summaryQuerySql = summaryQuery.query;
			perfReport.firstPagePlan = await explain(pageQuery);
			perfReport.summaryPlan = await explain(summaryQuery);
			perfReport.nextPagePlan = await explain(nextQueries[0]);

			// La subconsulta que pagina recorre el indice (organization_id, created_at, id): no ordena toda la organization.
			const plan = (perfReport.firstPagePlan as string[]).join('\n');
			expect(plan).toMatch(/idx_discussions_organization_created_at/);
			// La hidratacion lee `discussions` por clave primaria con los ids de la pagina: el recorrido de la
			// consulta externa (alias `discussion`) nunca procesa mas filas que la pagina (antes: toda la organization).
			for (const lines of [perfReport.firstPagePlan, perfReport.nextPagePlan] as string[][]) {
				const outerScans = lines
					.map((line) => / on discussions discussion\s.*actual time=[\d.]+\.\.[\d.]+ rows=(\d+)/.exec(line))
					.filter((match): match is RegExpExecArray => match !== null);
				expect(outerScans.length).toBeGreaterThan(0);
				for (const match of outerScans) expect(Number(match[1])).toBeLessThanOrEqual(21);
				expect(lines.join('\n')).toMatch(/Index Cond: \(id = ANY/);
			}
			expect(median(firstRuns)).toBeLessThan(1500);
			expect(median(nextRuns)).toBeLessThan(1500);
		});

		it('a full walk returns every discussion exactly once, with stable latency on deep pages', async () => {
			const startedAt = Date.now();
			const latencies: number[] = [];
			const seen = new Set<string>();
			let cursor: string | null = null;
			let pages = 0;
			do {
				const { response, ms } = await timed(() => list(member, orgPerf, { limit: 100, ...(cursor ? { cursor } : {}) }));
				expect(response.status).toBe(200);
				for (const item of response.body.items) {
					expect(seen.has(item.id)).toBe(false);
					seen.add(item.id);
				}
				latencies.push(ms);
				pages++;
				cursor = response.body.pageInfo.nextCursor;
			} while (cursor);
			expect(seen.size).toBe(PERF_VOLUME);
			expect(pages).toBe(Math.ceil(PERF_VOLUME / 100));
			const firstTenth = latencies.slice(1, Math.max(2, Math.floor(latencies.length / 10)));
			const lastTenth = latencies.slice(-Math.max(1, Math.floor(latencies.length / 10)));
			perfReport.fullWalk = {
				pages,
				totalMs: Date.now() - startedAt,
				medianPageMs: median(latencies),
				maxPageMs: Math.max(...latencies),
				medianFirstTenthMs: median(firstTenth),
				medianLastTenthMs: median(lastTenth),
			};
			expect(Math.max(...latencies)).toBeLessThan(3000);
		});

		it('filtered first pages (status, tag, assigned, unread) stay within budget', async () => {
			const perfTag = (await dataSource.query(`SELECT id FROM tags WHERE organization_id = $1`, [orgPerf]))[0].id;
			const cases: Record<string, QueryInput> = {
				status: { status: 'RESOLVED' },
				tag: { tagIds: perfTag },
				assignedDeveloper: { assignedDeveloperId: owner.id },
				unread: { unread: true },
				unreadNew: { unread: true, status: 'NEW' },
			};
			const results: Record<string, unknown> = {};
			for (const [name, query] of Object.entries(cases)) {
				const runs: number[] = [];
				let plans: string[] = [];
				for (let run = 0; run < 5; run++) {
					const { response, ms, queries } = await timed(() => list(member, orgPerf, { limit: 20, ...query }));
					expect(response.status).toBe(200);
					runs.push(ms);
					if (run === 0) plans = await explain(discussionQueries(queries).find((entry) => !/GROUP BY/.test(entry.query))!);
				}
				const totalLine = plans.find((line) => line.startsWith('Execution Time')) ?? '';
				results[name] = { medianMs: median(runs), maxMs: Math.max(...runs), pageQuery: totalLine };
				expect(median(runs)).toBeLessThan(2000);
			}
			perfReport.filteredFirstPages = results;
		});
	});

	// --------------------------------------------------------------------------------------------
	describe('regressions of neighbouring Workspace operations', () => {
		let orgR: string;
		let adminR: TestUser;

		beforeAll(async () => {
			orgR = await createOrganization(owner, 'regressions');
			adminR = await createUser('admin-r');
			await addMembership(orgR, adminR, 'ADMIN');
			await addMembership(orgR, member, 'MEMBER');
			await addMembership(orgR, developer, 'DEVELOPER');
		});

		const discussionsUrl = (organizationId: string) => `${API}/organizations/${organizationId}/workspace/discussions`;

		it('creating a discussion: 201, first on the first page, read for the creator and unread for others', async () => {
			const moduleId = await insertCatalog('work_modules', orgR, 'Modulo R');
			const created = await auth(http().post(discussionsUrl(orgR)), member).send({
				type: 'QUESTION',
				title: '  Pregunta de regresion  ',
				initialMessageContent: 'Contenido inicial',
				moduleIds: [moduleId],
			});
			expect(created.status).toBe(201);
			expect(Object.keys(created.body).sort()).toEqual(ITEM_KEYS);
			expect(created.body).toMatchObject({ title: 'Pregunta de regresion', status: 'NEW', type: 'QUESTION', isUnread: false });

			const asCreator = await list(member, orgR, { limit: 1 });
			expect(asCreator.body.items[0]).toMatchObject({ id: created.body.id, isUnread: false });
			const asOther = await list(developer, orgR, { limit: 1 });
			expect(asOther.body.items[0]).toMatchObject({ id: created.body.id, isUnread: true });

			// Validacion y aislamiento sin cambios.
			expectErrorBody(await auth(http().post(discussionsUrl(orgR)), member).send({ type: 'QUESTION', title: ' ', initialMessageContent: 'x' }), 400);
			expectErrorBody(
				await auth(http().post(discussionsUrl(orgR)), member).send({ type: 'QUESTION', title: 'x', initialMessageContent: 'x', moduleIds: [moduleA1] }),
				404,
			);
			expectErrorBody(await auth(http().post(discussionsUrl(orgR)), outsider).send({ type: 'QUESTION', title: 'x', initialMessageContent: 'x' }), 403);
		});

		it('detail: 200 for members; foreign ids are 404 like unknown ids; outsiders 403', async () => {
			const [discussion] = await seedDiscussions(orgR, [{ createdAt: '2026-05-01 10:00:00.000000', createdBy: owner }]);
			const detail = await auth(http().get(`${discussionsUrl(orgR)}/${discussion.id}`), member);
			expect(detail.status).toBe(200);
			expect(detail.body.id).toBe(discussion.id);
			expect(detail.body.isUnread).toBe(true);
			expectErrorBody(await auth(http().get(`${discussionsUrl(orgR)}/${seededB[0].id}`), member), 404, 'Discussion not found');
			expectErrorBody(await auth(http().get(`${discussionsUrl(orgR)}/${randomUUID()}`), member), 404, 'Discussion not found');
			expectErrorBody(await auth(http().get(`${discussionsUrl(orgR)}/${discussion.id}`), outsider), 403);
		});

		it('status change: OWNER/ADMIN/DEVELOPER allowed, MEMBER 403; reflected in list and counters', async () => {
			const [discussion] = await seedDiscussions(orgR, [{ createdAt: '2026-05-02 10:00:00.000000', createdBy: member, status: 'NEW' }]);
			const url = `${discussionsUrl(orgR)}/${discussion.id}/status`;
			const before = (await list(owner, orgR)).body.summary;
			expectErrorBody(await auth(http().patch(url), member).send({ status: 'REVIEW' }), 403);
			expectErrorBody(await auth(http().patch(url), developer).send({ status: 'DONE' }), 400);
			expect((await auth(http().patch(url), developer).send({ status: 'REVIEW' })).status).toBe(200);
			expect((await auth(http().patch(url), adminR).send({ status: 'IN_PROGRESS' })).status).toBe(200);
			const changed = await auth(http().patch(url), owner).send({ status: 'RESOLVED' });
			expect(changed.status).toBe(200);
			expect(changed.body.status).toBe('RESOLVED');
			expectErrorBody(await auth(http().patch(`${discussionsUrl(orgB)}/${discussion.id}/status`), ownerB).send({ status: 'NEW' }), 404);

			const after = (await list(owner, orgR)).body.summary;
			expect(after.byStatus.RESOLVED).toBe(before.byStatus.RESOLVED + 1);
			expect(after.byStatus.NEW).toBe(before.byStatus.NEW - 1);
			const resolved = await walk(owner, orgR, { status: 'RESOLVED' }, 50);
			expect(resolved.ids).toContain(discussion.id);
		});

		it('messages: sending and listing keep the page/limit contract', async () => {
			const [discussion] = await seedDiscussions(orgR, [{ createdAt: '2026-05-03 10:00:00.000000', createdBy: owner }]);
			const url = `${discussionsUrl(orgR)}/${discussion.id}/messages`;
			for (let i = 0; i < 3; i++) {
				const sent = await auth(http().post(url), i % 2 ? member : developer).send({ content: `Mensaje ${i}` });
				expect(sent.status).toBe(201);
			}
			const page = await auth(http().get(`${url}?page=1&limit=2`), member);
			expect(page.status).toBe(200);
			expect(Object.keys(page.body).sort()).toEqual(['data', 'limit', 'page', 'total', 'totalPages']);
			expect(page.body).toMatchObject({ page: 1, limit: 2, total: 3, totalPages: 2 });
			expect(page.body.data).toHaveLength(2);
			expectErrorBody(await auth(http().post(url), member).send({ content: '' }), 400);
			expectErrorBody(await auth(http().get(url), outsider), 403);
			expectErrorBody(await auth(http().get(`${discussionsUrl(orgB)}/${discussion.id}/messages`), ownerB), 404);

			// El mensaje vuelve no leida la discussion para quien no lo escribio.
			const listed = await list(owner, orgR, { limit: 100 });
			expect(listed.body.items.find((item) => item.id === discussion.id)?.isUnread).toBe(true);
		});

		it('workspace permissions: MEMBER reads the catalog but cannot manage it; outsiders get 403', async () => {
			const modulesUrl = `${API}/organizations/${orgR}/workspace/modules`;
			expect((await auth(http().get(modulesUrl), member)).status).toBe(200);
			expectErrorBody(await auth(http().post(modulesUrl), member).send({ name: 'No permitido' }), 403);
			expect((await auth(http().post(modulesUrl), adminR).send({ name: 'Permitido' })).status).toBe(201);
			expectErrorBody(await auth(http().get(modulesUrl), outsider), 403);
			expectErrorBody(await auth(http().get(`${API}/organizations/${orgR}/workspace/developers`), outsider), 403);
			expect(sentBatches).toHaveLength(0);
		});
	});
});
