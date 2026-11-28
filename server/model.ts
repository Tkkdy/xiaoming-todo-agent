import OpenAI from "openai";

const localPort = process.env.TODO_LOCAL_MODEL_PORT;
export const model = localPort ? "xiaoming-local" : process.env.DEEPSEEK_MODEL || "deepseek-flash";

export function getModelClient(): OpenAI {
  if (localPort) {
    const port = Number(localPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("本地模型端口无效");
    return new OpenAI({ apiKey: "local", baseURL: "http://127.0.0.1:" + port + "/v1" });
  }
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error("请在 .env 中设置 DEEPSEEK_API_KEY 后重启服务。");
  return new OpenAI({ apiKey, baseURL: "https://api.deepseek.com" });
}
