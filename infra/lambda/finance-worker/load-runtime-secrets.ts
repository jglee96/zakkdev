import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

let loaded = false;

async function readParameter(name: string, region: string): Promise<string | undefined> {
  const client = new SSMClient({ region });
  const response = await client.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
  return response.Parameter?.Value || undefined;
}

/** Loads API keys from SSM Parameter Store (SecureString) into process.env once per cold start. */
export async function loadRuntimeSecretsFromEnv(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (loaded) {
    return;
  }
  const region = env.AWS_REGION || env.AWS_DEFAULT_REGION || "ap-northeast-2";

  try {
    if (!env.OPENROUTER_API_KEY && env.OPENROUTER_PARAM_NAME) {
      const key = await readParameter(env.OPENROUTER_PARAM_NAME, region);
      if (!key) {
        throw new Error(`Parameter ${env.OPENROUTER_PARAM_NAME} is empty`);
      }
      env.OPENROUTER_API_KEY = key;
    }

    if (!env.OPENDART_API_KEY && env.OPENDART_PARAM_NAME) {
      const key = await readParameter(env.OPENDART_PARAM_NAME, region);
      if (!key) {
        throw new Error(`Parameter ${env.OPENDART_PARAM_NAME} is empty`);
      }
      env.OPENDART_API_KEY = key;
    }

    loaded = true;
  } catch (error) {
    loaded = false;
    throw error;
  }
}
