import { useMemo, useRef, type ElementType } from 'react';
import {
  ScrollShadow,
  useScrollShadow,
  type ScrollShadowProps,
  type ScrollShadowVisibility,
} from '@heroui/react/scroll-shadow';
import { scrollShadowVariants } from '@heroui/styles';

export type { ScrollShadowVisibility, ScrollShadowProps };

const DEFAULT_SIZE = 14;

export interface AppScrollAreaBaseProps {
  className?: string;
  orientation?: 'vertical' | 'horizontal';
  visibility?: ScrollShadowVisibility;
  size?: number;
  offset?: number;
  hideScrollBar?: boolean;
  isEnabled?: boolean;
  variant?: ScrollShadowProps['variant'];
  onVisibilityChange?: (visibility: ScrollShadowVisibility) => void;
  style?: React.CSSProperties;
  children?: React.ReactNode;
}

export type AppScrollAreaProps<T extends ElementType = 'div'> = AppScrollAreaBaseProps & {
  as?: T;
} & Omit<React.ComponentPropsWithoutRef<T>, keyof AppScrollAreaBaseProps | 'as'>;

export function AppScrollArea<T extends ElementType = 'div'>({
  as,
  children,
  className,
  orientation = 'vertical',
  visibility = 'auto',
  size = DEFAULT_SIZE,
  offset = 0,
  hideScrollBar = false,
  isEnabled = true,
  variant = 'fade',
  onVisibilityChange,
  style: styleProp,
  ...props
}: AppScrollAreaProps<T>) {
  const Component = (as ?? 'div') as ElementType;
  const useHostElement = Boolean(as && as !== 'div');
  const hostRef = useRef<HTMLElement>(null as unknown as HTMLElement);

  useScrollShadow({
    containerRef: hostRef,
    isEnabled: isEnabled && useHostElement,
    offset,
    onVisibilityChange,
    orientation,
    visibility,
  });

  const slots = useMemo(
    () => scrollShadowVariants({ hideScrollBar, orientation, variant }),
    [hideScrollBar, orientation, variant],
  );
  const style = useMemo(
    () => ({
      '--scroll-shadow-size': `${size}px`,
      '--scroll-shadow-offset': `${offset}px`,
      ...styleProp,
    }),
    [offset, size, styleProp],
  );

  if (!isEnabled) {
    return (
      <Component className={className} style={styleProp} {...props}>
        {children}
      </Component>
    );
  }

  if (!useHostElement) {
    return (
      <ScrollShadow
        className={className}
        hideScrollBar={hideScrollBar}
        isEnabled={isEnabled}
        offset={offset}
        onVisibilityChange={onVisibilityChange}
        orientation={orientation}
        size={size}
        style={styleProp}
        variant={variant}
        visibility={visibility}
        {...props}
      >
        {children}
      </ScrollShadow>
    );
  }

  return (
    <Component
      ref={hostRef}
      className={slots.base({ className })}
      data-orientation={orientation}
      data-scroll-shadow-mode={visibility === 'auto' ? 'auto' : 'manual'}
      data-scroll-shadow-size={size}
      data-slot="scroll-shadow"
      style={style}
      {...props}
    >
      {children}
    </Component>
  );
}
