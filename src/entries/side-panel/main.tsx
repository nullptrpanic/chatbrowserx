import { createRoot } from 'react-dom/client';
import { App } from '../../side-panel/App';
import { PanelErrorBoundary } from '../../side-panel/components/PanelErrorBoundary';
import '../../side-panel/styles/tokens.css';
import '../../side-panel/styles/base.css';
import '../../side-panel/styles/shell.css';
import '../../side-panel/styles/conversation.css';
import '../../side-panel/styles/task-card.css';
import '../../side-panel/styles/composer.css';
import '../../side-panel/styles/forms.css';
import '../../side-panel/styles/headers.css';

const root = document.getElementById('root');

if (root === null) {
  throw new Error('Side Panel root element is missing.');
}

createRoot(root).render(
  <PanelErrorBoundary>
    <App />
  </PanelErrorBoundary>,
);
