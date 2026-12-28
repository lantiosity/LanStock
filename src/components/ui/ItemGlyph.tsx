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

type GlyphStyle = { icon: LucideIcon; tone: 'amber' | 'blue' | 'purple' | 'red' | 'green' | 'teal' | 'slate' | 'muted' };

const GLYPHS: Record<string, GlyphStyle> = {
  电阻: { icon: Zap, tone: 'amber' },
  电容: { icon: Layers, tone: 'blue' },
  电感: { icon: Waves, tone: 'purple' },
  二极管: { icon: ArrowRight, tone: 'red' },
  三极管: { icon: ToggleRight, tone: 'amber' },
  集成电路: { icon: Cpu, tone: 'green' },
  连接器: { icon: Plug, tone: 'blue' },
  传感器: { icon: Radar, tone: 'purple' },
  电源: { icon: BatteryCharging, tone: 'teal' },
  晶振: { icon: Clock, tone: 'slate' },
  开发板: { icon: CircuitBoard, tone: 'teal' },
  结构件: { icon: Wrench, tone: 'slate' },
  其他: { icon: Package, tone: 'muted' }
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
      className={cn('item-glyph', `glyph-${size}`, `glyph-tone-${g.tone}`, className)}
      aria-hidden="true"
    >
      <Icon size={iconSize ?? dims[size]} strokeWidth={1.9} />
    </span>
  );
}
