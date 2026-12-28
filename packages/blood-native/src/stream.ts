import type { Method } from './modules'

export const stream: Method = ([url, { method, headers, body }], answer) => {
  const request = new XMLHttpRequest()
  let read = 0
  let over = false
  const good = (): boolean => request.status >= 200 && request.status < 300
  const pass = (): void => {
    if (over || !good()) return
    const text = request.responseText.slice(read)
    read += text.length
    if (text) answer(true, request.status, text)
  }
  const end = (status: number, text: string): void => {
    if (over) return
    over = true
    answer(false, status, text)
  }
  request.open(method, url)
  for (const [name, value] of Object.entries<string>(headers)) request.setRequestHeader(name, value)
  request.onprogress = pass
  request.onload = () => {
    pass()
    end(request.status, good() ? '' : request.responseText)
  }
  request.onerror = () => end(0, 'The connection was lost')
  request.ontimeout = request.onerror
  request.send(body)
  return () => {
    over = true
    request.abort()
  }
}
