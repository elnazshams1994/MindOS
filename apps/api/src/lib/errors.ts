export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

// Messages are deliberately generic: they never reveal whether a resource exists in another tenant.
export const Errors = {
  unauthenticated: () => new AppError(401, 'UNAUTHENTICATED', 'Authentication required'),
  invalidCredentials: () => new AppError(401, 'INVALID_OTP', 'The code is invalid or has expired'),
  forbidden: () => new AppError(403, 'FORBIDDEN', 'You do not have access to this resource'),
  notFound: () => new AppError(404, 'NOT_FOUND', 'Resource not found'),
  conflict: (msg = 'The resource is in a conflicting state') => new AppError(409, 'CONFLICT', msg),
  gone: (msg = 'This link is no longer valid') => new AppError(410, 'GONE', msg),
  unprocessable: (msg: string, details?: unknown) => new AppError(422, 'UNPROCESSABLE', msg, details),
  tooMany: () => new AppError(429, 'RATE_LIMITED', 'Too many requests, please try again later'),
  noActiveClinic: () => new AppError(403, 'NO_ACTIVE_CLINIC', 'Select a clinic first'),
  consentRequired: () => new AppError(403, 'CONSENT_REQUIRED', 'Required consents have not been given'),
  profileRequired: () => new AppError(403, 'PROFILE_REQUIRED', 'Complete the registration profile first'),
};
