import { randomBytes, timingSafeEqual } from 'node:crypto';
import { linkSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class AdminError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

function readCredential(path: string) {
  try {
    const value = readFileSync(path, 'utf8').trim();
    if (!value) throw new Error('Empty admin.password. Restore the file from backup.');
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function adminAccess(dir: string, secure: boolean) {
  const path = join(dir, 'admin.password');
  let stored = readCredential(path);
  let changing = false;
  const sessions = new Map<string, number>();
  const cookieName = 'echo_session';
  const cookieFlags = '; Path=/; HttpOnly; SameSite=Strict' + (secure ? '; Secure' : '');

  function sessionId(request: Request) {
    return request.headers.get('cookie')?.match(/(?:^|;\s*)echo_session=([\w-]+)/)?.[1] ?? '';
  }

  function signIn(request: Request) {
    const id = randomBytes(32).toString('base64url');
    sessions.delete(sessionId(request));
    for (const [key, until] of sessions) {
      if (until <= Date.now() || sessions.size >= 64) sessions.delete(key);
    }
    sessions.set(id, Date.now() + 12 * 60 * 60 * 1000);
    return cookieName + '=' + id + cookieFlags;
  }

  async function matches(password: unknown) {
    const current = stored;
    if (!current || typeof password !== 'string' || !password || password.length > 1024) return false;
    if (current.startsWith('$argon2id$')) {
      const valid = await Bun.password.verify(password, current);
      return valid && current === stored;
    }
    // Existing installations used a randomly generated plaintext password.
    const supplied = Buffer.from(password);
    const expected = Buffer.from(current);
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  }

  async function authenticated(request: Request) {
    if ((sessions.get(sessionId(request)) ?? 0) > Date.now()) return true;
    const auth = request.headers.get('authorization');
    if (!auth?.startsWith('Basic ')) return false;
    const credentials = Buffer.from(auth.slice(6), 'base64').toString();
    return credentials.startsWith('admin:') && matches(credentials.slice(6));
  }

  async function update(request: Request, input: Record<string, unknown>, setup: boolean) {
    if (changing || (setup && stored)) throw new AdminError('Password already set or being updated. Reload to sign in.', 409);
    changing = true;
    try {
      if (!setup && !(await matches(input.current))) throw new AdminError('Current password is incorrect.', 403);
      const password = input.password;
      if (typeof password !== 'string' || !password.trim() || password.length > 1024) {
        throw new AdminError('Enter a nonblank password of up to 1024 characters.');
      }
      if (password !== input.confirm) throw new AdminError('New passwords do not match.');
      if (!setup && password === input.current) throw new AdminError('Choose a different password.');
      const hash = await Bun.password.hash(password, 'argon2id');
      const temp = path + '.' + randomBytes(12).toString('hex');
      writeFileSync(temp, hash + '\n', { flag: 'wx', mode: 0o600, flush: true });
      if (setup) {
        // A concurrent first launch must never replace a password already on disk.
        try { linkSync(temp, path); }
        finally { unlinkSync(temp); }
      } else {
        renameSync(temp, path);
      }
      stored = hash;
      sessions.clear();
      return signIn(request);
    } finally {
      changing = false;
    }
  }

  return {
    needsSetup: () => stored === null,
    authenticated,
    update,
    async login(request: Request, password: unknown) {
      if (!(await matches(password))) throw new AdminError('Incorrect admin password.', 401);
      return signIn(request);
    },
    logout(request: Request) {
      sessions.delete(sessionId(request));
      return cookieName + '=; Max-Age=0' + cookieFlags;
    },
  };
}
