import { describe, expect, it } from 'vitest';
import {
  CATEGORY_MAX_LENGTH,
  categoryFamily,
  isLegacyCoarseCategory,
  mergeCategory,
  normalizeCategory
} from '@/lib/category';
import { categoryColor } from '@/lib/selectors';
import { lcscCategoryOf } from '@/lib/lcsc';

describe('立创商城类目标签与分类家族', () => {
  it('按真实立创类目名称识别图标 / 图表家族', () => {
    const cases: Array<[string, string]> = [
      ['贴片电阻', 'resistor'],
      ['NTC热敏电阻', 'resistor'],
      ['电流采样电阻/分流器', 'resistor'],
      ['可调电阻/电位器', 'resistor'],
      ['贴片电容(MLCC)', 'capacitor'],
      ['固态电容', 'capacitor'],
      ['贴片型铝电解电容', 'capacitor'],
      ['一体成型电感', 'inductor'],
      ['功率电感', 'inductor'],
      ['发光二极管/LED', 'diode'],
      ['开关二极管', 'diode'],
      ['肖特基二极管', 'diode'],
      ['三极管(BJT)', 'transistor'],
      ['场效应管(MOSFET)', 'transistor'],
      ['555定时器/计时器', 'ic'],
      ['单片机(MCU/MPU/SOC)', 'ic'],
      ['运算放大器', 'ic'],
      ['NAND FLASH', 'ic'],
      ['移位寄存器', 'ic'],
      ['缓冲器/驱动器/收发器', 'ic'],
      ['反相器', 'ic'],
      ['逻辑门', 'ic'],
      ['转换器/电平移位器', 'ic'],
      ['FIFO存储器', 'ic'],
      ['安全验证/加密芯片', 'ic'],
      ['线性稳压器(LDO)', 'power'],
      ['隔离电源模块', 'power'],
      ['DC-DC电源模块', 'power'],
      ['无源晶振', 'crystal'],
      ['开发板', 'board'],
      ['树莓派', 'board'],
      ['WiFi模块', 'board'],
      ['仿真器/烧录器', 'board'],
      ['USB连接器', 'connector'],
      ['插拔式接线端子', 'connector'],
      ['排针', 'connector'],
      ['排母', 'connector'],
      ['线对板针座', 'connector'],
      ['PCB焊接端子', 'connector'],
      ['传感器', 'sensor'],
      ['六角螺丝刀', 'structure'],
      ['理线器', 'structure'],
      ['未知的未来类目', 'other'],
      ['', 'other']
    ];
    for (const [category, expected] of cases) {
      expect(categoryFamily(category), category).toBe(expected);
    }
  });

  it('旧版粗分类仍可识别', () => {
    expect(categoryFamily('集成电路')).toBe('ic');
    expect(categoryFamily('电源')).toBe('power');
    expect(categoryFamily('三极管')).toBe('transistor');
    expect(categoryFamily('结构件')).toBe('structure');
    expect(categoryFamily('其他')).toBe('other');
  });

  it('categoryColor 按同一个类目家族取色', () => {
    expect(categoryColor('单片机(MCU/MPU/SOC)')).toBe('#1F6F5C');
    expect(categoryColor('555定时器/计时器')).toBe('#1F6F5C');
    expect(categoryColor('贴片电阻')).toBe('#D89B3A');
    expect(categoryColor('线性稳压器(LDO)')).toBe('#4F9A78');
    expect(categoryColor('未知类目')).toBe('#B9B4A8');
  });

  it('规范化分类并限制到 60 字', () => {
    expect(normalizeCategory('  贴片电阻  ')).toBe('贴片电阻');
    expect(normalizeCategory('线性稳压器(LDO)')).toBe('线性稳压器(LDO)');
    expect(normalizeCategory('单片机(MCU/MPU/SOC)')).toBe('单片机(MCU/MPU/SOC)');
    const longName = '超长类目'.repeat(20);
    expect(normalizeCategory(longName)).toHaveLength(CATEGORY_MAX_LENGTH);
    expect(CATEGORY_MAX_LENGTH).toBe(60);
  });

  it('合并分类时用立创细分类目替换旧粗分类，且不被粗分类覆盖', () => {
    expect(isLegacyCoarseCategory('集成电路')).toBe(true);
    expect(isLegacyCoarseCategory('单片机(MCU/MPU/SOC)')).toBe(false);
    expect(mergeCategory('集成电路', '单片机(MCU/MPU/SOC)')).toBe('单片机(MCU/MPU/SOC)');
    expect(mergeCategory('单片机(MCU/MPU/SOC)', '集成电路')).toBe('单片机(MCU/MPU/SOC)');
    expect(mergeCategory('555定时器/计时器', '运算放大器')).toBe('运算放大器');
    expect(mergeCategory('', '贴片电阻')).toBe('贴片电阻');
    expect(mergeCategory('贴片电阻', '')).toBe('贴片电阻');
    expect(mergeCategory('', '')).toBe('');
  });

  it('lcscCategoryOf 直接返回立创 catalogName，缺失时才推断', () => {
    expect(
      lcscCategoryOf({ category: '单片机(MCU/MPU/SOC)', description: 'MCU', mpn: 'STM32F103C8T6', pkg: 'LQFP-48' })
    ).toBe('单片机(MCU/MPU/SOC)');
    expect(
      lcscCategoryOf({ category: '555定时器/计时器', description: 'NE555 精密定时器', mpn: 'NE555DR', pkg: 'SOIC-8' })
    ).toBe('555定时器/计时器');
    expect(
      lcscCategoryOf({ category: '  线性稳压器(LDO)  ', description: 'LDO', mpn: 'AMS1117-3.3', pkg: 'SOT-89' })
    ).toBe('线性稳压器(LDO)');
    expect(lcscCategoryOf({ category: '六角螺丝刀', description: '工业品', mpn: 'TOOL-1', pkg: '' })).toBe('六角螺丝刀');
    expect(lcscCategoryOf({ category: '', description: '10kΩ 贴片电阻 0603', mpn: '0603WAF1002T5E', pkg: '0603' })).toBe('电阻');
    expect(lcscCategoryOf({ category: '   ', description: '8MHz 贴片无源晶振', mpn: 'X32258MSB4SI', pkg: 'SMD3225' })).toBe('晶振');
  });
});
