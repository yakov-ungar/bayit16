/** An error whose message is safe to show to the user (Hebrew). */
export class UserError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}
