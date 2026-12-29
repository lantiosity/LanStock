import { useEffect, useState } from 'react';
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
import { useCachedImageData } from '@/lib/image-cache';
import type { IconMode } from '@/types';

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
  imageUrl,
  iconMode,
  size = 'md',
  className,
  iconSize
}: {
  category?: string;
  imageUrl?: string;
  iconMode?: IconMode;
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl';
  className?: string;
  iconSize?: number;
}) {
  const g = glyphStyle(category || '其他');
  const Icon = g.icon;
  const dims: Record<string, number> = { xs: 14, sm: 16, md: 20, lg: 24, xl: 30 };
  const remoteCandidate = iconMode === 'builtin' ? '' : normalizeImageUrl(imageUrl);
  const cachedImage = useCachedImageData(remoteCandidate);
  const candidate = cachedImage ?? remoteCandidate;
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  useEffect(() => {
    setFailedUrl(null);
  }, [candidate]);
  const showImage = Boolean(candidate) && failedUrl !== candidate;
  return (
    <span
      className={cn(
        'item-glyph',
        `glyph-${size}`,
        `glyph-tone-${g.tone}`,
        showImage && 'has-image',
        className
      )}
      aria-hidden="true"
    >
      {showImage ? (
        <img
          className="item-glyph-img"
          src={candidate}
          alt=""
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          draggable={false}
          onError={() => setFailedUrl(candidate)}
        />
      ) : (
        <Icon size={iconSize ?? dims[size]} strokeWidth={1.9} />
      )}
    </span>
  );
}

function normalizeImageUrl(value: unknown): string {
  const s = String(value ?? '').trim();
  return /^https?:\/\//i.test(s) ? s : '';
}
