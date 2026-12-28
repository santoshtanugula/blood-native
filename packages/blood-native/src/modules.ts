import type { Answer, Stop } from './device'
import { stream } from './stream'

export type Method = (args: any[], answer: Answer) => Stop | void
export type Module = Record<string, (...args: any[]) => any>

export const rebuild = 'If it comes from a package, add the package and build the app again: a reload is not enough.'

export interface Place {
  name: string
  advice?(module: string): string
  builtIn(module: string, method: string): Method | undefined
  find(module: string): Module | null | undefined
}

export const text = (error: unknown): string => String((error as Error)?.message ?? error)

const said = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value ?? null))

export class Modules {
  private readonly own = new Map<string, Module>()

  constructor(private readonly place: Place) {}

  add(name: string, methods: Module): void {
    this.own.set(name, methods)
  }

  call(module: string, method: string, json: string, answer: Answer): Stop | void {
    try {
      const args = json ? JSON.parse(json) : []
      const own = this.own.get(module)
      const fast = own ? undefined : this.place.builtIn(module, method)
      if (fast) return fast(args, answer)
      const target = own ?? this.place.find(module)
      const run = target?.[method]
      if (typeof run !== 'function') return this.missing(module, method, !!target, answer)
      Promise.resolve(run.apply(target, args)).then(
        (value) => answer(true, 200, said(value)),
        (error) => answer(false, 0, text(error)),
      )
    } catch (error) {
      answer(false, 0, text(error))
    }
  }

  listen(module: string, event: string, json: string, answer: Answer): Stop | void {
    try {
      const args = json ? JSON.parse(json) : []
      if (module === 'http' && event === 'stream' && !this.own.has(module)) return stream(args, answer)
      const target = [this.own.get(module), this.place.find(module)].find((each) => typeof each?.addListener === 'function')
      if (!target) return this.missing(module, 'addListener', !!(this.own.get(module) ?? this.place.find(module)), answer)
      const subscription = target.addListener(event, (data: unknown) => answer(true, 200, said(data)), ...args)
      if (typeof subscription?.remove !== 'function') throw new Error(`${module}.addListener has to return an object with remove()`)
      return () => subscription.remove()
    } catch (error) {
      answer(false, 0, text(error))
    }
  }

  private missing(module: string, method: string, found: boolean, answer: Answer): void {
    const advice = found ? '' : this.place.advice?.(module)
    answer(false, 404, `${module}.${method} is not in ${this.place.name}${advice ? `. ${advice}` : ''}`)
  }
}
