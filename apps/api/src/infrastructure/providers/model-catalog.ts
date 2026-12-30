interface ModelCatalog {
  ids?: string[];
  unauthorized?: true;
}

export async function getModelCatalog(baseUrl: string | undefined, apiKey: string): Promise<ModelCatalog> {
  try {
    const base = (baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
    const url = new URL(base + "/models");
    // Azure's catalog does not list the user's callable deployment names.
    if (url.hostname.endsWith(".services.ai.azure.com") || url.hostname.endsWith(".openai.azure.com")) return {};
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(8000),
      redirect: "error"
    });
    if (response.status === 401) return { unauthorized: true };
    if (!response.ok) return {};
    const body = await response.json() as { data?: { id?: unknown }[] };
    if (!Array.isArray(body?.data)) return {};
    const ids = body.data.map((item) => item?.id).filter((id): id is string =>
      typeof id === "string" && id !== apiKey
    );
    return { ids };
  } catch {
    // Discovery is optional. Do not expose upstream errors or credentials.
    return {};
  }
}
