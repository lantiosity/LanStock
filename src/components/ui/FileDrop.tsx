import { useRef, useState, type DragEvent, type ReactNode } from 'react';
import { FileUp } from 'lucide-react';
import { cn } from '@/lib/cn';

export function FileDrop({
  accept,
  onFile,
  title = '点击选择文件，或将文件拖到这里',
  hint,
  icon,
  compact = false,
  className
}: {
  accept: string;
  onFile: (file: File) => void;
  title?: string;
  hint?: ReactNode;
  icon?: ReactNode;
  compact?: boolean;
  className?: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [name, setName] = useState('');

  const handleFiles = (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    setName(file.name);
    onFile(file);
  };

  const onDrop = (event: DragEvent<HTMLLabelElement>) => {
    event.preventDefault();
    setDragging(false);
    handleFiles(event.dataTransfer.files);
  };

  return (
    <label
      className={cn('file-drop', compact && 'is-compact', dragging && 'is-dragging', className)}
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
    >
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        className="sr-only"
        aria-label={typeof title === 'string' ? title : '选择文件'}
        onChange={(e) => {
          handleFiles(e.target.files);
          e.target.value = '';
        }}
      />
      <span className="file-drop-icon">{icon ?? <FileUp size={22} />}</span>
      <span className="file-drop-text">
        <strong>{name || title}</strong>
        {hint && <small>{hint}</small>}
      </span>
      {!compact && <span className="file-drop-action">浏览文件</span>}
    </label>
  );
}
