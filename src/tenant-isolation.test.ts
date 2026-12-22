import assert from 'node:assert/strict';
import { scopeTenantArgs } from './prisma';
import { canBePlatformOwner } from './middleware/auth';

const tenantARead = scopeTenantArgs('Order', 'findMany', { where: { status: 'PENDING' } }, 'bakery-a');
assert.deepEqual(tenantARead.where, { status: 'PENDING', bakeryId: 'bakery-a' });

const tenantBWrite = scopeTenantArgs('Product', 'create', { data: { name: 'Other loaf', bakeryId: 'bakery-a' } }, 'bakery-b');
assert.equal(tenantBWrite.data.bakeryId, 'bakery-b');

const unscopedSystemQuery = scopeTenantArgs('Bakery', 'findMany', {}, 'bakery-a');
assert.deepEqual(unscopedSystemQuery, {});

const outsideRequest = scopeTenantArgs('Order', 'findMany', { where: { id: 'x' } }, undefined);
assert.deepEqual(outsideRequest.where, { id: 'x' });

const childRead = scopeTenantArgs('ProductVariant', 'findMany', { where: { id: 'variant-a' } }, 'bakery-a');
assert.deepEqual(childRead.where, {
  id: 'variant-a',
  product: { bakeryId: 'bakery-a' },
});

assert.equal(canBePlatformOwner({
  email: 'admin@bakery.com', role: 'ADMIN', isPlatformOwner: true,
}), true);
assert.equal(canBePlatformOwner({
  email: 'oldest-owner@example.com', role: 'ADMIN', isPlatformOwner: true,
}), false);

console.log('tenant-isolation tests passed');
