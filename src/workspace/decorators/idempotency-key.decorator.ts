import { BadRequestException, createParamDecorator, ExecutionContext } from '@nestjs/common';
import { isUUID } from 'class-validator';
import { Request } from 'express';

/**
 * Header `Idempotency-Key` (opcional), normalizado a minusculas; `undefined` si no se envia.
 * Solo UUID v4: longitud fija, sin datos personales y con entropia suficiente. Un header presente
 * pero vacio, con otro formato o repetido (Node une los valores con ", ") es 400: ignorarlo dejaria al
 * cliente sin la proteccion que cree tener.
 */
export const IdempotencyKey = createParamDecorator(
	(_data: unknown, context: ExecutionContext): string | undefined => {
		const value = context.switchToHttp().getRequest<Request>().headers['idempotency-key'];
		if (value === undefined) return undefined;
		if (typeof value !== 'string' || !isUUID(value, '4')) {
			throw new BadRequestException('Idempotency-Key must be a UUID v4');
		}
		return value.toLowerCase();
	},
);
