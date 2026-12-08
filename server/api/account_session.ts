import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { Request, Response } from 'express';
import type { Accounts } from '../database/accounts.js';
import type { SessionOwner } from '../../shared/protocol.js';

const derive = promisify(scrypt);
const cookieName = 'ecotone_session';
const sessionMs = 30 * 24 * 60 * 60 * 1000;
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  return salt + ':' + ((await derive(password, salt, 64)) as Buffer).toString('hex');
}

export async function passwordMatches(password: string, existing?: string): Promise<boolean> {
  const [salt, digest] = (existing ?? ('0'.repeat(32) + ':' + '0'.repeat(128))).split(':');
  const attempted = (await derive(password, salt, 64)) as Buffer;
  const expected = Buffer.from(digest, 'hex');
  return Boolean(existing) && expected.length === attempted.length && timingSafeEqual(expected, attempted);
}

function sessionHash(request: Request): string | undefined {
  const cookie = request.get('cookie')?.split(';').map(item => item.trim()).find(item => item.startsWith(cookieName + '='));
  const token = cookie?.slice(cookieName.length + 1);
  return token && /^[a-f0-9]{64}$/.test(token) ? hashToken(token) : undefined;
}

export async function currentOwner(accounts: Accounts, request: Request): Promise<SessionOwner | undefined> {
  const hash = sessionHash(request);
  return hash ? accounts.ownerForSession(hash) : undefined;
}

const cookieOptions = (secure: boolean) => ({ httpOnly: true, sameSite: 'strict' as const, secure, path: '/' });

export async function signIn(accounts: Accounts, request: Request, response: Response, username: string, secure: boolean): Promise<void> {
  const token = randomBytes(32).toString('hex');
  await accounts.replaceSession({ tokenHash: hashToken(token), username, expiresAt: Date.now() + sessionMs }, sessionHash(request));
  response.cookie(cookieName, token, { ...cookieOptions(secure), maxAge: sessionMs });
}

export async function signOut(accounts: Accounts, request: Request, response: Response, secure: boolean): Promise<void> {
  const hash = sessionHash(request);
  if (hash) await accounts.removeSession(hash);
  response.clearCookie(cookieName, cookieOptions(secure));
}
