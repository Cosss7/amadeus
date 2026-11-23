import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { SessionApp } from './Session.tsx';
import './styles.css';

const container = document.getElementById('root');
if (container === null) throw new Error('Missing #root element');
createRoot(container).render(
  <StrictMode>
    <SessionApp />
  </StrictMode>,
);
