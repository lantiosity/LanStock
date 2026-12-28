import { ITEM_CATEGORIES } from './constants';

/** 分类标签（立创商城类目）允许的最大长度；覆盖常见 LCSC catalogName 并兼容长类目。 */
export const CATEGORY_MAX_LENGTH = 60;

export type CategoryFamily =
  | 'resistor'
  | 'capacitor'
  | 'inductor'
  | 'diode'
  | 'transistor'
  | 'ic'
  | 'connector'
  | 'sensor'
  | 'power'
  | 'crystal'
  | 'board'
  | 'structure'
  | 'other';

/**
 * LCSC 商城类目名称及 LanStock 旧版粗分类到图标家族的映射。
 * 顺序有意义：例如“NTC热敏电阻”应先落到电阻，“隔离电源模块”应先落到电源，
 * “WiFi模块”则作为开发板 / 模块类展示。
 */
const FAMILY_PATTERNS: Array<[CategoryFamily, RegExp]> = [
  ['crystal', /晶振|晶体|振荡器|谐振器/],
  ['connector', /连接器|接线端子|排针|排母|针座|线对板|pcb焊接端子|端子|插座|插头|卡座|连接线|跳线|ic座|牛角|简牛|usb|type-c|rj45|d-sub|香蕉头|音频插座/],
  ['structure', /螺丝|铜柱|螺柱|螺母|垫片|外壳|散热|支架|面板|结构|工具|焊接|胶带|理线|扎带|扳手|钳|镊子/],
  ['resistor', /电阻|电位器|分流器|采样电阻|ntc|ptc|压敏/],
  ['capacitor', /电容|mlcc/],
  ['inductor', /电感|磁珠/],
  ['diode', /发光二极管|二极管|肖特基|整流桥|稳压管|\btvs\b|\besd\b/],
  ['transistor', /三极管|场效应管|mosfet|\bbjt\b|\bigbt\b|晶体管|\bjfet\b|达林顿/],
  ['power', /电源|线性稳压|稳压器|稳压|\bldo\b|dc-dc|ac-dc|电池|充电|电压基准|变压器/],
  ['board', /开发板|核心板|评估板|树莓派|arduino|仿真器|烧录器|编程器|调试器|模块/],
  ['sensor', /传感器|陀螺仪|加速度计|温湿度|摄像头|麦克风|霍尔|编码器|光敏|红外/],
  [
    'ic',
    /单片机|微控制器|微处理器|\bmcu\b|\bmpu\b|\bsoc\b|\bcpu\b|\bfpga\b|\bdsp\b|\bic\b|集成电路|运算放大器|比较器|逻辑|门电路|反相器|缓冲器|驱动器|收发器|移位寄存器|转换器|电平移位|存储器|flash|sram|eeprom|fifo|定时器|计时器|计数器|放大器|\badc\b|\bdac\b|芯片|光耦|隔离器|模拟开关|多路复用|锁相环|\bpll\b|控制器|安全验证|加密|接口|射频|音频|视频|显示驱动|led驱动|电机驱动|栅极驱动|时钟|复位|看门狗|电源监控/
  ]
];

export function normalizeCategory(value: unknown, maxLength = CATEGORY_MAX_LENGTH): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > maxLength ? text.slice(0, maxLength) : text;
}

export function categoryFamily(value?: string): CategoryFamily {
  const category = normalizeCategory(value).toLowerCase();
  if (!category) return 'other';
  for (const [family, pattern] of FAMILY_PATTERNS) {
    if (pattern.test(category)) return family;
  }
  return 'other';
}

/** 旧版仅有的粗粒度分类，遇到立创商城细分类目时可被新类目替换。 */
export function isLegacyCoarseCategory(value: unknown): boolean {
  const category = normalizeCategory(value);
  return (ITEM_CATEGORIES as readonly string[]).includes(category);
}

/**
 * 合并已有分类与新的分类：
 * - 新分类为空时保留已有分类；
 * - 新的细分类目替换旧版粗分类或空分类；
 * - 新分类仍是粗分类时，不覆盖已有的细分类目；
 * - 两边同为粗分类或同为细分类目时，以新分类为准。
 */
export function mergeCategory(current: unknown, incoming: unknown): string {
  const previous = normalizeCategory(current);
  const next = normalizeCategory(incoming);
  if (!next) return previous;
  if (!previous) return next;
  if (isLegacyCoarseCategory(next) && !isLegacyCoarseCategory(previous)) return previous;
  return next;
}
