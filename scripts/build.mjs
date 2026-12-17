import { mkdir, copyFile } from 'node:fs/promises'

await mkdir('public', { recursive: true })
await copyFile('作品集-正式版.html', 'public/index.html')
