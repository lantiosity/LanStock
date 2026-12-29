import Dexie, { type Table } from 'dexie';
import type { DeviceInfo, Item, Movement, Operation } from '@/types';
import type { CachedImageRecord } from '@/lib/image-assets';

export type MetaRow = { key: string; value: unknown };

/** LanStock 本地数据库（IndexedDB）。所有库存数据只保存在用户设备上。 */
export class LanStockDB extends Dexie {
  items!: Table<Item, string>;
  movements!: Table<Movement, string>;
  operations!: Table<Operation, string>;
  devices!: Table<DeviceInfo, string>;
  meta!: Table<MetaRow, string>;
  images!: Table<CachedImageRecord, string>;

  constructor(name = 'lanstock') {
    super(name);
    this.version(1).stores({
      items: 'id, lcscCode, mpn, location, category, deletedAt, lww, updatedAt',
      movements: 'id, itemId, operationId, createdAt, type, sourceKey, [itemId+createdAt]',
      operations: 'id, createdAt, kind, method, ref',
      devices: 'id',
      meta: 'key'
    });
    this.version(2).stores({
      items: 'id, lcscCode, mpn, location, category, deletedAt, lww, updatedAt',
      movements: 'id, itemId, operationId, createdAt, type, sourceKey, [itemId+createdAt]',
      operations: 'id, createdAt, kind, method, ref',
      devices: 'id',
      meta: 'key',
      images: 'url, id'
    });
  }
}

let singleton: LanStockDB | null = null;

export function getDb(): LanStockDB {
  if (!singleton) singleton = new LanStockDB('lanstock');
  return singleton;
}

export function createDb(name: string): LanStockDB {
  return new LanStockDB(name);
}
