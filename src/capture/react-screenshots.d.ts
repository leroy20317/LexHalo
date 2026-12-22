declare module 'react-screenshots' {
  import type { ComponentType } from 'react';

  export type ScreenshotBounds = {
    x: number;
    y: number;
    width: number;
    height: number;
  };

  const Screenshots: ComponentType<{
    url: string;
    width: number;
    height: number;
    onOk?: (blob: Blob, bounds: ScreenshotBounds) => void;
    onCancel?: () => void;
  }>;

  export default Screenshots;
}

declare module 'react-screenshots/lib/style.css';
