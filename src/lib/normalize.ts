/** 去除 HTML 标签（立创搜索接口的型号/品牌可能带高亮标签）。 */
export function stripHtml(input: unknown): string {
  return String(input ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** 从任意文本中提取第一个立创编号（C 开头 + 至少 3 位数字）。 */
export function extractLcscCode(value: unknown): string {
  const text = String(value ?? '').toUpperCase();
  // 立创编号必须由非字母数字边界包围：避免 74HC595 / XC6206 / RC0603 / TMC2208 等型号被误识别。
  // 多个候选时优先取最后一个，兼容商品链接 "..._XC6206P332MR_C5446.html"。
  const matches = Array.from(text.matchAll(/(?<![A-Z0-9])C\d{3,}(?![A-Z0-9])/g));
  return matches.length > 0 ? matches[matches.length - 1][0] : '';
}

/** 规范化立创编号；输入不含合法编号时返回空字符串。 */
export function normCode(value: unknown): string {
  return extractLcscCode(value);
}

/** 型号匹配键：大写、去空白、去首尾标点，不改变中间连字符与后缀。 */
export function normMpn(value: unknown): string {
  return String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/^[,;，；]+|[,;，；]+$/g, '');
}

export function mpnKey(value: unknown): string {
  return normMpn(value);
}

export function cleanText(value: unknown): string {
  return String(value ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .trim();
}

export function cleanLine(value: unknown): string {
  return cleanText(value).replace(/\s+/g, ' ');
}

export function normHeader(value: unknown): string {
  return String(value ?? '')
    .replace(/^\uFEFF/, '')
    .toLowerCase()
    .replace(/[\s_\-—–:：/\\()（）\u005B\u005D【】{}<>《》.,，。;；'"“”‘’#]/g, '')
    .trim();
}

export function normLocation(value: unknown, fallback = '默认库位'): string {
  const v = cleanLine(value);
  return v || fallback || '默认库位';
}

export function normBatch(value: unknown): string {
  return cleanLine(value);
}

/** 解析数量（整数、可带千分位/单位），非法时返回 null。 */
export function parseQty(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && Number.isInteger(value) && value >= 0 ? value : null;
  }
  const s = String(value ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/[¥￥$,\s]/g, '')
    .replace(/(pcs|PCS|Pcs|个|只|片|颗|套|件|卷|盘|支|枚|台|块|根|组)$/i, '');
  if (!/^\d+(\.0+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) && Number.isInteger(n) && n >= 0 ? n : null;
}

/** 解析非负数（价格、金额等），支持 ¥ / ￥ / $ / 千分位；非法返回 null。 */
export function parseMoney(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  let s = String(value ?? '').trim();
  if (!s) return null;
  s = s.replace(/[¥￥$,，\s]/g, '').replace(/^RMB|^CNY/i, '').replace(/元$/, '');
  if (!/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(s)) {
    const m = s.match(/-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/);
    if (!m) return null;
    s = m[0];
  }
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** 宽松解析数字（用于价格等，允许 0）。 */
export function toNumber(value: unknown, fallback = 0): number {
  const n = parseMoney(value);
  return n === null ? fallback : n;
}

export function roundCost(value: number): number {
  return Math.round((value + Number.EPSILON) * 1e6) / 1e6;
}
/** 根据描述、型号、封装推断一个可编辑的默认分类（仅在未提供分类时使用）。 */
export function inferCategory(input: { category?: string; description?: string; mpn?: string; pkg?: string }): string {
  const explicit = String(input.category ?? '').trim();
  if (explicit) return explicit;
  const text = `${input.description ?? ''} ${input.mpn ?? ''} ${input.pkg ?? ''}`.toLowerCase();
  const rules: Array<[string, RegExp]> = [
    // 先识别“强特征”类别，避免 MCU 描述里的 USB / MHz 被误判成连接器或晶振
    ['开发板', /开发板|核心板|评估板|最小系统|(?<!电源)模组/],
    ['集成电路', /单片机|微控制器|微处理器|\bmcu\b|\bmpu\b|\bcpu\b|arm\s*cortex|\bfpga\b|\bdsp\b|集成电路|运算放大器|比较器|逻辑芯片|逻辑器件|存储器|flash\s*芯片|处理器|驱动芯片|接口芯片|\badc\b|\bdac\b/],
    ['电源', /电源模块|电源芯片|稳压器|\bldo\b|dc-dc|降压|升压|电池|充电|适配器|ac-dc|电压基准|电源管理/],
    ['晶振', /晶振|晶体|振荡器|crystal|oscillator|谐振器/],
    ['连接器', /连接器|接插件|排针|排母|端子|connector|type-c|typec|母座|公座|插座|插头|排线|牛角|卡座|接线柱/],
    ['传感器', /传感器|sensor|陀螺仪|加速度计|温湿度|摄像头|麦克风|霍尔/],
    ['二极管', /二极管|diode|肖特基|稳压管|\btvs\b|发光二极管|\bled\b|整流桥/],
    ['三极管', /三极管|晶体管|transistor|\bmosfet\b|场效应管|\bigbt\b|\bmos\b/],
    ['电阻', /电阻|resistor|\b\d+(?:\.\d+)?\s*[kmr]?ω\b|\b\d+(?:\.\d+)?\s*[kmr]?ohm\b/],
    ['电容', /电容|capacitor|\b\d+(?:\.\d+)?\s*(?:pf|nf|uf|μf|mf)\b/],
    ['电感', /电感|inductor|\b\d+(?:\.\d+)?\s*(?:nh|uh|μh|mh)\b/],
    ['结构件', /铜柱|螺丝|螺柱|外壳|散热|支架|面板|结构件|亚克力/],
    ['集成电路', /芯片|\bic\b/]
  ];
  for (const [category, re] of rules) if (re.test(text)) return category;
  return '其他';
}
