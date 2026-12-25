import ReactDOM from 'react-dom/client';
import '@mantine/core/styles.css';
import '@fontsource-variable/jetbrains-mono';
import './styles/global.css';
import './styles/cards.css';
import './styles/search.css';
import './styles/panel.css';
import './styles/mention.css';
import './styles/scale.css';
import App from './App';
import { initFontScale } from './lib/fontScale';

const root = document.getElementById('root');
if (!root) throw new Error('#root not found');

// 应用并订阅界面字号（设置 → 外观 → 界面字号），在任何内容渲染前生效。
initFontScale();

ReactDOM.createRoot(root).render(<App />);
