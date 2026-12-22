import { PrismaClient } from '@prisma/client';
import { AsyncLocalStorage } from 'node:async_hooks';

type TenantContext = { bakeryId: string };
export const tenantStorage = new AsyncLocalStorage<TenantContext>();
export const runInBakery = <T>(bakeryId: string, callback: () => T): T =>
  tenantStorage.run({ bakeryId }, callback);
export const runWithoutBakery = <T>(callback: () => T): T =>
  tenantStorage.run(undefined as any, callback);
export const currentBakeryId = () => {
  const bakeryId = tenantStorage.getStore()?.bakeryId;
  if (!bakeryId) throw new Error('Bakery tenant context is required');
  return bakeryId;
};
export const settingWhere = (key: string) => ({
  bakeryId_key: { bakeryId: currentBakeryId(), key },
});
export const weeklyMenuWhere = (weekStartDate: Date) => ({
  bakeryId_weekStartDate: { bakeryId: currentBakeryId(), weekStartDate },
});

const tenantModels = new Set(['User', 'Product', 'WeeklyMenu', 'Order', 'Batch', 'StandingOrder', 'Setting']);
const childTenantRelations: Record<string, any> = {
  ProductVariant: { product: { bakeryId: undefined } },
  Recipe: { variant: { product: { bakeryId: undefined } } },
  WeeklyMenuProduct: { weeklyMenu: { bakeryId: undefined } },
  OrderItem: { order: { bakeryId: undefined } },
};
const withBakery = (shape: any, bakeryId: string): any => {
  if (typeof shape !== 'object' || shape === null) return shape;
  return Object.fromEntries(Object.entries(shape).map(([key, value]) => [
    key,
    value === undefined ? bakeryId : withBakery(value, bakeryId),
  ]));
};
export const scopeTenantArgs = (model: string | undefined, operation: string, args: any, bakeryId?: string) => {
  if (!bakeryId || !model) return args;
  if (!tenantModels.has(model) && !childTenantRelations[model]) return args;
  const scoped = { ...args };
  if (['findUnique', 'findFirst', 'findMany', 'count', 'aggregate', 'groupBy', 'delete', 'deleteMany', 'update', 'updateMany', 'upsert'].includes(operation)) {
    const tenantWhere = tenantModels.has(model)
      ? { bakeryId }
      : withBakery(childTenantRelations[model], bakeryId);
    scoped.where = { ...(scoped.where || {}), ...tenantWhere };
  }
  if (!tenantModels.has(model)) return scoped;
  if (operation === 'create') scoped.data = { ...scoped.data, bakeryId };
  else if (operation === 'createMany' && Array.isArray(scoped.data)) {
    scoped.data = scoped.data.map((row: any) => ({ ...row, bakeryId }));
  } else if (operation === 'upsert') {
    scoped.create = { ...scoped.create, bakeryId };
    scoped.update = scoped.update || {};
  }
  return scoped;
};
const basePrisma = new PrismaClient();

// Scope every direct query to root business models. Child records are always
// reached through a scoped root relation; route-level checks protect direct IDs.
const prisma = basePrisma.$extends({
  name: 'bakery-tenancy',
  query: {
    $allModels: {
      async $allOperations({ model, operation, args, query }: any) {
        const bakeryId = tenantStorage.getStore()?.bakeryId;
        return query(scopeTenantArgs(model, operation, args, bakeryId));
      },
    },
  },
});

export type SuspensionState = {
  userSuspended: boolean;
  bakerySuspended: boolean;
  schemaReady: boolean;
};

// Old production databases may not have the reversible-suspension columns yet.
// Keep authentication usable during the deploy/migration window and activate
// these checks as soon as the columns exist.
export const getSuspensionState = async (userId: string, bakeryId: string): Promise<SuspensionState> => {
  try {
    const [row] = await basePrisma.$queryRawUnsafe<Array<{ userSuspendedAt: Date | null; bakerySuspendedAt: Date | null }>>(`
      SELECT
        (SELECT "suspendedAt" FROM "User" WHERE "id" = $1) AS "userSuspendedAt",
        (SELECT "suspendedAt" FROM "Bakery" WHERE "id" = $2) AS "bakerySuspendedAt"
      LIMIT 1
    `, userId, bakeryId);
    return {
      userSuspended: Boolean(row?.userSuspendedAt),
      bakerySuspended: Boolean(row?.bakerySuspendedAt),
      schemaReady: true,
    };
  } catch (error: any) {
    const dbCode = error?.meta?.code || error?.code;
    if (dbCode === '42703' || String(error?.message).includes('does not exist')) {
      return { userSuspended: false, bakerySuspended: false, schemaReady: false };
    }
    throw error;
  }
};

export default prisma;
