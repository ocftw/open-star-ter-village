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

declare module '*/.open-next/known-routes.json' {
  const routes: string[];
  export default routes;
}

declare module '*.mjs' {
  const handler: (request: Request) => Promise<Response | undefined>;
  export default handler;
}
