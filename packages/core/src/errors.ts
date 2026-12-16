/** The request cannot be done in the current state. The message is safe to show. */
export class ConflictError extends Error {
  override name = 'ConflictError';
}
/** The thing does not exist, or this user may not know that it exists. */
export class NotFoundError extends Error {
  override name = 'NotFoundError';
}
