import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { CaptureOverlayApp } from './capture/CaptureOverlayApp';

const root = document.getElementById('root');
if (!root) throw new Error('缺少选区挂载节点');

createRoot(root).render(
  <StrictMode>
    <CaptureOverlayApp />
  </StrictMode>,
);
