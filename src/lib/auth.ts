import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import prisma from './prisma';

/**
 * Authentication for the whole API.
 *
 * Three kinds of signed tokens:
 *  - customer session  { id, customer_code, mobile, role: 'CUSTOMER' }      30 days (from OTP login)
 *  - admin session     { id, username, role, kind: 'admin' }               12 hours (from admin login)
 *  - registration pass { mobile, purpose: 'REGISTER' }                      30 minutes (OTP verified, no account yet)
 */

export type AuthContext =
  | { kind: 'customer'; customerId: string; mobile: string }
  | { kind: 'admin'; userId: string; username: string; role: string };

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

export function jwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 16) {
    throw new Error('JWT_SECRET is missing or too short. Set it in .env');
  }
  return secret;
}

function bearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  return token || null;
}

/** Decodes the bearer token into a customer or admin context. Registration passes are not sessions. */
export function readAuth(req: Request): AuthContext | null {
  const token = bearerToken(req);
  if (!token) return null;
  try {
    const payload: any = jwt.verify(token, jwtSecret());
    if (payload?.purpose) return null;
    if (payload?.kind === 'admin' && payload.id) {
      return { kind: 'admin', userId: String(payload.id), username: String(payload.username || ''), role: String(payload.role || '') };
    }
    if (payload?.role === 'CUSTOMER' && payload.id) {
      return { kind: 'customer', customerId: String(payload.id), mobile: String(payload.mobile || '') };
    }
  } catch {
    // expired / invalid signature
  }
  return null;
}

function unauthorized(res: Response, message = 'Please log in to continue') {
  return res.status(401).json({ success: false, error: message, reason: 'UNAUTHORIZED' });
}

/** Staff only: a valid admin token whose user still exists and is active. */
export const requireAdmin = async (req: Request, res: Response, next: NextFunction) => {
  const auth = readAuth(req);
  if (!auth || auth.kind !== 'admin') return unauthorized(res, 'Admin login required');
  try {
    const user = await prisma.user.findUnique({ where: { id: auth.userId }, select: { id: true, status: true } });
    if (!user || (user.status && user.status !== 'ACTIVE')) return unauthorized(res, 'Admin account is not active');
  } catch {
    return res.status(500).json({ success: false, error: 'Server error' });
  }
  req.auth = auth;
  next();
};

/** A logged-in customer (who may only touch their own data) or an admin. */
export const requireCustomerOrAdmin = async (req: Request, res: Response, next: NextFunction) => {
  const auth = readAuth(req);
  if (!auth) return unauthorized(res);
  if (auth.kind === 'admin') return requireAdmin(req, res, next);
  try {
    const customer = await prisma.customer.findUnique({ where: { id: auth.customerId }, select: { id: true, status: true } });
    if (!customer) return unauthorized(res, 'Account not found. Please log in again');
    if (customer.status && customer.status !== 'ACTIVE') {
      return res.status(403).json({ success: false, error: 'This account is not active. Please contact support', reason: 'ACCOUNT_INACTIVE' });
    }
  } catch {
    return res.status(500).json({ success: false, error: 'Server error' });
  }
  req.auth = auth;
  next();
};

export function signCustomerToken(customer: { id: string; customer_code: string; mobile: string }): string {
  return jwt.sign(
    { id: customer.id, customer_code: customer.customer_code, mobile: customer.mobile, role: 'CUSTOMER' },
    jwtSecret(),
    { expiresIn: '30d' }
  );
}

export function signAdminToken(user: { id: string; username: string; role: string }): string {
  return jwt.sign({ id: user.id, username: user.username, role: user.role, kind: 'admin' }, jwtSecret(), { expiresIn: '12h' });
}

export function signRegistrationToken(mobile: string): string {
  return jwt.sign({ mobile, purpose: 'REGISTER' }, jwtSecret(), { expiresIn: '30m' });
}

/** The 10-digit mobile a registration pass was issued for, or null. */
export function verifyRegistrationToken(token?: unknown): string | null {
  if (!token || typeof token !== 'string') return null;
  try {
    const payload: any = jwt.verify(token, jwtSecret());
    if (payload?.purpose === 'REGISTER' && payload.mobile) return String(payload.mobile);
  } catch {
    // expired / invalid
  }
  return null;
}

/** One-way hash of an OTP, bound to the mobile number. */
export function hashOtp(mobile: string, otp: string): string {
  return crypto.createHmac('sha256', jwtSecret()).update(`${mobile}:${otp}`).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}
