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
import { categoryFamily, type CategoryFamily } from '@/lib/category';

type GlyphTone = 'amber' | 'blue' | 'purple' | 'red' | 'green' | 'teal' | 'slate' | 'muted';

const GLYPHS: Record<CategoryFamily, { icon: LucideIcon; tone: GlyphTone }> = {
  resistor: { icon: Zap, tone: 'amber' },
  capacitor: { icon: Layers, tone: 'blue' },
  inductor: { icon: Waves, tone: 'purple' },
  diode: { icon: ArrowRight, tone: 'red' },
  transistor: { icon: ToggleRight, tone: 'amber' },
  ic: { icon: Cpu, tone: 'green' },
  connector: { icon: Plug, tone: 'blue' },
  sensor: { icon: Radar, tone: 'purple' },
  power: { icon: BatteryCharging, tone: 'teal' },
  crystal: { icon: Clock, tone: 'slate' },
  board: { icon: CircuitBoard, tone: 'teal' },
  structure: { icon: Wrench, tone: 'slate' },
  other: { icon: Package, tone: 'muted' }
};

export function glyphStyle(category: string) {
  return GLYPHS[categoryFamily(category)];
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
