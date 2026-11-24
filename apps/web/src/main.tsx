import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { workspaceAPI } from './api.ts';
import './styles.css';

const container = document.getElementById('root');
if (container === null) throw new Error('Missing #root element');
createRoot(container).render(
  <StrictMode>
    <App api={workspaceAPI} />
  </StrictMode>,
);
