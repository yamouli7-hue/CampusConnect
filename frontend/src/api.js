const configuredBase = import.meta.env.VITE_API_BASE_URL?.trim() || "";
const withScheme = configuredBase && !/^https?:\/\//i.test(configuredBase)
  ? `https://${configuredBase}`
  : configuredBase;
const API_BASE = withScheme.replace(/\/+$/, "");

export async function api(path, options = {}) {
  if (import.meta.env.PROD && !API_BASE) {
    throw new Error("VITE_API_BASE_URL is not configured for this deployment.");
  }
  if (import.meta.env.PROD && API_BASE && !/^https:\/\//i.test(API_BASE)) {
    throw new Error("The production API URL must use HTTPS.");
  }

  let response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers: {
        Accept: "application/json",
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...options.headers,
      },
    });
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    throw new Error("Could not reach the CampusConnect API. Check the backend URL and connection.");
  }

  if (response.status === 204) return null;
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(body?.error || `Request failed (${response.status})`);
  }
  return body;
}

export function jsonBody(value) {
  return { body: JSON.stringify(value) };
}
