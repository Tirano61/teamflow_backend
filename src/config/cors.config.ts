import type { CorsOptions } from '@nestjs/common/interfaces/external/cors-options.interface';

export const ALLOWED_CORS_ORIGINS = [
	'http://localhost:59808',
	'http://127.0.0.1:59074',
	'http://localhost:8080',
	'http://localhost:55905',
	'https://l002n256-3000.brs.devtunnels.ms',
	'https://tranquil-sorbet-4963f7.netlify.app',
	'https://workspace.netlify.app',
] as const;

export const DISCUSSION_FILES_UPLOAD_CORS_ORIGIN =
	'https://workspace.netlify.app';

export const DISCUSSION_FILES_UPLOAD_ALLOWED_HEADERS =
	'Authorization, Content-Type, Accept, Origin, X-Requested-With, Idempotency-Key';

export const DISCUSSION_FILES_UPLOAD_ALLOWED_METHODS =
	'GET,POST,PUT,PATCH,DELETE,OPTIONS';

/**
 * Headers de respuesta que un cliente Web de un origen permitido puede leer ademas de los
 * CORS-safelisted. `Retry-After` acompaña a los 429 del rate limiting de autenticacion: sin
 * exponerlo, Flutter Web no puede leerlo.
 */
export const CORS_EXPOSED_HEADERS = 'Content-Type, Authorization, Accept, Retry-After';

const DISCUSSION_FILES_UPLOAD_PATH_REGEX =
	/^\/api\/v1\/organizations\/[^/]+\/workspace\/discussions\/[^/]+\/messages\/files\/?$/i;

export function isAllowedCorsOrigin(origin?: string): origin is string {
	if (!origin) return false;
	return ALLOWED_CORS_ORIGINS.includes(origin as (typeof ALLOWED_CORS_ORIGINS)[number]);
}

/**
 * Opciones de `app.enableCors` (`main.ts`). Solo los origenes de `ALLOWED_CORS_ORIGINS` (o requests
 * sin `Origin`, como las apps moviles) reciben headers CORS, con credenciales.
 */
export function buildCorsOptions(): CorsOptions {
	return {
		origin: (origin, callback) => {
			if (!origin || isAllowedCorsOrigin(origin)) {
				callback(null, true);
				return;
			}

			callback(new Error('Origin not allowed by CORS'), false);
		},
		methods: DISCUSSION_FILES_UPLOAD_ALLOWED_METHODS,
		allowedHeaders: DISCUSSION_FILES_UPLOAD_ALLOWED_HEADERS,
		exposedHeaders: CORS_EXPOSED_HEADERS,
		credentials: true,
		preflightContinue: false,
		optionsSuccessStatus: 204,
	};
}

export function isDiscussionFilesUploadPath(path: string): boolean {
	return DISCUSSION_FILES_UPLOAD_PATH_REGEX.test(path);
}
