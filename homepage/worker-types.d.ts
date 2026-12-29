// Ambient declarations so a clean checkout (no `.open-next`) typechecks.
declare module '*/.open-next/worker.js' {
  const handler: {
    fetch(
      request: Request,
      env: unknown,
      ctx: ExecutionContext,
    ): Promise<Response>;
  };
  export default handler;
}

declare module '*/.open-next/cf-target.json' {
  const build: { target: string | null };
  export default build;
}

declare module '*/.open-next/known-routes.json' {
  const routes: string[];
  export default routes;
}

declare module '*/worker-routes.mjs' {
  export function finishResponse(
    response: Response,
    target: string | null,
    notFound: boolean,
  ): Response;
  type Handler = (request: Request) => Promise<Response | undefined>;
  export type RouteResult =
    | { type: 'response'; response: Response }
    | { type: 'not-found'; request: Request }
    | { type: 'next'; request: Request };
  export const route: (
    request: Request,
    deps: { auth: Handler; callback: Handler; knownRoutes: string[] },
  ) => Promise<RouteResult>;
}

declare module '*.mjs' {
  const handler: (request: Request) => Promise<Response | undefined>;
  export default handler;
}
