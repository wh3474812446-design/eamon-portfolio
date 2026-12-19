import { copyFile, cp, rm } from 'node:fs/promises'

await rm('public', { recursive: true, force: true })
// 页面引用的资源都在 media 下；.DS_Store 这类隐藏文件不发布。
await cp('media', 'public/media', { recursive: true, filter: src => !src.split('/').pop().startsWith('.') })
await copyFile('laptop-portfolio.html', 'public/index.html')
