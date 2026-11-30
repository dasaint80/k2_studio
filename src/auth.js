// Login for the web app and the Android app.
//
// One or more accounts (passwords hashed with scrypt) in data/auth.json. The first account is
// created on first visit ("setup"). Sessions are random tokens; only their SHA-256 is stored, so
// a copy of auth.json can't be used to sign in. Browsers get the token in an HttpOnly cookie;
// the Android app sends it as "Authorization: Bearer <token>".
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { jsonStore } from './config.js';

const scrypt = promisify(crypto.scrypt);
// Owner-only: it holds password hashes and session hashes.
const store = jsonStore('auth.json', { users: [], sessions: {} }, { mode: 0o600 });
const DAY = 86_400_000;
export const COOKIE = 'k2s';

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

export class Auth {
  constructor() {
    this.data = store.read();
    this.data.users ||= [];
    this.data.sessions ||= {};
    this.fails = new Map(); // ip -> { n, until }
    this.prune();
  }

  save() { store.write(this.data); }
  needsSetup() { return this.data.users.length === 0; }

  prune() {
    const now = Date.now();
    let changed = false;
    for (const [k, s] of Object.entries(this.data.sessions)) if (s.expires < now) { delete this.data.sessions[k]; changed = true; }
    if (changed) this.save();
  }

  static validate(username, password) {
    if (!/^[A-Za-z0-9._@-]{2,40}$/.test(username || '')) throw Object.assign(new Error('Username: 2–40 letters, numbers, dot, dash, underscore or @'), { statusCode: 400 });
    if (typeof password !== 'string' || password.length < 8) throw Object.assign(new Error('Password must be at least 8 characters'), { statusCode: 400 });
  }

  async hash(password, salt = crypto.randomBytes(16).toString('hex')) {
    const key = await scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 });
    return { salt, hash: key.toString('hex') };
  }

  async setup(username, password) {
    if (!this.needsSetup()) throw Object.assign(new Error('An account already exists. Sign in instead.'), { statusCode: 409 });
    Auth.validate(username, password);
    this.data.users.push({ username, ...(await this.hash(password)), created: Date.now() });
    this.save();
  }

  /** Too many wrong passwords from this address? Throws 429 with the wait. */
  checkThrottle(ip) {
    const f = this.fails.get(ip);
    if (f?.until > Date.now()) throw Object.assign(new Error(`Too many attempts. Try again in ${Math.ceil((f.until - Date.now()) / 1000)} s.`), { statusCode: 429 });
  }

  async verify(username, password, ip) {
    this.checkThrottle(ip);
    const u = this.data.users.find((x) => x.username.toLowerCase() === String(username || '').toLowerCase());
    // Hash even for unknown users so timing doesn't reveal which usernames exist.
    const { hash } = await this.hash(String(password || ''), u?.salt || 'x'.repeat(32));
    const ok = !!u && crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(u.hash, 'hex'));
    if (!ok) {
      const f = this.fails.get(ip) || { n: 0, until: 0 };
      f.n += 1;
      if (f.n >= 5) { f.until = Date.now() + Math.min(15 * 60_000, 30_000 * 2 ** (f.n - 5)); }
      this.fails.set(ip, f);
      throw Object.assign(new Error('Wrong username or password'), { statusCode: 401 });
    }
    this.fails.delete(ip);
    return u.username;
  }

  createSession(username, { client = 'web', days = 30, ip = null, agent = null } = {}) {
    const token = crypto.randomBytes(32).toString('base64url');
    this.data.sessions[sha(token)] = { username, client, created: Date.now(), expires: Date.now() + days * DAY, lastSeen: Date.now(), ip, agent: agent ? String(agent).slice(0, 120) : null };
    this.save();
    return token;
  }

  /** Session for a token, or null. Sliding: seen sessions are extended (saved at most hourly). */
  check(token) {
    if (!token) return null;
    const s = this.data.sessions[sha(token)];
    if (!s) return null;
    if (s.expires < Date.now()) { delete this.data.sessions[sha(token)]; this.save(); return null; }
    if (Date.now() - s.lastSeen > 3_600_000) {
      s.lastSeen = Date.now();
      s.expires = Math.max(s.expires, Date.now() + (s.client === 'android' ? 365 : 30) * DAY);
      this.save();
    }
    return s;
  }

  revoke(token) { if (token) { delete this.data.sessions[sha(token)]; this.save(); } }

  revokeAll(username, exceptToken = null) {
    const keep = exceptToken ? sha(exceptToken) : null;
    for (const [k, s] of Object.entries(this.data.sessions)) if (s.username === username && k !== keep) delete this.data.sessions[k];
    this.save();
  }

  sessions(username, currentToken) {
    const cur = currentToken ? sha(currentToken) : null;
    return Object.entries(this.data.sessions).filter(([, s]) => s.username === username)
      .map(([k, s]) => ({ id: k.slice(0, 10), current: k === cur, client: s.client, created: s.created, lastSeen: s.lastSeen, ip: s.ip, agent: s.agent }))
      .sort((a, b) => b.lastSeen - a.lastSeen);
  }

  async changePassword(username, current, next, ip) {
    await this.verify(username, current, ip);
    Auth.validate(username, next);
    const u = this.data.users.find((x) => x.username === username);
    Object.assign(u, await this.hash(next));
    this.save();
  }
}

/** Token from the "k2s" cookie or an "Authorization: Bearer" header. */
export function tokenFrom(req) {
  const h = req.headers.authorization || '';
  if (/^Bearer\s+/i.test(h)) return h.replace(/^Bearer\s+/i, '').trim();
  const m = String(req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  return m ? decodeURIComponent(m[1]) : null;
}
