import ReactDOM from 'react-dom/client';
import '@mantine/core/styles.css';
import '@fontsource-variable/jetbrains-mono';
import './styles/global.css';
import './styles/cards.css';
import './styles/search.css';
import './styles/panel.css';
import './styles/mention.css';
import App from './App';

const root = document.getElementById('root');
if (!root) throw new Error('#root not found');

ReactDOM.createRoot(root).render(<App />);
