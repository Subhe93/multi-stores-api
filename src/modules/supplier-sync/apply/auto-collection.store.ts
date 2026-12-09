import type { Prisma } from '@prisma/client';
import {
  LEDGER_AUTO_COLLECTION_SELECT,
  LEDGER_CATEGORY_SELECT,
} from './apply.constants';
import {
  ApplyOwnershipError,
  toLedgerCategoryView,
  type LedgerAutoCollectionView,
  type LedgerCategoryView,
  type WriteScope,
} from './apply.types';

/*
 * The ledger side of the collections stage (plans/namez-business/
 * PHASE2-DESIGN.md, sections 3.6 and 4): which collection belongs to a
 * supplier category (SupplierCategoryMap) or to a rule (SupplierAutoCollection),
 * and the hash of what the import last wrote to it.
 *
 * Own tables only. Every statement is bounded by the run's connection, so a
 * row of another connection can never be read or written from here. The
 * `mode` of a category is the owner's choice and is never written here.
 */

/** A client or a transaction: both reads below work on either. */
type Db = Pick<
  Prisma.TransactionClient,
  'supplierCategoryMap' | 'supplierAutoCollection'
>;

/** What the import stores about a collection it owns. */
export interface CollectionLink {
  creator_category_id: string;
  applied_hash: string;
}

/** The whole category map of the connection, in a stable order. */
export async function readCategoryRows(
  db: Db,
  scope: WriteScope,
): Promise<LedgerCategoryView[]> {
  const rows = await db.supplierCategoryMap.findMany({
    where: { connection_id: scope.connection_id },
    select: LEDGER_CATEGORY_SELECT,
    orderBy: { supplier_cat_id: 'asc' },
  });
  return rows.map(toLedgerCategoryView);
}

/** The rule rows of the connection, in a stable order. */
export async function readAutoRows(
  db: Db,
  scope: WriteScope,
): Promise<LedgerAutoCollectionView[]> {
  return db.supplierAutoCollection.findMany({
    where: { connection_id: scope.connection_id },
    select: LEDGER_AUTO_COLLECTION_SELECT,
    orderBy: { rule_key: 'asc' },
  });
}

/**
 * Stores the collection of a supplier category. The row must be one that was
 * read under the run's connection; the statement is bounded by it as well.
 */
export async function saveCategoryLink(
  tx: Db,
  scope: WriteScope,
  ledgerId: string,
  link: CollectionLink,
): Promise<void> {
  const res = await tx.supplierCategoryMap.updateMany({
    where: { id: ledgerId, connection_id: scope.connection_id },
    data: {
      creator_category_id: link.creator_category_id,
      applied_hash: link.applied_hash,
    },
  });
  if (res.count !== 1) throw new ApplyOwnershipError('category map row');
}

/**
 * Stores the collection of a rule. The row is created on first use: the
 * unique key (connection, rule) makes a second run find it again.
 */
export async function saveAutoLink(
  tx: Db,
  scope: WriteScope,
  ruleKey: string,
  link: CollectionLink,
): Promise<void> {
  await tx.supplierAutoCollection.upsert({
    where: {
      connection_id_rule_key: {
        connection_id: scope.connection_id,
        rule_key: ruleKey,
      },
    },
    create: {
      connection_id: scope.connection_id,
      store_id: scope.store_id,
      rule_key: ruleKey,
      creator_category_id: link.creator_category_id,
      applied_hash: link.applied_hash,
    },
    update: {
      creator_category_id: link.creator_category_id,
      applied_hash: link.applied_hash,
    },
    select: { id: true },
  });
}
