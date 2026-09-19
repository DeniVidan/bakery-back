import { Router, Response } from 'express';
import prisma from '../prisma';
import { authenticateToken, requireAdmin, AuthenticatedRequest } from '../middleware/auth';
import bcrypt from 'bcryptjs';

const router = Router();

// Get all users (Admin only)
router.get('/', authenticateToken, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const users = await prisma.user.findMany({
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        status: true,
        createdAt: true,
      },
    });
    return res.json({ users });
  } catch (error) {
    console.error('Error listing users:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// Update user status (Admin only: APPROVED, PENDING, REJECTED)
router.put('/:id/status', authenticateToken, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const { status } = req.body;

  if (!status || !['PENDING', 'APPROVED', 'REJECTED'].includes(status)) {
    return res.status(400).json({ error: 'Valid status is required' });
  }

  try {
    // Prevent locking out the current logged-in admin from self-modification
    if (id === req.user?.id) {
      return res.status(400).json({ error: 'Cannot change your own registration status' });
    }

    const updatedUser = await prisma.user.update({
      where: { id },
      data: { status },
      select: { id: true, name: true, email: true, status: true, role: true },
    });

    return res.json({
      message: `User registration status successfully updated to ${status}`,
      user: updatedUser,
    });
  } catch (error) {
    console.error('Error changing user status:', error);
    return res.status(500).json({ error: 'Internal server error or user not found' });
  }
});

// Update user role (Admin only: ADMIN, CUSTOMER)
router.put('/:id/role', authenticateToken, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const { role } = req.body;

  if (!role || !['ADMIN', 'CUSTOMER'].includes(role)) {
    return res.status(400).json({ error: 'Valid role is required' });
  }

  try {
    if (id === req.user?.id) {
      return res.status(400).json({ error: 'Cannot change your own role to prevent administrator lockout' });
    }

    const updatedUser = await prisma.user.update({
      where: { id },
      data: { role },
      select: { id: true, name: true, email: true, role: true, status: true },
    });

    return res.json({
      message: `User role successfully updated to ${role}`,
      user: updatedUser,
    });
  } catch (error) {
    console.error('Error changing user role:', error);
    return res.status(500).json({ error: 'Internal server error or user not found' });
  }
});

// Update an existing customer profile. Password is optional so admins can edit
// identity details without changing login credentials.
router.put('/:id/profile', authenticateToken, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const { name, email, password } = req.body;

  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'Name is required' });
  }
  if (!email || typeof email !== 'string' || !email.trim()) {
    return res.status(400).json({ error: 'Email is required' });
  }
  if (password !== undefined && password !== '' && (typeof password !== 'string' || password.length < 6)) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }

  try {
    const normalizedEmail = email.trim().toLowerCase();
    const duplicate = await prisma.user.findFirst({
      where: { email: normalizedEmail, NOT: { id } },
      select: { id: true },
    });
    if (duplicate) return res.status(409).json({ error: 'That email is already assigned to another user' });

    const data: { name: string; email: string; password?: string } = {
      name: name.trim(),
      email: normalizedEmail,
    };
    if (password) data.password = await bcrypt.hash(password, 10);

    const updatedUser = await prisma.user.update({
      where: { id },
      data,
      select: { id: true, name: true, email: true, phone: true, role: true, status: true, createdAt: true },
    });

    return res.json({ message: 'User profile updated successfully', user: updatedUser });
  } catch (error) {
    console.error('Error updating user profile:', error);
    return res.status(500).json({ error: 'Internal server error or user not found' });
  }
});

// Create internal customer (Admin only). The entered name is always authoritative;
// no placeholder or random customer name is generated here.
router.post('/internal', authenticateToken, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const { name, phone, email } = req.body;

  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'Customer name is required' });
  }

  try {
    const cleanName = name.trim();
    const slug = cleanName.toLowerCase().replace(/[^a-z0-0]/g, '') || 'customer';
    const finalEmail = (email && typeof email === 'string' && email.trim())
      ? email.trim().toLowerCase()
      : `${slug}-${Date.now().toString().slice(-6)}@bakery.local`;

    // Check if email already exists
    const existing = await prisma.user.findUnique({ where: { email: finalEmail } });
    if (existing) {
      return res.json({ message: 'Customer already exists', user: existing });
    }

    const newUser = await prisma.user.create({
      data: {
        name: cleanName,
        email: finalEmail,
        phone: phone || null,
        status: 'APPROVED',
        role: 'CUSTOMER',
      },
      select: { id: true, name: true, email: true, phone: true, status: true, role: true },
    });

    return res.status(201).json({ message: 'Internal customer created successfully', user: newUser });
  } catch (error) {
    console.error('Error creating internal customer:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
