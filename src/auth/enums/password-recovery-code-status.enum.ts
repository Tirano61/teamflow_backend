/**
 * Ciclo de vida de un codigo de recuperacion de contraseña.
 *
 * - SENDING: emitido y registrado, el email todavia se esta enviando. **No sirve para el reset**.
 *   Si el proceso se cae en este estado, el codigo queda inutilizable (y cuenta para los cupos).
 * - PENDING: Brevo acepto el email; es el unico status que el reset acepta, hasta `expiresAt`. Como
 *   maximo uno por usuario (indice unico parcial).
 *
 * Cerrados (historial, nunca vuelven a abrirse):
 * - CONSUMED: se uso para cambiar la contraseña (uso unico).
 * - SUPERSEDED: reemplazado por un codigo mas reciente del mismo usuario, o invalidado por un reset
 *   exitoso.
 * - EXPIRED: vencio sin usarse. Se marca de forma perezosa: un PENDING vencido ya es invalido.
 * - LOCKED: se alcanzo el maximo de codigos incorrectos.
 * - DELIVERY_FAILED: el envio fallo o su resultado es incierto (timeout). Nunca se activa, aunque el
 *   email haya llegado.
 */
export enum PasswordRecoveryCodeStatus {
	SENDING = 'SENDING',
	PENDING = 'PENDING',
	CONSUMED = 'CONSUMED',
	SUPERSEDED = 'SUPERSEDED',
	EXPIRED = 'EXPIRED',
	LOCKED = 'LOCKED',
	DELIVERY_FAILED = 'DELIVERY_FAILED',
}
