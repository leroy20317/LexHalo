import './index.css';
import { createRoot } from 'react-dom/client';
import App from './App';

(window as Window & { __LEXHALO_PRODUCT_WINDOW__?: string }).__LEXHALO_PRODUCT_WINDOW__ =
  'settings';

const root = document.getElementById('root');
if (!root) throw new Error('缺少设置窗口挂载节点');

createRoot(root).render(<App />);
