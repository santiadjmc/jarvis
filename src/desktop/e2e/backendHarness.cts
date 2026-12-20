import "../../backend/tests/serverTestEnv";
import { MASTER_KEY } from "../../backend/tests/serverTestEnv";
import Server from "../../backend/server";
import { registerMessageHandlers } from "../../backend/server/ws/registerHandlers";
import llmClient from "../../backend/ai/LLMClient";
import modelManager from "../../backend/ai/ModelManager";
import { ProviderRegistry } from "../../backend/ai/providers/registry";
import { loadConfig } from "../../backend/config/jarvisConfig";

function sse(events: unknown[]): Response {
  const body = events
    .map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`)
    .join("");
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

const fakeFetch = async (url: string, init: { body?: string }): Promise<Response> => {
  if (url.endsWith("/models")) {
    return new Response(JSON.stringify({ data: [{ id: "fake-fast" }, { id: "fake-deep" }] }), {
      status: 200,
    });
  }
  const body = JSON.parse(init.body ?? "{}");
  if (!body.stream) {
    return new Response(JSON.stringify({ choices: [{ message: { content: "NO" } }] }), {
      status: 200,
    });
  }
  return sse([
    { choices: [{ index: 0, delta: { content: "Hello" } }] },
    { choices: [{ index: 0, delta: { content: " from the fake provider" } }] },
    {
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 7, completion_tokens: 3 },
    },
    "[DONE]",
  ]);
};

async function main(): Promise<void> {
  const rebuild = () => {
    (llmClient as any).registry = new ProviderRegistry(
      loadConfig().config,
      process.env,
      fakeFetch as any,
    );
  };
  rebuild();
  llmClient.reload = () => rebuild();
  modelManager.loadFromConfig();
  registerMessageHandlers();
  const server = new Server(0, "127.0.0.1");
  await server.start();
  const address = server.getHttpServer()!.address();
  if (!address || typeof address !== "object") throw new Error("server has no address");
  process.stdout.write(
    `READY ${JSON.stringify({ url: `http://127.0.0.1:${address.port}`, key: MASTER_KEY })}\n`,
  );
  process.stdin.resume();
  process.stdin.on("end", () => {
    server.stop().finally(() => process.exit(0));
  });
  process.on("SIGTERM", () => {
    server.stop().finally(() => process.exit(0));
  });
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
