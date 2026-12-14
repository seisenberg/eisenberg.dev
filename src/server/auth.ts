import crypto from 'node:crypto';
import type { Context, Next } from 'koa';
import { base32Decode, base32Encode, totpCode } from './otp.js';
import config, { EDGE_VIEWER_IP_HEADER } from './config.js';
import { query, tx, type Queryable } from './db.js';
import { HttpError, type Viewer } from './mail.js';
import type { SessionInfo, SessionUser } from '../shared/api.js';

// ------------------------------------------------------------------------------------------------
// Passwords: scrypt with per-password salt, parameters stored alongside the hash.
// ------------------------------------------------------------------------------------------------

const SCRYPT = { N: 1 << 16, r: 8, p: 2, keylen: 32 };
const SCRYPT_MAXMEM = 256 * 1024 * 1024;
export const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 1024;

function scrypt(password: string, salt: Buffer, keylen: number, N: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password.normalize('NFKC'), salt, keylen, { N, r, p, maxmem: SCRYPT_MAXMEM }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, SCRYPT.keylen, SCRYPT.N, SCRYPT.r, SCRYPT.p);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), hash.toString('base64')].join('$');
}

export async function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  const parts = (stored ?? '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [N, r, p] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  if (!Number.isInteger(N) || N < 2 || N > 1 << 20 || !Number.isInteger(r) || r < 1 || r > 16 || !Number.isInteger(p) || p < 1 || p > 8) return false;
  const salt = Buffer.from(parts[4], 'base64');
  const expected = Buffer.from(parts[5], 'base64');
  if (expected.length < 16) return false;
  try {
    const actual = await scrypt(password, salt, expected.length, N, r, p);
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

// Verified against when the user does not exist, so both paths cost the same.
let dummyHash: Promise<string> | null = null;
const getDummyHash = () => (dummyHash ??= hashPassword(crypto.randomBytes(24).toString('hex')));

// ------------------------------------------------------------------------------------------------
// TOTP (RFC 6238, SHA-1, 6 digits, 30 s) with replay protection.
// ------------------------------------------------------------------------------------------------

export { base32Decode, base32Encode, totpCode } from './otp.js';

/** Returns the matched time step, or null. Steps at or before lastStep are rejected (no replays). */
export function verifyTotp(secretB32: string, code: string, lastStep: number | null, now = Date.now()): number | null {
  const clean = code.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(clean)) return null;
  const secret = base32Decode(secretB32);
  const current = Math.floor(now / 30_000);
  let matched: number | null = null;
  for (const step of [current - 1, current, current + 1]) {
    const ok = crypto.timingSafeEqual(Buffer.from(totpCode(secret, step)), Buffer.from(clean));
    if (ok && (lastStep === null || step > lastStep)) matched = step;
  }
  return matched;
}

export function totpUri(username: string, secretB32: string, issuer = 'eisenmail'): string {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(username)}?secret=${secretB32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

// ------------------------------------------------------------------------------------------------
// Request helpers
// ------------------------------------------------------------------------------------------------

/**
 * The client address as seen by the outermost proxy we trust. Each trusted proxy appends one entry
 * to X-Forwarded-For, so the entry we want is `proxyHops` from the right. Anything further left
 * was supplied by the client and is never used. If the chain is shorter than expected (a request
 * that skipped a proxy) the socket address is used instead.
 */
export function clientIp(ctx: Context): string {
  // Behind CloudFront the request was checked to come from it (app.ts), and its edge function
  // replaced whatever the visitor sent in this header with the address it measured itself.
  if (config.edgeSecret) {
    const viewer = ctx.get(EDGE_VIEWER_IP_HEADER).trim();
    if (viewer) return ipBucket(viewer);
  }
  const hops = Math.max(config.proxyHops, 1);
  const parts = ctx.get('x-forwarded-for').split(',').map((s) => s.trim()).filter(Boolean);
  const raw = parts.length >= hops ? parts[parts.length - hops] : (ctx.socket.remoteAddress ?? 'unknown');
  return ipBucket(raw);
}

/** IPv4 as is; IPv6 reduced to its /64, since one host usually controls a whole /64. */
export function ipBucket(ip: string): string {
  const v = ip.slice(0, 60);
  if (!v.includes(':')) return v;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(v);
  if (mapped) return mapped[1];
  const [head, tail = ''] = v.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const full = v.includes('::') ? [...left, ...Array(Math.max(8 - left.length - right.length, 0)).fill('0'), ...right] : left;
  return full.slice(0, 4).map((h) => h.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

function readCookie(ctx: Context, name: string): string | null {
  const header = ctx.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

function cookie(name: string, value: string, maxAgeSeconds: number): string {
  const attrs = [`${name}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAgeSeconds}`];
  if (config.production) attrs.push('Secure');
  return attrs.join('; ');
}
const sessionCookie = (value: string, maxAgeSeconds: number) => cookie(config.session.cookieName, value, maxAgeSeconds);

const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest();

// ------------------------------------------------------------------------------------------------
// Sessions (server side, revocable; the cookie holds a random token, the database only its hash)
// ------------------------------------------------------------------------------------------------

interface SessionRow {
  token_hash: Buffer;
  user_id: number;
  username: string;
  totp_secret: string | null;
  role: 'owner' | 'member';
  domains: string[] | null;
  verify_email: string | null;
  fresh: boolean;
  stale: boolean;
}

export interface AuthState {
  userId: number;
  username: string;
  totpEnabled: boolean;
  role: 'owner' | 'member';
  /** null for an owner (all domains); the allowed domains for a member */
  domains: string[] | null;
  /** where sign-in codes are emailed, when the email check is on */
  verifyEmail: string | null;
  /** signed in with the password (and second step) within the last ten minutes */
  fresh: boolean;
  tokenHash: Buffer;
}

/** What the signed-in user may see. A member with no domains sees nothing. */
export function viewerOf(ctx: Context): Viewer {
  const a = ctx.state.auth as AuthState;
  return { userId: a.userId, owner: a.role === 'owner', domains: a.role === 'owner' ? null : (a.domains ?? []) };
}

/** "s•••@outlook.com": enough to recognise the mailbox, not enough to learn it. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  return at < 1 ? '•••' : `${email[0]}•••${email.slice(at)}`;
}

export const sessionUser = (a: Pick<AuthState, 'username' | 'totpEnabled' | 'role' | 'domains' | 'verifyEmail'> & { fresh?: boolean }): SessionUser => ({
  username: a.username,
  totpEnabled: a.totpEnabled,
  role: a.role,
  domains: a.role === 'owner' ? null : (a.domains ?? []),
  emailCheck: a.verifyEmail ? maskEmail(a.verifyEmail) : null,
  fresh: a.fresh === true,
});

async function createSession(ctx: Context, userId: number, method: 'password' | 'passkey' = 'password'): Promise<void> {
  const token = crypto.randomBytes(32).toString('base64url');
  const ttl = config.session.ttlHours * 3600;
  await query(
    `insert into webmail_sessions (token_hash, user_id, expires_at, ip, user_agent, method)
     values ($1, $2, now() + make_interval(secs => $3), $4, $5, $6)`,
    [hashToken(token), userId, ttl, clientIp(ctx), ctx.get('user-agent').slice(0, 300) || null, method],
  );
  ctx.append('Set-Cookie', sessionCookie(token, ttl));
}

async function loadSession(ctx: Context): Promise<AuthState | null> {
  const token = readCookie(ctx, config.session.cookieName);
  if (!token || token.length > 100) return null;
  const tokenHash = hashToken(token);
  const ttl = config.session.ttlHours * 3600;
  const res = await query<SessionRow & { renew: boolean }>(
    `select s.token_hash, s.user_id, u.email as username, u.totp_secret, u.role, u.domains, u.verify_email,
            (s.method = 'password' and s.created_at > now() - interval '10 minutes') as fresh,
            s.last_seen_at < now() - interval '1 minute' as stale,
            s.expires_at < now() + make_interval(secs => $2) - interval '1 day' as renew
       from webmail_sessions s join webmail_users u on u.id = s.user_id
      where s.token_hash = $1 and s.expires_at > now()`,
    [tokenHash, ttl],
  );
  const row = res.rows[0];
  if (!row) return null;
  if (row.renew) {
    // Sliding expiry: at most once a day, push the session (and its cookie) out to a full lifetime
    // again. A device that is in use stays signed in; one that is idle for the lifetime is signed out.
    await query('update webmail_sessions set last_seen_at = now(), expires_at = now() + make_interval(secs => $2) where token_hash = $1', [tokenHash, ttl]);
    ctx.append('Set-Cookie', sessionCookie(token, ttl));
  } else if (row.stale) {
    await query('update webmail_sessions set last_seen_at = now() where token_hash = $1', [tokenHash]);
  }
  return { userId: row.user_id, username: row.username, totpEnabled: !!row.totp_secret, role: row.role, domains: row.domains, verifyEmail: row.verify_email, fresh: row.fresh, tokenHash };
}

/** User management, the file drop and global mail settings belong to owners. */
export async function requireOwner(ctx: Context, next: Next): Promise<void> {
  if ((ctx.state.auth as AuthState | undefined)?.role !== 'owner') {
    ctx.status = 403;
    ctx.body = { error: 'Only the owner can do this', code: 'forbidden' };
    return;
  }
  await next();
}

/** Used by every way of signing in (password, passkey): new session, and remember this browser. */
export async function startSession(ctx: Context, userId: number, username: string, method: 'password' | 'passkey'): Promise<void> {
  const known = await isKnownDevice(ctx, username);
  await createSession(ctx, userId, method);
  if (!known) await rememberDevice(ctx, userId);
}

export async function requireAuth(ctx: Context, next: Next): Promise<void> {
  const auth = await loadSession(ctx);
  if (!auth) {
    ctx.status = 401;
    ctx.body = { error: 'Not signed in', code: 'unauthenticated' };
    return;
  }
  ctx.state.auth = auth;
  await next();
}

/**
 * CSRF defence for cookie-authenticated, state-changing requests. Three independent layers:
 * SameSite=Strict cookie, a custom header (cannot be sent cross-site without a CORS preflight,
 * and this server never answers preflights), and an Origin / Sec-Fetch-Site check.
 */
export async function requireSameOrigin(ctx: Context, next: Next): Promise<void> {
  if (ctx.method === 'GET' || ctx.method === 'HEAD') return next();
  const deny = (why: string) => {
    ctx.status = 403;
    ctx.body = { error: `Cross-site request refused (${why})`, code: 'csrf' };
  };
  if (ctx.get('x-eisenmail') !== '1') return deny('missing header');
  const site = ctx.get('sec-fetch-site');
  if (site && site !== 'same-origin') return deny('sec-fetch-site');
  const origin = ctx.get('origin');
  if (origin) {
    let ok = false;
    if (config.publicOrigin) ok = origin === config.publicOrigin;
    else {
      try {
        ok = new URL(origin).host === ctx.host;
      } catch {
        ok = false;
      }
    }
    if (!ok) return deny('origin');
  }
  await next();
}

// ------------------------------------------------------------------------------------------------
// Login with throttling
// ------------------------------------------------------------------------------------------------

const WINDOW_MIN = 15;
const MAX_FAILS_PER_USER_IP = 5;
const MAX_FAILS_PER_IP = 20;
const MAX_FAILS_PER_USER = 30;

const DEVICE_TTL_SECONDS = 365 * 24 * 3600;

/** True when this browser has completed a sign-in as this user before. */
async function isKnownDevice(ctx: Context, username: string): Promise<boolean> {
  const token = readCookie(ctx, config.session.deviceCookieName);
  if (!token || token.length > 100) return false;
  const res = await query(
    `update webmail_devices d set last_used_at = now()
       from webmail_users u
      where d.token_hash = $1 and u.id = d.user_id and lower(u.email) = $2`,
    [hashToken(token), username],
  );
  return (res.rowCount ?? 0) > 0;
}

async function rememberDevice(ctx: Context, userId: number): Promise<void> {
  const token = crypto.randomBytes(32).toString('base64url');
  await query('insert into webmail_devices (token_hash, user_id) values ($1, $2)', [hashToken(token), userId]);
  await query(`delete from webmail_devices where last_used_at < now() - interval '1 year'`);
  ctx.append('Set-Cookie', cookie(config.session.deviceCookieName, token, DEVICE_TTL_SECONDS));
}

/**
 * Failed-attempt limits. The per-username limit stops a distributed guessing attack, but on its own
 * it would let anyone who knows the username lock the owner out. A browser that has signed in
 * before (device cookie) is therefore exempt from it; the per-address limits still apply to it.
 */
async function throttled(db: Queryable, username: string, ip: string, knownDevice: boolean): Promise<boolean> {
  const res = await db.query<{ user_ip: number; ip: number; username: number }>(
    `select count(*) filter (where username = $1 and ip = $2)::int as user_ip,
            count(*) filter (where ip = $2)::int as ip,
            count(*) filter (where username = $1)::int as username
       from webmail_login_attempts
      where not success and at > now() - make_interval(mins => $3)`,
    [username, ip, WINDOW_MIN],
  );
  const c = res.rows[0];
  return c.user_ip >= MAX_FAILS_PER_USER_IP || c.ip >= MAX_FAILS_PER_IP || (!knownDevice && c.username >= MAX_FAILS_PER_USER);
}

/**
 * Reserves one attempt: checks the limits and records the attempt as a failure in one step,
 * serialised per username and per address with advisory locks. Recording before the password is
 * checked means a burst of parallel guesses cannot all slip in under the limit. Returns the
 * attempt id, or null when throttled.
 */
async function beginAttempt(username: string, ip: string, knownDevice: boolean): Promise<string | null> {
  return tx(async (client) => {
    await client.query('select pg_advisory_xact_lock(1, hashtext($1)), pg_advisory_xact_lock(2, hashtext($2))', [username, ip]);
    if (await throttled(client, username, ip, knownDevice)) return null;
    const res = await client.query<{ id: string }>('insert into webmail_login_attempts (username, ip, success) values ($1, $2, false) returning id::text as id', [username, ip]);
    return res.rows[0].id;
  });
}

/** The attempt turned out to be good: stop counting it, clear this client's streak, and prune. */
async function attemptSucceeded(attemptId: string, username: string, ip: string): Promise<void> {
  await query('update webmail_login_attempts set success = true where id = $1', [attemptId]);
  await query(`delete from webmail_login_attempts where (username = $1 and ip = $2 and not success) or at < now() - interval '7 days'`, [username, ip]);
  await query('delete from webmail_sessions where expires_at < now()');
}

function fail(ctx: Context, status: number, error: string, code?: string): void {
  ctx.status = status;
  ctx.body = { error, code };
}

export async function login(ctx: Context): Promise<void> {
  const body = (ctx.request.body ?? {}) as Record<string, unknown>;
  const username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const code = typeof body.code === 'string' ? body.code : '';
  if (!username || !password || username.length > 200 || password.length > MAX_PASSWORD_LENGTH) {
    return fail(ctx, 400, 'Username and password are required');
  }
  const ip = clientIp(ctx);
  const knownDevice = await isKnownDevice(ctx, username);
  const attempt = await beginAttempt(username, ip, knownDevice);
  if (attempt === null) {
    ctx.set('Retry-After', String(WINDOW_MIN * 60));
    return fail(ctx, 429, 'Too many failed sign-in attempts. Try again later.', 'throttled');
  }

  const res = await query<{ id: number; passhash: string | null; totp_secret: string | null; totp_last_step: string | null; role: 'owner' | 'member'; domains: string[] | null; verify_email: string | null }>(
    'select id, passhash, totp_secret, totp_last_step, role, domains, verify_email from webmail_users where lower(email) = $1',
    [username],
  );
  const user = res.rows[0];
  const passwordOk = await verifyPassword(password, user?.passhash ?? (await getDummyHash()));
  if (!user || !passwordOk) return fail(ctx, 401, 'Username or password not recognised', 'bad_credentials');

  if (user.totp_secret) {
    if (!code) {
      // Right password, code not asked for yet: not a failed guess.
      await query('delete from webmail_login_attempts where id = $1', [attempt]);
      return fail(ctx, 401, 'Enter the 6 digit code from your authenticator app', 'totp_required');
    }
    const step = verifyTotp(user.totp_secret, code, user.totp_last_step === null ? null : Number(user.totp_last_step));
    // The conditional update makes a code single-use even when two requests race with it.
    const claimed =
      step !== null &&
      ((await query('update webmail_users set totp_last_step = $2 where id = $1 and (totp_last_step is null or totp_last_step < $2)', [user.id, step])).rowCount ?? 0) > 0;
    // A recovery code stands in for the authenticator, once.
    if (!claimed && !(await useRecoveryCode(user.id, code))) return fail(ctx, 401, 'That code is not valid', 'bad_totp');
  } else if (user.verify_email) {
    // No authenticator: the second step is a code sent to a mailbox outside this system.
    if (!code) {
      await query('delete from webmail_login_attempts where id = $1', [attempt]); // right password, not a failed guess
      const sent = await issueEmailCode(user.id, user.verify_email, 'login', ip);
      if (sent === 'limited') return fail(ctx, 429, 'Too many codes were requested. Try again in an hour, or sign in with a passkey.', 'throttled');
      if (sent === 'wait') return fail(ctx, 429, 'A code was requested a moment ago. Try again in a minute.', 'throttled');
      return fail(ctx, 401, `Enter the 6 digit code sent to ${maskEmail(user.verify_email)}`, 'email_code_required');
    }
    if (!(await checkEmailCode(user.id, 'login', code))) return fail(ctx, 401, 'That code is not valid or has expired', 'bad_email_code');
  }

  await attemptSucceeded(attempt, username, ip);
  await createSession(ctx, user.id);
  if (!knownDevice) await rememberDevice(ctx, user.id);
  ctx.body = sessionUser({ username, totpEnabled: !!user.totp_secret, role: user.role, domains: user.domains, verifyEmail: user.verify_email, fresh: true });
}

// ------------------------------------------------------------------------------------------------
// Sign-in check by email: a six digit code sent to a mailbox outside this system
// ------------------------------------------------------------------------------------------------

const EMAIL_CODE_MINUTES = 10;
const EMAIL_CODE_TRIES = 5;

/** The mailbox must not be one this system receives for: the code would arrive in the webmail being signed in to. */
export function outsideAddress(input: unknown): string {
  const email = String(input ?? '').trim().toLowerCase();
  // checked by hand, in one pass, so that a long input cannot keep a regular expression busy
  const at = email.indexOf('@');
  const domain = email.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  const valid = email.length <= 254 && at > 0 && email.indexOf('@', at + 1) < 0 && dot > 0 && dot < domain.length - 1 && !/[\s<>(),;:"\\]/.test(email);
  if (!valid) throw new HttpError(400, 'That is not a valid email address');
  if (config.mail.domains.includes(domain)) throw new HttpError(400, `Use a mailbox outside this system. Mail for ${domain} is delivered here, so the code would be locked in with you.`);
  return email;
}

async function issueEmailCode(userId: number, email: string, purpose: 'login' | 'set_email', ip: string): Promise<'sent' | 'recent' | 'wait' | 'limited'> {
  const recent = await query<{ last_minute: number; same: number; last_hour: number }>(
    `select count(*) filter (where created_at > now() - interval '1 minute')::int as last_minute,
            count(*) filter (where created_at > now() - interval '1 minute' and purpose = $2 and email = $3 and expires_at > now() and attempts < $4)::int as same,
            count(*)::int as last_hour
       from login_challenges where user_id = $1 and created_at > now() - interval '1 hour'`,
    [userId, purpose, email, EMAIL_CODE_TRIES],
  );
  // The same code was sent moments ago and is still good: do not send another. A code of another
  // kind, or to another address, within the minute: nothing usable is out there, so say "wait".
  if (recent.rows[0].last_minute > 0) return recent.rows[0].same > 0 ? 'recent' : 'wait';
  if (recent.rows[0].last_hour >= 6) return 'limited';
  // Only the newest code counts. Earlier ones end here (the rows stay for the hourly limit), so
  // the five tries cannot be multiplied by asking for more codes.
  await query('update login_challenges set expires_at = now() where user_id = $1 and expires_at > now()', [userId]);
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  await query(`delete from login_challenges where expires_at < now() - interval '1 hour'`);
  await query(
    `insert into login_challenges (id, user_id, purpose, email, code_hash, expires_at) values ($1, $2, $3, $4, $5, now() + make_interval(mins => $6))`,
    [crypto.randomUUID(), userId, purpose, email, hashToken(code), EMAIL_CODE_MINUTES],
  );
  const { sendSystemMail } = await import('./send.js');
  await sendSystemMail(
    email,
    purpose === 'login' ? 'Your sign-in code' : 'Confirm this address for sign-in codes',
    [
      purpose === 'login' ? 'Someone, hopefully you, is signing in and has entered the correct password.' : 'This address was entered as the place to send sign-in codes.',
      '',
      `Code: ${code}`,
      '',
      `It works for ${EMAIL_CODE_MINUTES} minutes. The request came from ${ip}.`,
      purpose === 'login' ? 'If this was not you, your password is known to someone else: change it.' : 'If this was not you, ignore this message.',
    ].join('\n'),
  );
  return 'sent';
}

/** Checks a code against the newest live challenge. A challenge dies after a few wrong tries. Returns the address it was sent to. */
async function checkEmailCode(userId: number, purpose: 'login' | 'set_email', input: string): Promise<string | null> {
  const code = input.replace(/\D/g, '');
  if (code.length !== 6) return null;
  // One statement counts the try and compares, so parallel guesses cannot outrun the limit, and
  // a challenge that has used up its tries is never compared again.
  const tried = await query<{ id: string; ok: boolean }>(
    `update login_challenges set attempts = attempts + 1
      where id = (select id from login_challenges where user_id = $1 and purpose = $2 and expires_at > now() order by created_at desc limit 1)
        and attempts < $4
      returning id, (code_hash = $3) as ok`,
    [userId, purpose, hashToken(code), EMAIL_CODE_TRIES],
  );
  if (!tried.rows[0]?.ok) return null;
  // single use, even when two requests race: whoever deletes the row wins
  const hit = await query<{ email: string }>('delete from login_challenges where id = $1 returning email', [tried.rows[0].id]);
  return hit.rows[0]?.email ?? null;
}

/** Settings: choose the mailbox. A code is sent there and must be typed back before it takes effect. */
export async function emailCheckStart(ctx: Context): Promise<void> {
  const auth = ctx.state.auth as AuthState;
  const body = (ctx.request.body ?? {}) as Record<string, unknown>;
  const email = outsideAddress(body.email);
  if (!(await confirmPassword(ctx, body.currentPassword))) return;
  const sent = await issueEmailCode(auth.userId, email, 'set_email', clientIp(ctx));
  if (sent === 'limited') return fail(ctx, 429, 'Too many codes were requested. Try again in an hour.', 'throttled');
  if (sent === 'wait') return fail(ctx, 429, 'A code was requested a moment ago. Try again in a minute.', 'throttled');
  ctx.body = { sentTo: maskEmail(email) };
}

export async function emailCheckConfirm(ctx: Context): Promise<void> {
  const auth = ctx.state.auth as AuthState;
  const email = await checkEmailCode(auth.userId, 'set_email', String((ctx.request.body as { code?: unknown })?.code ?? ''));
  if (!email) return fail(ctx, 400, 'That code is not valid or has expired', 'bad_email_code');
  await query('update webmail_users set verify_email = $2 where id = $1', [auth.userId, email]);
  ctx.body = { emailCheck: maskEmail(email) };
}

export async function emailCheckDisable(ctx: Context): Promise<void> {
  const auth = ctx.state.auth as AuthState;
  if (!(await confirmPassword(ctx, (ctx.request.body as { currentPassword?: unknown })?.currentPassword))) return;
  await query('update webmail_users set verify_email = null where id = $1', [auth.userId]);
  await query('delete from login_challenges where user_id = $1', [auth.userId]);
  ctx.status = 204;
}

// ------------------------------------------------------------------------------------------------
// Recovery codes: ten one-time codes issued with two-factor, for when the authenticator is lost
// ------------------------------------------------------------------------------------------------

const RECOVERY_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no look-alikes
const normaliseRecovery = (code: string) => code.toLowerCase().replace(/[^a-z0-9]/g, '');

async function issueRecoveryCodes(userId: number): Promise<string[]> {
  const codes = Array.from({ length: 10 }, () => {
    const raw = Array.from(crypto.randomBytes(16), (b) => RECOVERY_ALPHABET[b % RECOVERY_ALPHABET.length]).join('');
    return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`;
  });
  await query('delete from webmail_recovery_codes where user_id = $1', [userId]);
  for (const code of codes) {
    await query('insert into webmail_recovery_codes (code_hash, user_id) values ($1, $2)', [hashToken(normaliseRecovery(code)), userId]);
  }
  return codes;
}

async function useRecoveryCode(userId: number, code: string): Promise<boolean> {
  const clean = normaliseRecovery(code);
  if (clean.length !== 16) return false;
  const res = await query('update webmail_recovery_codes set used_at = now() where code_hash = $1 and user_id = $2 and used_at is null', [hashToken(clean), userId]);
  return (res.rowCount ?? 0) > 0;
}

export async function regenerateRecoveryCodes(ctx: Context): Promise<void> {
  const auth = ctx.state.auth as AuthState;
  const body = (ctx.request.body ?? {}) as Record<string, unknown>;
  if (!auth.totpEnabled) return fail(ctx, 400, 'Two-factor authentication is off');
  if (!(await confirmPassword(ctx, body.currentPassword))) return;
  ctx.body = { recoveryCodes: await issueRecoveryCodes(auth.userId) };
}

export async function logout(ctx: Context): Promise<void> {
  const auth = ctx.state.auth as AuthState;
  await query('delete from webmail_sessions where token_hash = $1', [auth.tokenHash]);
  // a signed-out device gets no more notifications
  const endpoint = (ctx.request.body as { pushEndpoint?: unknown } | undefined)?.pushEndpoint;
  if (typeof endpoint === 'string') await query('delete from push_subscriptions where user_id = $1 and endpoint = $2', [auth.userId, endpoint]);
  ctx.append('Set-Cookie', sessionCookie('', 0));
  ctx.status = 204;
}

export async function me(ctx: Context): Promise<void> {
  ctx.body = sessionUser(ctx.state.auth as AuthState);
}

export async function listSessions(ctx: Context): Promise<void> {
  const auth = ctx.state.auth as AuthState;
  const res = await query<{ token_hash: Buffer; created_at: Date; last_seen_at: Date; ip: string | null; user_agent: string | null }>(
    'select token_hash, created_at, last_seen_at, ip, user_agent from webmail_sessions where user_id = $1 and expires_at > now() order by last_seen_at desc',
    [auth.userId],
  );
  ctx.body = res.rows.map(
    (r): SessionInfo => ({
      // A short, non-reversible handle; never the token or its full hash.
      id: r.token_hash.subarray(0, 8).toString('hex'),
      current: r.token_hash.equals(auth.tokenHash),
      createdAt: r.created_at.toISOString(),
      lastSeenAt: r.last_seen_at.toISOString(),
      ip: r.ip,
      userAgent: r.user_agent,
    }),
  );
}

export async function revokeOtherSessions(ctx: Context): Promise<void> {
  const auth = ctx.state.auth as AuthState;
  await query('delete from webmail_sessions where user_id = $1 and token_hash <> $2', [auth.userId, auth.tokenHash]);
  // Other devices also stop receiving notifications. This device names its own subscription to keep it.
  const keep = (ctx.request.body as { keepPushEndpoint?: unknown } | undefined)?.keepPushEndpoint;
  await query('delete from push_subscriptions where user_id = $1 and endpoint <> $2', [auth.userId, typeof keep === 'string' ? keep : '']);
  ctx.status = 204;
}

/** Re-authentication inside a live session (password change, two-factor). Throttled per address only. */
export async function confirmPassword(ctx: Context, password: unknown): Promise<boolean> {
  const auth = ctx.state.auth as AuthState;
  const ip = clientIp(ctx);
  const attempt = await beginAttempt(auth.username, ip, true);
  if (attempt === null) {
    fail(ctx, 429, 'Too many failed attempts. Try again later.', 'throttled');
    return false;
  }
  const res = await query<{ passhash: string | null }>('select passhash from webmail_users where id = $1', [auth.userId]);
  const ok = typeof password === 'string' && password.length <= MAX_PASSWORD_LENGTH && (await verifyPassword(password, res.rows[0]?.passhash));
  if (ok) await query('delete from webmail_login_attempts where id = $1', [attempt]);
  else fail(ctx, 403, 'Current password is not correct', 'bad_credentials');
  return ok;
}

export async function changePassword(ctx: Context): Promise<void> {
  const auth = ctx.state.auth as AuthState;
  const body = (ctx.request.body ?? {}) as Record<string, unknown>;
  const next = typeof body.newPassword === 'string' ? body.newPassword : '';
  if (next.length < MIN_PASSWORD_LENGTH || next.length > MAX_PASSWORD_LENGTH) {
    return fail(ctx, 400, `New password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (!(await confirmPassword(ctx, body.currentPassword))) return;
  await query('update webmail_users set passhash = $2 where id = $1', [auth.userId, await hashPassword(next)]);
  // A password is changed when someone else may know it. Everything that person could have set up
  // to keep getting in, or keep getting mail previews, goes with it.
  await query('delete from webmail_sessions where user_id = $1 and token_hash <> $2', [auth.userId, auth.tokenHash]);
  await query('delete from webmail_devices where user_id = $1', [auth.userId]);
  await query('delete from webauthn_credentials where user_id = $1', [auth.userId]);
  await query('delete from push_subscriptions where user_id = $1', [auth.userId]);
  await query('delete from login_challenges where user_id = $1', [auth.userId]);
  // The mailbox for sign-in codes stays (removing it would weaken the account), but the answer
  // names it, so an address somebody else planted does not go unnoticed.
  ctx.body = { emailCheck: auth.verifyEmail ? maskEmail(auth.verifyEmail) : null };
}

export async function totpSetup(ctx: Context): Promise<void> {
  const auth = ctx.state.auth as AuthState;
  const body = (ctx.request.body ?? {}) as Record<string, unknown>;
  if (!(await confirmPassword(ctx, body.currentPassword))) return;
  const secret = base32Encode(crypto.randomBytes(20));
  await query(`update webmail_users set settings = settings || jsonb_build_object('pendingTotp', $2::text) where id = $1`, [auth.userId, secret]);
  ctx.body = { secret, uri: totpUri(auth.username, secret) };
}

export async function totpEnable(ctx: Context): Promise<void> {
  const auth = ctx.state.auth as AuthState;
  const body = (ctx.request.body ?? {}) as Record<string, unknown>;
  const res = await query<{ pending: string | null }>(`select settings->>'pendingTotp' as pending from webmail_users where id = $1`, [auth.userId]);
  const pending = res.rows[0]?.pending;
  const step = pending && typeof body.code === 'string' ? verifyTotp(pending, body.code, null) : null;
  if (!pending || step === null) return fail(ctx, 400, 'That code is not valid', 'bad_totp');
  await query(`update webmail_users set totp_secret = $2, totp_last_step = $3, settings = settings - 'pendingTotp' where id = $1`, [auth.userId, pending, step]);
  await query('delete from webmail_sessions where user_id = $1 and token_hash <> $2', [auth.userId, auth.tokenHash]);
  // shown once: the way back in if the authenticator is lost
  ctx.body = { recoveryCodes: await issueRecoveryCodes(auth.userId) };
}

export async function totpDisable(ctx: Context): Promise<void> {
  const auth = ctx.state.auth as AuthState;
  const body = (ctx.request.body ?? {}) as Record<string, unknown>;
  if (!(await confirmPassword(ctx, body.currentPassword))) return;
  await query(`update webmail_users set totp_secret = null, totp_last_step = null, settings = settings - 'pendingTotp' where id = $1`, [auth.userId]);
  await query('delete from webmail_recovery_codes where user_id = $1', [auth.userId]);
  ctx.status = 204;
}
