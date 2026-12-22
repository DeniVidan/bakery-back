import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import prisma, { getSuspensionState, runWithoutBakery } from '../prisma';
import { authenticateToken, AuthenticatedRequest } from '../middleware/auth';

const router = Router();
const JWT_SECRET = process.env.JWT_SECRET || 'super-secret-bakery-key-change-me-in-production';

// Helper to generate JWT
const generateToken = (user: { id: string; email: string; bakeryId: string }) => {
  return jwt.sign({ id: user.id, email: user.email, bakeryId: user.bakeryId }, JWT_SECRET, { expiresIn: '7d' });
};
const authUserSelect = {
  id: true, name: true, email: true, password: true, phone: true, role: true,
  status: true, bakeryId: true, isPlatformOwner: true, createdAt: true,
};
const isCanonicalPlatformOwner = (user: { email: string; role: string; isPlatformOwner: boolean }) =>
  user.isPlatformOwner && user.email.toLowerCase() === 'admin@bakery.com' && user.role === 'ADMIN';
const isAccountAvailable = (user: { role: string; status: string }, userSuspended: boolean) =>
  !userSuspended && (user.role !== 'ADMIN' || user.status === 'APPROVED');

const getDefaultBakery = async () => {
  const configuredId = process.env.DEFAULT_BAKERY_ID;
  if (configuredId) {
    const configured = await prisma.bakery.findUnique({
      where: { id: configuredId },
      select: { id: true, name: true, code: true },
    });
    if (configured) {
      const state = await getSuspensionState('no-user', configured.id);
      if (!state.bakerySuspended) return configured;
    }
  }
  const candidates = await prisma.bakery.findMany({
    select: { id: true, name: true, code: true }, orderBy: { createdAt: 'asc' },
  });
  for (const candidate of candidates) {
    const state = await getSuspensionState('no-user', candidate.id);
    if (!state.bakerySuspended) return candidate;
  }
  return null;
};

// 1. Email/Password Signup
router.post('/register', async (req: Request, res: Response) => {
  const { name, email, password, phone } = req.body;

  if (!name || !email || !password) {
    return res.status(400).json({ error: 'Name, email, and password are required' });
  }

  try {
    const existingUser = await prisma.user.findUnique({ where: { email: email.toLowerCase() } });
    if (existingUser) {
      return res.status(400).json({ error: 'User with this email already exists' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const defaultBakery = await getDefaultBakery();
    if (!defaultBakery) return res.status(503).json({ error: 'The bakery service has not been provisioned yet' });

    const newUser = await prisma.user.create({
      data: {
        name,
        email: email.toLowerCase(),
        password: hashedPassword,
        phone: phone || null,
        bakeryId: defaultBakery.id,
        role: 'CUSTOMER',
        status: 'PENDING',
      },
      select: authUserSelect,
    });

    const token = generateToken(newUser);

    return res.status(201).json({
      message: 'Registration successful',
      token,
      user: {
        id: newUser.id,
        name: newUser.name,
        email: newUser.email,
        phone: newUser.phone,
        role: newUser.role,
        status: newUser.status,
        bakeryId: newUser.bakeryId,
        isPlatformOwner: isCanonicalPlatformOwner(newUser),
      },
    });
  } catch (error) {
    console.error('Error during registration:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// 2. Email/Password Login
router.post('/login', async (req: Request, res: Response) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }

  try {
    const user = await prisma.user.findUnique({
      where: { email: email.toLowerCase() },
      select: authUserSelect,
    });
    if (!user || !user.password) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }
    const security = await getSuspensionState(user.id, user.bakeryId);
    if (!isAccountAvailable(user, security.userSuspended) || security.bakerySuspended) {
      return res.status(403).json({ error: 'This account or bakery workspace has been suspended' });
    }

    const token = generateToken(user);

    return res.json({
      message: 'Login successful',
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.role,
        status: user.status,
        bakeryId: user.bakeryId,
        isPlatformOwner: isCanonicalPlatformOwner(user),
      },
    });
  } catch (error) {
    console.error('Error during login:', error);
    return res.status(503).json({
      error: 'Authentication database is unavailable or its schema migration is pending',
      migrationRequired: /does not exist|42703/i.test(String(error)),
    });
  }
});

// 3. Google OAuth Verification (Includes quick local simulation flow)
router.post('/google', async (req: Request, res: Response) => {
  const { name, email, googleId, picture } = req.body;

  if (!email || !name) {
    return res.status(400).json({ error: 'Incomplete Google OAuth profile data' });
  }

  try {
    // Check if user exists
    let user = await prisma.user.findUnique({
      where: { email: email.toLowerCase() },
      select: authUserSelect,
    });

    if (!user) {
      const defaultBakery = await getDefaultBakery();
      if (!defaultBakery) return res.status(503).json({ error: 'The bakery service has not been provisioned yet' });

      user = await prisma.user.create({
        data: {
          name,
          email: email.toLowerCase(),
          bakeryId: defaultBakery.id,
          role: 'CUSTOMER',
          status: 'PENDING',
        },
        select: authUserSelect,
      });
    }
    const security = await getSuspensionState(user.id, user.bakeryId);
    if (!isAccountAvailable(user, security.userSuspended) || security.bakerySuspended) {
      return res.status(403).json({ error: 'This account or bakery workspace has been suspended' });
    }

    const token = generateToken(user);

    return res.json({
      message: 'Google login successful',
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.role,
        status: user.status,
        bakeryId: user.bakeryId,
        isPlatformOwner: isCanonicalPlatformOwner(user),
      },
    });
  } catch (error) {
    console.error('Error during Google login:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// 4. Session Me
router.get('/me', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
  
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        status: true,
        createdAt: true
        ,isPlatformOwner: true,
        bakeryId: true,
        bakery: { select: { id: true, name: true, code: true } }
      }
    });

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const activeBakery = req.user.activeBakeryId === user.bakeryId
      ? user.bakery
      : await runWithoutBakery(() => prisma.bakery.findUnique({
          where: { id: req.user!.activeBakeryId },
          select: { id: true, name: true, code: true },
        }));
    const security = await getSuspensionState(user.id, req.user.activeBakeryId);
    return res.json({
      user: {
        ...user,
        isPlatformOwner: isCanonicalPlatformOwner(user),
        bakery: activeBakery,
        homeBakeryId: user.bakeryId,
        suspendedAt: security.schemaReady && security.userSuspended ? true : null,
      },
      suspensionChecksActive: security.schemaReady,
    });
  } catch (error) {
    console.error('Error loading authenticated profile:', error);
    return res.status(503).json({
      error: 'Authentication database is unavailable or its schema migration is pending',
      migrationRequired: /does not exist|42703/i.test(String(error)),
    });
  }
});

// 5. Update Profile (Phone & Name)
router.put('/profile', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
  const { name, phone } = req.body;

  try {
    const updatedUser = await prisma.user.update({
      where: { id: req.user.id },
      data: {
        name: name || undefined,
        phone: phone !== undefined ? phone : undefined,
      },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        status: true,
        createdAt: true,
        bakeryId: true,
        isPlatformOwner: true,
      },
    });

    return res.json({
      message: 'Profile updated successfully',
      user: { ...updatedUser, isPlatformOwner: isCanonicalPlatformOwner(updatedUser) },
    });
  } catch (error) {
    console.error('Error updating profile:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
