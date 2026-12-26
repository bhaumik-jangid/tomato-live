import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <main>
        <h1>Tomato Live</h1>
        <p>Foundation ready.</p>
      </main>
    </StrictMode>,
  );
}
