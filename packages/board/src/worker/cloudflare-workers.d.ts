// The one name this package takes from the Workers runtime. Its own types redeclare `Request` and
// the rest, which don't live beside Node's in one program.
declare module 'cloudflare:workers' {
  export abstract class DurableObject<Env = unknown> {
    protected env: Env
    constructor(ctx: never, env: Env)
  }
}
