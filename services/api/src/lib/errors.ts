export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export const badRequest = (message: string, details?: unknown) => new AppError(400, 'INVALID_INPUT', message, details);
export const unauthorized = (message = 'authentication required') => new AppError(401, 'UNAUTHENTICATED', message);
/** 403 with no resource information: used for both "not yours" and "does not exist" on tenant data. */
export const forbidden = () => new AppError(403, 'FORBIDDEN', 'you do not have access to this resource');
export const notFound = (what = 'resource') => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const conflict = (code: string, message: string, details?: unknown) => new AppError(409, code, message, details);
export const unprocessable = (code: string, message: string, details?: unknown) => new AppError(422, code, message, details);
export const rateLimited = (message: string) => new AppError(429, 'RATE_LIMITED', message);
