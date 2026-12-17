import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App'
import { applyThemeToDocument } from './lib/appearance'
import { storage } from './lib/storage'

// 在首帧渲染前应用已保存的主题，避免深色/浅色主题闪烁
applyThemeToDocument(storage.getTheme())

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
