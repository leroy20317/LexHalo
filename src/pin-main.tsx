import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { PinnedImageApp } from './features/capture/PinnedImageApp';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <PinnedImageApp />
  </StrictMode>,
);
