import type { FC, MouseEvent } from 'react';
import { Volume2, Square } from 'lucide-react';
import { IconActionButton } from '../../components/ui/IconActionButton';

export interface SpeechButtonProps {
  text: string;
  isSpeaking: boolean;
  onSpeak: (text: string) => void;
  onStop: () => void;
  title?: string;
  className?: string;
  disabled?: boolean;
}

export const SpeechButton: FC<SpeechButtonProps> = ({
  text,
  isSpeaking,
  onSpeak,
  onStop,
  title = '朗读',
  className = '',
  disabled = false,
}) => {
  const label = isSpeaking && !title.startsWith('停止') ? '停止朗读' : title;

  const handleClick = (e: MouseEvent) => {
    e.stopPropagation();
    if (disabled) return;
    if (isSpeaking) {
      onStop();
    } else {
      const trimmed = text.trim();
      if (!trimmed) return;
      onSpeak(trimmed);
    }
  };

  return (
    <IconActionButton
      label={label}
      onClick={handleClick}
      disabled={disabled}
      pressed={isSpeaking}
      className={className}
      icon={
        isSpeaking ? (
          <Square size={14} aria-hidden="true" className="fill-current" />
        ) : (
          <Volume2 size={14} aria-hidden="true" />
        )
      }
    />
  );
};
