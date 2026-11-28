import fs from 'node:fs';
import jwt from 'jsonwebtoken';
import type { NextFunction, Request, Response } from 'express';
import { HttpError } from './http.js';

export const Roles = ['CENTRE', 'DISTRICT_OFFICER', 'QUALITY', 'STATE'] as const;
export type Role = (typeof Roles)[number];

export interface AuthUser {
  id: string;
  username: string;
  name: string;
  role: Role;
  centreId?: string;
  centreName?: string;
  districtId?: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

const ISSUER = 'skillpass-identity';
const AUDIENCE = 'skillpass';

export function signToken(user: AuthUser, privateKeyPem: string, expiresInSeconds: number): string {
  return jwt.sign({ ...user }, privateKeyPem, {
    algorithm: 'RS256',
    subject: user.id,
    issuer: ISSUER,
    audience: AUDIENCE,
    expiresIn: expiresInSeconds,
  });
}

export function verifyToken(token: string, publicKeyPem: string): AuthUser {
  // algorithms is pinned: a token signed with "none" or HS256 (using the public key as secret) is rejected.
  const payload = jwt.verify(token, publicKeyPem, { algorithms: ['RS256'], issuer: ISSUER, audience: AUDIENCE }) as jwt.JwtPayload & AuthUser;
  return {
    id: payload.sub ?? payload.id,
    username: payload.username,
    name: payload.name,
    role: payload.role,
    centreId: payload.centreId,
    centreName: payload.centreName,
    districtId: payload.districtId,
  };
}

export function loadPublicKey(): string {
  return fs.readFileSync(process.env.JWT_PUBLIC_KEY_PATH ?? '/keys/jwt-dev-public.pem', 'utf8');
}

/** Requires a valid bearer token. Services verify locally with the public key: no call to identity per request. */
export function authenticate(publicKeyPem: string) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const header = req.header('authorization');
    const token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
    if (!token) return next(new HttpError(401, 'UNAUTHENTICATED', 'Missing bearer token'));
    try {
      req.user = verifyToken(token, publicKeyPem);
      next();
    } catch {
      next(new HttpError(401, 'UNAUTHENTICATED', 'Invalid or expired token'));
    }
  };
}

export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(new HttpError(401, 'UNAUTHENTICATED', 'Missing bearer token'));
    if (!roles.includes(req.user.role)) return next(new HttpError(403, 'FORBIDDEN', `Requires role ${roles.join(' or ')}`));
    next();
  };
}

export function user(req: Request): AuthUser {
  if (!req.user) throw new HttpError(401, 'UNAUTHENTICATED', 'Missing bearer token');
  return req.user;
}
