export const ITEM_CATEGORIES = [
  '电阻', '电容', '电感', '二极管', '三极管', '集成电路', '连接器',
  '传感器', '电源', '晶振', '开发板', '结构件', '其他'
] as const;

export const METHOD_LABELS: Record<string, string> = {
  order: '订单导入',
  scan: '扫码',
  lcsc: '立创商城',
  manual: '手动录入',
  import: '数据导入',
  quick: '手动出库',
  bom: 'BOM 配料',
  bulk: '批量出库',
  count: '库存盘点',
  undo: '撤销冲正',
  system: '系统'
};

export const KIND_LABELS: Record<string, string> = {
  inbound: '入库',
  outbound: '出库',
  adjust: '调整',
  reversal: '冲正'
};

export const DIRECTION_LABELS: Record<string, string> = {
  in: '入库',
  out: '出库',
  adjust: '调整',
  undo: '冲正'
};

export const STORAGE_KEYS = {
  settings: 'settings',
  syncConfig: 'syncConfig',
  syncLogs: 'syncLogs',
  hlcLast: 'hlcLast',
  serverStorage: 'serverStorage',
  identityDefaultsVersion: 'identityDefaultsVersion',
  itemAliases: 'itemAliases',
  suppressedMovementIds: 'suppressedMovementIds',
  suppressedItemIds: 'suppressedItemIds',
  suppressedOperationIds: 'suppressedOperationIds',
  sourceKeySuppressedMovementIds: 'sourceKeySuppressedMovementIds',
  historyCompaction: 'historyCompaction'
} as const;
