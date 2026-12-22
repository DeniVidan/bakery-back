import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import prisma, { getSuspensionState, runInBakery, runWithoutBakery } from '../prisma';

export interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    email: string;
    role: 'ADMIN' | 'CUSTOMER';
    status: 'PENDING' | 'APPROVED' | 'REJECTED';
    bakeryId: string;
    isPlatformOwner: boolean;
    activeBakeryId: string;
  };
}

const JWT_SECRET = process.env.JWT_SECRET || 'super-secret-bakery-key-change-me-in-production';

export const canBePlatformOwner = (user: { email: string; role: string; isPlatformOwner: boolean }) =>
  user.isPlatformOwner
  && user.email.toLowerCase() === 'admin@bakery.com'
  && user.role === 'ADMIN';

export const authenticateToken = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Access token required' });
  }

  let decoded: { id: string; email: string };
  try {
    decoded = jwt.verify(token, JWT_SECRET) as { id: string; email: string };
  } catch (_error) {
    return res.status(403).json({ error: 'Invalid or expired token' });
  }

  try {
    // Explicit safe selection avoids selecting newly added columns on a DB
    // where the deploy migration has not run yet.
    const user = await runWithoutBakery(() => prisma.user.findUnique({
      where: { id: decoded.id },
      select: {
        id: true, email: true, role: true, status: true, bakeryId: true,
        isPlatformOwner: true,
      },
    }));

    if (!user) {
      return res.status(403).json({ error: 'User no longer exists' });
    }
    if (user.role === 'ADMIN' && user.status !== 'APPROVED') {
      return res.status(403).json({ error: 'This administrator account is not active' });
    }

    const isPlatformOwner = canBePlatformOwner(user);
    const requestedBakeryId = typeof req.headers['x-bakery-id'] === 'string'
      ? req.headers['x-bakery-id']
      : undefined;
    const isPlatformRoute = req.baseUrl === '/api/bakeries';
    const activeBakeryId = isPlatformOwner && requestedBakeryId && !isPlatformRoute
      ? requestedBakeryId
      : user.bakeryId;
    const activeBakery = await runWithoutBakery(() => prisma.bakery.findUnique({
      where: { id: activeBakeryId },
      select: { id: true },
    }));
    if (!activeBakery) return res.status(404).json({ error: 'Workspace not found' });
    const security = await getSuspensionState(user.id, activeBakeryId);
    if (security.userSuspended) {
      return res.status(403).json({ error: 'This account has been suspended' });
    }
    if (security.bakerySuspended) {
      return res.status(403).json({ error: 'This bakery workspace has been suspended' });
    }

    req.user = {
      id: user.id,
      email: user.email,
      role: user.role,
      status: user.status,
      bakeryId: user.bakeryId,
      activeBakeryId,
      isPlatformOwner,
    };

    return runInBakery(activeBakeryId, () => next());
  } catch (err) {
    console.error('Authentication lookup failed:', err);
    return res.status(503).json({ error: 'Authentication service is temporarily unavailable' });
  }
};

export const requirePlatformOwner = (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) => {
  if (!req.user?.isPlatformOwner || req.user.email.toLowerCase() !== 'admin@bakery.com' || req.user.role !== 'ADMIN') {
    return res.status(403).json({ error: 'Platform owner privileges required' });
  }
  next();
};

export const requireAdmin = (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) => {
  if (!req.user || req.user.role !== 'ADMIN') {
    return res.status(403).json({ error: 'Admin privileges required' });
  }
  next();
};

export const requireApproved = (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  // Admin bypasses approval check or is automatically approved
  if (req.user.role === 'ADMIN') {
    return next();
  }

  if (req.user.status !== 'APPROVED') {
    return res.status(403).json({
      error: `Your account status is ${req.user.status}. Only APPROVED customers can access these features.`,
    });
  }

  next();
};
