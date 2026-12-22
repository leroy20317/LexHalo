import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { CaptureOverlayApp, overlayMode } from './capture/CaptureOverlayApp';
import './index.css';

const root = document.getElementById('root');
if (!root) throw new Error('缺少应用挂载节点');

createRoot(root).render(<StrictMode>{overlayMode ? <CaptureOverlayApp /> : <App />}</StrictMode>);
