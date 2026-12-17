import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Library } from './Library'
import { Reader } from './Reader'
import './style.css'

function App() {
  const [docId, setDocId] = useState(location.hash.slice(1))
  const open = (id: string) => {
    history.replaceState(null, '', id ? `#${id}` : location.pathname)
    setDocId(id)
  }
  return docId ? <Reader key={docId} id={docId} onClose={() => open('')} /> : <Library onOpen={open} />
}

createRoot(document.getElementById('root')!).render(<App />)
