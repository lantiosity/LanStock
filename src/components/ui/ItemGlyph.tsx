import {
  ArrowRight,
  BatteryCharging,
  CircuitBoard,
  Clock,
  Cpu,
  Layers,
  Package,
  Plug,
  Radar,
  ToggleRight,
  Waves,
  Wrench,
  Zap,
  type LucideIcon
} from 'lucide-react';
import { cn } from '@/lib/cn';

type GlyphStyle = { icon: LucideIcon; fg: string; bg: string };

const GLYPHS: Record<string, GlyphStyle> = {
  电阻: { icon: Zap, fg: '#A96A12', bg: '#FBF0D8' },
  电容: { icon: Layers, fg: '#2F6F8F', bg: '#E4F0F6' },
  电感: { icon: Waves, fg: '#6855A0', bg: '#EEEAF7' },
  二极管: { icon: ArrowRight, fg: '#B74C3B', bg: '#FAE8E4' },
  三极管: { icon: ToggleRight, fg: '#9A5A1D', bg: '#F8EDE0' },
  集成电路: { icon: Cpu, fg: '#1B6D58', bg: '#E2F0EA' },
  连接器: { icon: Plug, fg: '#34699F', bg: '#E5EFF8' },
  传感器: { icon: Radar, fg: '#86549B', bg: '#F1E8F6' },
  电源: { icon: BatteryCharging, fg: '#2F7D5A', bg: '#E3F1E9' },
  晶振: { icon: Clock, fg: '#53677B', bg: '#E9EEF3' },
  开发板: { icon: CircuitBoard, fg: '#1F786C', bg: '#E2F1EE' },
  结构件: { icon: Wrench, fg: '#6D6556', bg: '#EDEAE1' },
  其他: { icon: Package, fg: '#64716B', bg: '#EBEFEB' }
};

export function glyphStyle(category: string): GlyphStyle {
  return GLYPHS[category] ?? GLYPHS['其他'];
}

export function ItemGlyph({
  category,
  size = 'md',
  className,
  iconSize
}: {
  category?: string;
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl';
  className?: string;
  iconSize?: number;
}) {
  const g = glyphStyle(category || '其他');
  const Icon = g.icon;
  const dims: Record<string, number> = { xs: 14, sm: 16, md: 20, lg: 24, xl: 30 };
  return (
    <span
      className={cn('item-glyph', `glyph-${size}`, className)}
      style={{ color: g.fg, backgroundColor: g.bg }}
      aria-hidden="true"
    >
      <Icon size={iconSize ?? dims[size]} strokeWidth={1.9} />
    </span>
  );
}
