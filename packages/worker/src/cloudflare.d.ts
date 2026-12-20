declare module "cloudflare:workers" {
  export abstract class WorkerEntrypoint<E> {
    protected env: E;
  }
}
declare class URLPattern {
  constructor(opts: { pathname: string });
  test(url: string): boolean;
  exec(url: string): { pathname: { groups: Record<string, string> } } | null;
}
