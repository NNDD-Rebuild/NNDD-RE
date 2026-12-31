import React from 'react';
import ReactDOM from 'react-dom/client';
import CommentXmlApp from './CommentXmlApp';
import './platformClass';
import './styles/global.css';

ReactDOM.createRoot(document.getElementById('comment-xml-root')!).render(
  <React.StrictMode>
    <CommentXmlApp />
  </React.StrictMode>
);
