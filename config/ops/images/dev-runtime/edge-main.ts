import { createDispatcher } from "./edge-dispatcher.mjs";
import release from "./release.json" with { type: "json" };

const env = Deno.env.toObject();
// Edge Runtime compiles the main module at a virtual path. Worker entrypoints
// still live on the read-only release volume.
const workerRoot = `/app/edge-releases/${release.commit}/functions`;
const rawRegistry = await Deno.readFile(env.MASARX_EDGE_FUNCTIONS_MANIFEST);
const dispatch = await createDispatcher({
  rawRegistry,
  release,
  env,
  start: async (name: string, envVars: [string, string][], request: Request) => {
    const worker = await EdgeRuntime.userWorkers.create({
      servicePath: `${workerRoot}/${name}`,
      memoryLimitMb: 150,
      workerTimeoutMs: 60_000,
      noModuleCache: false,
      forceCreate: false,
      envVars,
    });
    return worker.fetch(request);
  },
});

Deno.serve(dispatch);
