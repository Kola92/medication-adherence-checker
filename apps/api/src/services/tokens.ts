import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { config } from '../config';

export interface AccessTokenPayload {
  userId: string;
  email: string;
}

export function signAccessToken(payload: AccessTokenPayload): string {
  return jwt.sign(payload, config.jwtAccessSecret, {
    algorithm: 'HS256',
    expiresIn: config.jwtAccessExpiresIn
  });
}

export function verifyAccessToken(token: string): AccessTokenPayload {
  // Pin the algorithm instead of trusting the token's own header.
  return jwt.verify(token, config.jwtAccessSecret, {
    algorithms: ['HS256']
  }) as AccessTokenPayload;
}

export function generateRefreshToken(): string {
  return crypto.randomBytes(64).toString('hex');
}

export function hashRefreshToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}
